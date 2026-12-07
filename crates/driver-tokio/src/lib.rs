#![forbid(unsafe_code)]

//! Process-owned trusted runtime services.
//!
//! Production sidecars construct exactly one [`TokioDriver`] at their
//! process entrypoint. Subsystems receive a clone of [`DriverHandle`]; they
//! never construct Tokio runtimes of their own.

use std::cell::Cell;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::task::{Context, Poll};
use std::thread;
use std::time::{Duration, Instant};

use accounting::{LimitError, Reservation, ResourceClass, ResourceLedger, ResourceLimit};
use fairness::{FairBudget, FairWorkBroker, FairnessConfig};
use metrics::{
    DriverMetrics, ExecutorMetricClass, TelemetryFallback, TelemetryFallbackCode,
    TelemetrySeverity, TelemetrySubsystem, WatchdogMetric,
};

pub mod accounting;
pub mod capability;
pub mod executor;
pub mod fairness;
pub mod metrics;
pub mod precise_timer;
pub mod readiness;
pub mod supervision;

pub use executor::{
    VmExecutorAdmission, VmExecutorAdmissionError, VmExecutorAdmissionSnapshot, VmExecutorPermit,
    VM_EXECUTOR_LIMIT_CONFIG_PATH,
};
pub use supervision::{
    TaskClass, TaskClassSnapshot, TaskOwner, TaskSpawnError, TaskSupervisor, TaskTerminalReason,
    TaskTerminalReport,
};

const DEFAULT_MAX_BLOCKING_JOB_BYTES: usize = 64 * 1024 * 1024;
const DEFAULT_BLOCKING_JOB_TIMEOUT_MS: u64 = 30_000;
const DEFAULT_MAX_BLOCKING_JOBS: usize = 1_028;
const DEFAULT_MAX_QUEUED_BLOCKING_JOBS: usize = 1024;
const DEFAULT_MAX_PROCESS_CAPABILITIES: usize = 16_384;
const DEFAULT_MAX_PROCESS_SOCKETS: usize = 8_192;
const DEFAULT_MAX_PROCESS_CONNECTIONS: usize = 8_192;
const DEFAULT_MAX_PROCESS_SOCKET_BUFFERED_BYTES: usize = 1024 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_DATAGRAMS: usize = 65_536;
const DEFAULT_MAX_PROCESS_TIMERS: usize = 65_536;
const DEFAULT_MAX_PROCESS_TASKS: usize = 65_536;
const DEFAULT_MAX_PROCESS_READY_HANDLES: usize = 16_384;
const DEFAULT_MAX_PROCESS_HANDLE_COMMANDS: usize = 65_536;
const DEFAULT_MAX_PROCESS_HANDLE_COMMAND_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_BRIDGE_CALLS: usize = 65_536;
const DEFAULT_MAX_PROCESS_BRIDGE_REQUEST_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_BRIDGE_RESPONSE_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_ASYNC_COMPLETIONS: usize = 65_536;
const DEFAULT_MAX_PROCESS_ASYNC_COMPLETION_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_UDP_DATAGRAMS: usize = 65_536;
const DEFAULT_MAX_PROCESS_UDP_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_TLS_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_WASM_MEMORY_BYTES: usize = 8 * 1024 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_WASM_THREADS: usize = 256;
const DEFAULT_MAX_PROCESS_HTTP2_CONNECTIONS: usize = 4_096;
const DEFAULT_MAX_PROCESS_HTTP2_STREAMS: usize = 65_536;
const DEFAULT_MAX_PROCESS_HTTP2_BYTES: usize = 512 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_HTTP2_HEADER_BYTES: usize = 128 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_HTTP2_DATA_BYTES: usize = 512 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_HTTP2_COMMANDS: usize = 65_536;
const DEFAULT_MAX_PROCESS_HTTP2_COMMAND_BYTES: usize = 256 * 1024 * 1024;
const DEFAULT_MAX_PROCESS_HTTP2_EVENTS: usize = 65_536;
const DEFAULT_MAX_PROCESS_HTTP2_EVENT_BYTES: usize = 512 * 1024 * 1024;
const DEFAULT_TASK_POLL_WATCHDOG_MS: u64 = 100;
const DEFAULT_MAX_TERMINAL_TASK_REPORTS: usize = 4_096;
const DEFAULT_VM_EXECUTOR_TEARDOWN_TIMEOUT_MS: u64 = 5_000;
// Holds in-flight plus queued ordinary requests (128 + 256) with headroom, so a
// burst the request queue can absorb is not rejected at ingress while the
// router prepares admitted work. Bytes stay bounded by maxIngressBytes.
pub const DEFAULT_PROTOCOL_MAX_INGRESS_FRAMES: usize = 512;
pub const DEFAULT_PROTOCOL_MAX_INGRESS_BYTES: usize = 64 * 1024 * 1024;
pub const DEFAULT_PROTOCOL_MAX_SESSIONS_PER_CONNECTION: usize = 4_096;
pub const DEFAULT_PROTOCOL_MAX_CONTROL_FRAMES: usize = 1_024;
pub const DEFAULT_PROTOCOL_MAX_CONTROL_BYTES: usize = 64 * 1024 * 1024;
pub const DEFAULT_PROTOCOL_MAX_EGRESS_FRAMES: usize = 4_096;
pub const DEFAULT_PROTOCOL_MAX_EGRESS_BYTES: usize = 256 * 1024 * 1024;
pub const DEFAULT_PROTOCOL_MAX_IN_FLIGHT_REQUESTS: usize = 128;
pub const DEFAULT_PROTOCOL_MAX_IN_FLIGHT_REQUEST_BYTES: usize = 64 * 1024 * 1024;
pub const DEFAULT_PROTOCOL_MAX_IN_FLIGHT_PRIORITY_REQUESTS: usize = 128;
// Sized so overload surfaces as a typed retryable error within seconds. At the
// measured VM-create plateau (about 40-50 creates/s on a 16-core host), 256
// queued creates take about 5 s to drain, so a deeper queue would only hold
// requests that time out anyway. 5 s is several times the worst p50 of a
// 32-VM burst (under 1 s) while a 128-VM burst fits in the in-flight lane.
pub const DEFAULT_PROTOCOL_REQUEST_QUEUE_LIMIT: usize = 256;
pub const DEFAULT_PROTOCOL_REQUEST_QUEUE_BYTES: usize = 64 * 1024 * 1024;
pub const DEFAULT_PROTOCOL_REQUEST_QUEUE_DEADLINE_MS: u64 = 5_000;
pub const DEFAULT_PROTOCOL_MAX_TERMINAL_FRAMES: usize = 128;
pub const DEFAULT_PROTOCOL_MAX_TERMINAL_BYTES: usize = 8 * 1024 * 1024;
pub const DEFAULT_PROTOCOL_TERMINAL_FALLBACK_BYTES: usize = 16 * 1024;
pub const DEFAULT_PROTOCOL_MAX_PROGRESS_FRAMES: usize = 256;
pub const DEFAULT_PROTOCOL_MAX_PROGRESS_BYTES: usize = 32 * 1024 * 1024;
pub const DEFAULT_PROTOCOL_MAX_REJECTION_FRAMES: usize = 128;
pub const DEFAULT_PROTOCOL_MAX_REJECTION_BYTES: usize = 4 * 1024 * 1024;
pub const DEFAULT_PROTOCOL_SHUTDOWN_GRACE_TIMEOUT_MS: u64 = 5_000;
pub const DEFAULT_PROTOCOL_MAX_PENDING_RESPONSES: usize = 10_000;
pub const DEFAULT_PROTOCOL_MAX_PENDING_RESPONSE_BYTES: usize = 256 * 1024 * 1024;
pub const DEFAULT_PROTOCOL_MAX_PROCESS_EVENTS: usize = 10_000;
pub const DEFAULT_PROTOCOL_MAX_OUTBOUND_REQUESTS: usize = 10_000;
pub const DEFAULT_PROTOCOL_MAX_COMPLETED_RESPONSES: usize = 10_000;
const DEFAULT_FAIRNESS_VM_OPERATIONS: usize = 64;
const DEFAULT_FAIRNESS_VM_BYTES: usize = 1024 * 1024;
const DEFAULT_FAIRNESS_CAPABILITY_OPERATIONS: usize = 16;
const DEFAULT_FAIRNESS_CAPABILITY_BYTES: usize = 256 * 1024;
const DEFAULT_FAIRNESS_MAX_VMS: usize = 4_096;
const DEFAULT_FAIRNESS_MAX_CAPABILITIES_PER_VM: usize = 16_384;

thread_local! {
    static IS_AGENTOS_DRIVER_WORKER: Cell<bool> = const { Cell::new(false) };
}

/// Whether the current OS thread is one of the process runtime's fixed workers.
///
/// Synchronous compatibility adapters use this to reject waits that would
/// consume a trusted runtime worker and could deadlock the work they submitted.
pub fn is_driver_worker_thread() -> bool {
    IS_AGENTOS_DRIVER_WORKER.with(Cell::get)
}

/// Process-owned bounds for the multiplexed sidecar transport.
///
/// Ordinary frames and response/control frames have independent admission so
/// an event or request backlog cannot consume the capacity needed to settle an
/// already-registered bridge call. Byte ceilings cover retained decoded or
/// encoded frames; the one active decoder is separately bounded by the wire
/// codec's `max_frame_bytes` setting.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DriverProtocolConfig {
    pub max_ingress_frames: usize,
    pub max_ingress_bytes: usize,
    /// Live session membership retained for one authenticated connection.
    pub max_sessions_per_connection: usize,
    pub max_control_frames: usize,
    pub max_control_bytes: usize,
    pub max_egress_frames: usize,
    pub max_egress_bytes: usize,
    /// Ordinary requests admitted for independent execution. Requests beyond
    /// it wait in the sidecar's bounded request queue.
    pub max_in_flight_requests: usize,
    pub max_in_flight_request_bytes: usize,
    /// Separate admission lane and queue for priority requests: teardown
    /// (dispose, kill, signal, cancel, delete) and the live-process data plane
    /// (stdin, PTY resize). Ordinary saturation such as a VM-create flood never
    /// delays or rejects them.
    pub max_in_flight_priority_requests: usize,
    /// Requests the sidecar queues per admission lane while they wait for
    /// in-flight capacity. A request that finds the queue full is rejected
    /// with a typed retryable error.
    pub request_queue_limit: usize,
    /// Decoded request bytes the sidecar queues per admission lane.
    pub request_queue_bytes: usize,
    /// How long a queued request may wait for in-flight capacity before the
    /// sidecar rejects it with a typed retryable error.
    pub request_queue_deadline_ms: u64,
    /// Capacity reserved for exactly one terminal response per admitted
    /// ordinary request. `terminal_fallback_bytes` is charged at request
    /// admission. The priority lane reserves its own
    /// `max_in_flight_priority_requests * terminal_fallback_bytes`.
    pub max_terminal_frames: usize,
    pub max_terminal_bytes: usize,
    pub terminal_fallback_bytes: usize,
    /// Physically control-lane output that must be able to unblock active work.
    pub max_progress_frames: usize,
    pub max_progress_bytes: usize,
    /// Typed responses for requests rejected before ordinary admission.
    pub max_rejection_frames: usize,
    pub max_rejection_bytes: usize,
    /// Finite deadline for draining already-admitted work after ordinary
    /// request admission has closed during protocol shutdown.
    pub shutdown_grace_ms: u64,
    pub max_pending_responses: usize,
    pub max_pending_response_bytes: usize,
    pub max_process_events: usize,
    pub max_outbound_requests: usize,
    pub max_completed_responses: usize,
}

impl DriverProtocolConfig {
    /// Requests admitted at once across the ordinary and priority lanes.
    pub fn max_admitted_requests(&self) -> usize {
        self.max_in_flight_requests
            .saturating_add(self.max_in_flight_priority_requests)
    }

    /// Control-lane bytes reserved for priority terminal responses.
    pub fn priority_terminal_bytes(&self) -> Option<usize> {
        self.max_in_flight_priority_requests
            .checked_mul(self.terminal_fallback_bytes)
    }
}

impl Default for DriverProtocolConfig {
    fn default() -> Self {
        Self {
            max_ingress_frames: DEFAULT_PROTOCOL_MAX_INGRESS_FRAMES,
            max_ingress_bytes: DEFAULT_PROTOCOL_MAX_INGRESS_BYTES,
            max_sessions_per_connection: DEFAULT_PROTOCOL_MAX_SESSIONS_PER_CONNECTION,
            max_control_frames: DEFAULT_PROTOCOL_MAX_CONTROL_FRAMES,
            max_control_bytes: DEFAULT_PROTOCOL_MAX_CONTROL_BYTES,
            max_egress_frames: DEFAULT_PROTOCOL_MAX_EGRESS_FRAMES,
            max_egress_bytes: DEFAULT_PROTOCOL_MAX_EGRESS_BYTES,
            max_in_flight_requests: DEFAULT_PROTOCOL_MAX_IN_FLIGHT_REQUESTS,
            max_in_flight_request_bytes: DEFAULT_PROTOCOL_MAX_IN_FLIGHT_REQUEST_BYTES,
            max_in_flight_priority_requests: DEFAULT_PROTOCOL_MAX_IN_FLIGHT_PRIORITY_REQUESTS,
            request_queue_limit: DEFAULT_PROTOCOL_REQUEST_QUEUE_LIMIT,
            request_queue_bytes: DEFAULT_PROTOCOL_REQUEST_QUEUE_BYTES,
            request_queue_deadline_ms: DEFAULT_PROTOCOL_REQUEST_QUEUE_DEADLINE_MS,
            max_terminal_frames: DEFAULT_PROTOCOL_MAX_TERMINAL_FRAMES,
            max_terminal_bytes: DEFAULT_PROTOCOL_MAX_TERMINAL_BYTES,
            terminal_fallback_bytes: DEFAULT_PROTOCOL_TERMINAL_FALLBACK_BYTES,
            max_progress_frames: DEFAULT_PROTOCOL_MAX_PROGRESS_FRAMES,
            max_progress_bytes: DEFAULT_PROTOCOL_MAX_PROGRESS_BYTES,
            max_rejection_frames: DEFAULT_PROTOCOL_MAX_REJECTION_FRAMES,
            max_rejection_bytes: DEFAULT_PROTOCOL_MAX_REJECTION_BYTES,
            shutdown_grace_ms: DEFAULT_PROTOCOL_SHUTDOWN_GRACE_TIMEOUT_MS,
            max_pending_responses: DEFAULT_PROTOCOL_MAX_PENDING_RESPONSES,
            max_pending_response_bytes: DEFAULT_PROTOCOL_MAX_PENDING_RESPONSE_BYTES,
            max_process_events: DEFAULT_PROTOCOL_MAX_PROCESS_EVENTS,
            max_outbound_requests: DEFAULT_PROTOCOL_MAX_OUTBOUND_REQUESTS,
            max_completed_responses: DEFAULT_PROTOCOL_MAX_COMPLETED_RESPONSES,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DriverFairnessConfig {
    pub vm_quantum_operations: usize,
    pub vm_quantum_bytes: usize,
    pub capability_quantum_operations: usize,
    pub capability_quantum_bytes: usize,
    pub max_vm_deficit_operations: usize,
    pub max_vm_deficit_bytes: usize,
    pub max_capability_deficit_operations: usize,
    pub max_capability_deficit_bytes: usize,
    pub max_vms: usize,
    pub max_capabilities_per_vm: usize,
}

impl Default for DriverFairnessConfig {
    fn default() -> Self {
        Self {
            vm_quantum_operations: DEFAULT_FAIRNESS_VM_OPERATIONS,
            vm_quantum_bytes: DEFAULT_FAIRNESS_VM_BYTES,
            capability_quantum_operations: DEFAULT_FAIRNESS_CAPABILITY_OPERATIONS,
            capability_quantum_bytes: DEFAULT_FAIRNESS_CAPABILITY_BYTES,
            max_vm_deficit_operations: DEFAULT_FAIRNESS_VM_OPERATIONS * 4,
            max_vm_deficit_bytes: DEFAULT_FAIRNESS_VM_BYTES * 4,
            max_capability_deficit_operations: DEFAULT_FAIRNESS_CAPABILITY_OPERATIONS * 4,
            max_capability_deficit_bytes: DEFAULT_FAIRNESS_CAPABILITY_BYTES * 4,
            max_vms: DEFAULT_FAIRNESS_MAX_VMS,
            max_capabilities_per_vm: DEFAULT_FAIRNESS_MAX_CAPABILITIES_PER_VM,
        }
    }
}

impl DriverFairnessConfig {
    fn scheduler_config(&self) -> FairnessConfig {
        FairnessConfig {
            vm_quantum: FairBudget::new(self.vm_quantum_operations, self.vm_quantum_bytes),
            capability_quantum: FairBudget::new(
                self.capability_quantum_operations,
                self.capability_quantum_bytes,
            ),
            max_vm_deficit: FairBudget::new(
                self.max_vm_deficit_operations,
                self.max_vm_deficit_bytes,
            ),
            max_capability_deficit: FairBudget::new(
                self.max_capability_deficit_operations,
                self.max_capability_deficit_bytes,
            ),
            max_vms: self.max_vms,
            max_capabilities_per_vm: self.max_capabilities_per_vm,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DriverResourceConfig {
    pub max_capabilities: usize,
    pub max_ready_handles: usize,
    pub max_sockets: usize,
    pub max_connections: usize,
    pub max_socket_buffered_bytes: usize,
    pub max_datagrams: usize,
    pub max_timers: usize,
    pub max_tasks: usize,
    pub max_handle_commands: usize,
    pub max_handle_command_bytes: usize,
    pub max_bridge_calls: usize,
    pub max_bridge_request_bytes: usize,
    pub max_bridge_response_bytes: usize,
    pub max_async_completions: usize,
    pub max_async_completion_bytes: usize,
    pub max_udp_datagrams: usize,
    pub max_udp_bytes: usize,
    pub max_tls_bytes: usize,
    /// Aggregate admitted linear-memory envelopes for active standalone WASM
    /// Stores. This must not share the blocking-work byte ledger.
    pub max_wasm_memory_bytes: usize,
    /// Aggregate admitted native threads across explicitly threaded WASM VMs.
    pub max_wasm_threads: usize,
    pub max_http2_connections: usize,
    pub max_http2_streams: usize,
    pub max_http2_buffered_bytes: usize,
    pub max_http2_header_bytes: usize,
    pub max_http2_data_bytes: usize,
    pub max_http2_commands: usize,
    pub max_http2_command_bytes: usize,
    pub max_http2_events: usize,
    pub max_http2_event_bytes: usize,
}

impl Default for DriverResourceConfig {
    fn default() -> Self {
        Self {
            max_capabilities: DEFAULT_MAX_PROCESS_CAPABILITIES,
            max_ready_handles: DEFAULT_MAX_PROCESS_READY_HANDLES,
            max_sockets: DEFAULT_MAX_PROCESS_SOCKETS,
            max_connections: DEFAULT_MAX_PROCESS_CONNECTIONS,
            max_socket_buffered_bytes: DEFAULT_MAX_PROCESS_SOCKET_BUFFERED_BYTES,
            max_datagrams: DEFAULT_MAX_PROCESS_DATAGRAMS,
            max_timers: DEFAULT_MAX_PROCESS_TIMERS,
            max_tasks: DEFAULT_MAX_PROCESS_TASKS,
            max_handle_commands: DEFAULT_MAX_PROCESS_HANDLE_COMMANDS,
            max_handle_command_bytes: DEFAULT_MAX_PROCESS_HANDLE_COMMAND_BYTES,
            max_bridge_calls: DEFAULT_MAX_PROCESS_BRIDGE_CALLS,
            max_bridge_request_bytes: DEFAULT_MAX_PROCESS_BRIDGE_REQUEST_BYTES,
            max_bridge_response_bytes: DEFAULT_MAX_PROCESS_BRIDGE_RESPONSE_BYTES,
            max_async_completions: DEFAULT_MAX_PROCESS_ASYNC_COMPLETIONS,
            max_async_completion_bytes: DEFAULT_MAX_PROCESS_ASYNC_COMPLETION_BYTES,
            max_udp_datagrams: DEFAULT_MAX_PROCESS_UDP_DATAGRAMS,
            max_udp_bytes: DEFAULT_MAX_PROCESS_UDP_BYTES,
            max_tls_bytes: DEFAULT_MAX_PROCESS_TLS_BYTES,
            max_wasm_memory_bytes: DEFAULT_MAX_PROCESS_WASM_MEMORY_BYTES,
            max_wasm_threads: DEFAULT_MAX_PROCESS_WASM_THREADS,
            max_http2_connections: DEFAULT_MAX_PROCESS_HTTP2_CONNECTIONS,
            max_http2_streams: DEFAULT_MAX_PROCESS_HTTP2_STREAMS,
            max_http2_buffered_bytes: DEFAULT_MAX_PROCESS_HTTP2_BYTES,
            max_http2_header_bytes: DEFAULT_MAX_PROCESS_HTTP2_HEADER_BYTES,
            max_http2_data_bytes: DEFAULT_MAX_PROCESS_HTTP2_DATA_BYTES,
            max_http2_commands: DEFAULT_MAX_PROCESS_HTTP2_COMMANDS,
            max_http2_command_bytes: DEFAULT_MAX_PROCESS_HTTP2_COMMAND_BYTES,
            max_http2_events: DEFAULT_MAX_PROCESS_HTTP2_EVENTS,
            max_http2_event_bytes: DEFAULT_MAX_PROCESS_HTTP2_EVENT_BYTES,
        }
    }
}

impl DriverResourceConfig {
    fn limits(&self) -> Vec<(ResourceClass, ResourceLimit)> {
        vec![
            (
                ResourceClass::Capabilities,
                ResourceLimit::new(self.max_capabilities, "runtime.resources.maxCapabilities"),
            ),
            (
                ResourceClass::ReadyHandles,
                ResourceLimit::new(self.max_ready_handles, "runtime.resources.maxReadyHandles"),
            ),
            (
                ResourceClass::Sockets,
                ResourceLimit::new(self.max_sockets, "runtime.resources.maxSockets"),
            ),
            (
                ResourceClass::Connections,
                ResourceLimit::new(self.max_connections, "runtime.resources.maxConnections"),
            ),
            (
                ResourceClass::BufferedBytes,
                ResourceLimit::new(
                    self.max_socket_buffered_bytes,
                    "runtime.resources.maxSocketBufferedBytes",
                ),
            ),
            (
                ResourceClass::Datagrams,
                ResourceLimit::new(self.max_datagrams, "runtime.resources.maxDatagrams"),
            ),
            (
                ResourceClass::Timers,
                ResourceLimit::new(self.max_timers, "runtime.resources.maxTimers"),
            ),
            (
                ResourceClass::Tasks,
                ResourceLimit::new(self.max_tasks, "runtime.resources.maxTasks"),
            ),
            (
                ResourceClass::HandleCommands,
                ResourceLimit::new(
                    self.max_handle_commands,
                    "runtime.resources.maxHandleCommands",
                ),
            ),
            (
                ResourceClass::HandleCommandBytes,
                ResourceLimit::new(
                    self.max_handle_command_bytes,
                    "runtime.resources.maxHandleCommandBytes",
                ),
            ),
            (
                ResourceClass::BridgeCalls,
                ResourceLimit::new(self.max_bridge_calls, "runtime.resources.maxBridgeCalls"),
            ),
            (
                ResourceClass::BridgeRequestBytes,
                ResourceLimit::new(
                    self.max_bridge_request_bytes,
                    "runtime.resources.maxBridgeRequestBytes",
                ),
            ),
            (
                ResourceClass::BridgeResponseBytes,
                ResourceLimit::new(
                    self.max_bridge_response_bytes,
                    "runtime.resources.maxBridgeResponseBytes",
                ),
            ),
            (
                ResourceClass::AsyncCompletions,
                ResourceLimit::new(
                    self.max_async_completions,
                    "runtime.resources.maxAsyncCompletions",
                ),
            ),
            (
                ResourceClass::AsyncCompletionBytes,
                ResourceLimit::new(
                    self.max_async_completion_bytes,
                    "runtime.resources.maxAsyncCompletionBytes",
                ),
            ),
            (
                ResourceClass::UdpDatagrams,
                ResourceLimit::new(self.max_udp_datagrams, "runtime.resources.maxUdpDatagrams"),
            ),
            (
                ResourceClass::UdpBytes,
                ResourceLimit::new(self.max_udp_bytes, "runtime.resources.maxUdpBytes"),
            ),
            (
                ResourceClass::TlsBytes,
                ResourceLimit::new(self.max_tls_bytes, "runtime.resources.maxTlsBytes"),
            ),
            (
                ResourceClass::WasmMemoryBytes,
                ResourceLimit::new(
                    self.max_wasm_memory_bytes,
                    "runtime.resources.maxWasmMemoryBytes",
                ),
            ),
            (
                ResourceClass::WasmThreads,
                ResourceLimit::new(self.max_wasm_threads, "runtime.resources.maxWasmThreads"),
            ),
            (
                ResourceClass::Http2Connections,
                ResourceLimit::new(
                    self.max_http2_connections,
                    "runtime.resources.maxHttp2Connections",
                ),
            ),
            (
                ResourceClass::Http2Streams,
                ResourceLimit::new(self.max_http2_streams, "runtime.resources.maxHttp2Streams"),
            ),
            (
                ResourceClass::Http2BufferedBytes,
                ResourceLimit::new(
                    self.max_http2_buffered_bytes,
                    "runtime.resources.maxHttp2BufferedBytes",
                ),
            ),
            (
                ResourceClass::Http2HeaderBytes,
                ResourceLimit::new(
                    self.max_http2_header_bytes,
                    "runtime.resources.maxHttp2HeaderBytes",
                ),
            ),
            (
                ResourceClass::Http2DataBytes,
                ResourceLimit::new(
                    self.max_http2_data_bytes,
                    "runtime.resources.maxHttp2DataBytes",
                ),
            ),
            (
                ResourceClass::Http2Commands,
                ResourceLimit::new(
                    self.max_http2_commands,
                    "runtime.resources.maxHttp2Commands",
                ),
            ),
            (
                ResourceClass::Http2CommandBytes,
                ResourceLimit::new(
                    self.max_http2_command_bytes,
                    "runtime.resources.maxHttp2CommandBytes",
                ),
            ),
            (
                ResourceClass::Http2Events,
                ResourceLimit::new(self.max_http2_events, "runtime.resources.maxHttp2Events"),
            ),
            (
                ResourceClass::Http2EventBytes,
                ResourceLimit::new(
                    self.max_http2_event_bytes,
                    "runtime.resources.maxHttp2EventBytes",
                ),
            ),
        ]
    }
}

// Default process-wide bound for active guest executors (one per live guest
// process; waiting parents keep their permits). It must not scale with CPU
// count: an idle VM holds an executor but uses almost no CPU, and 0.4.9 ran 672
// VMs per sidecar on a 16-vCPU node. 4,096 gives that density about 6x
// headroom for nested processes and stays near 40 GiB at ~10 MiB per VM, so
// host memory, not this limit, caps a sidecar first. Admission warns at 80%
// and fails with ERR_AGENTOS_VM_EXECUTOR_LIMIT naming
// `runtime.executor.maxActiveVms`.
pub const DEFAULT_MAX_ACTIVE_VM_EXECUTORS: usize = 4096;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DriverConfig {
    pub worker_threads: usize,
    /// Process-wide bound for active guest executors.
    pub max_active_vm_executors: usize,
    pub vm_executor_teardown_timeout_ms: u64,
    pub blocking_worker_threads: usize,
    pub max_blocking_jobs: usize,
    pub max_queued_blocking_jobs: usize,
    pub max_blocking_job_bytes: usize,
    pub blocking_job_timeout_ms: u64,
    pub task_poll_watchdog_ms: u64,
    pub max_terminal_task_reports: usize,
    pub resources: DriverResourceConfig,
    pub fairness: DriverFairnessConfig,
    pub protocol: DriverProtocolConfig,
}

impl Default for DriverConfig {
    fn default() -> Self {
        let available = thread::available_parallelism()
            .map(usize::from)
            .unwrap_or(1);
        Self {
            worker_threads: available.clamp(1, 4),
            max_active_vm_executors: DEFAULT_MAX_ACTIVE_VM_EXECUTORS,
            vm_executor_teardown_timeout_ms: DEFAULT_VM_EXECUTOR_TEARDOWN_TIMEOUT_MS,
            blocking_worker_threads: available.clamp(1, 4),
            max_blocking_jobs: DEFAULT_MAX_BLOCKING_JOBS,
            max_queued_blocking_jobs: DEFAULT_MAX_QUEUED_BLOCKING_JOBS,
            max_blocking_job_bytes: DEFAULT_MAX_BLOCKING_JOB_BYTES,
            blocking_job_timeout_ms: DEFAULT_BLOCKING_JOB_TIMEOUT_MS,
            task_poll_watchdog_ms: DEFAULT_TASK_POLL_WATCHDOG_MS,
            max_terminal_task_reports: DEFAULT_MAX_TERMINAL_TASK_REPORTS,
            resources: DriverResourceConfig::default(),
            fairness: DriverFairnessConfig::default(),
            protocol: DriverProtocolConfig::default(),
        }
    }
}

impl DriverConfig {
    pub fn validate(&self) -> Result<(), DriverBuildError> {
        for (field, value) in [
            ("runtime.workerThreads", self.worker_threads),
            (
                "runtime.blocking.workerThreads",
                self.blocking_worker_threads,
            ),
            ("runtime.blocking.maxJobs", self.max_blocking_jobs),
            (
                "runtime.blocking.maxQueuedJobs",
                self.max_queued_blocking_jobs,
            ),
            (
                "runtime.blocking.maxQueuedBytes",
                self.max_blocking_job_bytes,
            ),
            (
                "runtime.tasks.maxTerminalReports",
                self.max_terminal_task_reports,
            ),
            (
                "runtime.protocol.maxIngressFrames",
                self.protocol.max_ingress_frames,
            ),
            (
                "runtime.protocol.maxIngressBytes",
                self.protocol.max_ingress_bytes,
            ),
            (
                "runtime.protocol.maxControlFrames",
                self.protocol.max_control_frames,
            ),
            (
                "runtime.protocol.maxControlBytes",
                self.protocol.max_control_bytes,
            ),
            (
                "runtime.protocol.maxEgressFrames",
                self.protocol.max_egress_frames,
            ),
            (
                "runtime.protocol.maxEgressBytes",
                self.protocol.max_egress_bytes,
            ),
            (
                "runtime.protocol.maxInFlightRequests",
                self.protocol.max_in_flight_requests,
            ),
            (
                "runtime.protocol.maxInFlightRequestBytes",
                self.protocol.max_in_flight_request_bytes,
            ),
            (
                "runtime.protocol.maxInFlightPriorityRequests",
                self.protocol.max_in_flight_priority_requests,
            ),
            (
                "runtime.protocol.requestQueueLimit",
                self.protocol.request_queue_limit,
            ),
            (
                "runtime.protocol.requestQueueBytes",
                self.protocol.request_queue_bytes,
            ),
            (
                "runtime.protocol.maxTerminalFrames",
                self.protocol.max_terminal_frames,
            ),
            (
                "runtime.protocol.maxTerminalBytes",
                self.protocol.max_terminal_bytes,
            ),
            (
                "runtime.protocol.terminalFallbackBytes",
                self.protocol.terminal_fallback_bytes,
            ),
            (
                "runtime.protocol.maxProgressFrames",
                self.protocol.max_progress_frames,
            ),
            (
                "runtime.protocol.maxProgressBytes",
                self.protocol.max_progress_bytes,
            ),
            (
                "runtime.protocol.maxRejectionFrames",
                self.protocol.max_rejection_frames,
            ),
            (
                "runtime.protocol.maxRejectionBytes",
                self.protocol.max_rejection_bytes,
            ),
            (
                "runtime.protocol.maxPendingResponses",
                self.protocol.max_pending_responses,
            ),
            (
                "runtime.protocol.maxSessionsPerConnection",
                self.protocol.max_sessions_per_connection,
            ),
            (
                "runtime.protocol.maxPendingResponseBytes",
                self.protocol.max_pending_response_bytes,
            ),
            (
                "runtime.protocol.maxProcessEvents",
                self.protocol.max_process_events,
            ),
            (
                "runtime.protocol.maxOutboundRequests",
                self.protocol.max_outbound_requests,
            ),
            (
                "runtime.protocol.maxCompletedResponses",
                self.protocol.max_completed_responses,
            ),
            (
                "runtime.resources.maxCapabilities",
                self.resources.max_capabilities,
            ),
            (
                "runtime.resources.maxReadyHandles",
                self.resources.max_ready_handles,
            ),
            ("runtime.resources.maxSockets", self.resources.max_sockets),
            (
                "runtime.resources.maxConnections",
                self.resources.max_connections,
            ),
            (
                "runtime.resources.maxSocketBufferedBytes",
                self.resources.max_socket_buffered_bytes,
            ),
            (
                "runtime.resources.maxDatagrams",
                self.resources.max_datagrams,
            ),
            ("runtime.resources.maxTimers", self.resources.max_timers),
            ("runtime.resources.maxTasks", self.resources.max_tasks),
            (
                "runtime.resources.maxHandleCommands",
                self.resources.max_handle_commands,
            ),
            (
                "runtime.resources.maxHandleCommandBytes",
                self.resources.max_handle_command_bytes,
            ),
            (
                "runtime.resources.maxBridgeCalls",
                self.resources.max_bridge_calls,
            ),
            (
                "runtime.resources.maxBridgeRequestBytes",
                self.resources.max_bridge_request_bytes,
            ),
            (
                "runtime.resources.maxBridgeResponseBytes",
                self.resources.max_bridge_response_bytes,
            ),
            (
                "runtime.resources.maxAsyncCompletions",
                self.resources.max_async_completions,
            ),
            (
                "runtime.resources.maxAsyncCompletionBytes",
                self.resources.max_async_completion_bytes,
            ),
            (
                "runtime.resources.maxUdpDatagrams",
                self.resources.max_udp_datagrams,
            ),
            (
                "runtime.resources.maxUdpBytes",
                self.resources.max_udp_bytes,
            ),
            (
                "runtime.resources.maxTlsBytes",
                self.resources.max_tls_bytes,
            ),
            (
                "runtime.resources.maxWasmMemoryBytes",
                self.resources.max_wasm_memory_bytes,
            ),
            (
                "runtime.resources.maxHttp2Connections",
                self.resources.max_http2_connections,
            ),
            (
                "runtime.resources.maxHttp2Streams",
                self.resources.max_http2_streams,
            ),
            (
                "runtime.resources.maxHttp2BufferedBytes",
                self.resources.max_http2_buffered_bytes,
            ),
            (
                "runtime.resources.maxHttp2HeaderBytes",
                self.resources.max_http2_header_bytes,
            ),
            (
                "runtime.resources.maxHttp2DataBytes",
                self.resources.max_http2_data_bytes,
            ),
            (
                "runtime.resources.maxHttp2Commands",
                self.resources.max_http2_commands,
            ),
            (
                "runtime.resources.maxHttp2CommandBytes",
                self.resources.max_http2_command_bytes,
            ),
            (
                "runtime.resources.maxHttp2Events",
                self.resources.max_http2_events,
            ),
            (
                "runtime.resources.maxHttp2EventBytes",
                self.resources.max_http2_event_bytes,
            ),
        ] {
            if value == 0 {
                return Err(DriverBuildError(format!(
                    "ERR_AGENTOS_RUNTIME_CONFIG: {field} must be greater than zero"
                )));
            }
        }
        if self.max_active_vm_executors == 0 {
            return Err(DriverBuildError(String::from(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.executor.maxActiveVms must be greater than zero when configured",
            )));
        }
        if self.task_poll_watchdog_ms == 0 {
            return Err(DriverBuildError(String::from(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.watchdog.taskPollMs must be greater than zero",
            )));
        }
        if self.vm_executor_teardown_timeout_ms == 0 {
            return Err(DriverBuildError(String::from(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.executor.teardownTimeoutMs must be greater than zero",
            )));
        }
        if self.blocking_job_timeout_ms == 0 {
            return Err(DriverBuildError(String::from(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.blocking.jobTimeoutMs must be greater than zero",
            )));
        }
        if self.protocol.shutdown_grace_ms == 0 {
            return Err(DriverBuildError(String::from(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.protocol.shutdownGraceMs must be greater than zero",
            )));
        }
        if self.protocol.request_queue_deadline_ms == 0 {
            return Err(DriverBuildError(String::from(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.protocol.requestQueueDeadlineMs must be greater than zero",
            )));
        }
        let queued_ordinary = self
            .protocol
            .max_in_flight_requests
            .saturating_add(self.protocol.request_queue_limit);
        if self.protocol.max_ingress_frames < queued_ordinary {
            return Err(DriverBuildError(format!(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.protocol.maxIngressFrames ({}) must be >= runtime.protocol.maxInFlightRequests + runtime.protocol.requestQueueLimit ({queued_ordinary}) so a burst the request queue can hold is not rejected at ingress; raise runtime.protocol.maxIngressFrames",
                self.protocol.max_ingress_frames
            )));
        }
        if self.protocol.max_terminal_frames < self.protocol.max_in_flight_requests {
            return Err(DriverBuildError(format!(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.protocol.maxTerminalFrames ({}) must be >= runtime.protocol.maxInFlightRequests ({}); raise runtime.protocol.maxTerminalFrames",
                self.protocol.max_terminal_frames, self.protocol.max_in_flight_requests
            )));
        }
        let required_terminal_bytes = self
            .protocol
            .max_in_flight_requests
            .checked_mul(self.protocol.terminal_fallback_bytes)
            .ok_or_else(|| {
                DriverBuildError(String::from(
                    "ERR_AGENTOS_RUNTIME_CONFIG: runtime.protocol.maxInFlightRequests * runtime.protocol.terminalFallbackBytes overflows usize; lower either value",
                ))
            })?;
        if self.protocol.max_terminal_bytes < required_terminal_bytes {
            return Err(DriverBuildError(format!(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.protocol.maxTerminalBytes ({}) must be >= runtime.protocol.maxInFlightRequests * runtime.protocol.terminalFallbackBytes ({}); raise runtime.protocol.maxTerminalBytes",
                self.protocol.max_terminal_bytes, required_terminal_bytes
            )));
        }
        let logical_control_frames = self
            .protocol
            .max_terminal_frames
            .checked_add(self.protocol.max_in_flight_priority_requests)
            .and_then(|value| value.checked_add(self.protocol.max_progress_frames))
            .and_then(|value| value.checked_add(self.protocol.max_rejection_frames))
            .ok_or_else(|| {
                DriverBuildError(String::from(
                    "ERR_AGENTOS_RUNTIME_CONFIG: protocol logical control frame capacities overflow usize; lower runtime.protocol.maxTerminalFrames, maxProgressFrames, or maxRejectionFrames",
                ))
            })?;
        if logical_control_frames > self.protocol.max_control_frames {
            return Err(DriverBuildError(format!(
                "ERR_AGENTOS_RUNTIME_CONFIG: protocol logical control frames ({logical_control_frames}) exceed runtime.protocol.maxControlFrames ({}); raise runtime.protocol.maxControlFrames or lower the logical lane limits",
                self.protocol.max_control_frames
            )));
        }
        let priority_terminal_bytes = self.protocol.priority_terminal_bytes().ok_or_else(|| {
            DriverBuildError(String::from(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.protocol.maxInFlightPriorityRequests * runtime.protocol.terminalFallbackBytes overflows usize",
            ))
        })?;
        let logical_control_bytes = self
            .protocol
            .max_terminal_bytes
            .checked_add(priority_terminal_bytes)
            .and_then(|value| value.checked_add(self.protocol.max_progress_bytes))
            .and_then(|value| value.checked_add(self.protocol.max_rejection_bytes))
            .ok_or_else(|| {
                DriverBuildError(String::from(
                    "ERR_AGENTOS_RUNTIME_CONFIG: protocol logical control byte capacities overflow usize; lower runtime.protocol.maxTerminalBytes, maxProgressBytes, or maxRejectionBytes",
                ))
            })?;
        if logical_control_bytes > self.protocol.max_control_bytes {
            return Err(DriverBuildError(format!(
                "ERR_AGENTOS_RUNTIME_CONFIG: protocol logical control bytes ({logical_control_bytes}) exceed runtime.protocol.maxControlBytes ({}); raise runtime.protocol.maxControlBytes or lower the logical lane limits",
                self.protocol.max_control_bytes
            )));
        }
        for (field, value) in [
            (
                "runtime.fairness.vmQuantumOperations",
                self.fairness.vm_quantum_operations,
            ),
            (
                "runtime.fairness.vmQuantumBytes",
                self.fairness.vm_quantum_bytes,
            ),
            (
                "runtime.fairness.capabilityQuantumOperations",
                self.fairness.capability_quantum_operations,
            ),
            (
                "runtime.fairness.capabilityQuantumBytes",
                self.fairness.capability_quantum_bytes,
            ),
            (
                "runtime.fairness.maxVmDeficitOperations",
                self.fairness.max_vm_deficit_operations,
            ),
            (
                "runtime.fairness.maxVmDeficitBytes",
                self.fairness.max_vm_deficit_bytes,
            ),
            (
                "runtime.fairness.maxCapabilityDeficitOperations",
                self.fairness.max_capability_deficit_operations,
            ),
            (
                "runtime.fairness.maxCapabilityDeficitBytes",
                self.fairness.max_capability_deficit_bytes,
            ),
            ("runtime.fairness.maxVms", self.fairness.max_vms),
            (
                "runtime.fairness.maxCapabilitiesPerVm",
                self.fairness.max_capabilities_per_vm,
            ),
        ] {
            if value == 0 {
                return Err(DriverBuildError(format!(
                    "ERR_AGENTOS_RUNTIME_CONFIG: {field} must be greater than zero"
                )));
            }
        }
        if self.fairness.max_vm_deficit_operations < self.fairness.vm_quantum_operations
            || self.fairness.max_vm_deficit_bytes < self.fairness.vm_quantum_bytes
            || self.fairness.max_capability_deficit_operations
                < self.fairness.capability_quantum_operations
            || self.fairness.max_capability_deficit_bytes < self.fairness.capability_quantum_bytes
        {
            return Err(DriverBuildError(String::from(
                "ERR_AGENTOS_RUNTIME_CONFIG: fairness deficits must be at least their quantum",
            )));
        }
        if self.max_blocking_jobs < self.blocking_worker_threads {
            return Err(DriverBuildError(format!(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.blocking.maxJobs ({}) must be >= runtime.blocking.workerThreads ({})",
                self.max_blocking_jobs, self.blocking_worker_threads
            )));
        }
        if self.max_queued_blocking_jobs > self.max_blocking_jobs {
            return Err(DriverBuildError(format!(
                "ERR_AGENTOS_RUNTIME_CONFIG: runtime.blocking.maxQueuedJobs ({}) must be <= runtime.blocking.maxJobs ({})",
                self.max_queued_blocking_jobs, self.max_blocking_jobs
            )));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DriverBuildError(String);

impl fmt::Display for DriverBuildError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for DriverBuildError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlockingJobError {
    ResourceLimit(LimitError),
    Capacity { limit: usize },
    ShuttingDown,
    WorkerDropped,
    TimedOut { timeout: Duration },
}

impl fmt::Display for BlockingJobError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ResourceLimit(error) => error.fmt(formatter),
            Self::Capacity { limit } => write!(
                formatter,
                "ERR_AGENTOS_BLOCKING_JOB_LIMIT: blocking executor queue exceeded {limit} jobs; raise runtime.blocking.maxQueuedJobs"
            ),
            Self::ShuttingDown => formatter.write_str(
                "ERR_AGENTOS_BLOCKING_EXECUTOR_SHUTDOWN: blocking executor is shutting down",
            ),
            Self::WorkerDropped => formatter.write_str(
                "ERR_AGENTOS_BLOCKING_WORKER_DROPPED: blocking worker ended without a result",
            ),
            Self::TimedOut { timeout } => write!(
                formatter,
                "ERR_AGENTOS_BLOCKING_JOB_TIMEOUT: blocking job exceeded its {}ms deadline",
                timeout.as_millis()
            ),
        }
    }
}

impl std::error::Error for BlockingJobError {}

type BlockingOperation = Box<dyn FnOnce(Reservation, Reservation) + Send + 'static>;

struct BlockingJob {
    operation: BlockingOperation,
    _slot: Reservation,
    _bytes: Reservation,
}

struct BlockingExecutorState {
    queue_capacity_changed: tokio::sync::Notify,
    metrics: DriverMetrics,
    queued: AtomicUsize,
    active: AtomicUsize,
}

struct BlockingExecutorInner {
    sender: Mutex<Option<mpsc::SyncSender<BlockingJob>>>,
    workers: Mutex<Vec<thread::JoinHandle<()>>>,
    max_queued_jobs: usize,
    max_bytes: usize,
    state: Arc<BlockingExecutorState>,
}

impl Drop for BlockingExecutorInner {
    fn drop(&mut self) {
        self.sender.get_mut().ok().and_then(Option::take);
        let workers = self
            .workers
            .get_mut()
            .map(std::mem::take)
            .unwrap_or_default();
        for worker in workers {
            if worker.join().is_err() {
                eprintln!("ERR_AGENTOS_BLOCKING_WORKER_PANIC: blocking executor worker panicked");
            }
        }
    }
}

#[derive(Clone)]
pub struct BlockingExecutor {
    inner: Arc<BlockingExecutorInner>,
    resources: Arc<ResourceLedger>,
    admission_open: Arc<AtomicBool>,
    admission_gate: Arc<Mutex<()>>,
}

impl fmt::Debug for BlockingExecutor {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("BlockingExecutor")
            .field("worker_count", &self.worker_count())
            .field("max_queued_jobs", &self.inner.max_queued_jobs)
            .field("max_bytes", &self.inner.max_bytes)
            .field("reserved_bytes", &self.reserved_bytes())
            .finish()
    }
}

impl BlockingExecutor {
    fn new(
        config: &DriverConfig,
        resources: Arc<ResourceLedger>,
        metrics: DriverMetrics,
        admission_open: Arc<AtomicBool>,
        admission_gate: Arc<Mutex<()>>,
    ) -> Result<Self, DriverBuildError> {
        let (sender, receiver) = mpsc::sync_channel::<BlockingJob>(config.max_queued_blocking_jobs);
        let receiver = Arc::new(Mutex::new(receiver));
        let executor_state = Arc::new(BlockingExecutorState {
            queue_capacity_changed: tokio::sync::Notify::new(),
            metrics,
            queued: AtomicUsize::new(0),
            active: AtomicUsize::new(0),
        });
        let mut workers = Vec::with_capacity(config.blocking_worker_threads);
        for index in 0..config.blocking_worker_threads {
            let receiver = Arc::clone(&receiver);
            let executor_state = Arc::clone(&executor_state);
            // AGENTOS_THREAD_SITE: blocking-executor-worker
            let worker = thread::Builder::new()
                .name(format!("agentos-blocking-{index}"))
                .spawn(move || loop {
                    let job = match receiver.lock() {
                        Ok(receiver) => receiver.recv(),
                        Err(_) => {
                            eprintln!(
                                "ERR_AGENTOS_BLOCKING_QUEUE_POISONED: blocking job receiver lock poisoned"
                            );
                            break;
                        }
                    };
                    match job {
                        Ok(job) => {
                            decrement_saturating(&executor_state.queued);
                            executor_state.queue_capacity_changed.notify_waiters();
                            executor_state.active.fetch_add(1, Ordering::Relaxed);
                            executor_state.metrics.observe_executor(
                                ExecutorMetricClass::Blocking,
                                executor_state.active.load(Ordering::Relaxed),
                                executor_state.queued.load(Ordering::Relaxed),
                            );
                            let BlockingJob {
                                operation,
                                _slot,
                                _bytes,
                            } = job;
                            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                operation(_slot, _bytes)
                            }))
                            .is_err()
                            {
                                eprintln!(
                                    "ERR_AGENTOS_BLOCKING_JOB_PANIC: blocking job panicked"
                                );
                            }
                            decrement_saturating(&executor_state.active);
                            executor_state.metrics.observe_executor(
                                ExecutorMetricClass::Blocking,
                                executor_state.active.load(Ordering::Relaxed),
                                executor_state.queued.load(Ordering::Relaxed),
                            );
                        }
                        Err(_) => break,
                    }
                })
                .map_err(|error| {
                    DriverBuildError(format!(
                        "ERR_AGENTOS_BLOCKING_WORKER_START: failed to start blocking worker {index}: {error}"
                    ))
                })?;
            workers.push(worker);
        }

        Ok(Self {
            inner: Arc::new(BlockingExecutorInner {
                sender: Mutex::new(Some(sender)),
                workers: Mutex::new(workers),
                max_queued_jobs: config.max_queued_blocking_jobs,
                max_bytes: config.max_blocking_job_bytes,
                state: executor_state,
            }),
            resources,
            admission_open,
            admission_gate,
        })
    }

    pub fn worker_count(&self) -> usize {
        self.inner
            .workers
            .lock()
            .map(|workers| workers.len())
            .unwrap_or(0)
    }

    pub fn reserved_bytes(&self) -> usize {
        self.resources.usage(ResourceClass::ExecutorBytes).used
    }

    /// Share the fixed workers and queue while charging admission to a child
    /// ledger (which atomically charges its process parent too).
    pub fn scoped(
        &self,
        resources: Arc<ResourceLedger>,
        admission_open: Arc<AtomicBool>,
        admission_gate: Arc<Mutex<()>>,
    ) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
            resources,
            admission_open,
            admission_gate,
        }
    }

    pub fn submit<F>(&self, reserved_bytes: usize, operation: F) -> Result<(), BlockingJobError>
    where
        F: FnOnce() + Send + 'static,
    {
        let (admission, _slot, _bytes) = self.reserve(reserved_bytes)?;
        let job = BlockingJob {
            operation: Box::new(move |_slot, _bytes| operation()),
            _slot,
            _bytes,
        };
        let result = self.try_enqueue(job);
        drop(admission);
        result
    }

    pub async fn run<T, F>(
        &self,
        reserved_bytes: usize,
        operation: F,
    ) -> Result<T, BlockingJobError>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        self.try_start(reserved_bytes, operation)?
            .await
            .map_err(|_| BlockingJobError::WorkerDropped)
    }

    fn try_start<T, F>(
        &self,
        reserved_bytes: usize,
        operation: F,
    ) -> Result<tokio::sync::oneshot::Receiver<T>, BlockingJobError>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        let (admission, _slot, _bytes) = self.reserve(reserved_bytes)?;
        let (result_tx, result_rx) = tokio::sync::oneshot::channel();
        let job = BlockingJob {
            operation: Box::new(move |slot, bytes| {
                let result = operation();
                // Publish completion only after accounting is reconciled. A
                // caller observing the result must never still see the job's
                // reservations charged.
                drop(slot);
                drop(bytes);
                if result_tx.send(result).is_err() {
                    eprintln!(
                        "ERR_AGENTOS_BLOCKING_RESULT_DROPPED: asynchronous caller stopped waiting"
                    );
                }
            }),
            _slot,
            _bytes,
        };

        let enqueue_result = self.try_enqueue(job);
        drop(admission);
        enqueue_result?;

        Ok(result_rx)
    }

    pub fn run_sync<T, F>(
        &self,
        reserved_bytes: usize,
        timeout: Duration,
        operation: F,
    ) -> Result<T, BlockingJobError>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        let (admission, _slot, _bytes) = self.reserve(reserved_bytes)?;
        let (result_tx, result_rx) = mpsc::sync_channel(1);
        let job = BlockingJob {
            operation: Box::new(move |slot, bytes| {
                let result = operation();
                // Synchronous callers can run immediately after recv returns,
                // so release admission before making that result observable.
                drop(slot);
                drop(bytes);
                if result_tx.send(result).is_err() {
                    eprintln!(
                        "ERR_AGENTOS_BLOCKING_RESULT_DROPPED: synchronous caller stopped waiting"
                    );
                }
            }),
            _slot,
            _bytes,
        };

        let enqueue_result = self.try_enqueue(job);
        drop(admission);
        enqueue_result?;

        result_rx
            .recv_timeout(timeout)
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => BlockingJobError::TimedOut { timeout },
                mpsc::RecvTimeoutError::Disconnected => BlockingJobError::WorkerDropped,
            })
    }

    fn reserve(
        &self,
        requested: usize,
    ) -> Result<(std::sync::MutexGuard<'_, ()>, Reservation, Reservation), BlockingJobError> {
        // Keep admission open through the queue insertion. Close uses the same
        // gate, so a stale clone cannot enqueue blocking work after close
        // returns and teardown has begun reconciling the VM ledger.
        let admission = self
            .admission_gate
            .lock()
            .map_err(|_| BlockingJobError::ShuttingDown)?;
        if !self.admission_open.load(Ordering::Acquire) {
            return Err(BlockingJobError::ShuttingDown);
        }
        let mut reservations = self
            .resources
            .reserve_all(&[
                (ResourceClass::ExecutorSlots, 1),
                (ResourceClass::ExecutorBytes, requested),
            ])
            .map_err(BlockingJobError::ResourceLimit)?;
        let bytes = reservations.pop().expect("blocking byte reservation");
        let slot = reservations.pop().expect("blocking slot reservation");
        Ok((admission, slot, bytes))
    }

    fn try_enqueue(&self, job: BlockingJob) -> Result<(), BlockingJobError> {
        let sender = self
            .inner
            .sender
            .lock()
            .map_err(|_| BlockingJobError::ShuttingDown)?;
        let sender = sender.as_ref().ok_or(BlockingJobError::ShuttingDown)?;
        self.record_enqueued();
        if let Err(error) = sender.try_send(job) {
            self.record_enqueue_failed();
            return Err(match error {
                mpsc::TrySendError::Full(_) => BlockingJobError::Capacity {
                    limit: self.inner.max_queued_jobs,
                },
                mpsc::TrySendError::Disconnected(_) => BlockingJobError::ShuttingDown,
            });
        }
        Ok(())
    }

    fn record_enqueued(&self) {
        self.inner.state.queued.fetch_add(1, Ordering::Relaxed);
        self.observe_executor();
    }

    fn record_enqueue_failed(&self) {
        decrement_saturating(&self.inner.state.queued);
        self.observe_executor();
    }

    fn observe_executor(&self) {
        self.inner.state.metrics.observe_executor(
            ExecutorMetricClass::Blocking,
            self.inner.state.active.load(Ordering::Relaxed),
            self.inner.state.queued.load(Ordering::Relaxed),
        );
    }
}

fn decrement_saturating(counter: &AtomicUsize) {
    let mut current = counter.load(Ordering::Relaxed);
    while current != 0 {
        match counter.compare_exchange_weak(
            current,
            current - 1,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return,
            Err(observed) => current = observed,
        }
    }
}

#[derive(Clone, Debug)]
pub struct DriverHandle {
    process_scope: Option<Arc<DriverHandle>>,
    handle: tokio::runtime::Handle,
    blocking: BlockingExecutor,
    resources: Arc<ResourceLedger>,
    tasks: TaskSupervisor,
    metrics: DriverMetrics,
    fairness: FairWorkBroker,
    terminal_failure: Arc<Mutex<Option<TaskTerminalReport>>>,
    task_poll_watchdog: Duration,
    vm_executors: VmExecutorAdmission,
    vm_executor_teardown_timeout: Duration,
    blocking_job_timeout: Duration,
    admission_open: Arc<AtomicBool>,
    admission_closed: Arc<tokio::sync::Notify>,
    next_vm_generation: Arc<AtomicU64>,
    default_owner: TaskOwner,
    precise_timer: Arc<OnceLock<PreciseTimerSlot>>,
}

/// Process-wide precise timer, started on first use. `None` records a start
/// failure that was already logged; waits then use Tokio's millisecond timer.
#[cfg(target_os = "linux")]
type PreciseTimerSlot = Option<Arc<precise_timer::PreciseTimer>>;
#[cfg(not(target_os = "linux"))]
type PreciseTimerSlot = ();

/// A generation-scoped view of the process driver.
///
/// Scoping changes task ownership and resource admission while preserving the
/// process's single Tokio runtime.
pub type VmDriverHandle = DriverHandle;

impl DriverHandle {
    /// The process scope of this injected driver, without consulting or creating
    /// a global runtime. Permanent shared services must not charge a VM scope.
    pub fn process_scope(&self) -> Self {
        self.process_scope.as_deref().unwrap_or(self).clone()
    }

    pub fn tokio_handle(&self) -> &tokio::runtime::Handle {
        &self.handle
    }

    /// Wait until `deadline` with sub-millisecond precision.
    ///
    /// Use this for guest-visible sleeps and timeouts, which must track native
    /// Linux. `tokio::time::sleep` rounds every deadline up to a whole
    /// millisecond tick, so a 1 ms wait takes about 2 ms. Internal deadlines
    /// that tolerate that should keep using Tokio's timer. See
    /// [`precise_timer`] for the mechanism and its bounds.
    pub fn sleep_until_precise(&self, deadline: Instant) -> precise_timer::PreciseSleep {
        #[cfg(target_os = "linux")]
        {
            let slot = self.precise_timer.get_or_init(|| {
                precise_timer::PreciseTimer::start(self)
                    .map_err(|error| {
                        eprintln!(
                            "ERR_AGENTOS_PRECISE_TIMER_UNAVAILABLE: {error}; guest sleeps and timeouts use the millisecond Tokio timer"
                        );
                    })
                    .ok()
            });
            if let Some(timer) = slot {
                return precise_timer::PreciseSleep::precise(Arc::clone(timer), deadline);
            }
        }
        precise_timer::PreciseSleep::fallback(deadline)
    }

    pub fn blocking(&self) -> &BlockingExecutor {
        &self.blocking
    }

    /// Wait for blocking admission while the caller retains an independently
    /// admitted task. Queue pressure and resource pressure have distinct wakes.
    pub async fn run_blocking_when_available<T, F>(
        &self,
        reserved_bytes: usize,
        operation: F,
    ) -> Result<T, BlockingJobError>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Clone + Send + 'static,
    {
        loop {
            let queue_changed = self.blocking.inner.state.queue_capacity_changed.notified();
            tokio::pin!(queue_changed);
            queue_changed.as_mut().enable();
            let capacity_changed = self.resources.capacity_changed();
            match self.blocking.try_start(reserved_bytes, operation.clone()) {
                Ok(result) => return result.await.map_err(|_| BlockingJobError::WorkerDropped),
                Err(BlockingJobError::Capacity { .. }) => {
                    // This attempt released ledger reservations after try_send.
                    // Their wake does not prove a queue slot became available.
                    tokio::select! {
                        _ = self.admission_closed() => return Err(BlockingJobError::ShuttingDown),
                        _ = &mut queue_changed => {}
                    }
                }
                Err(BlockingJobError::ResourceLimit(error)) if error.requested <= error.limit => {
                    tokio::select! {
                        _ = self.admission_closed() => return Err(BlockingJobError::ShuttingDown),
                        _ = capacity_changed => {}
                    }
                }
                Err(error) => return Err(error),
            }
        }
    }

    /// Aggregate process accountant shared by every VM and trusted subsystem.
    pub fn resources(&self) -> &Arc<ResourceLedger> {
        &self.resources
    }

    pub fn tasks(&self) -> &TaskSupervisor {
        &self.tasks
    }

    pub fn metrics(&self) -> &DriverMetrics {
        &self.metrics
    }

    pub fn max_active_vm_executors(&self) -> usize {
        self.vm_executors.maximum()
    }

    pub fn vm_executor_admission(&self) -> &VmExecutorAdmission {
        &self.vm_executors
    }

    pub fn vm_executor_teardown_timeout(&self) -> Duration {
        self.vm_executor_teardown_timeout
    }

    pub fn blocking_job_timeout(&self) -> Duration {
        self.blocking_job_timeout
    }

    pub fn fairness(&self) -> &FairWorkBroker {
        &self.fairness
    }

    /// Allocate an identity in the same process-wide namespace as the shared
    /// fairness broker. Every sidecar facade using this runtime must draw from
    /// this counter; per-facade counters can collide after an earlier VM retires.
    pub fn allocate_vm_generation(&self) -> Result<u64, DriverBuildError> {
        self.next_vm_generation
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                current.checked_add(1)
            })
            .map(|previous| previous + 1)
            .map_err(|_| {
                DriverBuildError(String::from(
                    "ERR_AGENTOS_VM_GENERATION_EXHAUSTED: process VM generation counter overflowed",
                ))
            })
    }

    /// VM generation bound to this admission scope, when this is a VM-scoped
    /// context. Fairness keys use this generation rather than a capability's
    /// per-registry generation, which restarts for every VM.
    pub fn vm_generation(&self) -> Option<u64> {
        match &self.default_owner {
            TaskOwner::Vm { generation } => Some(*generation),
            _ => None,
        }
    }

    /// First failed or panicked task in this process/VM admission scope.
    /// This is a durable lifecycle latch, not a drainable telemetry queue.
    pub fn terminal_failure(&self) -> Option<TaskTerminalReport> {
        self.terminal_failure
            .lock()
            .map(|failure| failure.clone())
            .unwrap_or_else(|_| {
                eprintln!(
                    "ERR_AGENTOS_TASK_FAILURE_LATCH_POISONED: scope={}",
                    self.resources.scope()
                );
                Some(TaskTerminalReport {
                    class: TaskClass::Runtime,
                    owner: self.default_owner.clone(),
                    scope: self.resources.scope().to_owned(),
                    reason: TaskTerminalReason::Panicked,
                })
            })
    }

    /// Permanently close task and blocking-job admission for this context
    /// scope and every clone of it. Existing admitted work retains ownership
    /// until its normal terminal path releases accounting.
    pub fn close_admission(&self) {
        // The supervisor owns the gate shared by task and blocking admission.
        // Closing through it linearizes this transition against both paths.
        self.tasks.close_admission();
        self.admission_closed.notify_waiters();
    }

    pub fn admission_is_open(&self) -> bool {
        self.admission_open.load(Ordering::Acquire)
    }

    /// Resolve when this admission scope begins teardown.
    ///
    /// The notification is armed before checking the atomic flag so a close
    /// between observation and await cannot be lost. Each VM-scoped context
    /// owns a distinct signal; closing one VM never cancels process or sibling
    /// VM work.
    pub async fn admission_closed(&self) {
        loop {
            let notified = self.admission_closed.notified();
            if !self.admission_is_open() {
                return;
            }
            notified.await;
        }
    }

    /// Create a VM-scoped admission view without creating another runtime,
    /// scheduler, queue, or worker.
    pub fn scoped(&self, resources: Arc<ResourceLedger>) -> Self {
        let admission_open = Arc::new(AtomicBool::new(true));
        let admission_gate = Arc::new(Mutex::new(()));
        Self {
            process_scope: Some(
                self.process_scope
                    .clone()
                    .unwrap_or_else(|| Arc::new(self.clone())),
            ),
            handle: self.handle.clone(),
            blocking: self.blocking.scoped(
                Arc::clone(&resources),
                Arc::clone(&admission_open),
                Arc::clone(&admission_gate),
            ),
            resources: Arc::clone(&resources),
            tasks: self
                .tasks
                .scoped(resources, Arc::clone(&admission_open), admission_gate),
            metrics: self.metrics.clone(),
            fairness: self.fairness.clone(),
            terminal_failure: Arc::new(Mutex::new(None)),
            task_poll_watchdog: self.task_poll_watchdog,
            vm_executors: self.vm_executors.clone(),
            vm_executor_teardown_timeout: self.vm_executor_teardown_timeout,
            blocking_job_timeout: self.blocking_job_timeout,
            admission_open,
            admission_closed: Arc::new(tokio::sync::Notify::new()),
            next_vm_generation: Arc::clone(&self.next_vm_generation),
            default_owner: self.default_owner.clone(),
            precise_timer: Arc::clone(&self.precise_timer),
        }
    }

    pub fn scoped_for_vm(&self, resources: Arc<ResourceLedger>, generation: u64) -> VmDriverHandle {
        let mut scoped = self.scoped(resources);
        scoped.default_owner = TaskOwner::Vm { generation };
        scoped
    }

    pub fn spawn<F>(
        &self,
        class: TaskClass,
        future: F,
    ) -> Result<tokio::task::JoinHandle<F::Output>, TaskSpawnError>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        let failure_latch = Arc::clone(&self.terminal_failure);
        let handler = supervision::terminal_handler(move |report| {
            latch_terminal_failure(&failure_latch, report);
        });
        let mut guard = self
            .tasks
            .admit(class, self.default_owner.clone(), Some(handler))?;
        let future =
            WatchdogFuture::new(future, class, self.task_poll_watchdog, self.metrics.clone());
        Ok(self.handle.spawn(async move {
            let output = future.await;
            guard.complete();
            output
        }))
    }

    pub fn spawn_result<F, T, E>(
        &self,
        class: TaskClass,
        future: F,
    ) -> Result<tokio::task::JoinHandle<Result<T, E>>, TaskSpawnError>
    where
        F: Future<Output = Result<T, E>> + Send + 'static,
        T: Send + 'static,
        E: Send + 'static,
    {
        let failure_latch = Arc::clone(&self.terminal_failure);
        let handler = supervision::terminal_handler(move |report| {
            latch_terminal_failure(&failure_latch, report);
        });
        let mut guard = self
            .tasks
            .admit(class, self.default_owner.clone(), Some(handler))?;
        let future =
            WatchdogFuture::new(future, class, self.task_poll_watchdog, self.metrics.clone());
        Ok(self.handle.spawn(async move {
            let output = future.await;
            if output.is_ok() {
                guard.complete();
            } else {
                guard.fail();
            }
            output
        }))
    }

    /// Spawn work with an explicit lifecycle owner. The terminal hook runs for
    /// every exit reason after task accounting is reconciled and outside the
    /// supervisor lock, so it can fail/close the owner without lock inversion.
    pub fn spawn_owned<F, H>(
        &self,
        class: TaskClass,
        owner: TaskOwner,
        on_terminal: H,
        future: F,
    ) -> Result<tokio::task::JoinHandle<F::Output>, TaskSpawnError>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
        H: Fn(&TaskTerminalReport) + Send + Sync + 'static,
    {
        let failure_latch = Arc::clone(&self.terminal_failure);
        let handler = supervision::terminal_handler(move |report| {
            latch_terminal_failure(&failure_latch, report);
            on_terminal(report);
        });
        let mut guard = self.tasks.admit(class, owner, Some(handler))?;
        let future =
            WatchdogFuture::new(future, class, self.task_poll_watchdog, self.metrics.clone());
        Ok(self.handle.spawn(async move {
            let output = future.await;
            guard.complete();
            output
        }))
    }

    pub fn spawn_owned_result<F, T, E, H>(
        &self,
        class: TaskClass,
        owner: TaskOwner,
        on_terminal: H,
        future: F,
    ) -> Result<tokio::task::JoinHandle<Result<T, E>>, TaskSpawnError>
    where
        F: Future<Output = Result<T, E>> + Send + 'static,
        T: Send + 'static,
        E: Send + 'static,
        H: Fn(&TaskTerminalReport) + Send + Sync + 'static,
    {
        let failure_latch = Arc::clone(&self.terminal_failure);
        let handler = supervision::terminal_handler(move |report| {
            latch_terminal_failure(&failure_latch, report);
            on_terminal(report);
        });
        let mut guard = self.tasks.admit(class, owner, Some(handler))?;
        let future =
            WatchdogFuture::new(future, class, self.task_poll_watchdog, self.metrics.clone());
        Ok(self.handle.spawn(async move {
            let output = future.await;
            if output.is_ok() {
                guard.complete();
            } else {
                guard.fail();
            }
            output
        }))
    }
}

fn latch_terminal_failure(latch: &Mutex<Option<TaskTerminalReport>>, report: &TaskTerminalReport) {
    if !matches!(
        report.reason,
        TaskTerminalReason::Failed | TaskTerminalReason::Panicked
    ) {
        return;
    }
    let mut failure = latch.lock().unwrap_or_else(|poisoned| {
        eprintln!("ERR_AGENTOS_TASK_FAILURE_LATCH_POISONED: recovering terminal failure");
        poisoned.into_inner()
    });
    if failure.is_none() {
        *failure = Some(report.clone());
    }
}

struct WatchdogFuture<F> {
    inner: Pin<Box<F>>,
    class: TaskClass,
    threshold: Duration,
    metrics: DriverMetrics,
    reported: bool,
}

impl<F> WatchdogFuture<F> {
    fn new(future: F, class: TaskClass, threshold: Duration, metrics: DriverMetrics) -> Self {
        Self {
            inner: Box::pin(future),
            class,
            threshold,
            metrics,
            reported: false,
        }
    }
}

impl<F: Future> Future for WatchdogFuture<F> {
    type Output = F::Output;

    fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.as_mut().get_mut();
        let started = Instant::now();
        let result = this.inner.as_mut().poll(context);
        let elapsed = started.elapsed();
        if elapsed >= this.threshold {
            this.metrics
                .record_watchdog(WatchdogMetric::LongTaskPoll, elapsed);
            if !this.reported {
                this.reported = true;
                let message = format!(
                    "task_class={:?} poll_ms={} threshold_ms={}",
                    this.class,
                    elapsed.as_millis(),
                    this.threshold.as_millis()
                );
                this.metrics.emit_stderr_fallback(TelemetryFallback {
                    severity: TelemetrySeverity::Warning,
                    code: TelemetryFallbackCode::RuntimeWorkerStall,
                    subsystem: TelemetrySubsystem::Runtime,
                    message: &message,
                });
            }
        }
        result
    }
}

pub struct TokioDriver {
    config: DriverConfig,
    runtime: tokio::runtime::Runtime,
    context: DriverHandle,
}

static PROCESS_RUNTIME: OnceLock<Result<TokioDriver, DriverBuildError>> = OnceLock::new();

impl TokioDriver {
    fn build(config: DriverConfig) -> Result<Self, DriverBuildError> {
        config.validate()?;
        let mut resource_limits = config.resources.limits();
        resource_limits.push((
            ResourceClass::ExecutorSlots,
            ResourceLimit::new(config.max_blocking_jobs, "runtime.blocking.maxJobs"),
        ));
        resource_limits.push((
            ResourceClass::ExecutorBytes,
            ResourceLimit::new(
                config.max_blocking_job_bytes,
                "runtime.blocking.maxQueuedBytes",
            ),
        ));
        let metrics = DriverMetrics::new();
        let vm_executors =
            VmExecutorAdmission::new(config.max_active_vm_executors, metrics.clone());
        let fairness = FairWorkBroker::new(config.fairness.scheduler_config(), metrics.clone())
            .map_err(|error| {
                DriverBuildError(format!(
                    "ERR_AGENTOS_RUNTIME_FAIRNESS_START: failed to build process fairness broker: {error}"
                ))
            })?;
        let resources = Arc::new(ResourceLedger::root_with_observer(
            "sidecar-process",
            resource_limits,
            Arc::new(metrics.clone()),
        ));
        let admission_open = Arc::new(AtomicBool::new(true));
        let admission_gate = Arc::new(Mutex::new(()));
        let blocking = BlockingExecutor::new(
            &config,
            Arc::clone(&resources),
            metrics.clone(),
            Arc::clone(&admission_open),
            Arc::clone(&admission_gate),
        )?;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(config.worker_threads)
            .thread_name_fn(|| {
                static NEXT_WORKER: AtomicUsize = AtomicUsize::new(0);
                format!(
                    "agentos-driver-{}",
                    NEXT_WORKER.fetch_add(1, Ordering::Relaxed)
                )
            })
            .on_thread_start(|| IS_AGENTOS_DRIVER_WORKER.with(|marker| marker.set(true)))
            .on_thread_stop(|| IS_AGENTOS_DRIVER_WORKER.with(|marker| marker.set(false)))
            .enable_all()
            .build()
            .map_err(|error| {
                DriverBuildError(format!(
                    "ERR_AGENTOS_RUNTIME_START: failed to build process runtime: {error}"
                ))
            })?;
        let context = DriverHandle {
            process_scope: None,
            handle: runtime.handle().clone(),
            blocking,
            resources: Arc::clone(&resources),
            tasks: TaskSupervisor::new(
                resources,
                metrics.clone(),
                Arc::clone(&admission_open),
                admission_gate,
                config.max_terminal_task_reports,
            ),
            metrics,
            fairness,
            terminal_failure: Arc::new(Mutex::new(None)),
            task_poll_watchdog: Duration::from_millis(config.task_poll_watchdog_ms),
            vm_executors,
            vm_executor_teardown_timeout: Duration::from_millis(
                config.vm_executor_teardown_timeout_ms,
            ),
            blocking_job_timeout: Duration::from_millis(config.blocking_job_timeout_ms),
            admission_open,
            admission_closed: Arc::new(tokio::sync::Notify::new()),
            next_vm_generation: Arc::new(AtomicU64::new(0)),
            default_owner: TaskOwner::Process,
            precise_timer: Arc::new(OnceLock::new()),
        };
        Ok(Self {
            config,
            runtime,
            context,
        })
    }

    /// Return the one Tokio runtime owned by this sidecar process.
    ///
    /// The first caller fixes the process topology. A later caller requesting a
    /// different topology receives a typed configuration error instead of
    /// silently creating a subsystem- or VM-local runtime.
    pub fn process(config: &DriverConfig) -> Result<&'static Self, DriverBuildError> {
        match PROCESS_RUNTIME.get_or_init(|| Self::build(config.clone())) {
            Ok(runtime) if &runtime.config == config => Ok(runtime),
            Ok(runtime) => Err(DriverBuildError(format!(
                "ERR_AGENTOS_RUNTIME_ALREADY_CONFIGURED: process runtime uses {:?}, requested {:?}",
                runtime.config, config
            ))),
            Err(error) => Err(error.clone()),
        }
    }

    /// Obtain the runtime already constructed by the process entrypoint.
    /// Subsystems must never silently select a default topology: doing so can
    /// race trusted configuration and make the first incidental caller own the
    /// process scheduler.
    pub fn process_handle() -> Result<DriverHandle, DriverBuildError> {
        match PROCESS_RUNTIME.get() {
            Some(Ok(runtime)) => Ok(runtime.handle()),
            Some(Err(error)) => Err(error.clone()),
            #[cfg(test)]
            None => Self::process(&DriverConfig::default()).map(Self::handle),
            #[cfg(not(test))]
            None => Err(DriverBuildError(String::from(
                "ERR_AGENTOS_RUNTIME_NOT_INITIALIZED: the process entrypoint must construct TokioDriver before starting subsystems",
            ))),
        }
    }

    pub fn handle(&self) -> DriverHandle {
        self.context.clone()
    }

    pub fn block_on<F: Future>(&self, future: F) -> F::Output {
        self.runtime.block_on(future)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_driver_preserves_injected_process_scope() {
        let runtime = TokioDriver::build(DriverConfig::default()).expect("build injected runtime");
        let process = runtime.handle();
        let resources = Arc::new(ResourceLedger::child(
            "vm=injected-process-scope",
            [(
                ResourceClass::Timers,
                ResourceLimit::new(1, "limits.jsRuntime.maxTimers"),
            )],
            Arc::clone(process.resources()),
        ));
        let vm = process.scoped_for_vm(Arc::clone(&resources), 1);
        let nested = vm.scoped(Arc::clone(&resources));
        let recovered = nested.process_scope();
        assert!(Arc::ptr_eq(recovered.resources(), process.resources()));
        assert!(matches!(recovered.default_owner, TaskOwner::Process));
        let (release, wait) = tokio::sync::oneshot::channel::<()>();
        let task = recovered
            .spawn(TaskClass::Timer, async move {
                wait.await.unwrap();
            })
            .expect("process-owned task");
        assert_eq!(vm.tasks().active_scoped(), 0);
        assert_eq!(nested.tasks().active_scoped(), 0);
        assert_eq!(process.tasks().active_scoped(), 1);
        vm.close_admission();
        assert!(recovered.admission_is_open());
        release.send(()).unwrap();
        runtime.handle().tokio_handle().block_on(task).unwrap();
        assert_eq!(process.tasks().active_scoped(), 0);
        assert!(resources.is_zero());
    }
    #[test]
    fn process_runtime_bounds_every_resource_class_by_default() {
        let runtime = TokioDriver::build(DriverConfig::default()).expect("build runtime");
        for resource in ResourceClass::ALL {
            let usage = runtime.handle().resources().usage(resource);
            assert_eq!(usage.used, 0, "{} starts charged", resource.name());
            assert!(
                usage.limit.is_some_and(|limit| limit > 0),
                "{} has no positive process limit",
                resource.name()
            );
        }
    }

    #[test]
    fn vm_generation_allocator_is_shared_by_scoped_contexts() {
        let runtime = TokioDriver::build(DriverConfig::default()).expect("build runtime");
        let process = runtime.handle();
        let resources = Arc::new(ResourceLedger::root("vm-generation-test", []));
        let scoped = process.scoped(Arc::clone(&resources));

        let first = process
            .allocate_vm_generation()
            .expect("allocate process generation");
        let second = scoped
            .allocate_vm_generation()
            .expect("allocate scoped generation");

        assert_eq!(second, first + 1);
    }

    #[test]
    fn validates_nonzero_runtime_limits() {
        let error = DriverConfig {
            worker_threads: 0,
            ..DriverConfig::default()
        }
        .validate()
        .expect_err("zero worker count must be rejected");
        assert!(error.to_string().contains("runtime.workerThreads"));

        let error = DriverConfig {
            max_terminal_task_reports: 0,
            ..DriverConfig::default()
        }
        .validate()
        .expect_err("zero terminal-report capacity must be rejected");
        assert!(error
            .to_string()
            .contains("runtime.tasks.maxTerminalReports"));

        let error = DriverConfig {
            max_active_vm_executors: 0,
            ..DriverConfig::default()
        }
        .validate()
        .expect_err("zero VM executor capacity must be rejected");
        assert!(error.to_string().contains("runtime.executor.maxActiveVms"));

        let error = DriverConfig {
            vm_executor_teardown_timeout_ms: 0,
            ..DriverConfig::default()
        }
        .validate()
        .expect_err("zero VM executor teardown timeout must be rejected");
        assert!(error
            .to_string()
            .contains("runtime.executor.teardownTimeoutMs"));

        let error = DriverConfig {
            blocking_job_timeout_ms: 0,
            ..DriverConfig::default()
        }
        .validate()
        .expect_err("zero blocking-job timeout must be rejected");
        assert!(error.to_string().contains("runtime.blocking.jobTimeoutMs"));
    }

    #[test]
    fn validates_request_and_output_protocol_capacities() {
        assert_eq!(
            DriverProtocolConfig::default().shutdown_grace_ms,
            DEFAULT_PROTOCOL_SHUTDOWN_GRACE_TIMEOUT_MS
        );

        macro_rules! assert_zero_rejected {
            ($field:ident, $path:literal) => {{
                let mut config = DriverConfig::default();
                config.protocol.$field = 0;
                let error = config
                    .validate()
                    .expect_err(concat!(stringify!($field), " must be positive"));
                assert!(
                    error.to_string().contains($path),
                    "unexpected validation error for {}: {error}",
                    stringify!($field)
                );
            }};
        }

        assert_zero_rejected!(max_in_flight_requests, "maxInFlightRequests");
        assert_zero_rejected!(max_in_flight_request_bytes, "maxInFlightRequestBytes");
        assert_zero_rejected!(
            max_in_flight_priority_requests,
            "maxInFlightPriorityRequests"
        );
        assert_zero_rejected!(request_queue_limit, "requestQueueLimit");
        assert_zero_rejected!(request_queue_bytes, "requestQueueBytes");
        assert_zero_rejected!(request_queue_deadline_ms, "requestQueueDeadlineMs");
        assert_zero_rejected!(max_sessions_per_connection, "maxSessionsPerConnection");
        assert_zero_rejected!(max_terminal_frames, "maxTerminalFrames");
        assert_zero_rejected!(max_terminal_bytes, "maxTerminalBytes");
        assert_zero_rejected!(terminal_fallback_bytes, "terminalFallbackBytes");
        assert_zero_rejected!(max_progress_frames, "maxProgressFrames");
        assert_zero_rejected!(max_progress_bytes, "maxProgressBytes");
        assert_zero_rejected!(max_rejection_frames, "maxRejectionFrames");
        assert_zero_rejected!(max_rejection_bytes, "maxRejectionBytes");

        let mut config = DriverConfig::default();
        config.protocol.shutdown_grace_ms = 0;
        let error = config
            .validate()
            .expect_err("shutdown grace must be positive");
        assert!(
            error
                .to_string()
                .contains("runtime.protocol.shutdownGraceMs"),
            "unexpected validation error for shutdown_grace_ms: {error}"
        );

        DriverConfig::default()
            .validate()
            .expect("default protocol capacities must be internally consistent");
    }

    #[test]
    fn validates_terminal_reservations_and_logical_control_capacity() {
        let mut terminal_frames = DriverConfig::default();
        terminal_frames.protocol.max_terminal_frames =
            terminal_frames.protocol.max_in_flight_requests - 1;
        let error = terminal_frames
            .validate()
            .expect_err("every admitted request needs a terminal frame");
        assert!(error.to_string().contains("maxTerminalFrames"));
        assert!(error.to_string().contains("maxInFlightRequests"));
        assert!(error.to_string().contains("raise"));

        let mut ingress = DriverConfig::default();
        ingress.protocol.max_ingress_frames =
            ingress.protocol.max_in_flight_requests + ingress.protocol.request_queue_limit - 1;
        let error = ingress
            .validate()
            .expect_err("ingress must hold a burst the request queue can absorb");
        assert!(error.to_string().contains("maxIngressFrames"));
        assert!(error.to_string().contains("requestQueueLimit"));

        let mut terminal_bytes = DriverConfig::default();
        let required = terminal_bytes.protocol.max_in_flight_requests
            * terminal_bytes.protocol.terminal_fallback_bytes;
        terminal_bytes.protocol.max_terminal_bytes = required - 1;
        let error = terminal_bytes
            .validate()
            .expect_err("every admitted request needs fallback terminal bytes");
        assert!(error.to_string().contains("maxTerminalBytes"));
        assert!(error.to_string().contains("terminalFallbackBytes"));
        assert!(error.to_string().contains("raise"));

        let mut control_frames = DriverConfig::default();
        control_frames.protocol.max_control_frames = control_frames.protocol.max_terminal_frames
            + control_frames.protocol.max_in_flight_priority_requests
            + control_frames.protocol.max_progress_frames
            + control_frames.protocol.max_rejection_frames
            - 1;
        let error = control_frames
            .validate()
            .expect_err("logical frame lanes must fit physical control capacity");
        assert!(error.to_string().contains("maxControlFrames"));

        let mut control_bytes = DriverConfig::default();
        control_bytes.protocol.max_control_bytes = control_bytes.protocol.max_terminal_bytes
            + control_bytes.protocol.priority_terminal_bytes().unwrap()
            + control_bytes.protocol.max_progress_bytes
            + control_bytes.protocol.max_rejection_bytes
            - 1;
        let error = control_bytes
            .validate()
            .expect_err("logical byte lanes must fit physical control capacity");
        assert!(error.to_string().contains("maxControlBytes"));
    }

    include!("../tests/support/blocking_capacity_wait.rs");

    #[test]
    fn blocking_executor_enforces_byte_reservations() {
        let runtime = TokioDriver::build(DriverConfig {
            worker_threads: 1,
            blocking_worker_threads: 1,
            max_queued_blocking_jobs: 1,
            max_blocking_job_bytes: 8,
            ..DriverConfig::default()
        })
        .expect("build runtime");
        let blocking = runtime.handle().blocking().clone();
        let error = runtime
            .block_on(blocking.run(9, || 1usize))
            .expect_err("oversize blocking job must be rejected");
        assert!(matches!(error, BlockingJobError::ResourceLimit(_)));
        assert_eq!(blocking.reserved_bytes(), 0);
    }

    #[test]
    fn blocking_executor_runs_on_fixed_workers_and_releases_bytes() {
        let runtime = TokioDriver::build(DriverConfig {
            worker_threads: 1,
            blocking_worker_threads: 2,
            max_queued_blocking_jobs: 2,
            max_blocking_job_bytes: 32,
            ..DriverConfig::default()
        })
        .expect("build runtime");
        let blocking = runtime.handle().blocking().clone();
        let worker_name = runtime
            .block_on(blocking.run(4, || {
                thread::current().name().unwrap_or_default().to_owned()
            }))
            .expect("blocking job result");
        assert!(worker_name.starts_with("agentos-blocking-"));
        assert_eq!(blocking.worker_count(), 2);
        assert_eq!(blocking.reserved_bytes(), 0);
        let metrics = runtime.handle().metrics().snapshot();
        assert_eq!(
            metrics.buffers[metrics::BufferMetricClass::Executor.index()].current,
            0
        );
        assert_eq!(
            metrics.buffers[metrics::BufferMetricClass::Executor.index()].high_water,
            4
        );
        assert!(
            metrics.executors[ExecutorMetricClass::Blocking.index()]
                .active
                .high_water
                >= 1
        );
    }

    #[test]
    fn blocking_executor_supports_bounded_synchronous_callers() {
        let runtime = TokioDriver::build(DriverConfig {
            worker_threads: 1,
            blocking_worker_threads: 1,
            max_queued_blocking_jobs: 1,
            max_blocking_job_bytes: 32,
            ..DriverConfig::default()
        })
        .expect("build runtime");
        let blocking = runtime.handle().blocking().clone();
        let value = blocking
            .run_sync(4, Duration::from_secs(1), || 42usize)
            .expect("synchronous blocking job result");
        assert_eq!(value, 42);
        assert_eq!(blocking.reserved_bytes(), 0);
    }

    #[test]
    fn task_supervisor_reports_every_terminal_reason_and_reconciles() {
        let runtime = TokioDriver::build(DriverConfig {
            worker_threads: 1,
            blocking_worker_threads: 1,
            max_queued_blocking_jobs: 1,
            ..DriverConfig::default()
        })
        .expect("build runtime");
        let context = runtime.handle();

        runtime.block_on(async {
            context
                .spawn(TaskClass::Runtime, async {})
                .expect("completed task admission")
                .await
                .expect("completed task join");

            let failed = context
                .spawn_result(TaskClass::Runtime, async { Err::<(), _>("failed") })
                .expect("failed task admission")
                .await
                .expect("failed task join");
            assert_eq!(failed, Err("failed"));

            let panicked = context
                .spawn(TaskClass::Runtime, async { panic!("task panic fixture") })
                .expect("panicked task admission")
                .await;
            assert!(panicked.expect_err("task must panic").is_panic());

            let cancelled = context
                .spawn(TaskClass::Runtime, std::future::pending::<()>())
                .expect("cancelled task admission");
            cancelled.abort();
            assert!(cancelled
                .await
                .expect_err("task must cancel")
                .is_cancelled());
        });

        let snapshot = context.tasks().snapshot(TaskClass::Runtime);
        assert_eq!(snapshot.active, 0);
        assert_eq!(snapshot.completed, 1);
        assert_eq!(snapshot.failed, 1);
        assert_eq!(snapshot.panicked, 1);
        assert_eq!(snapshot.cancelled, 1);
        assert_eq!(context.resources().usage(ResourceClass::Tasks).used, 0);
        let terminal_failure = context
            .terminal_failure()
            .expect("failed task must latch owner failure");
        assert_eq!(terminal_failure.reason, TaskTerminalReason::Failed);
        assert_eq!(terminal_failure.owner, TaskOwner::Process);
        let metric = context.metrics().snapshot().task(TaskClass::Runtime);
        assert_eq!(metric.active, 0);
        assert_eq!(metric.terminal_count(TaskTerminalReason::Completed), 1);
        assert_eq!(metric.terminal_count(TaskTerminalReason::Failed), 1);
        assert_eq!(metric.terminal_count(TaskTerminalReason::Panicked), 1);
        assert_eq!(metric.terminal_count(TaskTerminalReason::Cancelled), 1);
    }

    #[test]
    fn long_task_poll_records_watchdog_once_without_dynamic_labels() {
        let runtime = TokioDriver::build(DriverConfig {
            worker_threads: 1,
            blocking_worker_threads: 1,
            max_queued_blocking_jobs: 1,
            task_poll_watchdog_ms: 1,
            ..DriverConfig::default()
        })
        .expect("build runtime");
        let context = runtime.handle();
        runtime.block_on(async {
            context
                .spawn(TaskClass::Runtime, async {
                    std::thread::sleep(Duration::from_millis(5));
                })
                .expect("task admission")
                .await
                .expect("task join");
        });
        let snapshot = context.metrics().snapshot();
        let watchdog = snapshot.watchdogs[WatchdogMetric::LongTaskPoll.index()];
        assert_eq!(watchdog.events, 1);
        assert!(watchdog.max_stall_micros >= 1_000);
        assert_eq!(
            snapshot.stderr_fallbacks[TelemetrySeverity::Warning.index()],
            1
        );
    }

    #[test]
    fn vm_scoped_context_shares_workers_and_charges_both_ledgers() {
        let runtime = TokioDriver::build(DriverConfig {
            worker_threads: 1,
            blocking_worker_threads: 1,
            max_queued_blocking_jobs: 1,
            max_blocking_job_bytes: 32,
            ..DriverConfig::default()
        })
        .expect("build runtime");
        let process = Arc::clone(runtime.handle().resources());
        let vm_ledger = Arc::new(ResourceLedger::child(
            "vm=1 generation=1",
            [
                (
                    ResourceClass::Tasks,
                    ResourceLimit::new(1, "limits.reactor.maxTasks"),
                ),
                (
                    ResourceClass::ExecutorSlots,
                    ResourceLimit::new(1, "limits.blocking.maxJobs"),
                ),
                (
                    ResourceClass::ExecutorBytes,
                    ResourceLimit::new(8, "limits.blocking.maxQueuedBytes"),
                ),
            ],
            Arc::clone(&process),
        ));
        let scoped = runtime.handle().scoped(Arc::clone(&vm_ledger));
        assert_eq!(scoped.blocking().worker_count(), 1);

        let value = runtime
            .block_on(scoped.blocking().run(8, || 42usize))
            .expect("VM-scoped blocking job");
        assert_eq!(value, 42);
        assert!(vm_ledger.is_zero());
        assert_eq!(
            process.usage(ResourceClass::ExecutorBytes).used,
            0,
            "child release must reconcile the process parent"
        );

        runtime.block_on(async {
            scoped
                .spawn(TaskClass::Vm, async {})
                .expect("VM task admission")
                .await
                .expect("VM task join");
        });
        assert!(vm_ledger.is_zero());
    }

    fn assert_vm_generation_churn_reconciles(generation_count: u64, logical_vm_count: u64) {
        use crate::capability::{CapabilityBackend, CapabilityKind, CapabilityRegistry};

        assert!(generation_count > 0);
        assert!(logical_vm_count > 0);

        let runtime = TokioDriver::build(DriverConfig {
            worker_threads: 2,
            blocking_worker_threads: 2,
            max_queued_blocking_jobs: 4,
            max_blocking_jobs: 8,
            max_blocking_job_bytes: 1024,
            ..DriverConfig::default()
        })
        .expect("build runtime");
        let process = Arc::clone(runtime.handle().resources());

        runtime.block_on(async {
            for generation in 1..=generation_count {
                let vm_index = (generation - 1) % logical_vm_count;
                let resources = Arc::new(ResourceLedger::child(
                    format!("vm=churn-{vm_index} generation={generation}"),
                    [
                        (
                            ResourceClass::Capabilities,
                            ResourceLimit::new(2, "limits.reactor.maxCapabilities"),
                        ),
                        (
                            ResourceClass::ReadyHandles,
                            ResourceLimit::new(2, "limits.reactor.maxReadyHandles"),
                        ),
                        (
                            ResourceClass::Sockets,
                            ResourceLimit::new(2, "limits.resources.maxSockets"),
                        ),
                        (
                            ResourceClass::Connections,
                            ResourceLimit::new(2, "limits.resources.maxConnections"),
                        ),
                        (
                            ResourceClass::Tasks,
                            ResourceLimit::new(2, "limits.reactor.maxTasks"),
                        ),
                        (
                            ResourceClass::ExecutorSlots,
                            ResourceLimit::new(4, "limits.reactor.maxBlockingJobs"),
                        ),
                        (
                            ResourceClass::ExecutorBytes,
                            ResourceLimit::new(64, "limits.reactor.maxBlockingBytes"),
                        ),
                    ],
                    Arc::clone(&process),
                ));
                let context = runtime
                    .handle()
                    .scoped_for_vm(Arc::clone(&resources), generation);
                let capabilities = CapabilityRegistry::new(generation, Arc::clone(&resources));
                let lease = capabilities
                    .reserve(CapabilityKind::TcpSocket)
                    .expect("reserve churn socket before allocation")
                    .commit(CapabilityBackend::Kernel {
                        socket_id: generation,
                    })
                    .expect("commit churn socket");

                let task = context
                    .spawn(TaskClass::Socket, async { tokio::task::yield_now().await })
                    .expect("admit churn task");
                let blocking = context
                    .blocking()
                    .run(16, move || generation)
                    .await
                    .expect("fixed blocking worker result");
                assert_eq!(blocking, generation);
                task.await.expect("churn task join");

                let capability_id = lease.id();
                let turn = context
                    .fairness()
                    .acquire(generation, capability_id, FairBudget::new(1, 64))
                    .await
                    .expect("churn fairness turn");
                turn.complete(FairBudget::new(1, 16), false)
                    .expect("complete churn fairness turn");
                drop(lease);
                capabilities
                    .close_admission()
                    .expect("close churn capability admission");
                context.close_admission();
                context.tasks().wait_empty().await;
                capabilities.wait_empty().await;
                context
                    .fairness()
                    .retire_capability(generation, capability_id)
                    .expect("retire churn capability fairness state");
                context
                    .fairness()
                    .retire_vm(generation)
                    .expect("retire churn VM fairness state");
                assert!(
                    resources.is_zero(),
                    "generation {generation} leaked accounting"
                );
                assert!(resources.integrity_ok());
            }
        });

        assert!(process.is_zero(), "VM churn drifted process accounting");
        assert!(process.integrity_ok());
        assert_eq!(runtime.handle().tasks().active_total(), 0);
    }

    #[test]
    fn vm_generation_churn_reconciles_tasks_capabilities_fairness_and_bytes() {
        // Fast default-CI safeguard: enough generations to cross logical VM
        // identities repeatedly while keeping this test deterministic.
        assert_vm_generation_churn_reconciles(256, 8);
    }

    #[test]
    #[ignore = "expensive: multi-VM runtime accounting soak; run explicitly with --ignored"]
    fn multi_vm_generation_soak_has_no_accounting_or_scheduler_drift() {
        // The same invariant as the default regression, at a scale intended to
        // expose cumulative reservation, tombstone, and task-census drift.
        assert_vm_generation_churn_reconciles(50_000, 64);
    }

    #[test]
    fn closing_vm_context_rejects_stale_task_and_blocking_clones() {
        let runtime = TokioDriver::build(DriverConfig {
            worker_threads: 1,
            blocking_worker_threads: 1,
            max_queued_blocking_jobs: 1,
            ..DriverConfig::default()
        })
        .expect("build runtime");
        let vm_ledger = Arc::new(ResourceLedger::child(
            "vm-generation-77",
            [
                (
                    ResourceClass::Tasks,
                    ResourceLimit::new(4, "limits.reactor.maxTasks"),
                ),
                (
                    ResourceClass::ExecutorSlots,
                    ResourceLimit::new(4, "limits.reactor.maxBlockingJobs"),
                ),
                (
                    ResourceClass::ExecutorBytes,
                    ResourceLimit::new(64, "limits.reactor.maxBlockingBytes"),
                ),
            ],
            Arc::clone(runtime.handle().resources()),
        ));
        let scoped = runtime.handle().scoped_for_vm(Arc::clone(&vm_ledger), 77);
        let stale = scoped.clone();
        scoped.close_admission();

        let task_error = stale
            .spawn(TaskClass::Vm, async {})
            .expect_err("closed VM must reject stale task clone");
        assert!(matches!(task_error, TaskSpawnError::AdmissionClosed { .. }));
        let blocking_error = stale
            .blocking()
            .submit(1, || {})
            .expect_err("closed VM must reject stale blocking clone");
        assert_eq!(blocking_error, BlockingJobError::ShuttingDown);
        assert!(vm_ledger.is_zero());
    }

    #[test]
    fn close_admission_linearizes_task_and_blocking_rejection() {
        let runtime = TokioDriver::build(DriverConfig {
            worker_threads: 1,
            blocking_worker_threads: 1,
            max_queued_blocking_jobs: 1,
            ..DriverConfig::default()
        })
        .expect("build runtime");
        let vm_ledger = Arc::new(ResourceLedger::child(
            "vm-generation-88",
            [
                (
                    ResourceClass::Tasks,
                    ResourceLimit::new(2, "limits.reactor.maxTasks"),
                ),
                (
                    ResourceClass::ExecutorSlots,
                    ResourceLimit::new(2, "limits.reactor.maxBlockingJobs"),
                ),
                (
                    ResourceClass::ExecutorBytes,
                    ResourceLimit::new(8, "limits.reactor.maxBlockingBytes"),
                ),
            ],
            Arc::clone(runtime.handle().resources()),
        ));
        let scoped = runtime.handle().scoped_for_vm(Arc::clone(&vm_ledger), 88);

        // Blocking admission and task admission share this exact gate. Holding
        // it models an admission operation at its linearization point.
        let gate = Arc::clone(&scoped.blocking.admission_gate);
        let held = gate.lock().expect("admission gate");
        let closing = scoped.clone();
        let (started_tx, started_rx) = mpsc::sync_channel(1);
        let (closed_tx, closed_rx) = mpsc::sync_channel(1);
        let close_thread = thread::spawn(move || {
            started_tx.send(()).expect("publish close start");
            closing.close_admission();
            closed_tx.send(()).expect("publish close completion");
        });
        started_rx.recv().expect("close started");
        assert_eq!(
            closed_rx.recv_timeout(Duration::from_millis(20)),
            Err(mpsc::RecvTimeoutError::Timeout),
            "close must wait for the shared admission linearization gate"
        );
        drop(held);
        closed_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("close completed after admission released");
        close_thread.join().expect("close thread");

        let task_error = scoped
            .spawn(TaskClass::Vm, async {})
            .expect_err("task admission after linearized close must fail");
        assert!(matches!(task_error, TaskSpawnError::AdmissionClosed { .. }));
        let blocking_error = scoped
            .blocking()
            .submit(1, || {})
            .expect_err("blocking admission after linearized close must fail");
        assert_eq!(blocking_error, BlockingJobError::ShuttingDown);
        assert!(vm_ledger.is_zero());
    }

    #[test]
    fn closing_vm_context_wakes_admitted_readiness_waiters() {
        let runtime = TokioDriver::build(DriverConfig {
            worker_threads: 1,
            ..DriverConfig::default()
        })
        .expect("build runtime");
        let resources = Arc::new(ResourceLedger::child(
            "vm-generation-88",
            [(
                ResourceClass::Tasks,
                ResourceLimit::new(2, "limits.reactor.maxTasks"),
            )],
            Arc::clone(runtime.handle().resources()),
        ));
        let scoped = runtime.handle().scoped_for_vm(resources, 88);
        let waiter_context = scoped.clone();
        let (started_tx, started_rx) = std::sync::mpsc::sync_channel(1);
        let waiter = scoped
            .spawn(TaskClass::Socket, async move {
                started_tx.send(()).expect("signal waiter admission");
                waiter_context.admission_closed().await;
            })
            .expect("spawn readiness waiter");

        started_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("waiter started");
        scoped.close_admission();
        runtime.handle().tokio_handle().block_on(async {
            tokio::time::timeout(Duration::from_secs(1), waiter)
                .await
                .expect("close wakes waiter before teardown deadline")
                .expect("waiter joins")
        });
        assert_eq!(scoped.tasks().active_scoped(), 0);
    }
}

#[cfg(test)]
mod test_support;
