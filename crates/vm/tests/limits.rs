//! Tests for typed create-VM limits config defaults, overrides, and validation.

use agentos_vm::limits::{vm_limits_from_config, VmLimits};
use agentos_vm_config::{
    AgentOsPackageLimitsConfig, HostFunctionLimitsConfig, HttpLimitsConfig, JsRuntimeLimitsConfig,
    PythonLimitsConfig, ResourceLimitsConfig, VmLimitsConfig, WasmLimitsConfig,
};
use serde_json::json;

// Must match the production sidecar wire frame cap (wire::DEFAULT_MAX_FRAME_BYTES),
// which is what vm_limits_from_config is called with at runtime (lib.rs/state.rs).
const SIDECAR_FRAME_CAP: usize = 16 * 1024 * 1024;

#[test]
fn defaults_match_struct_default() {
    let parsed =
        vm_limits_from_config(None, SIDECAR_FRAME_CAP).expect("empty config parses to defaults");
    assert_eq!(parsed, VmLimits::default());
    assert_eq!(parsed.agentos_packages.max_mounts, 4096);
    assert_eq!(
        parsed.js_runtime.v8_heap_limit_mb,
        Some(128),
        "JavaScript heap must be bounded by default"
    );
    assert_eq!(
        parsed.resources.max_wasm_memory_bytes,
        Some(128 * 1024 * 1024),
        "WASM memory must be bounded by default"
    );
    assert_eq!(
        parsed.wasm.active_cpu_time_limit_ms, 30_000,
        "WASM active CPU must have a default runaway safeguard"
    );
    assert_eq!(
        parsed.wasm.wall_clock_limit_ms, None,
        "WASM wall-clock cutoff must remain opt-in"
    );
    assert_eq!(parsed.wasm.deterministic_fuel, None);
    assert_eq!(parsed.wasm.max_threads, 16);
    assert_eq!(parsed.wasm.max_concurrent_threads, 64);
}

#[test]
fn package_mount_limit_is_configurable_and_nonzero() {
    let config = VmLimitsConfig {
        agentos_packages: Some(AgentOsPackageLimitsConfig {
            max_mounts: Some(8192),
        }),
        ..Default::default()
    };
    let parsed = vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP).unwrap();
    assert_eq!(parsed.agentos_packages.max_mounts, 8192);

    let zero = VmLimitsConfig {
        agentos_packages: Some(AgentOsPackageLimitsConfig {
            max_mounts: Some(0),
        }),
        ..Default::default()
    };
    let error = vm_limits_from_config(Some(&zero), SIDECAR_FRAME_CAP).unwrap_err();
    assert!(error
        .to_string()
        .contains("limits.agentosPackages.maxMounts"));
}

#[test]
fn overrides_only_present_keys() {
    let config = VmLimitsConfig {
        host_functions: Some(HostFunctionLimitsConfig {
            max_schema_bytes: Some(4096),
            ..Default::default()
        }),
        wasm: Some(WasmLimitsConfig {
            max_module_file_bytes: Some(1_048_576),
            active_cpu_time_limit_ms: Some(90_000),
            wall_clock_limit_ms: Some(120_000),
            deterministic_fuel: Some(1_000_000),
            max_threads: Some(8),
            max_concurrent_threads: Some(24),
            ..Default::default()
        }),
        js_runtime: Some(JsRuntimeLimitsConfig {
            v8_heap_limit_mb: Some(256),
            ..Default::default()
        }),
        python: Some(PythonLimitsConfig {
            execution_timeout_ms: Some(1000),
            ..Default::default()
        }),
        http: Some(HttpLimitsConfig {
            max_fetch_response_bytes: Some(65_536),
            ..Default::default()
        }),
        ..Default::default()
    };
    let parsed = vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP).expect("valid overrides");

    assert_eq!(parsed.host_functions.max_schema_bytes, 4096);
    assert_eq!(parsed.wasm.max_module_file_bytes, 1_048_576);
    assert_eq!(parsed.wasm.active_cpu_time_limit_ms, 90_000);
    assert_eq!(parsed.wasm.wall_clock_limit_ms, Some(120_000));
    assert_eq!(parsed.wasm.deterministic_fuel, Some(1_000_000));
    assert_eq!(parsed.wasm.max_threads, 8);
    assert_eq!(parsed.wasm.max_concurrent_threads, 24);
    assert_eq!(parsed.js_runtime.v8_heap_limit_mb, Some(256));
    assert_eq!(parsed.python.execution_timeout_ms, 1000);
    assert_eq!(parsed.http.max_fetch_response_bytes, 65536);

    // Unspecified fields keep defaults.
    let defaults = VmLimits::default();
    assert_eq!(
        parsed.host_functions.max_registered_collections,
        defaults.host_functions.max_registered_collections
    );
    assert_eq!(
        parsed.wasm.sync_read_limit_bytes,
        defaults.wasm.sync_read_limit_bytes
    );
}

#[test]
fn rejects_v8_heap_limits_below_supported_minimum() {
    let config = VmLimitsConfig {
        js_runtime: Some(JsRuntimeLimitsConfig {
            v8_heap_limit_mb: Some(9),
            ..Default::default()
        }),
        ..Default::default()
    };
    let error = vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP).unwrap_err();
    assert!(error
        .to_string()
        .contains("limits.jsRuntime.v8HeapLimitMb must be at least 10 MB"));

    let valid_config = VmLimitsConfig {
        js_runtime: Some(JsRuntimeLimitsConfig {
            v8_heap_limit_mb: Some(10),
            ..Default::default()
        }),
        ..Default::default()
    };
    assert!(vm_limits_from_config(Some(&valid_config), SIDECAR_FRAME_CAP).is_ok());
}

#[test]
fn resources_subset_threads_through() {
    let config = VmLimitsConfig {
        resources: Some(ResourceLimitsConfig {
            max_processes: Some(8),
            ..Default::default()
        }),
        ..Default::default()
    };
    let parsed =
        vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP).expect("resources thread through");
    assert_eq!(parsed.resources.max_processes, Some(8));
}

#[test]
fn rejects_unparseable_value() {
    let error = serde_json::from_value::<VmLimitsConfig>(json!({
        "hostFunctions": { "maxSchemaBytes": "not-a-number" }
    }))
    .expect_err("unparseable value rejected");
    assert!(error.to_string().contains("invalid type"));
}

#[test]
fn rejects_fetch_body_exceeding_frame_cap() {
    let config = VmLimitsConfig {
        http: Some(HttpLimitsConfig {
            max_fetch_response_bytes: Some((SIDECAR_FRAME_CAP + 1) as u64),
            ..Default::default()
        }),
        ..Default::default()
    };
    let error = vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP)
        .expect_err("oversized fetch body rejected");
    assert!(error.to_string().contains("wire frame cap"));
}

#[test]
fn rejects_default_timeout_above_max() {
    let config = VmLimitsConfig {
        host_functions: Some(HostFunctionLimitsConfig {
            default_timeout_ms: Some(60_000),
            max_timeout_ms: Some(30_000),
            ..Default::default()
        }),
        ..Default::default()
    };
    let error =
        vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP).expect_err("default above max");
    assert!(error
        .to_string()
        .contains("limits.hostFunctions.maxTimeoutMs"));
}

#[test]
fn rejects_zero_buffer_cap() {
    let config = VmLimitsConfig {
        js_runtime: Some(JsRuntimeLimitsConfig {
            captured_output_limit_bytes: Some(0),
            ..Default::default()
        }),
        ..Default::default()
    };
    let error =
        vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP).expect_err("zero buffer cap");
    assert!(error.to_string().contains("captured_output_limit_bytes"));
}

#[test]
fn rejects_per_group_threads_above_vm_concurrent_threads() {
    let config = VmLimitsConfig {
        wasm: Some(WasmLimitsConfig {
            max_threads: Some(5),
            max_concurrent_threads: Some(4),
            ..Default::default()
        }),
        ..Default::default()
    };
    let error = vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP)
        .expect_err("per-group thread maximum above VM aggregate rejected");
    assert!(error.to_string().contains("max_threads"));
    assert!(error.to_string().contains("max_concurrent_threads"));
}

#[test]
fn bridge_budgets_are_typed_positive_and_independent() {
    let defaults = vm_limits_from_config(None, SIDECAR_FRAME_CAP).unwrap();
    assert_eq!(defaults.http.max_chunk_size_line_bytes, 16416);
    assert_eq!(defaults.http.max_pending_response_bytes, 262144);
    assert_eq!(defaults.js_runtime.max_readline_history_entries, 1024);
    let config: VmLimitsConfig = serde_json::from_value(json!({
        "http": {"maxChunkSizeLineBytes":32768,"maxPendingResponseBytes":524288},
        "jsRuntime":{"maxReadlineHistoryEntries":2048}
    }))
    .unwrap();
    let limits = vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP).unwrap();
    assert_eq!(limits.http.max_chunk_size_line_bytes, 32768);
    assert_eq!(limits.http.max_pending_response_bytes, 524288);
    assert_eq!(limits.js_runtime.max_readline_history_entries, 2048);
    assert_eq!(
        limits.http.max_fetch_response_bytes,
        defaults.http.max_fetch_response_bytes
    );
    assert_eq!(
        vm_limits_from_config(None, SIDECAR_FRAME_CAP).unwrap(),
        defaults
    );
    for (group, key) in [
        ("http", "maxChunkSizeLineBytes"),
        ("http", "maxPendingResponseBytes"),
        ("jsRuntime", "maxReadlineHistoryEntries"),
    ] {
        for invalid in [0, 1_u64 << 53] {
            let value = json!({group:{key:invalid}});
            let config: VmLimitsConfig = serde_json::from_value(value.clone()).unwrap();
            let error = vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP).unwrap_err();
            assert!(error.to_string().contains(key), "{error}");
            let create: agentos_vm_config::CreateVmConfig =
                serde_json::from_value(json!({"limits":value})).unwrap();
            assert!(create
                .validate(SIDECAR_FRAME_CAP)
                .unwrap_err()
                .to_string()
                .contains(key));
        }
    }
}

#[test]
fn reactor_overrides_have_shared_positive_safe_range() {
    let defaulted = vm_limits_from_config(None, SIDECAR_FRAME_CAP).unwrap();
    let empty: VmLimitsConfig = serde_json::from_value(json!({"reactor": {}})).unwrap();
    assert_eq!(
        vm_limits_from_config(Some(&empty), SIDECAR_FRAME_CAP).unwrap(),
        defaulted
    );
    let config: VmLimitsConfig =
        serde_json::from_value(json!({"reactor": {"operationDeadlineMs": 500}})).unwrap();
    assert_eq!(
        vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP)
            .unwrap()
            .reactor
            .operation_deadline_ms,
        500
    );
    for field in [
        "maxCapabilities",
        "maxReadyHandles",
        "maxTasks",
        "workQuantum",
        "byteQuantum",
        "maxHandleCommands",
        "maxHandleCommandBytes",
        "maxBridgeCalls",
        "maxBridgeRequestBytes",
        "maxBridgeResponseBytes",
        "maxAsyncCompletions",
        "maxAsyncCompletionBytes",
        "maxBlockingJobs",
        "maxBlockingBytes",
        "perHandleOperationQuantum",
        "acceptQuantum",
        "datagramQuantum",
        "completionQuantum",
        "signalQuantum",
        "shutdownDeadlineMs",
        "operationDeadlineMs",
    ] {
        for value in [9_007_199_254_740_992_u64, u64::MAX, 0] {
            let config: VmLimitsConfig =
                serde_json::from_value(json!({"reactor": {field: value}})).unwrap();
            let error = vm_limits_from_config(Some(&config), SIDECAR_FRAME_CAP)
                .unwrap_err()
                .to_string();
            assert!(
                error.contains(&format!("limits.reactor.{field}")),
                "{error}"
            );
            if value != 0 {
                assert!(
                    error.contains("positive JavaScript-safe integer"),
                    "{error}"
                );
            }
        }
    }
}
