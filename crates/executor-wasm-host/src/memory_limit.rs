//! Guest linear-memory limits and their ledger admission, shared so both
//! engines cap, reserve, and report guest memory the same way.

use crate::backend::HostServiceError;
use agentos_driver_tokio::accounting::{Reservation, ResourceClass, ResourceLedger};
use agentos_executor_wasm_abi::WasmExecutionLimits;
use serde_json::{Map, Value};

/// Per-memory linear-memory cap for a request that configures none. Matches
/// the kernel's default `limits.resources.maxWasmMemoryBytes`.
pub const DEFAULT_MAX_WASM_MEMORY_BYTES: usize = 128 * 1024 * 1024;

/// The per-memory linear-memory cap the request configures, or the default.
pub fn max_memory_bytes(limits: &WasmExecutionLimits) -> Result<usize, HostServiceError> {
    limits
        .max_memory_bytes
        .map(usize::try_from)
        .transpose()
        .map_err(|_| {
            HostServiceError::new(
                "ERR_AGENTOS_WASM_LIMIT_CONFIG",
                "limits.resources.maxWasmMemoryBytes does not fit this platform",
            )
            .with_details(serde_json::json!({
                "limitName": "limits.resources.maxWasmMemoryBytes",
            }))
        })
        .map(|value| value.unwrap_or(DEFAULT_MAX_WASM_MEMORY_BYTES))
}

/// Reserve `bytes`, the most memory a guest can allocate, against the VM's
/// and the process's WebAssembly memory ledgers
/// (`runtime.resources.maxWasmMemoryBytes`) before the guest runs.
///
/// The ledger warns once usage nears its limit
/// (`WARN_AGENTOS_RESOURCE_NEAR_LIMIT`). A guest that does not fit fails
/// admission with `ERR_AGENTOS_WASM_AGGREGATE_MEMORY_LIMIT`; `details` adds
/// the engine's breakdown of `bytes` to that error. Dropping the reservation
/// releases it.
pub fn reserve_guest_memory(
    resources: &ResourceLedger,
    bytes: usize,
    details: Map<String, Value>,
) -> Result<Reservation, HostServiceError> {
    resources
        .reserve(ResourceClass::WasmMemoryBytes, bytes)
        .map_err(|error| {
            let mut all = Map::new();
            all.insert(
                String::from("limitName"),
                Value::from("limits.resources.maxWasmMemoryBytes"),
            );
            all.insert(String::from("limit"), Value::from(error.limit));
            all.insert(String::from("observed"), Value::from(bytes));
            all.extend(details);
            HostServiceError::new("ERR_AGENTOS_WASM_AGGREGATE_MEMORY_LIMIT", error.to_string())
                .with_details(Value::Object(all))
        })
}
