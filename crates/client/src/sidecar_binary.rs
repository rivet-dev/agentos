//! Resolution of the native `agentos-sidecar` binary.
//!
//! Mirrors `packages/core/src/sidecar/binary.ts`. The first hit wins:
//!
//! 1. An explicit path: [`crate::AgentOsConfig::sidecar_binary_path`], then
//!    `AGENTOS_SIDECAR_BIN`.
//! 2. An explicitly installed binary. TypeScript looks for the
//!    `@rivet-dev/agentos-sidecar-<platform>` npm package; a Rust program has no
//!    `node_modules`, so this step is `agentos-sidecar` on `PATH` (for example a
//!    copied release asset or `cargo install agentos-sidecar`). This is the
//!    offline and air-gapped install path for Rust callers.
//! 3. A verified download cached under
//!    `$XDG_CACHE_HOME/agentos/<version>/<target>/agentos-sidecar` (default
//!    `~/.cache`), shared with the TypeScript client.
//! 4. A download of
//!    `https://releases.rivet.dev/agent-os/<version>/sidecar/agentos-sidecar-<target>`
//!    (`AGENTOS_SIDECAR_DOWNLOAD_URL` replaces the base URL). The bytes must
//!    match the SHA-256 digest and size that the publish workflow embeds in this
//!    crate (`sidecar-checksums.json`); the server is never trusted for a
//!    checksum. Concurrent first uses share one download through the same lock
//!    file and protocol as the TypeScript client.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use futures::StreamExt;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::error::ClientError;

pub(crate) const SIDECAR_BIN_ENV: &str = "AGENTOS_SIDECAR_BIN";
const DOWNLOAD_URL_ENV: &str = "AGENTOS_SIDECAR_DOWNLOAD_URL";
const DOWNLOAD_TIMEOUT_ENV: &str = "AGENTOS_SIDECAR_DOWNLOAD_TIMEOUT_MS";
const DEFAULT_DOWNLOAD_URL: &str = "https://releases.rivet.dev/agent-os";
const DEFAULT_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const STALL_TIMEOUT: Duration = Duration::from_secs(60);
const LOCK_STALE: Duration = Duration::from_secs(30);
const LOCK_REFRESH: Duration = Duration::from_secs(5);
const LOCK_POLL: Duration = Duration::from_millis(250);
const MAX_SIDECAR_BYTES: u64 = 1024 * 1024 * 1024;
const BINARY_NAME: &str = "agentos-sidecar";

/// Written by the publish workflow; a source checkout carries an empty placeholder.
const EMBEDDED_CHECKSUMS: &str = include_str!("../sidecar-checksums.json");

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub(crate) struct SidecarAssetChecksum {
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Deserialize)]
struct ChecksumFile {
    version: String,
    #[serde(default)]
    assets: BTreeMap<String, SidecarAssetChecksum>,
}

fn error(code: &str, message: impl Into<String>) -> ClientError {
    ClientError::SidecarBinary {
        code: code.to_string(),
        message: message.into(),
    }
}

fn offline_hint(version: &str) -> String {
    format!(
        "For offline or air-gapped installs, put the agentos-sidecar {version} binary on PATH, \
         set {SIDECAR_BIN_ENV}, or set AgentOsConfig::sidecar_binary_path."
    )
}

/// Rust target triple used in release asset names.
pub(crate) fn current_target() -> Option<&'static str> {
    if cfg!(all(
        target_os = "linux",
        target_arch = "x86_64",
        target_env = "gnu"
    )) {
        Some("x86_64-unknown-linux-gnu")
    } else if cfg!(all(
        target_os = "linux",
        target_arch = "aarch64",
        target_env = "gnu"
    )) {
        Some("aarch64-unknown-linux-gnu")
    } else if cfg!(all(
        target_os = "linux",
        target_arch = "x86_64",
        target_env = "musl"
    )) {
        Some("x86_64-unknown-linux-musl")
    } else if cfg!(all(
        target_os = "linux",
        target_arch = "aarch64",
        target_env = "musl"
    )) {
        Some("aarch64-unknown-linux-musl")
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        Some("x86_64-apple-darwin")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("aarch64-apple-darwin")
    } else {
        None
    }
}

fn embedded_checksum(version: &str, target: &str) -> Option<SidecarAssetChecksum> {
    let file: ChecksumFile = match serde_json::from_str(EMBEDDED_CHECKSUMS) {
        Ok(file) => file,
        Err(parse_error) => {
            tracing::error!(%parse_error, "embedded sidecar-checksums.json is invalid");
            return None;
        }
    };
    if file.version != version {
        return None;
    }
    file.assets.get(target).cloned().filter(valid_checksum)
}

fn valid_checksum(checksum: &SidecarAssetChecksum) -> bool {
    checksum.size > 0
        && checksum.size <= MAX_SIDECAR_BYTES
        && checksum.sha256.len() == 64
        && checksum
            .sha256
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// `$XDG_CACHE_HOME/agentos`, else `~/.cache/agentos`.
fn cache_root() -> Option<PathBuf> {
    let xdg = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    let base =
        xdg.or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache")))?;
    Some(base.join("agentos"))
}

/// Inputs of one resolution, separated from the process environment for tests.
pub(crate) struct Resolver {
    pub explicit: Option<String>,
    pub env_override: Option<String>,
    pub path_env: Option<OsString>,
    pub cache_root: Option<PathBuf>,
    pub version: String,
    pub target: Option<String>,
    pub checksum: Option<SidecarAssetChecksum>,
    pub download_base: String,
    pub download_timeout: Duration,
}

impl Resolver {
    fn from_env(explicit: Option<String>) -> Result<Self, ClientError> {
        let version = env!("CARGO_PKG_VERSION").to_string();
        let target = current_target();
        let download_timeout = match std::env::var(DOWNLOAD_TIMEOUT_ENV) {
            Ok(raw) if !raw.is_empty() => match raw.parse::<u64>() {
                Ok(ms) if ms > 0 => Duration::from_millis(ms),
                _ => {
                    return Err(error(
                        "download_failed",
                        format!(
                            "{DOWNLOAD_TIMEOUT_ENV} must be a positive integer number of milliseconds, got {raw:?}"
                        ),
                    ))
                }
            },
            _ => DEFAULT_DOWNLOAD_TIMEOUT,
        };
        Ok(Self {
            explicit,
            env_override: std::env::var(SIDECAR_BIN_ENV)
                .ok()
                .filter(|value| !value.is_empty()),
            path_env: std::env::var_os("PATH"),
            cache_root: cache_root(),
            checksum: target.and_then(|target| embedded_checksum(&version, target)),
            version,
            target: target.map(str::to_string),
            download_base: std::env::var(DOWNLOAD_URL_ENV)
                .ok()
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| DEFAULT_DOWNLOAD_URL.to_string()),
            download_timeout,
        })
    }

    pub(crate) async fn resolve(&self) -> Result<String, ClientError> {
        if let Some(explicit) = &self.explicit {
            return Ok(explicit.clone());
        }
        if let Some(path) = &self.env_override {
            if !Path::new(path).exists() {
                return Err(error(
                    "override_missing",
                    format!("{SIDECAR_BIN_ENV} is set to {path} but the file does not exist"),
                ));
            }
            return Ok(path.clone());
        }
        if let Some(found) = self.on_path() {
            return Ok(found.to_string_lossy().into_owned());
        }
        let Some(target) = &self.target else {
            return Err(error(
                "unsupported_platform",
                format!(
                    "agentOS has no sidecar binary for this platform. Supported: linux x64/arm64 \
                     (glibc) and macOS x64/arm64. Set {SIDECAR_BIN_ENV} to a locally built \
                     agentos-sidecar binary."
                ),
            ));
        };
        let Some(cache_root) = &self.cache_root else {
            return Err(error(
                "cache_io",
                format!(
                    "neither XDG_CACHE_HOME nor HOME is set, so the agentOS sidecar cannot be cached. {}",
                    offline_hint(&self.version)
                ),
            ));
        };
        let directory = cache_root.join(&self.version).join(target);
        let binary = directory.join(BINARY_NAME);
        if cached(&binary, self.checksum.as_ref()) {
            return Ok(binary.to_string_lossy().into_owned());
        }
        let Some(checksum) = &self.checksum else {
            return Err(error(
                "no_published_asset",
                format!(
                    "no published agentOS sidecar {} exists for {target}, so it cannot be downloaded. {}",
                    self.version,
                    offline_hint(&self.version)
                ),
            ));
        };
        let url = self.download_url(target)?;
        self.download_into_cache(&directory, &binary, &url, checksum)
            .await?;
        Ok(binary.to_string_lossy().into_owned())
    }

    fn on_path(&self) -> Option<PathBuf> {
        let path_env = self.path_env.as_ref()?;
        std::env::split_paths(path_env)
            .map(|directory| directory.join(BINARY_NAME))
            .find(|candidate| is_executable(candidate))
    }

    fn download_url(&self, target: &str) -> Result<String, ClientError> {
        let base = self.download_base.trim_end_matches('/');
        if !(base.starts_with("https://") || base.starts_with("http://")) {
            return Err(error(
                "download_failed",
                format!("{DOWNLOAD_URL_ENV} must be an http(s) URL, got {base}"),
            ));
        }
        Ok(format!(
            "{base}/{}/sidecar/{BINARY_NAME}-{target}",
            self.version
        ))
    }

    async fn download_into_cache(
        &self,
        directory: &Path,
        binary: &Path,
        url: &str,
        checksum: &SidecarAssetChecksum,
    ) -> Result<(), ClientError> {
        tokio::fs::create_dir_all(directory).await.map_err(|io| {
            error(
                "cache_io",
                format!(
                    "failed to create the agentOS sidecar cache {}: {io}. Set XDG_CACHE_HOME to a writable directory. {}",
                    directory.display(),
                    offline_hint(&self.version)
                ),
            )
        })?;
        let lock_path = directory.join(format!("{BINARY_NAME}.lock"));
        let Some(lock) = acquire_lock(&lock_path, binary, checksum, self.download_timeout).await?
        else {
            return Ok(());
        };
        let result = async {
            if cached(binary, Some(checksum)) {
                return Ok(());
            }
            remove_abandoned_partials(directory).await;
            tracing::info!(
                version = %self.version,
                url,
                bytes = checksum.size,
                "downloading the agentOS sidecar"
            );
            download_verified(
                &self.version,
                url,
                directory,
                binary,
                checksum,
                self.download_timeout,
            )
            .await?;
            tracing::info!(path = %binary.display(), "cached the verified agentOS sidecar");
            Ok(())
        }
        .await;
        lock.release().await;
        result
    }
}

/// Resolve the `agentos-sidecar` binary the way [`crate::AgentOs::create`] does, downloading
/// and caching the verified release asset on first use. `explicit` takes the place of
/// [`crate::AgentOsConfig::sidecar_binary_path`]. Parity with TypeScript
/// `resolveSidecarBinary()`; call it ahead of time to warm the cache.
pub async fn resolve_sidecar_binary(explicit: Option<String>) -> Result<String, ClientError> {
    Resolver::from_env(explicit)?.resolve().await
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

/// A cache entry is published only by an atomic rename after verification, so a size check
/// detects truncation without rehashing the binary on every start.
fn cached(path: &Path, expected: Option<&SidecarAssetChecksum>) -> bool {
    match std::fs::metadata(path) {
        Ok(metadata) => {
            metadata.is_file() && expected.is_none_or(|expected| metadata.len() == expected.size)
        }
        Err(_) => false,
    }
}

/// Remove downloads that a crashed process left behind. Only the lock holder calls this, so no
/// other process is writing them.
async fn remove_abandoned_partials(directory: &Path) {
    let mut entries = match tokio::fs::read_dir(directory).await {
        Ok(entries) => entries,
        Err(io) => {
            tracing::error!(path = %directory.display(), %io, "failed to list the sidecar cache");
            return;
        }
    };
    let prefix = format!(".{BINARY_NAME}.");
    loop {
        let entry = match entries.next_entry().await {
            Ok(Some(entry)) => entry,
            Ok(None) => return,
            Err(io) => {
                tracing::error!(path = %directory.display(), %io, "failed to list the sidecar cache");
                return;
            }
        };
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with(&prefix) || !name.ends_with(".partial") {
            continue;
        }
        if let Err(io) = tokio::fs::remove_file(entry.path()).await {
            if io.kind() != std::io::ErrorKind::NotFound {
                tracing::error!(path = %entry.path().display(), %io, "failed to remove an abandoned sidecar download");
            }
        }
    }
}

struct CacheLock {
    path: PathBuf,
    refresh: tokio::task::JoinHandle<()>,
}

impl CacheLock {
    async fn release(self) {
        self.refresh.abort();
        if let Err(io) = tokio::fs::remove_file(&self.path).await {
            if io.kind() != std::io::ErrorKind::NotFound {
                tracing::error!(path = %self.path.display(), %io, "failed to remove the sidecar cache lock");
            }
        }
    }
}

/// Same protocol as the TypeScript client: the holder creates the lock file exclusively and
/// keeps its mtime fresh. A waiter returns `None` once the verified binary appears and removes a
/// lock its holder stopped refreshing.
async fn acquire_lock(
    lock_path: &Path,
    binary: &Path,
    checksum: &SidecarAssetChecksum,
    timeout: Duration,
) -> Result<Option<CacheLock>, ClientError> {
    let deadline = tokio::time::Instant::now() + timeout + LOCK_STALE;
    let lock_error = |action: &str, io: std::io::Error| {
        error(
            "cache_io",
            format!(
                "failed to {action} the agentOS sidecar cache lock {}: {io}",
                lock_path.display()
            ),
        )
    };
    loop {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(lock_path)
        {
            Ok(mut file) => {
                use std::io::Write;
                writeln!(file, "{}", std::process::id()).map_err(|io| lock_error("write", io))?;
                let refresh_path = lock_path.to_path_buf();
                let refresh = tokio::spawn(async move {
                    let mut interval = tokio::time::interval(LOCK_REFRESH);
                    interval.tick().await;
                    loop {
                        interval.tick().await;
                        if let Err(io) = file.set_modified(SystemTime::now()) {
                            tracing::error!(path = %refresh_path.display(), %io, "failed to refresh the sidecar cache lock");
                        }
                    }
                });
                return Ok(Some(CacheLock {
                    path: lock_path.to_path_buf(),
                    refresh,
                }));
            }
            Err(io) if io.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(io) => return Err(lock_error("create", io)),
        }
        if cached(binary, Some(checksum)) {
            return Ok(None);
        }
        match std::fs::metadata(lock_path).and_then(|metadata| metadata.modified()) {
            Ok(modified) => {
                let age = SystemTime::now()
                    .duration_since(modified)
                    .unwrap_or_default();
                if age > LOCK_STALE {
                    match std::fs::remove_file(lock_path) {
                        Ok(()) => continue,
                        Err(io) if io.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(io) => return Err(lock_error("remove a stale", io)),
                    }
                }
            }
            Err(io) if io.kind() == std::io::ErrorKind::NotFound => continue,
            Err(io) => return Err(lock_error("inspect", io)),
        }
        if tokio::time::Instant::now() > deadline {
            return Err(error(
                "lock_timeout",
                format!(
                    "timed out after {} ms waiting for another process to download the agentOS sidecar. \
                     Raise {DOWNLOAD_TIMEOUT_ENV} or remove {} if no agentOS process is running.",
                    (timeout + LOCK_STALE).as_millis(),
                    lock_path.display()
                ),
            ));
        }
        tokio::time::sleep(LOCK_POLL).await;
    }
}

async fn download_verified(
    version: &str,
    url: &str,
    directory: &Path,
    binary: &Path,
    checksum: &SidecarAssetChecksum,
    timeout: Duration,
) -> Result<(), ClientError> {
    let temporary = directory.join(format!(".{BINARY_NAME}.{}.partial", uuid::Uuid::new_v4()));
    let result = match tokio::time::timeout(
        timeout,
        download_to(version, url, &temporary, checksum),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err(error(
            "download_timeout",
            format!(
                "downloading the agentOS sidecar from {url} exceeded {} ms. Raise {DOWNLOAD_TIMEOUT_ENV}. {}",
                timeout.as_millis(),
                offline_hint(version)
            ),
        )),
    };
    let result = match result {
        Ok(()) => tokio::fs::rename(&temporary, binary).await.map_err(|io| {
            error(
                "cache_io",
                format!(
                    "failed to publish the agentOS sidecar into {}: {io}",
                    binary.display()
                ),
            )
        }),
        Err(failure) => Err(failure),
    };
    if result.is_err() {
        if let Err(io) = tokio::fs::remove_file(&temporary).await {
            if io.kind() != std::io::ErrorKind::NotFound {
                tracing::error!(path = %temporary.display(), %io, "failed to remove a partial sidecar download");
            }
        }
    }
    result
}

async fn download_to(
    version: &str,
    url: &str,
    temporary: &Path,
    checksum: &SidecarAssetChecksum,
) -> Result<(), ClientError> {
    let failed = |detail: String| {
        error(
            "download_failed",
            format!(
                "failed to download the agentOS sidecar from {url}: {detail}. {}",
                offline_hint(version)
            ),
        )
    };
    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .map_err(|build| failed(build.to_string()))?;
    let response = tokio::time::timeout(STALL_TIMEOUT, client.get(url).send())
        .await
        .map_err(|_| {
            failed(format!(
                "no response within {} ms",
                STALL_TIMEOUT.as_millis()
            ))
        })?
        .map_err(|request| failed(request.to_string()))?;
    if !response.status().is_success() {
        return Err(failed(format!("HTTP {}", response.status().as_u16())));
    }
    if let Some(length) = response.content_length() {
        if length != checksum.size {
            return Err(error(
                "integrity_mismatch",
                format!(
                    "the agentOS sidecar at {url} is {length} bytes, expected {}",
                    checksum.size
                ),
            ));
        }
    }
    let io_error = |io: std::io::Error| {
        error(
            "cache_io",
            format!(
                "failed to write the agentOS sidecar to {}: {io}",
                temporary.display()
            ),
        )
    };
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o700);
    let mut file = options.open(temporary).await.map_err(io_error)?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut stream = response.bytes_stream();
    loop {
        let next = tokio::time::timeout(STALL_TIMEOUT, stream.next())
            .await
            .map_err(|_| {
                error(
                    "download_timeout",
                    format!(
                        "downloading the agentOS sidecar from {url} received no data for {} ms. {}",
                        STALL_TIMEOUT.as_millis(),
                        offline_hint(version)
                    ),
                )
            })?;
        let Some(chunk) = next else { break };
        let chunk = chunk.map_err(|read| failed(read.to_string()))?;
        received += chunk.len() as u64;
        if received > checksum.size {
            return Err(error(
                "size_limit",
                format!(
                    "the agentOS sidecar at {url} exceeded its published size of {} bytes",
                    checksum.size
                ),
            ));
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await.map_err(io_error)?;
    }
    let digest = format!("{:x}", hasher.finalize());
    if received != checksum.size || digest != checksum.sha256 {
        return Err(error(
            "integrity_mismatch",
            format!(
                "the agentOS sidecar downloaded from {url} failed verification: got {received} bytes \
                 with sha256 {digest}, expected {} bytes with sha256 {}. The download was discarded.",
                checksum.size, checksum.sha256
            ),
        ));
    }
    file.sync_all().await.map_err(io_error)?;
    drop(file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(temporary, std::fs::Permissions::from_mode(0o755))
            .await
            .map_err(io_error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::AsyncReadExt;

    const BODY: &[u8] = b"#!/bin/sh\necho agentos-sidecar test binary\n";

    fn checksum_of(body: &[u8]) -> SidecarAssetChecksum {
        SidecarAssetChecksum {
            sha256: format!("{:x}", Sha256::digest(body)),
            size: body.len() as u64,
        }
    }

    /// Minimal HTTP/1.1 server that answers every request with `body`.
    async fn serve(body: Vec<u8>, status: u16) -> (String, Arc<AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let counter = requests.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                counter.fetch_add(1, Ordering::SeqCst);
                let body = body.clone();
                tokio::spawn(async move {
                    let mut request = [0u8; 4096];
                    let _ = socket.read(&mut request).await;
                    let head = format!(
                        "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(&body).await;
                });
            }
        });
        (format!("http://{address}/agent-os/"), requests)
    }

    fn resolver(root: &Path, base: String, checksum: Option<SidecarAssetChecksum>) -> Resolver {
        Resolver {
            explicit: None,
            env_override: None,
            path_env: Some(OsString::from(root.join("empty-path"))),
            cache_root: Some(root.join("cache")),
            version: "9.8.7-test".to_string(),
            target: Some("x86_64-unknown-linux-gnu".to_string()),
            checksum,
            download_base: base,
            download_timeout: Duration::from_secs(30),
        }
    }

    fn code(result: Result<String, ClientError>) -> String {
        match result {
            Err(ClientError::SidecarBinary { code, .. }) => code,
            other => panic!("expected a sidecar binary error, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn explicit_override_and_path_precede_downloads() {
        let root = tempfile::tempdir().unwrap();
        let mut resolver = resolver(root.path(), "http://127.0.0.1:9".into(), None);
        resolver.explicit = Some("/from/config".into());
        resolver.env_override = Some("/from/env".into());
        assert_eq!(resolver.resolve().await.unwrap(), "/from/config");

        resolver.explicit = None;
        assert_eq!(code(resolver.resolve().await), "override_missing");

        let bin = root.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let installed = bin.join(BINARY_NAME);
        std::fs::write(&installed, BODY).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&installed, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        resolver.env_override = None;
        resolver.path_env = Some(OsString::from(&bin));
        assert_eq!(
            resolver.resolve().await.unwrap(),
            installed.to_string_lossy()
        );
    }

    #[tokio::test]
    async fn reports_offline_options_without_a_published_asset() {
        let root = tempfile::tempdir().unwrap();
        let result = resolver(root.path(), "http://127.0.0.1:9".into(), None)
            .resolve()
            .await;
        let Err(ClientError::SidecarBinary { code, message }) = result else {
            panic!("expected a sidecar binary error");
        };
        assert_eq!(code, "no_published_asset");
        assert!(message.contains(SIDECAR_BIN_ENV), "{message}");
    }

    #[tokio::test]
    async fn downloads_verifies_and_reuses_the_cache() {
        let root = tempfile::tempdir().unwrap();
        let (base, requests) = serve(BODY.to_vec(), 200).await;
        let resolver = resolver(root.path(), base, Some(checksum_of(BODY)));
        let directory = root
            .path()
            .join("cache/9.8.7-test/x86_64-unknown-linux-gnu");
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            directory.join(".agentos-sidecar.crashed.partial"),
            b"partial",
        )
        .unwrap();
        let (first, second) = tokio::join!(resolver.resolve(), resolver.resolve());
        let first = first.unwrap();
        assert_eq!(second.unwrap(), first);
        assert_eq!(std::fs::read(&first).unwrap(), BODY);
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&first).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o755);
        }
        assert_eq!(resolver.resolve().await.unwrap(), first);
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        let entries: Vec<_> = std::fs::read_dir(Path::new(&first).parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(entries, vec![OsString::from(BINARY_NAME)]);
    }

    #[tokio::test]
    async fn discards_a_tampered_download() {
        let root = tempfile::tempdir().unwrap();
        let mut tampered = BODY.to_vec();
        let last = tampered.len() - 2;
        tampered[last] ^= 1;
        let (base, _) = serve(tampered, 200).await;
        let resolver = resolver(root.path(), base, Some(checksum_of(BODY)));
        assert_eq!(code(resolver.resolve().await), "integrity_mismatch");
        let directory = root
            .path()
            .join("cache/9.8.7-test/x86_64-unknown-linux-gnu");
        assert_eq!(std::fs::read_dir(directory).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn reports_http_failures() {
        let root = tempfile::tempdir().unwrap();
        let (base, _) = serve(b"missing".to_vec(), 404).await;
        let resolver = resolver(root.path(), base, Some(checksum_of(BODY)));
        assert_eq!(code(resolver.resolve().await), "download_failed");
    }

    #[test]
    fn embedded_checksums_parse() {
        let file: ChecksumFile = serde_json::from_str(EMBEDDED_CHECKSUMS).unwrap();
        assert!(!file.version.is_empty());
        assert!(file.assets.values().all(valid_checksum));
    }
}
