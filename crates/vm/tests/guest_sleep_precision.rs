//! Guest sleep precision.
//!
//! Guest sleeps wait on sidecar timers. Tokio's timer wheel rounds every
//! deadline up to a whole millisecond tick, so a 1 ms `nanosleep` once took
//! about 2.2 ms (native Linux: about 1.07 ms) and a 100 us request was
//! truncated to an immediate return. These tests drive raw WASI
//! `poll_oneoff` clock subscriptions, which is what `nanosleep`,
//! `clock_nanosleep`, and Rust's `thread::sleep` compile to.
//!
//! `guest_sleep_precision_report` prints median and p99 for WASM, JavaScript
//! `setTimeout`, and Python `time.sleep`:
//!
//! ```sh
//! cargo test --release -p agentos-vm --features all-executors \
//!   --test guest_sleep_precision -- --ignored --nocapture --test-threads=1
//! ```

mod support;

use agentos_vm::wire::{
    ExecuteRequest, GuestRuntimeKind, RequestPayload, ResponsePayload, StandaloneWasmBackend,
    WasmPermissionTier,
};
use std::collections::HashMap;
use std::time::Duration;
use support::{
    authenticate_wire, collect_process_output_wire_with_timeout, dispose_vm_and_close_session_wire,
    new_sidecar, open_session_wire, temp_dir, wire_request, wire_session, wire_vm, write_fixture,
};

const NANOS_PER_MILLI: u64 = 1_000_000;

// Timing assertions flake under the CPU contention of a parallel test run (see
// CLAUDE.md > Tests). The nightly timing lane sets AGENTOS_RUN_TIMING_TESTS=1.
fn run_timing_sensitive_tests() -> bool {
    std::env::var_os("AGENTOS_RUN_TIMING_TESTS").is_some()
}

/// A WASI command that times `count` clock-subscription sleeps of `sleep_ns`
/// on CLOCK_MONOTONIC and prints each elapsed time in nanoseconds, one per
/// line. With `absolute`, each sleep uses `SUBSCRIPTION_CLOCK_ABSTIME` and a
/// deadline of start + `sleep_ns`, as `clock_nanosleep(TIMER_ABSTIME)` does.
fn sleep_probe_module(sleep_ns: u64, count: u32, absolute: bool) -> Vec<u8> {
    assert!(count <= 1_000, "sample and text buffers fit 1000 samples");
    let flags = u32::from(absolute);
    // Memory map: subscription @0 (48 B), event @64, nevents @96, clock out
    // @104, iovec @128, nwritten @136, digit scratch @512, samples @16384,
    // decimal text @32768.
    let wat = format!(
        r#"(module
  (import "wasi_snapshot_preview1" "clock_time_get"
    (func $clock (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff"
    (func $poll (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write"
    (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func $now (result i64)
    (if (i32.ne (call $clock (i32.const 1) (i64.const 1) (i32.const 104)) (i32.const 0))
      (then unreachable))
    (i64.load (i32.const 104)))
  (func $itoa (param $value i64) (param $out i32) (result i32)
    (local $cursor i32)
    (local.set $cursor (i32.const 512))
    (loop $digit
      (i64.store8 (local.get $cursor)
        (i64.add (i64.const 48) (i64.rem_u (local.get $value) (i64.const 10))))
      (local.set $cursor (i32.add (local.get $cursor) (i32.const 1)))
      (local.set $value (i64.div_u (local.get $value) (i64.const 10)))
      (br_if $digit (i64.ne (local.get $value) (i64.const 0))))
    (loop $copy
      (local.set $cursor (i32.sub (local.get $cursor) (i32.const 1)))
      (i32.store8 (local.get $out) (i32.load8_u (local.get $cursor)))
      (local.set $out (i32.add (local.get $out) (i32.const 1)))
      (br_if $copy (i32.gt_u (local.get $cursor) (i32.const 512))))
    (i32.store8 (local.get $out) (i32.const 10))
    (i32.add (local.get $out) (i32.const 1)))
  (func (export "_start")
    (local $index i32) (local $start i64) (local $out i32)
    (i32.store (i32.const 16) (i32.const 1))
    (i32.store16 (i32.const 40) (i32.const {flags}))
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $index) (i32.const {count})))
        (local.set $start (call $now))
        (i64.store (i32.const 24)
          (if (result i64) (i32.const {flags})
            (then (i64.add (local.get $start) (i64.const {sleep_ns})))
            (else (i64.const {sleep_ns}))))
        (if (i32.ne (call $poll (i32.const 0) (i32.const 64) (i32.const 1) (i32.const 96))
                    (i32.const 0))
          (then unreachable))
        (if (i32.ne (i32.load (i32.const 96)) (i32.const 1)) (then unreachable))
        (i64.store
          (i32.add (i32.const 16384) (i32.shl (local.get $index) (i32.const 3)))
          (i64.sub (call $now) (local.get $start)))
        (local.set $index (i32.add (local.get $index) (i32.const 1)))
        (br $next)))
    (local.set $out (i32.const 32768))
    (local.set $index (i32.const 0))
    (block $printed
      (loop $print
        (br_if $printed (i32.ge_u (local.get $index) (i32.const {count})))
        (local.set $out
          (call $itoa
            (i64.load (i32.add (i32.const 16384) (i32.shl (local.get $index) (i32.const 3))))
            (local.get $out)))
        (local.set $index (i32.add (local.get $index) (i32.const 1)))
        (br $print)))
    (i32.store (i32.const 128) (i32.const 32768))
    (i32.store (i32.const 132) (i32.sub (local.get $out) (i32.const 32768)))
    (if (i32.ne (call $write (i32.const 1) (i32.const 128) (i32.const 1) (i32.const 136))
                (i32.const 0))
      (then unreachable))))"#
    );
    wat::parse_str(wat).expect("sleep probe module")
}

fn run_wasm_sleep_probe(
    name: &str,
    backend: StandaloneWasmBackend,
    sleep_ns: u64,
    count: u32,
    absolute: bool,
) -> Vec<u64> {
    let mut sidecar = new_sidecar(name);
    let cwd = temp_dir(&format!("{name}-cwd"));
    let entrypoint = cwd.join("sleep-probe.wasm");
    write_fixture(&entrypoint, sleep_probe_module(sleep_ns, count, absolute));
    let connection_id = authenticate_wire(&mut sidecar, "conn-sleep-precision");
    let session_id = open_session_wire(&mut sidecar, 2, &connection_id);
    let (vm_id, _) = support::create_vm_wire_with_metadata(
        &mut sidecar,
        3,
        &connection_id,
        &session_id,
        GuestRuntimeKind::WebAssembly,
        &cwd,
        HashMap::new(),
    );
    let process_id = format!("process-{name}");
    let started = sidecar
        .dispatch_wire_blocking(wire_request(
            4,
            wire_vm(&connection_id, &session_id, &vm_id),
            RequestPayload::ExecuteRequest(ExecuteRequest {
                retain_output: false,
                process_id: process_id.clone(),
                command: None,
                runtime: Some(GuestRuntimeKind::WebAssembly),
                entrypoint: Some(entrypoint.to_string_lossy().into_owned()),
                args: Vec::new(),
                env: HashMap::new(),
                cwd: None,
                // The isolated tier denies the clock family, and poll_oneoff
                // reports a denied sleep as an immediate wakeup.
                wasm_permission_tier: Some(WasmPermissionTier::Full),
                wasm_backend: Some(backend),
            }),
        ))
        .expect("start sleep probe");
    assert!(
        matches!(
            started.response.payload,
            ResponsePayload::ProcessStartedResponse(_)
        ),
        "unexpected start response: {:?}",
        started.response.payload
    );
    let (stdout, stderr, exit_code) = collect_process_output_wire_with_timeout(
        &mut sidecar,
        &connection_id,
        &session_id,
        &vm_id,
        &process_id,
        Duration::from_secs(120),
    );
    dispose_vm_and_close_session_wire(&mut sidecar, &connection_id, &session_id, &vm_id);
    assert_eq!(exit_code, 0, "sleep probe failed\nstderr:\n{stderr}");
    let samples = stdout
        .lines()
        .map(|line| line.parse::<u64>().expect("elapsed nanoseconds"))
        .collect::<Vec<_>>();
    assert_eq!(samples.len(), count as usize, "stdout:\n{stdout}");
    samples
}

fn wasm_backends() -> Vec<(&'static str, StandaloneWasmBackend)> {
    #[allow(unused_mut)]
    let mut backends = vec![("wasm-v8", StandaloneWasmBackend::V8)];
    #[cfg(feature = "wasm-wasmtime")]
    backends.push(("wasmtime", StandaloneWasmBackend::Wasmtime));
    backends
}

#[derive(Debug)]
struct Summary {
    median_ms: f64,
    p99_ms: f64,
}

fn summarize_ns(mut samples: Vec<u64>) -> Summary {
    samples.sort_unstable();
    let at = |fraction: f64| {
        let index = ((samples.len() as f64) * fraction) as usize;
        samples[index.min(samples.len() - 1)] as f64 / NANOS_PER_MILLI as f64
    };
    Summary {
        median_ms: at(0.5),
        p99_ms: at(0.99),
    }
}

/// Sleeps must never return before the requested time. Before the fix, the
/// WASM host truncated clock subscriptions to whole milliseconds, so a 100 us
/// sleep returned at once, and `TIMER_ABSTIME` deadlines were read as
/// durations. Lower bounds are not timing-sensitive, so this runs by default.
#[test]
fn wasm_clock_subscriptions_wait_at_least_the_requested_time() {
    for (label, backend) in wasm_backends() {
        for (sleep_ns, absolute) in [(100_000, false), (1_500_000, false), (300_000, true)] {
            let samples = run_wasm_sleep_probe(
                &format!("sleep-lower-bound-{label}-{sleep_ns}-{absolute}"),
                backend,
                sleep_ns,
                5,
                absolute,
            );
            let shortest = samples.iter().copied().min().expect("samples");
            assert!(
                shortest >= sleep_ns,
                "{label} {sleep_ns} ns sleep (absolute={absolute}) returned after {shortest} ns; samples {samples:?}"
            );
        }
    }
}

/// A return to millisecond timer granularity puts the 1 ms median near 2 ms.
#[test]
fn wasm_one_millisecond_sleeps_track_native_precision() {
    if !run_timing_sensitive_tests() {
        eprintln!("skipping timing assertion; set AGENTOS_RUN_TIMING_TESTS=1");
        return;
    }
    for (label, backend) in wasm_backends() {
        let summary = summarize_ns(run_wasm_sleep_probe(
            &format!("sleep-precision-{label}"),
            backend,
            NANOS_PER_MILLI,
            200,
            false,
        ));
        assert!(
            (1.0..1.6).contains(&summary.median_ms),
            "{label} median 1 ms sleep took {:.3} ms (native Linux: about 1.07 ms)",
            summary.median_ms
        );
    }
}

/// Run a JavaScript or Python probe that prints one elapsed time in
/// nanoseconds per line. The VM enables high-resolution guest clocks so the
/// probe can time itself.
fn run_language_probe(name: &str, runtime: GuestRuntimeKind, source: &str) -> Vec<u64> {
    let mut sidecar = new_sidecar(name);
    let cwd = temp_dir(&format!("{name}-cwd"));
    let connection_id = authenticate_wire(&mut sidecar, "conn-sleep-precision");
    let session_id = open_session_wire(&mut sidecar, 2, &connection_id);
    let mut metadata = HashMap::new();
    metadata.insert(String::from("cwd"), cwd.to_string_lossy().into_owned());
    let legacy = agentos_vm::wire::CreateVmRequest::legacy_test_config(
        runtime.clone(),
        metadata,
        agentos_vm::wire::RootFilesystemDescriptor {
            mode: agentos_vm::wire::RootFilesystemMode::Ephemeral,
            disable_default_base_layer: false,
            lowers: Vec::new(),
            bootstrap_entries: Vec::new(),
        },
        Some(support::wire_permissions_allow_all()),
    );
    let mut config: serde_json::Value =
        serde_json::from_str(&legacy.config).expect("decode test VM config");
    config["jsRuntime"] = serde_json::json!({ "highResolutionTime": true });
    let config: agentos_vm_config::CreateVmConfig =
        serde_json::from_value(config).expect("high-resolution VM config");
    let created = sidecar
        .dispatch_wire_blocking(wire_request(
            3,
            wire_session(&connection_id, &session_id),
            RequestPayload::CreateVmRequest(agentos_vm::wire::CreateVmRequest::json_config(
                runtime.clone(),
                config,
            )),
        ))
        .expect("create VM");
    let vm_id = match created.response.payload {
        ResponsePayload::VmCreatedResponse(response) => response.vm_id,
        other => panic!("unexpected create response: {other:?}"),
    };
    let entrypoint = if runtime == GuestRuntimeKind::Python {
        source.to_owned()
    } else {
        let path = cwd.join("sleep-probe.mjs");
        write_fixture(&path, source);
        path.to_string_lossy().into_owned()
    };
    let process_id = format!("process-{name}");
    let started = sidecar
        .dispatch_wire_blocking(wire_request(
            4,
            wire_vm(&connection_id, &session_id, &vm_id),
            RequestPayload::ExecuteRequest(ExecuteRequest {
                retain_output: false,
                process_id: process_id.clone(),
                command: None,
                runtime: Some(runtime),
                entrypoint: Some(entrypoint),
                args: Vec::new(),
                env: HashMap::new(),
                cwd: None,
                wasm_permission_tier: None,
                wasm_backend: None,
            }),
        ))
        .expect("start language probe");
    assert!(
        matches!(
            started.response.payload,
            ResponsePayload::ProcessStartedResponse(_)
        ),
        "unexpected start response: {:?}",
        started.response.payload
    );
    let (stdout, stderr, exit_code) = collect_process_output_wire_with_timeout(
        &mut sidecar,
        &connection_id,
        &session_id,
        &vm_id,
        &process_id,
        Duration::from_secs(180),
    );
    dispose_vm_and_close_session_wire(&mut sidecar, &connection_id, &session_id, &vm_id);
    assert_eq!(
        exit_code, 0,
        "probe failed\nstdout:\n{stdout}\nstderr:\n{stderr}"
    );
    stdout
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| line.trim().parse::<u64>().expect("elapsed nanoseconds"))
        .collect()
}

fn report(label: &str, samples: Vec<u64>) {
    let count = samples.len();
    let summary = summarize_ns(samples);
    println!(
        "{label:<36} n={count:<5} median={:.3}ms p99={:.3}ms",
        summary.median_ms, summary.p99_ms
    );
}

fn sample_count(default: u32) -> u32 {
    std::env::var("AGENTOS_SLEEP_PRECISION_SAMPLES")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
        .min(1_000)
}

#[test]
#[ignore = "bench: prints guest sleep precision; run with --ignored --nocapture"]
fn guest_sleep_precision_report() {
    for (label, backend) in wasm_backends() {
        for (sleep_ns, count) in [
            (100_000, sample_count(1_000)),
            (NANOS_PER_MILLI, sample_count(1_000)),
            (10 * NANOS_PER_MILLI, sample_count(200)),
        ] {
            let samples = run_wasm_sleep_probe(
                &format!("sleep-report-{label}-{sleep_ns}"),
                backend,
                sleep_ns,
                count,
                false,
            );
            report(
                &format!("{label} nanosleep {}us", sleep_ns / 1_000),
                samples,
            );
        }
    }

    #[cfg(feature = "node-v8")]
    for (delay_ms, count) in [(1, sample_count(500)), (10, sample_count(200))] {
        let source = format!(
            "const lines = [];\n\
             for (let i = 0; i < {count}; i++) {{\n\
               const start = process.hrtime.bigint();\n\
               await new Promise((resolve) => setTimeout(resolve, {delay_ms}));\n\
               lines.push(String(process.hrtime.bigint() - start));\n\
             }}\n\
             console.log(lines.join('\\n'));\n"
        );
        let samples = run_language_probe(
            &format!("sleep-report-js-{delay_ms}"),
            GuestRuntimeKind::JavaScript,
            &source,
        );
        report(&format!("javascript setTimeout({delay_ms})"), samples);
    }

    #[cfg(feature = "python-v8-pyodide")]
    for (seconds, count) in [
        ("0.0001", sample_count(1_000)),
        ("0.001", sample_count(1_000)),
        ("0.01", sample_count(200)),
    ] {
        let source = format!(
            "import time\n\
             lines = []\n\
             for _ in range({count}):\n\
             \x20   start = time.perf_counter_ns()\n\
             \x20   time.sleep({seconds})\n\
             \x20   lines.append(str(time.perf_counter_ns() - start))\n\
             print('\\n'.join(lines))\n"
        );
        let samples = run_language_probe(
            &format!("sleep-report-python-{seconds}"),
            GuestRuntimeKind::Python,
            &source,
        );
        report(&format!("python time.sleep({seconds})"), samples);
    }
}
