//! The shared guest-memory cap and its ledger admission.

use agentos_driver_tokio::accounting::{ResourceClass, ResourceLedger, ResourceLimit};
use agentos_executor_wasm_abi::WasmExecutionLimits;
use agentos_executor_wasm_host::{
    max_memory_bytes, reserve_guest_memory, DEFAULT_MAX_WASM_MEMORY_BYTES,
};
use serde_json::{Map, Value};

fn ledger(limit: usize) -> ResourceLedger {
    ResourceLedger::root(
        "guest-memory-test",
        [(
            ResourceClass::WasmMemoryBytes,
            ResourceLimit::new(limit, "runtime.resources.maxWasmMemoryBytes"),
        )],
    )
}

#[test]
fn unset_limit_uses_the_kernel_default() {
    assert_eq!(
        max_memory_bytes(&WasmExecutionLimits::default()).unwrap(),
        DEFAULT_MAX_WASM_MEMORY_BYTES
    );
    let configured = WasmExecutionLimits {
        max_memory_bytes: Some(65_536),
        ..WasmExecutionLimits::default()
    };
    assert_eq!(max_memory_bytes(&configured).unwrap(), 65_536);
}

#[test]
fn reservation_charges_until_dropped() {
    let resources = ledger(1024);
    let reservation = reserve_guest_memory(&resources, 1024, Map::new()).unwrap();
    assert_eq!(resources.usage(ResourceClass::WasmMemoryBytes).used, 1024);
    drop(reservation);
    assert_eq!(resources.usage(ResourceClass::WasmMemoryBytes).used, 0);
    assert!(resources.integrity_ok());
}

#[test]
fn full_ledger_fails_admission_with_a_typed_error_and_charges_nothing() {
    let resources = ledger(1024);
    let held = reserve_guest_memory(&resources, 1000, Map::new()).unwrap();
    let error = reserve_guest_memory(
        &resources,
        100,
        Map::from_iter([(String::from("linearMemoryBytes"), Value::from(100))]),
    )
    .unwrap_err();
    assert_eq!(error.code, "ERR_AGENTOS_WASM_AGGREGATE_MEMORY_LIMIT");
    assert!(
        error
            .message
            .contains("raise runtime.resources.maxWasmMemoryBytes"),
        "{}",
        error.message
    );
    let details = error.details.expect("limit details");
    assert_eq!(details["limitName"], "limits.resources.maxWasmMemoryBytes");
    assert_eq!(details["limit"], 1024);
    assert_eq!(details["observed"], 100);
    assert_eq!(details["linearMemoryBytes"], 100);
    assert_eq!(resources.usage(ResourceClass::WasmMemoryBytes).used, 1000);
    drop(held);
    assert_eq!(resources.usage(ResourceClass::WasmMemoryBytes).used, 0);
}
