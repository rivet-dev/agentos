//! V8 guests reserve their capped linear memory against the WebAssembly
//! memory ledger before running, fail admission with the typed error Wasmtime
//! uses, and release the reservation however the guest ends.

use agentos_driver_tokio::accounting::{ResourceClass, ResourceLedger, ResourceLimit};
use agentos_driver_tokio::{DriverConfig, TokioDriver};
use agentos_executor_contract::backend::{
    bounded_execution_event_channel, ExecutionEvent, ExecutionEventReceiver, PayloadLimit,
};
use agentos_executor_contract::host::{
    FilesystemOperation, HostOperation, HostProcessContext, ProcessHostCapabilitySet,
    ProcessOperation, SignalOperation,
};
use agentos_executor_contract::GuestRuntimeConfig;
use agentos_executor_wasm_host::DEFAULT_MAX_WASM_MEMORY_BYTES;
use agentos_executor_wasm_v8::{
    preflight_native_image, NativeWasmV8Execution, StartWasmExecutionRequest, WasmExecutionEvent,
    WasmExecutionLimits, WasmPermissionTier,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const PAGE: usize = 65_536;
/// Per-memory cap every guest here runs under.
const LIMIT_PAGES: usize = 4;

struct Guest {
    execution: NativeWasmV8Execution,
    host_events: ExecutionEventReceiver,
    resources: Arc<ResourceLedger>,
    replacement: Option<Vec<u8>>,
    stderr: String,
    exec_commits: usize,
}

/// Start `initial` under a VM ledger that admits `ledger_bytes` of guest
/// memory. `replacement` is the image a `proc_exec` call resolves to.
fn start(
    initial: &[u8],
    replacement: Option<&[u8]>,
    ledger_bytes: usize,
    limits: WasmExecutionLimits,
) -> Guest {
    static GENERATION: AtomicU64 = AtomicU64::new(1);
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
    let driver = TokioDriver::process(&DriverConfig::default()).expect("driver");
    let resources = Arc::new(ResourceLedger::child(
        format!("v8-guest-memory-{generation}"),
        [(
            ResourceClass::WasmMemoryBytes,
            ResourceLimit::new(ledger_bytes, "runtime.resources.maxWasmMemoryBytes"),
        )],
        Arc::clone(driver.handle().resources()),
    ));
    let runtime = driver
        .handle()
        .scoped_for_vm(Arc::clone(&resources), generation);
    let (submission, host_events) = bounded_execution_event_channel(
        HostProcessContext {
            generation,
            pid: 42,
        },
        32,
        PayloadLimit::new("limits.process.pendingEventBytes", 1024 * 1024).unwrap(),
        Arc::new(|| {}),
    )
    .unwrap();
    let execution = NativeWasmV8Execution::spawn(
        format!("guest-memory-{generation}"),
        String::from("/initial.wasm"),
        Some(preflight_native_image(initial.to_vec()).expect("valid initial image")),
        StartWasmExecutionRequest {
            vm_id: String::from("vm-guest-memory"),
            context_id: String::from("context-guest-memory"),
            managed_kernel_host: true,
            argv: vec![String::from("/initial.wasm")],
            env: BTreeMap::new(),
            cwd: PathBuf::from("/"),
            permission_tier: WasmPermissionTier::Full,
            limits,
            guest_runtime: GuestRuntimeConfig::default(),
        },
        runtime,
        None,
        false,
    )
    .expect("spawn guest");
    execution.configure_host_services(ProcessHostCapabilitySet::from_event_submission(submission));
    Guest {
        execution,
        host_events,
        resources,
        replacement: replacement.map(<[u8]>::to_vec),
        stderr: String::new(),
        exec_commits: 0,
    }
}

fn limits() -> WasmExecutionLimits {
    WasmExecutionLimits {
        max_memory_bytes: Some((LIMIT_PAGES * PAGE) as u64),
        ..WasmExecutionLimits::default()
    }
}

impl Guest {
    fn reserved(&self) -> usize {
        self.resources.usage(ResourceClass::WasmMemoryBytes).used
    }

    /// Serve host calls and collect output until `done` holds; returns the
    /// exit code if the guest exited.
    fn drive(&mut self, mut done: impl FnMut(&Self, Option<i32>) -> bool) -> Option<i32> {
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut exit = None;
        loop {
            if done(self, exit) {
                return exit;
            }
            assert!(
                Instant::now() < deadline,
                "guest timed out; reserved={} stderr={}",
                self.reserved(),
                self.stderr
            );
            while let Some(event) = self.host_events.try_recv().expect("host events") {
                let ExecutionEvent::HostCall { operation, reply } = event else {
                    panic!("unexpected host event: {event:?}");
                };
                match operation {
                    HostOperation::Filesystem(FilesystemOperation::CanonicalPreopens) => {
                        reply.succeed_json(Value::Null).unwrap();
                    }
                    HostOperation::Signal(SignalOperation::UpdateMask { .. }) => {
                        reply.succeed_json(json!({ "signals": [] })).unwrap();
                    }
                    HostOperation::Process(ProcessOperation::ReadExecutableImage {
                        offset,
                        max_bytes,
                        ..
                    }) => {
                        let image = self.replacement.as_ref().expect("replacement image");
                        let start = offset as usize;
                        let end = (start + max_bytes.get()).min(image.len());
                        reply.succeed_raw(image[start..end].to_vec()).unwrap();
                    }
                    HostOperation::Process(ProcessOperation::CloseExecutableImage { .. }) => {
                        reply.succeed_json(Value::Null).unwrap();
                    }
                    other => panic!("unexpected host operation: {other:?}"),
                }
            }
            match self
                .execution
                .poll_event_blocking(Duration::from_millis(1))
                .expect("guest events")
            {
                Some(WasmExecutionEvent::Exited(code)) => exit = Some(code),
                Some(WasmExecutionEvent::Stderr(bytes)) => {
                    self.stderr.push_str(&String::from_utf8_lossy(&bytes));
                }
                Some(WasmExecutionEvent::HostCall { request, reply }) => {
                    match request.method.as_str() {
                        "process.exec_image_open" => {
                            let image = self.replacement.as_ref().expect("replacement image");
                            reply
                                .succeed_json(json!({
                                    "handle": "2",
                                    "size": image.len(),
                                    "argv": ["/replacement.wasm"],
                                }))
                                .unwrap();
                        }
                        "process.exec" => {
                            self.exec_commits += 1;
                            reply
                                .succeed_json(
                                    json!({ "committed": true, "permissionTier": "full" }),
                                )
                                .unwrap();
                        }
                        other => panic!("unexpected host call: {other}"),
                    }
                }
                Some(other) => panic!("unexpected guest event: {other:?}"),
                None => {}
            }
        }
    }

    fn wait_for_exit(&mut self) -> i32 {
        self.drive(|_, exit| exit.is_some()).expect("guest exited")
    }

    fn wait_until_reserved(&mut self, bytes: usize) {
        self.drive(|guest, exit| {
            assert!(
                exit.is_none(),
                "guest exited early with {exit:?}: {}",
                guest.stderr
            );
            guest.reserved() == bytes
        });
    }

    /// Kill the guest and wait for its thread to finish.
    fn kill(self) -> Arc<ResourceLedger> {
        let Guest {
            execution,
            resources,
            ..
        } = self;
        // Dropping the execution terminates the guest and joins its thread.
        drop(execution);
        resources
    }
}

/// Spins without host calls until something stops it.
const SPIN: &str = r#"(func (export "_start") (loop $forever (br $forever)))"#;

/// A guest whose exported memory has `memory` limits, in pages.
fn module(memory: &str, body: &str) -> Vec<u8> {
    wat::parse_str(format!(
        r#"(module
            (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
            (import "host_process" "proc_exec"
                (func $exec (param i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
            (memory (export "memory") {memory})
            (data (i32.const 0) "/replacement.wasm\00")
            {body})"#
    ))
    .unwrap()
}

#[test]
fn running_guest_holds_its_capped_maximum_and_kill_releases_it() {
    let mut guest = start(&module("1", SPIN), None, 64 * PAGE, limits());
    guest.wait_until_reserved(LIMIT_PAGES * PAGE);
    let resources = guest.kill();
    assert_eq!(resources.usage(ResourceClass::WasmMemoryBytes).used, 0);
    assert!(resources.integrity_ok());
}

#[test]
fn declared_maximum_below_the_limit_is_what_the_guest_reserves() {
    let mut guest = start(&module("1 2", SPIN), None, 64 * PAGE, limits());
    guest.wait_until_reserved(2 * PAGE);
    assert_eq!(guest.kill().usage(ResourceClass::WasmMemoryBytes).used, 0);
}

#[test]
fn exit_and_trap_release_the_reservation_before_the_exit_is_reported() {
    for (body, expected) in [
        (r#"(func (export "_start") (call $exit (i32.const 7)))"#, 7),
        (r#"(func (export "_start"))"#, 0),
        (r#"(func (export "_start") unreachable)"#, 1),
    ] {
        let mut guest = start(&module("1", body), None, 64 * PAGE, limits());
        assert_eq!(guest.wait_for_exit(), expected, "{}", guest.stderr);
        assert_eq!(guest.reserved(), 0, "{body}: {}", guest.stderr);
    }
}

#[test]
fn exec_replacement_releases_the_old_image_and_reserves_the_new_one() {
    let initial = module(
        "1",
        r#"(func (export "_start")
            (drop (call $exec (i32.const 0) (i32.const 17) (i32.const 0) (i32.const 18)
                (i32.const 64) (i32.const 0) (i32.const 64) (i32.const 0)))
            unreachable)"#,
    );
    // The replacement can grow to only 2 pages, half the initial image's cap.
    let replacement = wat::parse_str(format!("(module (memory 1 2) {SPIN})")).unwrap();
    let mut guest = start(&initial, Some(&replacement), 64 * PAGE, limits());
    guest.wait_until_reserved(2 * PAGE);
    assert_eq!(guest.exec_commits, 1, "{}", guest.stderr);
    assert_eq!(guest.kill().usage(ResourceClass::WasmMemoryBytes).used, 0);
}

#[test]
fn guest_that_does_not_fit_fails_admission_with_the_shared_typed_error() {
    // The ledger has room for 3 pages; the guest can grow to 4.
    let mut guest = start(
        &module("1", r#"(func (export "_start"))"#),
        None,
        3 * PAGE,
        limits(),
    );
    assert_eq!(guest.wait_for_exit(), 1, "{}", guest.stderr);
    assert!(
        guest
            .stderr
            .starts_with("ERR_AGENTOS_WASM_AGGREGATE_MEMORY_LIMIT: ERR_AGENTOS_RESOURCE_LIMIT:"),
        "{}",
        guest.stderr
    );
    assert!(
        guest
            .stderr
            .contains("raise runtime.resources.maxWasmMemoryBytes"),
        "{}",
        guest.stderr
    );
    assert_eq!(guest.reserved(), 0);
}

#[test]
fn unset_limit_caps_and_reserves_the_shared_default() {
    let mut guest = start(
        &module("1", SPIN),
        None,
        usize::MAX,
        WasmExecutionLimits::default(),
    );
    guest.wait_until_reserved(DEFAULT_MAX_WASM_MEMORY_BYTES);
    assert_eq!(guest.kill().usage(ResourceClass::WasmMemoryBytes).used, 0);
}

#[test]
fn limit_termination_releases_the_reservation() {
    let mut guest = start(
        &module("1", SPIN),
        None,
        64 * PAGE,
        WasmExecutionLimits {
            wall_clock_limit_ms: Some(50),
            ..limits()
        },
    );
    assert_eq!(guest.wait_for_exit(), 1, "{}", guest.stderr);
    assert!(
        guest
            .stderr
            .starts_with("ERR_AGENTOS_WASM_WALL_CLOCK_LIMIT"),
        "{}",
        guest.stderr
    );
    assert_eq!(guest.reserved(), 0);
}

#[test]
fn limit_above_wasm32_caps_and_reserves_four_gib() {
    const WASM32_MAX_BYTES: usize = 65_536 * PAGE;
    let mut guest = start(
        &module("1", SPIN),
        None,
        WASM32_MAX_BYTES,
        WasmExecutionLimits {
            max_memory_bytes: Some(8 * 1024 * 1024 * 1024),
            ..limits()
        },
    );
    guest.wait_until_reserved(WASM32_MAX_BYTES);
    assert_eq!(guest.kill().usage(ResourceClass::WasmMemoryBytes).used, 0);
}
