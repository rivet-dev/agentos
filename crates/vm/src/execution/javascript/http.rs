use super::super::*;
use crate::executor::host::{BoundedString, HttpHeader};

mod guest_connection;

const HTTP_LOOPBACK_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const VM_FETCH_STREAM_CHUNK_MAX_BYTES: usize = 64 * 1024;
const VM_FETCH_STREAM_COUNT_LIMIT: usize = 256;
type VmFetchResponseHead = (u16, String, Vec<(String, String)>, VmFetchBodyMode);

pub(in crate::execution) fn http_loopback_request_timeout() -> Duration {
    std::env::var(HTTP_LOOPBACK_REQUEST_TIMEOUT_MS_ENV)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(Duration::from_millis)
        .unwrap_or(HTTP_LOOPBACK_REQUEST_TIMEOUT)
}

/// Block until `fd` is readable or `deadline` passes. Returns whether it became readable.
///
/// BLOCKING: parks the calling OS thread in `poll(2)`. The unix/tcp accept and
/// udp recv callers run on the sidecar's single-thread tokio runtime, so a
/// non-zero wait stalls the whole event loop for up to `deadline` — the same
/// stall as the fixed sleeps this replaced, and only acceptable because the
/// guest net path always polls with wait == 0. Keep deadlines bounded and do
/// not add wait > 0 callers on paths that service concurrent VM traffic.

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(in crate::execution) struct JavascriptHttpRequestOptions {
    pub(in crate::execution) method: Option<String>,
    pub(in crate::execution) headers: BTreeMap<String, Value>,
    pub(in crate::execution) body: Option<String>,
    pub(in crate::execution) reject_unauthorized: Option<bool>,
}

#[derive(Debug, Clone)]
pub(in crate::execution) struct HttpHeaderCollection {
    normalized: BTreeMap<String, Vec<String>>,
    raw_pairs: Vec<(String, String)>,
}

pub(crate) struct LoopbackHttpDispatchRequest<'a> {
    pub(crate) process: &'a mut ActiveProcess,
    pub(crate) server_id: u64,
    pub(crate) request_json: &'a str,
}

pub(in crate::execution) fn parse_http_header_collection(
    headers: &BTreeMap<String, Value>,
    label: &str,
) -> Result<HttpHeaderCollection, VmError> {
    let mut normalized = BTreeMap::<String, Vec<String>>::new();
    let mut raw_pairs = Vec::new();

    for (raw_name, value) in headers {
        let normalized_name = raw_name.to_ascii_lowercase();
        let values = match value {
            Value::String(text) => vec![text.clone()],
            Value::Array(values) => values
                .iter()
                .map(|entry| {
                    entry.as_str().map(str::to_owned).ok_or_else(|| {
                        VmError::InvalidState(format!(
                            "{label} header {raw_name} must contain only strings"
                        ))
                    })
                })
                .collect::<Result<Vec<_>, _>>()?,
            other => {
                return Err(VmError::InvalidState(format!(
                    "{label} header {raw_name} must be a string or string array, received {other}"
                )));
            }
        };
        raw_pairs.extend(
            values
                .iter()
                .cloned()
                .map(|entry| (raw_name.clone(), entry)),
        );
        normalized
            .entry(normalized_name)
            .or_default()
            .extend(values);
    }

    Ok(HttpHeaderCollection {
        normalized,
        raw_pairs,
    })
}

fn http_headers_json(headers: &HttpHeaderCollection) -> Value {
    let map = headers
        .normalized
        .iter()
        .map(|(name, values)| {
            let value = if values.len() == 1 {
                Value::String(values[0].clone())
            } else {
                Value::Array(values.iter().cloned().map(Value::String).collect())
            };
            (name.clone(), value)
        })
        .collect::<Map<String, Value>>();
    Value::Object(map)
}

fn http_raw_headers_json(headers: &HttpHeaderCollection) -> Value {
    Value::Array(
        headers
            .raw_pairs
            .iter()
            .flat_map(|(name, value)| [Value::String(name.clone()), Value::String(value.clone())])
            .collect(),
    )
}

pub(in crate::execution) fn is_loopback_request_host(host: &str) -> bool {
    let bare = host
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host);
    matches!(bare, "localhost" | "127.0.0.1" | "::1")
}

pub(in crate::execution) fn serialize_http_loopback_request(
    url: &Url,
    options: &JavascriptHttpRequestOptions,
    headers: &HttpHeaderCollection,
) -> Result<String, VmError> {
    let body_base64 = options
        .body
        .as_ref()
        .map(|body| base64::engine::general_purpose::STANDARD.encode(body.as_bytes()));
    serde_json::to_string(&json!({
        "method": options.method.clone().unwrap_or_else(|| String::from("GET")),
        "url": http_request_target(url),
        "headers": http_headers_json(headers),
        "rawHeaders": http_raw_headers_json(headers),
        "bodyBase64": body_base64,
    }))
    .map_err(|error| VmError::host("ERR_AGENTOS_NODE_SYNC_RPC", format!("{error}")))
}

pub(in crate::execution) fn http_request_target(url: &Url) -> String {
    let path = if url.path().is_empty() {
        "/"
    } else {
        url.path()
    };
    format!(
        "{path}{}",
        url.query()
            .map(|query| format!("?{query}"))
            .unwrap_or_default()
    )
}

pub(crate) fn find_kernel_http_listener_process(vm: &VmState, port: u16) -> Option<String> {
    vm.active_processes
        .iter()
        .find_map(|(process_id, process)| {
            let mut pending = vec![process];
            while let Some(process) = pending.pop() {
                let found = process.tcp_listeners.values().any(|listener| {
                    let Some(record) = listener
                        .kernel_socket_id
                        .and_then(|socket_id| vm.kernel.socket_get(socket_id))
                    else {
                        return false;
                    };
                    let local_addr = record
                        .local_address()
                        .and_then(|address| {
                            resolve_tcp_bind_addr(address.host(), address.port()).ok()
                        })
                        .unwrap_or_else(|| listener.guest_local_addr());
                    local_addr.port() == port && is_vm_local_http_listener_addr(local_addr.ip())
                });
                if found {
                    // Fetch sockets and event driving belong to the root owner,
                    // including when a descendant owns the listening socket.
                    return Some(process_id.to_owned());
                }
                pending.extend(process.child_processes.values());
            }
            None
        })
}

pub(crate) fn find_vm_fetch_target_process(vm: &VmState, port: u16) -> Option<String> {
    find_kernel_http_listener_process(vm, port).or_else(|| {
        vm.active_processes
            .iter()
            .find_map(|(process_id, process)| {
                process
                    .http_servers
                    .values()
                    .any(|server| server.guest_local_addr.port() == port)
                    .then(|| process_id.clone())
            })
    })
}

fn is_vm_local_http_listener_addr(ip: IpAddr) -> bool {
    ip.is_loopback() || ip.is_unspecified()
}

fn serialize_kernel_http_fetch_request(
    port: u16,
    path: &str,
    options: &JavascriptHttpRequestOptions,
    headers: &HttpHeaderCollection,
    body_bytes: Option<&[u8]>,
) -> Result<Vec<u8>, VmError> {
    let path = format!("/{}", path.trim_start_matches('/'));
    serialize_kernel_http_request(port, &path, options, headers, body_bytes)
}

fn serialize_kernel_http_request(
    port: u16,
    path: &str,
    options: &JavascriptHttpRequestOptions,
    headers: &HttpHeaderCollection,
    body_bytes: Option<&[u8]>,
) -> Result<Vec<u8>, VmError> {
    let method = options.method.as_deref().unwrap_or("GET");
    let metadata_limit =
        PayloadLimit::new("vm.fetch.requestMetadata", VM_FETCH_BUFFER_LIMIT_BYTES)?;
    let metadata_headers = headers
        .raw_pairs
        .iter()
        .map(|(name, value)| {
            Ok(HttpHeader {
                name: BoundedString::try_new(name.clone(), &metadata_limit)?,
                value: BoundedString::try_new(value.clone(), &metadata_limit)?,
            })
        })
        .collect::<Result<Vec<_>, HostServiceError>>()?;
    validate_http_request_metadata(method, &metadata_headers)?;

    let connection_scoped_headers = headers
        .normalized
        .get("connection")
        .into_iter()
        .flatten()
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_ascii_lowercase)
        .collect::<BTreeSet<_>>();
    let mut lines = vec![format!("{method} {path} HTTP/1.1")];
    let mut has_host = false;
    for (name, values) in &headers.normalized {
        // This function creates a new HTTP/1.1 message from a decoded request
        // body. Forwarding the source connection's framing, fixed hop-by-hop
        // headers, or fields nominated by Connection can produce an invalid
        // CL/TE combination or leak connection-scoped metadata.
        if connection_scoped_headers.contains(name)
            || matches!(
                name.as_str(),
                "connection"
                    | "content-length"
                    | "keep-alive"
                    | "proxy-connection"
                    | "te"
                    | "proxy-authenticate"
                    | "proxy-authorization"
                    | "trailer"
                    | "transfer-encoding"
                    | "upgrade"
            )
        {
            continue;
        }
        if name == "host" {
            has_host = true;
        }
        lines.push(format!("{name}: {}", values.join(", ")));
    }
    if !has_host {
        lines.push(format!("Host: 127.0.0.1:{port}"));
    }
    lines.push(String::from("Connection: close"));
    let body = body_bytes.unwrap_or_else(|| options.body.as_deref().unwrap_or("").as_bytes());
    if !body.is_empty() {
        lines.push(format!("Content-Length: {}", body.len()));
    }
    lines.push(String::new());
    lines.push(String::new());

    let mut request = lines.join("\r\n").into_bytes();
    request.extend_from_slice(body);
    Ok(request)
}

fn find_http_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

fn parse_stream_response_head(
    bytes: &[u8],
    request_method: &str,
    max_response_bytes: usize,
) -> Result<VmFetchResponseHead, VmError> {
    let text = std::str::from_utf8(bytes).map_err(|error| {
        VmError::Execution(format!(
            "ERR_AGENTOS_VM_FETCH_INVALID_RESPONSE: response headers were not UTF-8: {error}"
        ))
    })?;
    let mut lines = text.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let mut status_parts = status_line.splitn(3, ' ');
    let version = status_parts.next().unwrap_or_default();
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return Err(VmError::Execution(format!(
            "ERR_AGENTOS_VM_FETCH_INVALID_RESPONSE: invalid status line {status_line:?}"
        )));
    }
    let status = status_parts
        .next()
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|value| (100..=599).contains(value))
        .ok_or_else(|| {
            VmError::Execution(format!(
                "ERR_AGENTOS_VM_FETCH_INVALID_RESPONSE: invalid status line {status_line:?}"
            ))
        })?;
    let status_text = status_parts.next().unwrap_or_default().to_owned();
    let mut headers = Vec::new();
    let mut content_length = None;
    let mut chunked = false;
    for line in lines.filter(|line| !line.is_empty()) {
        let (name, value) = line.split_once(':').ok_or_else(|| {
            VmError::Execution(format!(
                "ERR_AGENTOS_VM_FETCH_INVALID_RESPONSE: malformed header {line:?}"
            ))
        })?;
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim().to_owned();
        if name == "content-length" {
            let parsed = value.parse::<usize>().map_err(|error| {
                VmError::Execution(format!(
                    "ERR_AGENTOS_VM_FETCH_INVALID_RESPONSE: invalid content-length {value:?}: {error}"
                ))
            })?;
            if content_length
                .replace(parsed)
                .is_some_and(|prior| prior != parsed)
            {
                return Err(VmError::Execution(String::from(
                    "ERR_AGENTOS_VM_FETCH_INVALID_RESPONSE: conflicting content-length headers",
                )));
            }
        }
        if name == "transfer-encoding"
            && value
                .split(',')
                .any(|part| part.trim().eq_ignore_ascii_case("chunked"))
        {
            chunked = true;
        }
        headers.push((name, value));
    }
    if chunked && content_length.is_some() {
        return Err(VmError::Execution(String::from(
            "ERR_AGENTOS_VM_FETCH_INVALID_RESPONSE: response supplied both chunked encoding and content-length",
        )));
    }
    if content_length.is_some_and(|length| length > max_response_bytes) {
        return Err(VmError::Execution(format!(
            "ERR_AGENTOS_VM_FETCH_LIMIT: response content-length exceeds max_fetch_response_bytes {max_response_bytes}; raise limits.http.maxFetchResponseBytes"
        )));
    }
    let body_mode =
        if request_method.eq_ignore_ascii_case("HEAD") || matches!(status, 100..=199 | 204 | 304) {
            VmFetchBodyMode::Empty
        } else if chunked {
            VmFetchBodyMode::Chunked {
                chunk_remaining: None,
            }
        } else if let Some(remaining) = content_length {
            if remaining == 0 {
                VmFetchBodyMode::Empty
            } else {
                VmFetchBodyMode::ContentLength { remaining }
            }
        } else {
            VmFetchBodyMode::UntilClose
        };
    Ok((status, status_text, headers, body_mode))
}

fn append_decoded_stream_bytes(
    state: &mut VmFetchStreamState,
    bytes: &[u8],
) -> Result<(), VmError> {
    let next = state
        .response_bytes
        .checked_add(bytes.len())
        .ok_or_else(|| {
            VmError::Execution(String::from(
                "ERR_AGENTOS_VM_FETCH_LIMIT: streamed response byte counter overflowed",
            ))
        })?;
    if next > state.max_response_bytes {
        return Err(VmError::Execution(format!(
            "ERR_AGENTOS_VM_FETCH_LIMIT: streamed response exceeds max_fetch_response_bytes {}; raise limits.http.maxFetchResponseBytes",
            state.max_response_bytes
        )));
    }
    state.response_bytes = next;
    state.decoded_buffer.extend(bytes.iter().copied());
    Ok(())
}

fn decode_stream_body(state: &mut VmFetchStreamState) -> Result<(), VmError> {
    loop {
        match state.body_mode {
            VmFetchBodyMode::Empty => return Ok(()),
            VmFetchBodyMode::ContentLength { remaining } => {
                if remaining == 0 {
                    state.body_mode = VmFetchBodyMode::Empty;
                    continue;
                }
                let take = remaining.min(state.raw_buffer.len());
                if take == 0 {
                    if state.peer_closed {
                        return Err(VmError::Execution(String::from(
                            "ERR_AGENTOS_VM_FETCH_TRUNCATED: peer closed before content-length bytes arrived",
                        )));
                    }
                    return Ok(());
                }
                let bytes: Vec<u8> = state.raw_buffer.drain(..take).collect();
                append_decoded_stream_bytes(state, &bytes)?;
                state.body_mode = if take == remaining {
                    VmFetchBodyMode::Empty
                } else {
                    VmFetchBodyMode::ContentLength {
                        remaining: remaining - take,
                    }
                };
            }
            VmFetchBodyMode::UntilClose => {
                if !state.raw_buffer.is_empty() {
                    let bytes = std::mem::take(&mut state.raw_buffer);
                    append_decoded_stream_bytes(state, &bytes)?;
                }
                if state.peer_closed {
                    state.body_mode = VmFetchBodyMode::Empty;
                }
                return Ok(());
            }
            VmFetchBodyMode::Chunked { chunk_remaining } => {
                let remaining = if let Some(remaining) = chunk_remaining {
                    remaining
                } else {
                    let Some(line_end) = state
                        .raw_buffer
                        .windows(2)
                        .position(|window| window == b"\r\n")
                    else {
                        if state.peer_closed {
                            return Err(VmError::Execution(String::from(
                                "ERR_AGENTOS_VM_FETCH_TRUNCATED: peer closed inside chunk header",
                            )));
                        }
                        return Ok(());
                    };
                    let line = std::str::from_utf8(&state.raw_buffer[..line_end]).map_err(|error| {
                        VmError::Execution(format!(
                            "ERR_AGENTOS_VM_FETCH_INVALID_RESPONSE: chunk header was not UTF-8: {error}"
                        ))
                    })?;
                    let size_text = line.split(';').next().unwrap_or_default().trim();
                    let size = usize::from_str_radix(size_text, 16).map_err(|error| {
                        VmError::Execution(format!(
                            "ERR_AGENTOS_VM_FETCH_INVALID_RESPONSE: invalid chunk size {size_text:?}: {error}"
                        ))
                    })?;
                    state.raw_buffer.drain(..line_end + 2);
                    if size == 0 {
                        state.body_mode = VmFetchBodyMode::Empty;
                        return Ok(());
                    }
                    size
                };
                if state.raw_buffer.len() < remaining + 2 {
                    state.body_mode = VmFetchBodyMode::Chunked {
                        chunk_remaining: Some(remaining),
                    };
                    if state.peer_closed {
                        return Err(VmError::Execution(String::from(
                            "ERR_AGENTOS_VM_FETCH_TRUNCATED: peer closed inside chunk body",
                        )));
                    }
                    return Ok(());
                }
                if &state.raw_buffer[remaining..remaining + 2] != b"\r\n" {
                    return Err(VmError::Execution(String::from(
                        "ERR_AGENTOS_VM_FETCH_INVALID_RESPONSE: chunk body was not followed by CRLF",
                    )));
                }
                let bytes: Vec<u8> = state.raw_buffer.drain(..remaining).collect();
                state.raw_buffer.drain(..2);
                append_decoded_stream_bytes(state, &bytes)?;
                state.body_mode = VmFetchBodyMode::Chunked {
                    chunk_remaining: None,
                };
            }
        }
    }
}

pub(in crate::execution) fn begin_loopback_http_request(
    process: &mut ActiveProcess,
    server_id: u64,
    request_json: &str,
    pending: impl FnOnce() -> PendingHttpRequest,
) -> Result<(u64, u64), VmError> {
    process.pending_http_requests.retain(
        |_, pending| !matches!(pending, PendingHttpRequest::Deferred(sender) if sender.is_closed()),
    );
    let request_id = {
        let server = process.http_servers.get_mut(&server_id).ok_or_else(|| {
            VmError::InvalidState(format!("HTTP target server disappeared: {server_id}"))
        })?;
        server.next_request_id += 1;
        server.next_request_id
    };
    process
        .pending_http_requests
        .insert((server_id, request_id), pending());
    process.execution.send_javascript_stream_event(
        "http_request",
        json!({
            "serverId": server_id,
            "requestId": request_id,
            "request": request_json,
        }),
    )?;
    Ok((server_id, request_id))
}

pub(in crate::execution) fn complete_loopback_http_request(
    process: &mut ActiveProcess,
    request_key: (u64, u64),
    response_json: String,
) -> Result<(), VmError> {
    let pending = process
        .pending_http_requests
        .remove(&request_key)
        .ok_or_else(|| {
            VmError::InvalidState(format!(
                "unknown pending HTTP request {} for server {}",
                request_key.1, request_key.0
            ))
        })?;
    match pending {
        #[cfg(test)]
        PendingHttpRequest::Buffered(_) => {
            process.pending_http_requests.insert(
                request_key,
                PendingHttpRequest::Buffered(Some(response_json)),
            );
        }
        PendingHttpRequest::Deferred(respond_to) => {
            respond_to
                .send(Ok(Value::String(response_json)))
                .map_err(|_| {
                    VmError::InvalidState(String::from(
                        "HTTP loopback response waiter closed before net.http_respond",
                    ))
                })?;
        }
    }
    Ok(())
}

pub(crate) fn dispatch_loopback_http_request_deferred(
    request: LoopbackHttpDispatchRequest<'_>,
) -> Result<HostServiceResponse, VmError> {
    let LoopbackHttpDispatchRequest {
        process,
        server_id,
        request_json,
        ..
    } = request;
    let (respond_to, receiver) = tokio::sync::oneshot::channel();
    begin_loopback_http_request(process, server_id, request_json, || {
        PendingHttpRequest::Deferred(respond_to)
    })?;
    Ok(HostServiceResponse::Deferred {
        receiver,
        timeout: Some(http_loopback_request_timeout()),
        task_class: agentos_driver_tokio::TaskClass::Listener,
    })
}

pub(in crate::execution) fn sidecar_core_execution_error(error: SidecarCoreError) -> VmError {
    VmError::Execution(error.to_string())
}

pub(crate) fn ensure_vm_fetch_response_frame_within_limit(
    response: &ResponseFrame,
    max_frame_bytes: usize,
) -> Result<(), VmError> {
    let max_frame_bytes = max_frame_bytes.min(VM_FETCH_BUFFER_LIMIT_BYTES);
    let frame = crate::protocol::to_generated_protocol_frame(
        &crate::protocol::ProtocolFrame::Response(response.clone()),
    )
    .map_err(|error| VmError::FrameTooLarge(error.to_string()))?;
    let WireProtocolFrame::ResponseFrame(_) = &frame else {
        return Err(VmError::FrameTooLarge(String::from(
            "vm fetch response converted to non-response wire frame",
        )));
    };
    WireFrameCodec::new(max_frame_bytes)
        .encode(&frame)
        .map(|_| ())
        .map_err(|error| VmError::FrameTooLarge(error.to_string()))
}

struct OwnedKernelFetchSocket {
    vm: crate::state::VmHandle,
    kernel_readiness: KernelSocketReadinessRegistry,
    readiness_notify: Arc<tokio::sync::Notify>,
    kernel_pid: u32,
    socket_id: SocketId,
    capability: Option<crate::state::VmFetchCapability>,
    armed: bool,
    // The serialized request and how much of it the guest socket has accepted.
    // A request larger than the peer's receive window is written as the guest
    // reads.
    request: Vec<u8>,
    request_written: usize,
}

impl OwnedKernelFetchSocket {
    fn has_pending_request(&self) -> bool {
        self.request_written < self.request.len()
    }

    fn identity(&self) -> Option<(u64, u64)> {
        self.capability
            .as_ref()
            .map(|capability| (capability.id(), capability.generation()))
    }

    fn unregister_readiness(&self) {
        if let Some(identity) = self.identity() {
            self.kernel_readiness.unregister(self.socket_id, identity);
        }
    }

    fn close(&mut self) -> Result<(), VmError> {
        if !self.armed {
            return Ok(());
        }
        self.unregister_readiness();
        self.vm.try_command("close owned VM fetch socket", |vm| {
            close_kernel_socket_idempotent(&mut vm.kernel, self.kernel_pid, self.socket_id)
        })?;
        self.capability.take();
        self.armed = false;
        Ok(())
    }

    fn into_stream_state(
        mut self,
        target_process_id: String,
        raw_buffer: Vec<u8>,
        body_mode: VmFetchBodyMode,
        peer_closed: bool,
        max_response_bytes: usize,
        raw_connection: bool,
    ) -> VmFetchStreamState {
        let read_readiness = if raw_connection {
            Some(crate::state::VmFetchReadinessRegistration {
                registry: self.kernel_readiness.clone(),
                socket_id: self.socket_id,
                identity: self
                    .identity()
                    .expect("armed socket retains capability identity"),
                notify: Arc::clone(&self.readiness_notify),
            })
        } else {
            self.unregister_readiness();
            None
        };
        self.armed = false;
        VmFetchStreamState {
            raw_connection,
            read_pending: false,
            write_pending: false,
            target_process_id,
            kernel_pid: self.kernel_pid,
            socket_id: self.socket_id,
            read_readiness,
            _capability: self
                .capability
                .take()
                .expect("armed VM fetch socket must retain its capability"),
            raw_buffer,
            decoded_buffer: VecDeque::new(),
            body_mode,
            peer_closed,
            response_bytes: 0,
            max_response_bytes,
            last_progress_at: Instant::now(),
        }
    }
}

impl Drop for OwnedKernelFetchSocket {
    fn drop(&mut self) {
        if self.armed {
            if let Err(error) = self.close() {
                eprintln!(
                    "ERR_AGENTOS_VM_FETCH_SOCKET_CLEANUP: failed to close cancelled VM fetch socket: {error}"
                );
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn open_owned_kernel_fetch_socket(
    vm: &crate::state::VmHandle,
    target_process_id: &str,
    port: u16,
    path: &str,
    options: &JavascriptHttpRequestOptions,
    headers: &HttpHeaderCollection,
    body_bytes: Option<&[u8]>,
    enforce_stream_limit: bool,
) -> Result<OwnedKernelFetchSocket, VmError> {
    let request_bytes =
        serialize_kernel_http_fetch_request(port, path, options, headers, body_bytes)?;
    open_owned_kernel_http_socket(
        vm,
        target_process_id,
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
        request_bytes,
        enforce_stream_limit,
        false,
    )
}

/// Writes as much of `request[written..]` as the peer's receive window takes
/// and returns the number of bytes written.
fn write_owned_kernel_fetch_request(
    kernel: &mut SidecarKernel,
    kernel_pid: u32,
    socket_id: SocketId,
    request: &[u8],
    written: usize,
) -> Result<usize, VmError> {
    let mut total = 0;
    while written + total < request.len() {
        let start = written + total;
        let end = request.len().min(start + VM_FETCH_STREAM_CHUNK_MAX_BYTES);
        match kernel.socket_write(
            EXECUTION_DRIVER_NAME,
            kernel_pid,
            socket_id,
            &request[start..end],
        ) {
            Ok(0) => break,
            Ok(count) => total += count,
            Err(error) if error.code() == "EAGAIN" => break,
            // The guest stopped reading. Like an HTTP client, give up on the
            // rest of the request and let the response, if any, decide.
            Err(error) if error.code() == "EPIPE" => return Ok(request.len() - written),
            Err(error) => return Err(kernel_error(error)),
        }
    }
    Ok(total)
}

fn open_owned_kernel_http_socket(
    vm: &crate::state::VmHandle,
    target_process_id: &str,
    address: SocketAddr,
    request: Vec<u8>,
    enforce_stream_limit: bool,
    vm_owned: bool,
) -> Result<OwnedKernelFetchSocket, VmError> {
    let handle = vm.clone();
    let readiness_notify = Arc::new(tokio::sync::Notify::new());
    let notify = Arc::clone(&readiness_notify);
    vm.try_command("open owned VM fetch socket", move |vm| {
        let fetch_stream_count = vm.vm_fetch_streams.values().filter(|stream| !stream.raw_connection).count();
        if enforce_stream_limit && fetch_stream_count >= VM_FETCH_STREAM_COUNT_LIMIT {
            return Err(VmError::Execution(format!(
                "ERR_AGENTOS_VM_FETCH_STREAM_LIMIT: VM has {} open fetch streams; close or cancel a stream before opening another (limit {})",
                fetch_stream_count,
                VM_FETCH_STREAM_COUNT_LIMIT
            )));
        }
        let pending_capability =
            reserve_capability(&vm.capabilities, CapabilityKind::TcpSocket)?;
        let kernel_pid = vm
            .active_processes
            .get(target_process_id)
            .ok_or_else(|| {
                VmError::InvalidState(format!(
                    "vm.fetch target process disappeared: {target_process_id}"
                ))
            })?
            .kernel_pid;
        let socket_id = vm
            .kernel
            .socket_create(EXECUTION_DRIVER_NAME, kernel_pid, if address.is_ipv4() {
                SocketSpec::tcp()
            } else {
                SocketSpec::new(SocketDomain::Inet6, SocketType::Stream)
            })
            .map_err(kernel_error)?;
        let capability = match pending_capability.commit(CapabilityBackend::Kernel { socket_id }) {
            Ok(capability) => {
                crate::state::VmFetchCapability::new(capability, vm.runtime_context.clone())
            }
            Err(error) => {
                if let Err(cleanup) = close_kernel_socket_idempotent(&mut vm.kernel, kernel_pid, socket_id) {
                    eprintln!("ERR_AGENTOS_VM_FETCH_SOCKET_CLEANUP: capability rollback failed: {cleanup}");
                }
                return Err(VmError::Execution(error.to_string()));
            }
        };
        let setup = (|| {
            vm.kernel
                .socket_bind_inet(
                    EXECUTION_DRIVER_NAME,
                    kernel_pid,
                    socket_id,
                    InetSocketAddress::new(if address.is_ipv4() { "127.0.0.1" } else { "::1" }, 0),
                )
                .map_err(kernel_error)?;
            vm.kernel
                .socket_connect_inet_loopback(
                    EXECUTION_DRIVER_NAME,
                    kernel_pid,
                    socket_id,
                    InetSocketAddress::new(address.ip().to_string(), address.port()),
                )
                .map_err(kernel_error)?;
            write_owned_kernel_fetch_request(&mut vm.kernel, kernel_pid, socket_id, &request, 0)
        })();
        let request_written = match setup {
            Ok(written) => written,
            Err(error) => {
                let close_result =
                    close_kernel_socket_idempotent(&mut vm.kernel, kernel_pid, socket_id);
                if let Err(close_error) = close_result {
                    eprintln!(
                        "ERR_AGENTOS_VM_FETCH_SOCKET_CLEANUP: setup rollback failed: {close_error}"
                    );
                }
                return Err(error);
            }
        };

        let kernel_pid = if vm_owned {
            if let Err(error) = vm.kernel.socket_retain_for_vm(EXECUTION_DRIVER_NAME, kernel_pid, socket_id) {
                if let Err(cleanup) = close_kernel_socket_idempotent(&mut vm.kernel, kernel_pid, socket_id) {
                    eprintln!("ERR_AGENTOS_VM_FETCH_SOCKET_CLEANUP: ownership transfer rollback failed: {cleanup}");
                }
                return Err(kernel_error(error));
            }
            0
        } else { kernel_pid };
        let kernel_readiness = Arc::clone(&vm.kernel_socket_readiness);
        let target = KernelSocketReadinessTarget {
            session: None,
            notify: Some(Arc::clone(&notify)),
            capability_id: capability.id(),
            capability_generation: capability.generation(),
            target_id: format!("vm-fetch:{target_process_id}:{socket_id}"),
            event: KernelSocketReadinessEvent::Data,
            live: Arc::new(std::sync::atomic::AtomicBool::new(true)),
        };
        if let Err(error) = kernel_readiness.register(socket_id, target) {
            let close_result =
                close_kernel_socket_idempotent(&mut vm.kernel, kernel_pid, socket_id);
            if let Err(close_error) = close_result {
                eprintln!(
                    "ERR_AGENTOS_VM_FETCH_SOCKET_CLEANUP: readiness rollback failed: {close_error}"
                );
            }
            return Err(error);
        }
        // Registration is level-triggered. Force an initial zero-time probe so
        // readiness that preceded registration cannot be lost.
        notify.notify_one();
        Ok(OwnedKernelFetchSocket {
            vm: handle,
            kernel_readiness,
            readiness_notify: notify,
            kernel_pid,
            socket_id,
            capability: Some(capability),
            armed: true,
            request,
            request_written,
        })
    })
}

// HTTP guest calls use the same owned kernel sockets and loopback TLS pair as
// TCP. In particular, this transport never opens a host loopback connection.
struct OwnedKernelHttpTransport {
    socket: OwnedKernelFetchSocket,
    tls: Option<tokio_rustls::client::TlsStream<crate::state::LoopbackTlsEndpoint>>,
    resources: Arc<ResourceLedger>,
    buffer_reservation: Reservation,
}

impl OwnedKernelHttpTransport {
    fn retain_buffer_bytes(&mut self, bytes: usize) -> Result<(), VmError> {
        let reservation = self
            .resources
            .reserve(ResourceClass::BufferedBytes, bytes)
            .map_err(VmError::from)?;
        self.buffer_reservation.merge(reservation).map_err(|_| {
            VmError::host(
                "ERR_AGENTOS_HTTP_BUFFER_ACCOUNTING",
                "HTTP buffer reservations belong to different ledgers",
            )
        })
    }

    async fn read(&mut self, bytes: &mut [u8]) -> Result<usize, VmError> {
        if let Some(tls) = self.tls.as_mut() {
            return AsyncReadExt::read(tls, bytes)
                .await
                .map_err(sidecar_net_error);
        }
        let wait = self
            .socket
            .vm
            .try_read("get HTTP socket waiter", |vm| vm.kernel.poll_wait_handle())?;
        loop {
            let observed = wait.snapshot();
            let result = self.socket.vm.try_command("read owned HTTP socket", |vm| {
                vm.kernel
                    .socket_read(
                        EXECUTION_DRIVER_NAME,
                        self.socket.kernel_pid,
                        self.socket.socket_id,
                        bytes.len(),
                    )
                    .map_err(kernel_error)
            });
            match result {
                Ok(Some(data)) if !data.is_empty() => {
                    bytes[..data.len()].copy_from_slice(&data);
                    return Ok(data.len());
                }
                Ok(None) => return Ok(0),
                Ok(Some(_)) => {}
                Err(error) if error_code(&error) == "EAGAIN" => {}
                Err(error) => return Err(error),
            }
            wait.wait_for_change_async(observed).await;
        }
    }

    async fn write_all(&mut self, mut bytes: &[u8]) -> Result<(), VmError> {
        if let Some(tls) = self.tls.as_mut() {
            AsyncWriteExt::write_all(tls, bytes)
                .await
                .map_err(sidecar_net_error)?;
            return AsyncWriteExt::flush(tls).await.map_err(sidecar_net_error);
        }
        let wait = self
            .socket
            .vm
            .try_read("get HTTP socket waiter", |vm| vm.kernel.poll_wait_handle())?;
        while !bytes.is_empty() {
            let observed = wait.snapshot();
            let result = self.socket.vm.try_command("write owned HTTP socket", |vm| {
                vm.kernel
                    .socket_write(
                        EXECUTION_DRIVER_NAME,
                        self.socket.kernel_pid,
                        self.socket.socket_id,
                        &bytes[..bytes.len().min(VM_FETCH_STREAM_CHUNK_MAX_BYTES)],
                    )
                    .map_err(kernel_error)
            });
            match result {
                Ok(written) if written > 0 => bytes = &bytes[written..],
                Ok(_) => {
                    wait.wait_for_change_async(observed).await;
                }
                Err(error) if error_code(&error) == "EAGAIN" => {
                    wait.wait_for_change_async(observed).await;
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
}

async fn read_owned_http_bytes(
    transport: &mut OwnedKernelHttpTransport,
    buffered: &mut Vec<u8>,
) -> Result<bool, VmError> {
    let mut bytes = [0; 16 * 1024];
    let count = transport.read(&mut bytes).await?;
    // Retain actual growth, including decoded/body/base64/JSON headroom,
    // rather than reserving a large configured maximum for a tiny response.
    transport.retain_buffer_bytes(count.saturating_mul(4))?;
    buffered.extend_from_slice(&bytes[..count]);
    Ok(count != 0)
}

fn truncated_owned_http_response() -> VmError {
    VmError::host(
        "ERR_HTTP_REQUEST_FAILED",
        "peer closed before the HTTP response completed",
    )
}

async fn read_owned_http_line(
    transport: &mut OwnedKernelHttpTransport,
    buffered: &mut Vec<u8>,
    max_bytes: usize,
) -> Result<Vec<u8>, VmError> {
    loop {
        if let Some(end) = buffered.windows(2).position(|pair| pair == b"\r\n") {
            if end > max_bytes {
                return Err(http_limit(
                    "runtime.network.maxHttpHeaderBytes",
                    max_bytes,
                    end,
                ));
            }
            let line = buffered.drain(..end).collect();
            buffered.drain(..2);
            return Ok(line);
        }
        if buffered.len() > max_bytes.saturating_add(1) {
            return Err(http_limit(
                "runtime.network.maxHttpHeaderBytes",
                max_bytes,
                buffered.len(),
            ));
        }
        if !read_owned_http_bytes(transport, buffered).await? {
            return Err(truncated_owned_http_response());
        }
    }
}

async fn collect_owned_http_body_bytes(
    transport: &mut OwnedKernelHttpTransport,
    buffered: &mut Vec<u8>,
    body: &mut Vec<u8>,
    mut count: usize,
    limit: usize,
) -> Result<(), VmError> {
    let observed = body.len().saturating_add(count);
    if observed > limit {
        return Err(http_limit(
            "limits.http.maxFetchResponseBytes",
            limit,
            observed,
        ));
    }
    while count != 0 {
        if buffered.is_empty() && !read_owned_http_bytes(transport, buffered).await? {
            return Err(truncated_owned_http_response());
        }
        let take = count.min(buffered.len());
        body.extend(buffered.drain(..take));
        count -= take;
    }
    Ok(())
}

async fn collect_owned_http_response(
    transport: &mut OwnedKernelHttpTransport,
    request: &BoundedHttpRequest,
) -> Result<Value, VmError> {
    let mut buffered = Vec::new();
    let mut header_bytes_seen = 0usize;
    let (status, reason, pairs, mode) = loop {
        if let Some(end) = find_http_header_end(&buffered) {
            header_bytes_seen = header_bytes_seen.saturating_add(end + 4);
            if header_bytes_seen > request.max_header_bytes {
                return Err(http_limit(
                    "runtime.network.maxHttpHeaderBytes",
                    request.max_header_bytes,
                    header_bytes_seen,
                ));
            }
            // Admit per-field String/Vec/map metadata before parsing. Only
            // header bytes receive this headroom, even if a read also carries
            // a large response body.
            transport.retain_buffer_bytes(end.saturating_mul(64))?;
            // Bound content length separately so the public typed limit is
            // retained rather than the older vm.fetch string-only error.
            let (status, reason, pairs, mode) =
                parse_stream_response_head(&buffered[..end], &request.method, usize::MAX)?;
            let encodings: Vec<_> = pairs
                .iter()
                .filter(|(name, _)| name == "transfer-encoding")
                .flat_map(|(_, value)| value.split(',').map(str::trim))
                .collect();
            if !encodings.is_empty()
                && (encodings.len() != 1 || !encodings[0].eq_ignore_ascii_case("chunked"))
            {
                return Err(VmError::host(
                    "ERR_HTTP_REQUEST_FAILED",
                    "unsupported HTTP transfer encoding",
                ));
            }
            if !request.method.eq_ignore_ascii_case("HEAD")
                && !matches!(status, 100..=199 | 204 | 304)
            {
                if let VmFetchBodyMode::ContentLength { remaining } = mode {
                    if remaining > request.max_body_bytes {
                        return Err(http_limit(
                            "limits.http.maxFetchResponseBytes",
                            request.max_body_bytes,
                            remaining,
                        ));
                    }
                }
            }
            buffered.drain(..end + 4);
            if (100..200).contains(&status) && status != 101 {
                continue;
            }
            break (status, reason, pairs, mode);
        }
        if buffered.len() > request.max_header_bytes {
            return Err(http_limit(
                "runtime.network.maxHttpHeaderBytes",
                request.max_header_bytes,
                buffered.len(),
            ));
        }
        if !read_owned_http_bytes(transport, &mut buffered).await? {
            return Err(truncated_owned_http_response());
        }
    };
    let mut body = Vec::new();
    match mode {
        VmFetchBodyMode::Empty => {}
        VmFetchBodyMode::ContentLength { remaining } => {
            collect_owned_http_body_bytes(
                transport,
                &mut buffered,
                &mut body,
                remaining,
                request.max_body_bytes,
            )
            .await?;
        }
        VmFetchBodyMode::UntilClose => loop {
            let count = buffered.len();
            collect_owned_http_body_bytes(
                transport,
                &mut buffered,
                &mut body,
                count,
                request.max_body_bytes,
            )
            .await?;
            if !read_owned_http_bytes(transport, &mut buffered).await? {
                break;
            }
        },
        VmFetchBodyMode::Chunked { .. } => loop {
            let line =
                read_owned_http_line(transport, &mut buffered, request.max_header_bytes).await?;
            let size = line.split(|byte| *byte == b';').next().unwrap_or_default();
            if size.is_empty() || !size.iter().all(u8::is_ascii_hexdigit) {
                return Err(VmError::host(
                    "ERR_HTTP_REQUEST_FAILED",
                    "invalid HTTP chunk size",
                ));
            }
            let size = std::str::from_utf8(size)
                .ok()
                .and_then(|size| usize::from_str_radix(size, 16).ok())
                .ok_or_else(|| {
                    VmError::host("ERR_HTTP_REQUEST_FAILED", "HTTP chunk size overflow")
                })?;
            if size == 0 {
                let mut trailer_bytes = 0usize;
                loop {
                    let line =
                        read_owned_http_line(transport, &mut buffered, request.max_header_bytes)
                            .await?;
                    if line.is_empty() {
                        break;
                    }
                    trailer_bytes = trailer_bytes.saturating_add(line.len() + 2);
                    if trailer_bytes > request.max_header_bytes {
                        return Err(http_limit(
                            "runtime.network.maxHttpHeaderBytes",
                            request.max_header_bytes,
                            trailer_bytes,
                        ));
                    }
                    if !line.contains(&b':') || line[0].is_ascii_whitespace() {
                        return Err(VmError::host(
                            "ERR_HTTP_REQUEST_FAILED",
                            "invalid HTTP trailer",
                        ));
                    }
                }
                break;
            }
            collect_owned_http_body_bytes(
                transport,
                &mut buffered,
                &mut body,
                size,
                request.max_body_bytes,
            )
            .await?;
            if !read_owned_http_line(transport, &mut buffered, 0)
                .await?
                .is_empty()
            {
                return Err(VmError::host(
                    "ERR_HTTP_REQUEST_FAILED",
                    "invalid HTTP chunk terminator",
                ));
            }
        },
    }
    let mut headers = BTreeMap::<String, Vec<String>>::new();
    for (name, value) in pairs {
        headers.entry(name).or_default().push(value);
    }
    let result = json!({
        "status": status, "reason": reason, "url": request.url.as_str(),
        "headers": headers, "bodyBase64": base64::engine::general_purpose::STANDARD.encode(body),
    });
    PayloadLimit::new(
        "limits.reactor.maxBridgeResponseBytes",
        request.max_response_bytes,
    )?
    .admit_json(&result)
    .map_err(VmError::Host)?;
    Ok(result)
}

pub(in crate::execution) async fn dispatch_owned_kernel_http_request(
    vm_id: &str,
    vm: &crate::state::VmHandle,
    process_id: &str,
    address: SocketAddr,
    request: BoundedHttpRequest,
) -> Result<Value, VmError> {
    // Local HTTP uses the VM/process ledger instead of blocking-worker byte
    // admission. Hold request copies and trust material initially, then admit
    // response growth as bytes arrive (including serialization headroom).
    let buffer_budget = request
        .body
        .len()
        .saturating_mul(2)
        .saturating_add(request.default_ca_bundle.len().saturating_mul(4))
        .saturating_add(request.url.as_str().len())
        .saturating_add(
            request
                .headers
                .iter()
                .map(|header| {
                    header
                        .name
                        .as_str()
                        .len()
                        .saturating_add(header.value.as_str().len())
                })
                .sum::<usize>()
                .saturating_mul(4),
        )
        .saturating_add(16 * 1024);
    let (resources, buffer_reservation) =
        vm.try_read("reserve owned HTTP request buffers", |vm| {
            Ok::<_, VmError>((
                Arc::clone(&vm.resources),
                vm.resources
                    .reserve(ResourceClass::BufferedBytes, buffer_budget)
                    .map_err(VmError::from)?,
            ))
        })??;
    let operation = async {
        let socket =
            open_owned_kernel_http_socket(vm, process_id, address, Vec::new(), false, false)?;
        let tls = if request.url.scheme() == "https" {
            let endpoint = vm.try_read("get owned HTTP TLS endpoint", |vm| {
                let peer = vm
                    .kernel
                    .socket_get(socket.socket_id)
                    .and_then(|record| record.peer_socket_id())
                    .ok_or_else(|| {
                        VmError::host(
                            "ERR_AGENTOS_LOOPBACK_PEER_MISSING",
                            "HTTP TLS socket has no peer",
                        )
                    })?;
                loopback_tls_endpoint(vm_id, socket.socket_id, peer, Arc::clone(&vm.resources))
            })??;
            let host = request
                .url
                .host_str()
                .unwrap_or_default()
                .trim_matches(['[', ']']);
            let options = TlsBridgeOptions {
                servername: Some(host.to_owned()),
                alpn_protocols: Some(vec![String::from("http/1.1")]),
                ..TlsBridgeOptions::default()
            };
            let config = build_client_tls_config(&options, &request.default_ca_bundle)?;
            let name = ServerName::try_from(host.to_owned())
                .map_err(|error| VmError::host("ERR_TLS_INVALID_SERVER_NAME", error.to_string()))?;
            Some(
                TlsConnector::from(Arc::new(config))
                    .connect(name, endpoint)
                    .await
                    .map_err(sidecar_net_error)?,
            )
        } else {
            None
        };
        let mut transport = OwnedKernelHttpTransport {
            socket,
            tls,
            resources,
            buffer_reservation,
        };
        let mut normalized = BTreeMap::<String, Vec<String>>::new();
        let mut raw_pairs = Vec::new();
        for header in &request.headers {
            if header.name.as_str().eq_ignore_ascii_case("host") {
                continue;
            }
            normalized
                .entry(header.name.as_str().to_ascii_lowercase())
                .or_default()
                .push(header.value.as_str().to_owned());
            raw_pairs.push((
                header.name.as_str().to_owned(),
                header.value.as_str().to_owned(),
            ));
        }
        let authority = &request.url[url::Position::BeforeHost..url::Position::AfterPort];
        normalized.insert(String::from("host"), vec![authority.to_owned()]);
        let options = JavascriptHttpRequestOptions {
            method: Some(request.method.clone()),
            ..Default::default()
        };
        let bytes = serialize_kernel_http_request(
            address.port(),
            &http_request_target(&request.url),
            &options,
            &HttpHeaderCollection {
                normalized,
                raw_pairs,
            },
            Some(&request.body),
        )?;
        transport.write_all(&bytes).await?;
        let response = collect_owned_http_response(&mut transport, &request).await?;
        transport.socket.close()?;
        Ok(response)
    };
    tokio::time::timeout(http_loopback_request_timeout(), operation)
        .await
        .map_err(|_| {
            VmError::host(
                "ETIMEDOUT",
                format!(
                    "HTTP VM-local request timed out; raise {HTTP_LOOPBACK_REQUEST_TIMEOUT_MS_ENV}"
                ),
            )
        })?
}

fn poll_owned_kernel_fetch_socket(
    socket: &mut OwnedKernelFetchSocket,
    response_buffer: &mut Vec<u8>,
    peer_closed: &mut bool,
    label: &str,
) -> Result<bool, VmError> {
    let (kernel_pid, socket_id) = (socket.kernel_pid, socket.socket_id);
    let (request, request_written) = (&socket.request, &mut socket.request_written);
    socket.vm.try_command("poll owned VM fetch socket", |vm| {
        let sent = if *request_written < request.len() && !*peer_closed {
            write_owned_kernel_fetch_request(
                &mut vm.kernel,
                kernel_pid,
                socket_id,
                request,
                *request_written,
            )?
        } else {
            0
        };
        *request_written += sent;
        let poll = vm
            .kernel
            .poll_targets(
                EXECUTION_DRIVER_NAME,
                kernel_pid,
                vec![PollTargetEntry::socket(
                    socket_id,
                    POLLIN | POLLHUP | POLLERR,
                )],
                0,
            )
            .map_err(kernel_error)?;
        let revents = poll
            .targets
            .first()
            .map(|entry| entry.revents)
            .unwrap_or_else(PollEvents::empty);
        if revents.intersects(POLLERR) {
            return Err(VmError::Execution(String::from(
                "ERR_AGENTOS_VM_FETCH_SOCKET: kernel TCP socket reported POLLERR",
            )));
        }
        let before = response_buffer.len();
        if revents.intersects(POLLIN) {
            loop {
                match vm.kernel.socket_read(
                    EXECUTION_DRIVER_NAME,
                    kernel_pid,
                    socket_id,
                    VM_FETCH_STREAM_CHUNK_MAX_BYTES,
                ) {
                    Ok(Some(bytes)) if !bytes.is_empty() => {
                        response_buffer.extend(bytes);
                        ensure_vm_fetch_raw_response_buffer_within_limit(
                            response_buffer.len(),
                            label,
                        )
                        .map_err(sidecar_core_execution_error)?;
                    }
                    Ok(Some(_)) => break,
                    Ok(None) => {
                        *peer_closed = true;
                        break;
                    }
                    Err(error) if error.code() == "EAGAIN" => break,
                    Err(error) => return Err(kernel_error(error)),
                }
            }
        }
        if revents.intersects(POLLHUP) {
            *peer_closed = true;
        }
        Ok(sent > 0 || response_buffer.len() != before || *peer_closed)
    })
}

fn owned_fetch_process_notify(
    vm: &crate::state::VmHandle,
    process_id: &str,
) -> Result<Arc<tokio::sync::Notify>, VmError> {
    vm.try_read("clone VM fetch process notification", |vm| {
        vm.active_processes
            .get(process_id)
            .map(|process| Arc::clone(&process.process_event_notify))
            .ok_or_else(|| {
                VmError::InvalidState(format!("vm.fetch target process disappeared: {process_id}"))
            })
    })?
}

async fn wait_for_owned_fetch_progress(
    readiness_notify: &Arc<tokio::sync::Notify>,
    process_notify: &Arc<tokio::sync::Notify>,
    deadline: Instant,
) -> Result<(), VmError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(VmError::Execution(String::from(
            "ERR_AGENTOS_VM_FETCH_TIMEOUT: VM fetch progress deadline elapsed",
        )));
    }
    tokio::time::timeout(remaining, async {
        tokio::select! {
            _ = readiness_notify.notified() => {},
            _ = tokio::time::sleep(Duration::from_millis(1)) => {
                // The ordinary dispatcher exclusively owns guest execution
                // events. Wake it so runnable microtask or WASM work advances;
                // this fetch path only owns the kernel response socket.
                process_notify.notify_one();
                tokio::task::yield_now().await;
            },
        }
    })
    .await
    .map_err(|_| {
        VmError::Execution(format!(
            "ERR_AGENTOS_VM_FETCH_TIMEOUT: timed out after {} ms waiting for VM fetch progress",
            http_loopback_request_timeout().as_millis()
        ))
    })?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_owned_kernel_http_fetch(
    vm: &crate::state::VmHandle,
    target_process_id: &str,
    port: u16,
    path: &str,
    options: &JavascriptHttpRequestOptions,
    headers: &HttpHeaderCollection,
    body_bytes: Option<&[u8]>,
    max_fetch_response_bytes: usize,
) -> Result<String, VmError> {
    let mut socket = open_owned_kernel_fetch_socket(
        vm,
        target_process_id,
        port,
        path,
        options,
        headers,
        body_bytes,
        false,
    )?;
    let mut response_buffer = Vec::new();
    let mut peer_closed = false;
    let url = format!("http://127.0.0.1:{port}{path}");
    let deadline = Instant::now() + http_loopback_request_timeout();
    let process_notify = owned_fetch_process_notify(vm, target_process_id)?;
    loop {
        if let Some(response) =
            parse_kernel_http_fetch_response(&response_buffer, peer_closed, &url)
                .map_err(sidecar_core_execution_error)?
        {
            ensure_vm_fetch_response_within_limit(&response, "vm.fetch", max_fetch_response_bytes)
                .map_err(sidecar_core_execution_error)?;
            socket.close()?;
            return Ok(response);
        }
        if Instant::now() >= deadline {
            let preview = String::from_utf8_lossy(&response_buffer);
            return Err(VmError::Execution(format!(
                "ERR_AGENTOS_VM_FETCH_TIMEOUT: vm.fetch timed out waiting for kernel TCP HTTP response ({} buffered bytes: {:?}); raise AGENTOS_HTTP_LOOPBACK_REQUEST_TIMEOUT_MS",
                response_buffer.len(),
                preview.chars().take(200).collect::<String>()
            )));
        }
        let progressed = poll_owned_kernel_fetch_socket(
            &mut socket,
            &mut response_buffer,
            &mut peer_closed,
            "vm.fetch",
        )?;
        if !progressed {
            wait_for_owned_fetch_progress(&socket.readiness_notify, &process_notify, deadline)
                .await?;
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn start_owned_kernel_http_fetch_stream(
    vm: &crate::state::VmHandle,
    target_process_id: &str,
    port: u16,
    path: &str,
    options: &JavascriptHttpRequestOptions,
    headers: &HttpHeaderCollection,
    body_bytes: Option<&[u8]>,
    max_response_bytes: usize,
) -> Result<String, VmError> {
    let mut socket = open_owned_kernel_fetch_socket(
        vm,
        target_process_id,
        port,
        path,
        options,
        headers,
        body_bytes,
        true,
    )?;
    let mut response_buffer = Vec::new();
    let mut peer_closed = false;
    let deadline = Instant::now() + http_loopback_request_timeout();
    let request_method = options.method.as_deref().unwrap_or("GET");
    let process_notify = owned_fetch_process_notify(vm, target_process_id)?;
    let (status, status_text, response_headers, body_mode) = loop {
        if let Some(header_end) = find_http_header_end(&response_buffer) {
            let parsed = parse_stream_response_head(
                &response_buffer[..header_end],
                request_method,
                max_response_bytes,
            )?;
            if (100..200).contains(&parsed.0) && parsed.0 != 101 {
                response_buffer.drain(..header_end + 4);
                continue;
            }
            response_buffer.drain(..header_end + 4);
            break parsed;
        }
        if peer_closed {
            return Err(VmError::Execution(String::from(
                "ERR_AGENTOS_VM_FETCH_TRUNCATED: peer closed before response headers completed",
            )));
        }
        if Instant::now() >= deadline {
            return Err(VmError::Execution(format!(
                "ERR_AGENTOS_VM_FETCH_TIMEOUT: timed out waiting for response headers after {} ms; raise AGENTOS_HTTP_LOOPBACK_REQUEST_TIMEOUT_MS",
                http_loopback_request_timeout().as_millis()
            )));
        }
        let progressed = poll_owned_kernel_fetch_socket(
            &mut socket,
            &mut response_buffer,
            &mut peer_closed,
            "vm.fetchStream",
        )?;
        if !progressed {
            wait_for_owned_fetch_progress(&socket.readiness_notify, &process_notify, deadline)
                .await?;
        }
    };
    // A guest that answers before it has read the whole request still gets the
    // rest of it; the stream only reads from here on.
    while socket.has_pending_request() && !peer_closed {
        if Instant::now() >= deadline {
            return Err(VmError::Execution(format!(
                "ERR_AGENTOS_VM_FETCH_TIMEOUT: timed out writing the request body after {} ms; raise AGENTOS_HTTP_LOOPBACK_REQUEST_TIMEOUT_MS",
                http_loopback_request_timeout().as_millis()
            )));
        }
        let progressed = poll_owned_kernel_fetch_socket(
            &mut socket,
            &mut response_buffer,
            &mut peer_closed,
            "vm.fetchStream",
        )?;
        if !progressed {
            wait_for_owned_fetch_progress(&socket.readiness_notify, &process_notify, deadline)
                .await?;
        }
    }

    let mut state = socket.into_stream_state(
        target_process_id.to_owned(),
        response_buffer,
        body_mode,
        peer_closed,
        max_response_bytes,
        false,
    );
    decode_stream_body(&mut state)?;
    let stream_id = vm.try_command("register owned VM fetch stream", |vm| {
        vm.next_vm_fetch_stream_id = vm.next_vm_fetch_stream_id.wrapping_add(1);
        let stream_id = format!("{}:{}", vm.generation, vm.next_vm_fetch_stream_id);
        vm.vm_fetch_streams.insert(stream_id.clone(), state);
        Ok(stream_id)
    })?;
    serde_json::to_string(&json!({
        "streamId": stream_id,
        "status": status,
        "statusText": status_text,
        "headers": response_headers,
    }))
    .map_err(|error| {
        VmError::Execution(format!(
            "ERR_AGENTOS_VM_FETCH_SERIALIZE: failed to serialize response head: {error}"
        ))
    })
}

struct OwnedFetchStreamLease {
    vm: crate::state::VmHandle,
    stream_id: String,
    kernel_readiness: KernelSocketReadinessRegistry,
    readiness_notify: Arc<tokio::sync::Notify>,
    state: Option<VmFetchStreamState>,
}

impl OwnedFetchStreamLease {
    fn state(&self) -> &VmFetchStreamState {
        self.state
            .as_ref()
            .expect("owned VM fetch stream state must be present")
    }

    fn state_mut(&mut self) -> &mut VmFetchStreamState {
        self.state
            .as_mut()
            .expect("owned VM fetch stream state must be present")
    }

    fn identity(&self) -> (u64, u64) {
        let capability = &self.state()._capability;
        (capability.id(), capability.generation())
    }

    fn unregister_readiness(&self) {
        self.kernel_readiness
            .unregister(self.state().socket_id, self.identity());
    }

    fn reinsert(mut self) -> Result<(), VmError> {
        self.unregister_readiness();
        let state = self
            .state
            .take()
            .expect("owned VM fetch stream state must be present");
        self.vm.try_command("restore owned VM fetch stream", |vm| {
            vm.vm_fetch_streams.insert(self.stream_id.clone(), state);
            Ok(())
        })
    }

    fn close(mut self) -> Result<(), VmError> {
        self.unregister_readiness();
        let state = self
            .state
            .take()
            .expect("owned VM fetch stream state must be present");
        self.vm.try_command("close owned VM fetch stream", |vm| {
            close_kernel_socket_idempotent(&mut vm.kernel, state.kernel_pid, state.socket_id)
        })?;
        drop(state);
        Ok(())
    }
}

impl Drop for OwnedFetchStreamLease {
    fn drop(&mut self) {
        let Some(state) = self.state.take() else {
            return;
        };
        self.kernel_readiness.unregister(
            state.socket_id,
            (state._capability.id(), state._capability.generation()),
        );
        let result = self.vm.try_command("cancel owned VM fetch stream", |vm| {
            close_kernel_socket_idempotent(&mut vm.kernel, state.kernel_pid, state.socket_id)
        });
        if let Err(error) = result {
            eprintln!(
                "ERR_AGENTOS_VM_FETCH_STREAM_CLEANUP: failed to close cancelled stream {}: {error}",
                self.stream_id
            );
        }
        drop(state);
    }
}

fn lease_owned_fetch_stream(
    vm: &crate::state::VmHandle,
    stream_id: &str,
) -> Result<OwnedFetchStreamLease, VmError> {
    let readiness_notify = Arc::new(tokio::sync::Notify::new());
    let notify = Arc::clone(&readiness_notify);
    let handle = vm.clone();
    vm.try_command("lease owned VM fetch stream", |vm| {
        let state = vm.vm_fetch_streams.remove(stream_id).ok_or_else(|| {
            VmError::InvalidState(format!(
                "ERR_AGENTOS_VM_FETCH_STREAM_NOT_FOUND: stream {stream_id:?} is closed or unknown"
            ))
        })?;
        let kernel_readiness = Arc::clone(&vm.kernel_socket_readiness);
        let target = KernelSocketReadinessTarget {
            session: None,
            notify: Some(Arc::clone(&notify)),
            capability_id: state._capability.id(),
            capability_generation: state._capability.generation(),
            target_id: format!("vm-fetch-stream:{stream_id}"),
            event: KernelSocketReadinessEvent::Data,
            live: Arc::new(std::sync::atomic::AtomicBool::new(true)),
        };
        if let Err(error) = kernel_readiness.register(state.socket_id, target) {
            vm.vm_fetch_streams.insert(stream_id.to_owned(), state);
            return Err(error);
        }
        notify.notify_one();
        Ok(OwnedFetchStreamLease {
            vm: handle,
            stream_id: stream_id.to_owned(),
            kernel_readiness,
            readiness_notify: notify,
            state: Some(state),
        })
    })
}

async fn read_owned_kernel_http_fetch_stream(
    vm: &crate::state::VmHandle,
    stream_id: &str,
    requested_max_bytes: usize,
) -> Result<String, VmError> {
    let max_bytes = requested_max_bytes.clamp(1, VM_FETCH_STREAM_CHUNK_MAX_BYTES);
    let mut lease = lease_owned_fetch_stream(vm, stream_id)?;
    let target_process_id = lease.state().target_process_id.clone();
    let process_notify = owned_fetch_process_notify(vm, &target_process_id)?;
    loop {
        decode_stream_body(lease.state_mut())?;
        if !lease.state().decoded_buffer.is_empty()
            || matches!(lease.state().body_mode, VmFetchBodyMode::Empty)
        {
            break;
        }
        let deadline = lease.state().last_progress_at + http_loopback_request_timeout();
        if Instant::now() >= deadline {
            return Err(VmError::Execution(format!(
                "ERR_AGENTOS_VM_FETCH_TIMEOUT: stream produced no data for {} ms; raise AGENTOS_HTTP_LOOPBACK_REQUEST_TIMEOUT_MS",
                http_loopback_request_timeout().as_millis()
            )));
        }
        let (kernel_pid, socket_id) = (lease.state().kernel_pid, lease.state().socket_id);
        let mut raw_buffer = std::mem::take(&mut lease.state_mut().raw_buffer);
        let mut peer_closed = lease.state().peer_closed;
        let progressed = lease.vm.try_command("poll owned VM fetch stream", |vm| {
            let poll = vm
                .kernel
                .poll_targets(
                    EXECUTION_DRIVER_NAME,
                    kernel_pid,
                    vec![PollTargetEntry::socket(
                        socket_id,
                        POLLIN | POLLHUP | POLLERR,
                    )],
                    0,
                )
                .map_err(kernel_error)?;
            let revents = poll
                .targets
                .first()
                .map(|entry| entry.revents)
                .unwrap_or_else(PollEvents::empty);
            if revents.intersects(POLLERR) {
                return Err(VmError::Execution(String::from(
                    "ERR_AGENTOS_VM_FETCH_SOCKET: kernel TCP stream reported POLLERR",
                )));
            }
            let before = raw_buffer.len();
            if revents.intersects(POLLIN) {
                loop {
                    match vm.kernel.socket_read(
                        EXECUTION_DRIVER_NAME,
                        kernel_pid,
                        socket_id,
                        VM_FETCH_STREAM_CHUNK_MAX_BYTES,
                    ) {
                        Ok(Some(bytes)) if !bytes.is_empty() => {
                            raw_buffer.extend(bytes);
                            ensure_vm_fetch_raw_response_buffer_within_limit(
                                raw_buffer.len(),
                                "vm.fetchStream",
                            )
                            .map_err(sidecar_core_execution_error)?;
                        }
                        Ok(Some(_)) => break,
                        Ok(None) => {
                            peer_closed = true;
                            break;
                        }
                        Err(error) if error.code() == "EAGAIN" => break,
                        Err(error) => return Err(kernel_error(error)),
                    }
                }
            }
            if revents.intersects(POLLHUP) {
                peer_closed = true;
            }
            Ok(raw_buffer.len() != before || peer_closed)
        })?;
        lease.state_mut().raw_buffer = raw_buffer;
        lease.state_mut().peer_closed = peer_closed;
        if progressed {
            lease.state_mut().last_progress_at = Instant::now();
        } else {
            wait_for_owned_fetch_progress(&lease.readiness_notify, &process_notify, deadline)
                .await?;
        }
    }

    let state = lease.state_mut();
    let take = max_bytes.min(state.decoded_buffer.len());
    let body: Vec<u8> = state.decoded_buffer.drain(..take).collect();
    let done = state.decoded_buffer.is_empty() && matches!(state.body_mode, VmFetchBodyMode::Empty);
    let response = serde_json::to_string(&json!({
        "body": base64::engine::general_purpose::STANDARD.encode(body),
        "done": done,
    }))
    .map_err(|error| {
        VmError::Execution(format!(
            "ERR_AGENTOS_VM_FETCH_SERIALIZE: failed to serialize stream chunk: {error}"
        ))
    })?;
    if done {
        lease.close()?;
    } else {
        lease.reinsert()?;
    }
    Ok(response)
}

fn cancel_owned_kernel_http_fetch_stream(
    vm: &crate::state::VmHandle,
    stream_id: &str,
) -> Result<String, VmError> {
    let lease = lease_owned_fetch_stream(vm, stream_id)?;
    lease.close()?;
    Ok(String::from("{\"cancelled\":true}"))
}

struct OwnedLoopbackHttpRequest {
    vm: crate::state::VmHandle,
    process_id: String,
    request_key: (u64, u64),
    armed: bool,
}

impl OwnedLoopbackHttpRequest {
    fn complete(&mut self) {
        self.armed = false;
    }
}

impl Drop for OwnedLoopbackHttpRequest {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let result = self
            .vm
            .try_command("cancel owned loopback HTTP request", |vm| {
                if let Some(process) = vm.active_processes.get_mut(&self.process_id) {
                    process.pending_http_requests.remove(&self.request_key);
                }
                Ok(())
            });
        if let Err(error) = result {
            eprintln!(
                "ERR_AGENTOS_VM_FETCH_LOOPBACK_CLEANUP: failed to cancel pending request: {error}"
            );
        }
    }
}

async fn dispatch_owned_loopback_http_request(
    vm: &crate::state::VmHandle,
    process_id: &str,
    server_id: u64,
    request_json: &str,
) -> Result<String, VmError> {
    let (request_key, receiver) = vm.try_command("start owned loopback HTTP request", |vm| {
        let process = vm.active_processes.get_mut(process_id).ok_or_else(|| {
            VmError::InvalidState(format!("vm.fetch target process disappeared: {process_id}"))
        })?;
        let (respond_to, receiver) = tokio::sync::oneshot::channel();
        let request_key = begin_loopback_http_request(process, server_id, request_json, || {
            PendingHttpRequest::Deferred(respond_to)
        })?;
        Ok((request_key, receiver))
    })?;
    let mut guard = OwnedLoopbackHttpRequest {
        vm: vm.clone(),
        process_id: process_id.to_owned(),
        request_key,
        armed: true,
    };
    let response = tokio::time::timeout(http_loopback_request_timeout(), receiver)
        .await
        .map_err(|_| {
            VmError::Execution(String::from(
                "HTTP loopback request timed out waiting for net.http_respond",
            ))
        })?
        .map_err(|_| {
            VmError::InvalidState(String::from(
                "HTTP loopback response waiter closed before net.http_respond",
            ))
        })?
        .map_err(|error| VmError::Execution(format!("{}: {}", error.code, error.message)))?;
    guard.complete();
    response.as_str().map(str::to_owned).ok_or_else(|| {
        VmError::InvalidState(String::from(
            "HTTP loopback response completed with a non-string value",
        ))
    })
}

/// Run `vm.fetch` without holding either the process coordinator or a VM state
/// borrow over readiness and adapter-response waits.
pub(in crate::execution) async fn dispatch_owned_vm_fetch(
    vm_id: &str,
    vm: crate::state::VmHandle,
    payload: VmFetchRequest,
) -> Result<String, VmError> {
    let stream_operation = payload.stream_operation.as_deref();
    if stream_operation.is_some_and(|operation| operation.starts_with("socket-")) {
        return guest_connection::dispatch(&vm, payload).await;
    }
    if matches!(stream_operation, Some("read" | "cancel")) {
        let stream_id = payload.stream_id.as_deref().ok_or_else(|| {
            VmError::InvalidState(String::from(
                "vm.fetch stream read/cancel requires stream_id",
            ))
        })?;
        return if stream_operation == Some("read") {
            read_owned_kernel_http_fetch_stream(
                &vm,
                stream_id,
                payload.max_bytes.unwrap_or(64 * 1024) as usize,
            )
            .await
        } else {
            cancel_owned_kernel_http_fetch_stream(&vm, stream_id)
        };
    }
    if let Some(operation) = stream_operation {
        if operation != "start" {
            return Err(VmError::InvalidState(format!(
                "unknown vm.fetch stream operation {operation:?}; expected start, read, or cancel"
            )));
        }
    }

    let target_path = format!("/{}", payload.path.trim_start_matches('/'));
    let request_url = Url::parse(&format!("http://127.0.0.1:{}{target_path}", payload.port))
        .map_err(|error| {
            VmError::InvalidState(format!("invalid vm.fetch target {target_path:?}: {error}"))
        })?;
    let header_values: BTreeMap<String, Value> = serde_json::from_str(&payload.headers_json)
        .map_err(|error| {
            VmError::InvalidState(format!("vm.fetch headers_json must be valid JSON: {error}"))
        })?;
    if payload.body.is_some() && payload.body_base64.is_some() {
        return Err(VmError::InvalidState(String::from(
            "vm.fetch accepts either body or body_base64, not both",
        )));
    }
    let body_bytes = payload
        .body_base64
        .as_deref()
        .map(|body| {
            base64::engine::general_purpose::STANDARD
                .decode(body)
                .map_err(|error| {
                    VmError::InvalidState(format!(
                        "vm.fetch body_base64 must be valid base64: {error}"
                    ))
                })
        })
        .transpose()?;
    let options = JavascriptHttpRequestOptions {
        method: Some(payload.method),
        headers: header_values,
        body: payload.body,
        reject_unauthorized: None,
    };
    let headers = parse_http_header_collection(&options.headers, "vm.fetch headers")?;
    let (kernel_target, max_fetch_response_bytes) =
        vm.try_read("resolve VM fetch target", |vm| {
            (
                find_kernel_http_listener_process(vm, payload.port),
                vm.limits.http.max_fetch_response_bytes,
            )
        })?;
    if let Some(target_process_id) = kernel_target {
        return if stream_operation == Some("start") {
            start_owned_kernel_http_fetch_stream(
                &vm,
                &target_process_id,
                payload.port,
                &target_path,
                &options,
                &headers,
                body_bytes.as_deref(),
                max_fetch_response_bytes,
            )
            .await
        } else {
            dispatch_owned_kernel_http_fetch(
                &vm,
                &target_process_id,
                payload.port,
                &target_path,
                &options,
                &headers,
                body_bytes.as_deref(),
                max_fetch_response_bytes,
            )
            .await
        };
    }

    let target = vm.try_read("resolve loopback VM fetch target", |vm| {
        vm.active_processes
            .iter()
            .find_map(|(process_id, process)| {
                process
                    .http_servers
                    .iter()
                    .find(|(_, server)| server.guest_local_addr.port() == payload.port)
                    .map(|(server_id, _)| (process_id.clone(), *server_id))
            })
    })?;
    let Some((target_process_id, server_id)) = target else {
        return Err(VmError::Execution(format!(
            "vm.fetch could not find a guest HTTP listener on port {} in VM {vm_id}",
            payload.port
        )));
    };
    if stream_operation == Some("start") {
        return Err(VmError::InvalidState(String::from(
            "vm.fetch streaming requires a kernel-backed HTTP listener",
        )));
    }
    if body_bytes.is_some() {
        return Err(VmError::InvalidState(String::from(
            "binary vm.fetch bodies require a kernel-backed HTTP listener",
        )));
    }
    let request_json = serialize_http_loopback_request(&request_url, &options, &headers)?;
    dispatch_owned_loopback_http_request(&vm, &target_process_id, server_id, &request_json).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request_options(method: &str) -> JavascriptHttpRequestOptions {
        JavascriptHttpRequestOptions {
            method: Some(method.to_owned()),
            headers: BTreeMap::new(),
            body: None,
            reject_unauthorized: None,
        }
    }

    #[test]
    fn vm_fetch_serializes_exactly_one_leading_path_slash() {
        let options = request_options("GET");
        let headers =
            parse_http_header_collection(&BTreeMap::new(), "test headers").expect("headers");
        let request =
            serialize_kernel_http_fetch_request(3000, "///nested?q=1", &options, &headers, None)
                .expect("serialize request");
        assert!(
            request.starts_with(b"GET /nested?q=1 HTTP/1.1\r\n"),
            "request line was {:?}",
            String::from_utf8_lossy(&request)
        );
    }

    #[test]
    fn vm_fetch_serializes_binary_body_without_utf8_or_json_round_trip() {
        let options = request_options("POST");
        let headers =
            parse_http_header_collection(&BTreeMap::new(), "test headers").expect("headers");
        let body = [0, 0xff, b'\r', b'\n', 0x80, b'Z'];
        let request =
            serialize_kernel_http_fetch_request(3000, "/", &options, &headers, Some(&body))
                .expect("serialize request");
        let header_end = find_http_header_end(&request).expect("request header terminator") + 4;
        assert_eq!(&request[header_end..], body);
        assert!(
            request[..header_end]
                .windows(b"Content-Length: 6\r\n".len())
                .any(|window| window == b"Content-Length: 6\r\n"),
            "request headers were {:?}",
            String::from_utf8_lossy(&request[..header_end])
        );
    }
}
