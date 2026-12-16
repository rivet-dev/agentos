import { execFileSync, spawn as spawnChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import {
	join,
	posix as posixPath,
	resolve as resolveHostPath,
} from "node:path";
import { setImmediate } from "node:timers";
import { fileURLToPath } from "node:url";
import type {
	MountConfigJsonObject,
	MountConfigJsonValue,
	NativeMountPluginDescriptor,
} from "./descriptors.js";
import {
	checkExecutionCpuLimit,
	checkExecutionTimingMitigation,
} from "./execution-options.js";
import type { ReactorLimitsConfig } from "./generated/ReactorLimitsConfig.js";
import * as executionProtocol from "./generated-protocol.js";
import {
	type HostFunction,
	type HostFunctionCollections,
	type HostFunctionSchemas,
	hostFunctionDescription,
	type ResolvedHostFunctions,
	resolveHostFunctions,
} from "./host-functions.js";
import { zodToJsonSchema } from "./host-functions-zod.js";
import { handleJsBridgeCall } from "./js-bridge-handler.js";
import type {
	CodeEvaluationResult,
	CodeExecutionResult,
	ContextDescriptor,
	ExecutionSignal,
	InlineExecutionOptions,
	JavaScriptEvaluationOptions,
	JavaScriptExecutionOptions,
	JsonValue,
	LanguageExecutionOptions,
	LanguageSpawnOptions,
	NpmPackageInstallOptions,
	NpmProjectInstallOptions,
	OutputReplay,
	ProcessDescriptor,
	ProcessExit,
	ProcessOutputEvent,
	ProcessSpawnOptions,
	PythonInstallOptions,
	TypeScriptCheckOptions,
	TypeScriptCheckResult,
	TypeScriptDiagnostic,
	TypeScriptEvaluationOptions,
	TypeScriptExecutionOptions,
	TypeScriptFileExecutionOptions,
} from "./language-execution.js";
import { parseAgentOsOptions } from "./options-schema.js";
import {
	type ReplayReadOptions,
	replayPage,
	replayPageLimits,
	replayWirePageLimits,
} from "./output-replay.js";
import { buildProcessForest } from "./process-forest.js";
import type { LivePackageAcquisitionSource } from "./request-payloads.js";
import type {
	ConnectTerminalOptions,
	Kernel,
	KernelExecOptions,
	KernelExecResult,
	ProcessInfo as KernelProcessInfo,
	KernelSpawnOptions,
	ManagedProcess,
	OpenShellOptions,
	Permissions,
	ShellHandle,
	VirtualFileSystem,
	VirtualStat,
} from "./runtime-compat.js";
import {
	type AgentOsSandboxInput,
	getSandboxDisposeHooks,
	resolveSandboxOptions,
} from "./sandbox.js";
import { resolveSidecarBinary } from "./sidecar/binary.js";
import { findCargoBinary, resolveCargoBinary } from "./sidecar/cargo.js";
import { SidecarRejectedError } from "./sidecar-errors.js";
import type { CreateVmConfig, VmUserConfig } from "./vm-config.js";

export type {
	MountConfigJsonObject,
	MountConfigJsonPrimitive,
	MountConfigJsonValue,
	NativeMountPluginDescriptor,
} from "./descriptors.js";
export type { ConnectTerminalOptions } from "./runtime-compat.js";

const SHELL_DISPOSE_TIMEOUT_MS = 5_000;
const PROCESS_REGISTRY_LIMIT = 1024;
const TERMINAL_LIMIT = 1024;

async function waitForTrackedExitPromises(
	promises: Promise<unknown>[],
	timeoutMs: number,
): Promise<void> {
	if (promises.length === 0) {
		return;
	}
	await Promise.race([
		Promise.allSettled(promises).then(() => undefined),
		new Promise<void>((resolve) => {
			setTimeout(resolve, timeoutMs);
		}),
	]);
}

/** Process tree node using the same descriptor shape as process.get/list. */
export interface ProcessTreeNode extends ProcessDescriptor {
	ppid?: number;
	children: ProcessTreeNode[];
}

/** A directory entry with metadata. */
export interface DirEntry {
	/** Absolute path to the entry. */
	path: string;
	type: "file" | "directory" | "symlink";
	size: number;
}

/** One immediate child returned by a single readdirEntries operation. */
export interface ReaddirEntry {
	name: string;
	isDirectory: boolean;
	isSymbolicLink: boolean;
}

/** Fully buffered request to an HTTP service listening inside the VM. */
export interface HttpRequest {
	port: number;
	path: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string | Uint8Array;
}

/** Fully buffered HTTP response from a service inside the VM. */
export interface HttpResponse {
	status: number;
	statusText: string;
	headers: Record<string, string>;
	body: Uint8Array;
}

function headersToRecord(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {};
	headers.forEach((value, name) => {
		result[name] = value;
	});
	return result;
}

export interface ProcessOutput {
	sequence?: number;
	timestampMs?: number;
	pid: number;
	stream: "stdout" | "stderr";
	data: Uint8Array;
}

export interface ShellData {
	shellId: string;
	data: Uint8Array;
}

export interface ShellExit {
	exitSignal?: number;
	shellId: string;
	exitCode: number;
}

/** Sanitized live mount metadata. Plugin configuration is never exposed. */
export interface MountInfo {
	path: string;
	kind: string;
	readOnly: boolean;
}

export interface ExportRootFilesystemOptions {
	/** Maximum serialized snapshot bytes returned to this caller. */
	maxBytes: number;
}

/** Portable, sidecar-owned dynamic mount descriptor. */
export interface DynamicMountDescriptor {
	path: string;
	plugin: NativeMountPluginDescriptor;
	readOnly?: boolean;
}

/** Callback-free options accepted by the portable openShell API. */
export type ShellOptions = Omit<OpenShellOptions, "onStderr">;

/** Options for readdirRecursive(). */
export interface ReaddirRecursiveOptions {
	/** Maximum depth to recurse (0 = only immediate children). */
	maxDepth?: number;
	/** Directory names to skip. */
	exclude?: string[];
}

/** Entry for batch write operations. */
export interface BatchWriteEntry {
	path: string;
	content: string | Uint8Array;
}

/** Result of a single file in a batch write. */
export interface BatchWriteResult {
	path: string;
	success: boolean;
	error?: string;
}

/** Result of a single file in a batch read. */
export interface BatchReadResult {
	path: string;
	content: Uint8Array | null;
	error?: string;
}

/**
 * The hosted actor accepts only URL sources; embedded Core also accepts trusted
 * paths. A `registry` source names a package in an agentOS release manifest and
 * is resolved by this host process to a digest-pinned `url` source.
 */
export type SoftwarePackageSource =
	| { type: "url"; url: string; expectedDigest?: string }
	| { type: "path"; path: string; expectedDigest?: string }
	| { type: "registry"; name: string; version?: string };

/**
 * Trusted limits for URL package downloads, which the sidecar performs on the
 * host. Omitted fields use the sidecar defaults.
 */
export interface PackageResolverOptions {
	/** Raw source URL byte budget; default 4096. Redirect policy is independent. */
	maxSourceUrlBytes?: number;
	/** Maximum `.aospkg` size in bytes. */
	maxPackageBytes?: number;
	/** Whole-download timeout in milliseconds. */
	downloadTimeoutMs?: number;
	/** Connect timeout in milliseconds. */
	connectTimeoutMs?: number;
	/** Maximum redirects to follow (at most 16). */
	maxRedirects?: number;
	/**
	 * Allow plain `http://` package URLs on loopback addresses, for local
	 * mirrors and tests. Defaults to `false`.
	 */
	allowInsecureLocalHttp?: boolean;
}

export interface InstalledSoftware {
	packageId: string;
	digest: string;
	sizeBytes: bigint;
	packageName: string;
	version: string;
	commands: string[];
}

import {
	OPT_AGENTOS_ROOT,
	type PackageDescriptor,
	type SoftwarePackageRef,
	tryReadAgentosPackageManifest,
} from "./agentos-package.js";
import { getBaseEnvironment } from "./base-filesystem.js";
import { CronManager } from "./cron/cron-manager.js";
import type { ScheduleDriver } from "./cron/schedule-driver.js";
import { TimerScheduleDriver } from "./cron/timer-driver.js";
import type {
	CronEvent,
	CronEventHandler,
	CronJob,
	CronJobInfo,
	CronJobOptions,
} from "./cron/types.js";
import { resolveDefaultSoftware } from "./default-software.js";
import {
	type FilesystemEntry,
	snapshotVirtualFilesystem,
	sortFilesystemEntries,
} from "./filesystem-snapshot.js";
import { createHostDirBackend } from "./host-dir-mount.js";
import {
	type LocalCompatMount,
	serializeMountConfigForSidecar,
} from "./js-bridge.js";
import {
	createSnapshotExport,
	type LayerStore,
	type OverlayFilesystemMode,
	type RootSnapshotExport,
	type SnapshotLayerHandle,
} from "./layers.js";
import type { SoftwareInput, SoftwareRoot } from "./packages.js";
import type { PermissionTier } from "./runtime.js";
import { createNodeHostNetworkAdapter } from "./runtime-compat.js";
import { serializePermissionsForSidecar } from "./sidecar/permissions.js";
import {
	type AgentOsSidecarClient,
	type AgentOsSidecarPlacement,
	type AgentOsSidecarSessionBootstrap,
	type AgentOsSidecarSessionHandle,
	type AgentOsSidecarTransport,
	type AgentOsSidecarVmBootstrap,
	type AgentOsSidecarVmHandle,
	type AuthenticatedSession,
	type CreatedVm,
	createAgentOsSidecarClient,
	type RootFilesystemEntry,
	SidecarKernelProxy,
	type SidecarMountDescriptor,
	type SidecarPermissionsPolicy,
	SidecarProcess,
	type SidecarRegisteredHostCallbackDefinition,
	type SidecarRequestFrame,
	type SidecarResponsePayload,
	serializeRootFilesystemForSidecar,
	toSidecarSignalName,
} from "./sidecar/rpc-client.js";
import {
	resolveRegistrySoftware,
	type SoftwareRegistryOptions,
} from "./software-registry.js";

export interface AgentOsSharedSidecarOptions {
	pool?: string;
	runtime?: AgentOsSidecarRuntimeConfig;
}

export interface AgentOsCreateSidecarOptions {
	sidecarId?: string;
	runtime?: AgentOsSidecarRuntimeConfig;
}

/** Process-wide runtime settings applied when the native sidecar starts. */
export interface AgentOsSidecarRuntimeConfig {
	/** Process-wide budget for admitted blocking operation bytes. */
	blocking?: { maxQueuedBytes?: number };
	/** Enforced protocol admission and terminal-response reservations. Defaults remain unchanged. */
	protocol?: {
		maxInFlightRequests?: number;
		maxTerminalFrames?: number;
		maxTerminalBytes?: number;
		maxControlFrames?: number;
		maxControlBytes?: number;
	};
	executor?: {
		/** Sidecar-wide ceiling for live guest executors (one per live guest process). Omit to use the sidecar default of 4,096. Over the limit, starts fail with `ERR_AGENTOS_VM_EXECUTOR_LIMIT`. */
		maxActiveVms?: number;
	};
}

export type AgentOsSidecarConfig =
	| {
			kind: "shared";
			pool?: string;
			runtime?: AgentOsSidecarRuntimeConfig;
	  }
	| { kind: "explicit"; handle: AgentOsSidecar };

export interface AgentOsSidecarDescription {
	sidecarId: string;
	placement: AgentOsSidecarPlacement;
	state: "ready" | "disposing" | "disposed";
	activeVmCount: number;
}

interface InProcessSidecarVmAdmin {
	dispose(): Promise<void>;
}

interface AgentOsSidecarVmLease<TVmAdmin extends InProcessSidecarVmAdmin> {
	sidecar: AgentOsSidecar;
	session: AgentOsSidecarSessionHandle;
	vm: AgentOsSidecarVmHandle;
	admin: TVmAdmin;
	dispose(): Promise<void>;
}

interface HostMountInfo {
	vmPath: string;
	hostPath: string;
	readOnly: boolean;
}

interface AgentOsVmAdmin extends InProcessSidecarVmAdmin {
	kernel: Kernel;
	rootView: VirtualFileSystem;
	hostMounts: HostMountInfo[];
	env: Record<string, string>;
	sidecarMounts: SidecarMountDescriptor[];
	sidecarPermissions: SidecarPermissionsPolicy | undefined;
	commandPermissions: Record<string, PermissionTier>;
	loopbackExemptPorts: number[] | undefined;
	sidecarClient: SidecarProcess;
	sidecarSession: AuthenticatedSession;
	sidecarVm: CreatedVm;
	snapshotRootFilesystem?: (maxBytes: number) => Promise<RootSnapshotExport>;
	hostFunctions: ResolvedHostFunctions[];
	hostFunctionReference: string;
}

interface ShellEntry {
	handle: ShellHandle;
	dataHandlers: Set<(event: ShellData) => void>;
	stderrHandlers: Set<(event: ShellData) => void>;
	exitHandlers: Set<(event: ShellExit) => void>;
	exitPromise: Promise<ShellExit>;
}

export type RootLowerInput =
	| { kind: "bundled-base-filesystem" }
	| RootSnapshotExport;

export interface OverlayRootFilesystemConfig {
	type?: "overlay";
	mode?: OverlayFilesystemMode;
	disableDefaultBaseLayer?: boolean;
	lowers?: RootLowerInput[];
}

/** Declarative sidecar-native root filesystem. */
export interface NativeRootFilesystemConfig {
	type: "native";
	plugin: NativeMountPluginDescriptor;
	readOnly?: boolean;
}

export type RootFilesystemConfig =
	| OverlayRootFilesystemConfig
	| NativeRootFilesystemConfig;

/** Temporary local VM-scoped SQLite storage. */
export type VmSqliteConfig = { type: "sqlite_file"; path: string };

/**
 * Compatibility path for arbitrary caller-supplied filesystems.
 * This maps to the sidecar `js_bridge` plugin during the migration.
 */
export interface PlainMountConfig {
	/** Path inside the VM to mount at. */
	path: string;
	/** The filesystem driver to mount. */
	driver: VirtualFileSystem;
	/** Filesystem type exposed through guest mount discovery. */
	guestFstype?: string;
	/** Source name exposed through guest mount discovery. */
	guestSource?: string;
	/** If true, write operations throw EROFS. */
	readOnly?: boolean;
}

/** Declarative native mount configuration that the sidecar can serialize. */
export interface NativeMountConfig {
	path: string;
	plugin: NativeMountPluginDescriptor;
	/** Filesystem type exposed through guest mount discovery. */
	guestFstype?: string;
	/** Source name exposed through guest mount discovery. */
	guestSource?: string;
	readOnly?: boolean;
}

export interface OverlayMountConfig {
	path: string;
	filesystem: {
		type: "overlay";
		store: LayerStore;
		mode?: OverlayFilesystemMode;
		lowers: SnapshotLayerHandle[];
	};
}

export type MountConfig =
	| PlainMountConfig
	| NativeMountConfig
	| OverlayMountConfig;

/**
 * Operator-tunable runtime limits for a VM. Every field is optional; unset fields fall back to
 * built-in defaults that match the runtime's historical hardcoded constants, so behavior is
 * unchanged unless a value is overridden. All values are JSON-serializable integers and are
 * forwarded to the sidecar in the typed create-VM JSON config. Unknown, negative, or
 * non-integer values are rejected by the sidecar before VM construction.
 */
export interface AgentOsLimits {
	/** Maximum package-owned filesystem leaves projected into one VM. */
	agentosPackages?: { maxMounts?: number };
	/** Explicit reactor overrides; omitted fields use sidecar-owned defaults. */
	reactor?: ReactorLimitsConfig;
	/** Kernel resource limits (processes, FDs, sockets, filesystem bytes, WASM caps, etc.). */
	resources?: {
		cpuCount?: number;
		maxProcesses?: number;
		maxOpenFds?: number;
		maxPipes?: number;
		maxPtys?: number;
		maxSockets?: number;
		maxConnections?: number;
		maxSocketBufferedBytes?: number;
		maxSocketDatagramQueueLen?: number;
		maxFilesystemBytes?: number;
		maxInodeCount?: number;
		maxBlockingReadMs?: number;
		maxPreadBytes?: number;
		maxFdWriteBytes?: number;
		maxProcessArgvBytes?: number;
		maxProcessEnvBytes?: number;
		maxReaddirEntries?: number;
		maxWasmMemoryBytes?: number;
		maxWasmStackBytes?: number;
	};
	/** HTTP body buffering limits. */
	http?: {
		/** Cap on `vm.httpRequest()` buffered response bodies. Must be <= the sidecar wire frame cap. */
		maxFetchResponseBytes?: number;
		maxChunkSizeLineBytes?: number;
		maxPendingResponseBytes?: number;
	};
	/** TLS plaintext buffering limits. */
	tls?: {
		maxBufferedBytes?: number;
	};
	/** Host function registration and invocation limits. */
	hostFunctions?: {
		defaultTimeoutMs?: number;
		maxTimeoutMs?: number;
		maxRegisteredCollections?: number;
		maxRegisteredFunctionsPerVm?: number;
		maxFunctionsPerCollection?: number;
		maxSchemaBytes?: number;
		maxExamplesPerFunction?: number;
		maxExampleInputBytes?: number;
	};
	/** Mount plugin manifest size limits. */
	plugins?: {
		maxPersistedManifestBytes?: number;
		maxPersistedManifestFileBytes?: number;
	};
	/** Local SQLite result materialization limit. */
	sqlite?: {
		maxResultBytes?: number;
	};
	/** Guest JavaScript runtime buffering limits. */
	jsRuntime?: {
		maxReadlineHistoryEntries?: number;
		v8HeapLimitMb?: number;
		/** Local node:v8 operation cap; omitted preserves the bridge-size cap. */
		v8SerializationLimitBytes?: number;
		/** Per-Blob/File byte ceiling. Defaults to64MiB; cannot exceed the configured V8 heap. */
		maxBlobBytes?: number;
		syncRpcWaitTimeoutMs?: number;
		cpuTimeLimitMs?: number;
		wallClockLimitMs?: number;
		importCacheMaterializeTimeoutMs?: number;
		capturedOutputLimitBytes?: number;
		stdinBufferLimitBytes?: number;
		eventPayloadLimitBytes?: number;
		v8IpcMaxFrameBytes?: number;
	};
	/** Guest Python runtime limits. */
	python?: {
		outputBufferMaxBytes?: number;
		executionTimeoutMs?: number;
		maxOldSpaceMb?: number;
		vfsRpcTimeoutMs?: number;
	};
	/** Guest WASM runtime limits. */
	wasm?: {
		maxModuleFileBytes?: number;
		capturedOutputLimitBytes?: number;
		syncReadLimitBytes?: number;
		prewarmTimeoutMs?: number;
		runnerHeapLimitMb?: number;
		activeCpuTimeLimitMs?: number;
		wallClockLimitMs?: number;
		deterministicFuel?: number;
		/** Maximum threads, including the initial thread, for the explicit Wasmtime threaded backend. */
		maxThreads?: number;
		/** Maximum threads reserved by all concurrent threaded WASM processes in this VM. */
		maxConcurrentThreads?: number;
	};
	/** Completed language-execution retention and live execution warning threshold. */
	execution?: {
		completedTtlMs?: number;
		maxCompletedExecutions?: number;
		liveExecutionWarningThreshold?: number;
	};
	/** Process spawn, I/O, and lifecycle-event backlog limits. */
	process?: {
		maxSpawnFileActions?: number;
		maxSpawnFileActionBytes?: number;
		pendingStdinBytes?: number;
		pendingEventCount?: number;
		pendingEventBytes?: number;
		maxPendingChildSyncCount?: number;
		maxPendingChildSyncBytes?: number;
	};
}

/**
 * A near-capacity warning for one bounded limit (a queue/buffer, a saturating
 * resource cap, or a memory envelope) inside the VM runtime. Delivered the moment
 * usage crosses the runtime's warning threshold (~80%), once per crossing — the
 * runtime applies edge-triggering + hysteresis, so this never spams.
 */
export interface LimitWarning {
	/** Stable limit name, e.g. `"javascript_event_channel"` or `"vm_open_fds"`. */
	limit: string;
	/** Limit class: `"queue"`, `"resource"`, or `"memory"`. */
	category: string;
	/** Current observed usage. */
	observed: number;
	/** Configured capacity. */
	capacity: number;
	/** Observed fill as a percentage of capacity (0–100). */
	fillPercent: number;
}

export type LimitWarningHandler = (warning: LimitWarning) => void;

/**
 * Public core VM options.
 *
 * Keep this interface in sync with
 * `packages/core/src/options-schema.ts::agentOsOptionsSchema`. The TypeScript
 * Rivet actor accepts this surface directly alongside ordinary actor options.
 */
export interface AgentOsOptions<
	HOST_FUNCTIONS extends HostFunctionSchemas = HostFunctionSchemas,
> {
	/** Initial virtual Linux credentials and account record. Defaults to `1000:1000` (`agentos`). */
	user?: VmUserConfig;
	/**
	 * Complete initial VM environment. Omission selects Core's base environment;
	 * an explicit empty object starts with an empty environment.
	 */
	environment?: Record<string, string>;
	/**
	 * Software to install in the VM: trusted local `{ packagePath }` files,
	 * registry packages by name (`{ registry: "git" }`), or `{ url, digest }`
	 * artifacts. Arrays are flattened, so meta-packages that export arrays of
	 * sub-packages work directly. Registry and URL entries are downloaded and
	 * verified on the host before `create()` resolves, and appear in
	 * `software.installed()`.
	 */
	software?: SoftwareInput[];
	/**
	 * Where registry entries resolve. Defaults to
	 * `https://releases.rivet.dev/agent-os/` (or `AGENTOS_SOFTWARE_REGISTRY_URL`)
	 * at this client's own release.
	 */
	softwareRegistry?: SoftwareRegistryOptions;
	/** Trusted download limits for registry and URL packages. */
	packageResolver?: PackageResolverOptions;
	/**
	 * Whether to auto-include Core's vendored default software bundle (`sh`,
	 * coreutils, and the standard CLI tools programs rely on) in addition to
	 * any `software` you pass. Defaults to `true`; set `false` for a bare VM with
	 * only the software you list explicitly. Entries already present in `software`
	 * are not duplicated.
	 */
	defaultSoftware?: boolean;
	/** Loopback ports to exempt from SSRF checks (for testing with host-side mock servers). */
	loopbackExemptPorts?: number[];
	/**
	 * Allowed Node.js builtins for guest Node processes.
	 * Defaults to the hardened builtin set used by the sidecar bridge.
	 */
	allowedNodeBuiltins?: string[];
	/** VM-wide default for standalone WASM commands. JavaScript remains on V8. */
	wasmBackend?: "v8" | "wasmtime" | "wasmtime-threads";
	/** Sidecar-owned permission defaults. The agentOS profile is used when omitted. */
	defaultsProfile?: "agent_os" | "secure";
	/**
	 * Opt in to a high-resolution monotonic guest clock (microsecond class)
	 * for guest Node processes. Default `false` keeps the security-oriented
	 * 1ms timer resolution — untrusted guest code should not get a precise
	 * timer (timing side channels). Enable only for trusted benchmarking or
	 * profiling workloads.
	 */
	highResolutionTime?: boolean;
	/**
	 * Guest entrypoints that boot from a V8 startup snapshot. For a guest
	 * `node <entry>` process whose entry is listed, every module the entry
	 * statically imports is evaluated once per sidecar, not once per process.
	 * Imported modules must be ES modules on a read-only host mount. Module
	 * top-level code then runs at snapshot time, so it must not capture
	 * per-process state such as `process.argv`, `process.env`, the time, or
	 * random values. See the module snapshots section of the JavaScript
	 * executor docs.
	 */
	snapshotEntrypoints?: string[];
	/** Durable SQLite storage for VM-owned filesystem and runtime state. */
	database?: VmSqliteConfig;
	/** Root filesystem configuration. Defaults to an overlay with the bundled base snapshot as its deepest lower. */
	rootFilesystem?: RootFilesystemConfig;
	/** Filesystems to mount at boot time. */
	mounts?: MountConfig[];
	/** External sandbox mounted into this VM with process hostFunctions. */
	sandbox?: AgentOsSandboxInput;
	/** Custom schedule driver for cron jobs. Defaults to TimerScheduleDriver. */
	scheduleDriver?: ScheduleDriver;
	/** Trusted host functions available to programs inside the VM. */
	hostFunctions?: HostFunctionCollections<HOST_FUNCTIONS>;
	/**
	 * Permission overrides for the sidecar-owned defaults profile. Omitted scopes
	 * keep that profile's policy. Both profiles allow VM-local networking and
	 * require an explicit grant for external networking and DNS, including
	 * model-provider endpoints.
	 */
	permissions?: Permissions;
	/**
	 * Sidecar placement for the VM. Defaults to the shared `default` pool.
	 * Pass an explicit sidecar handle to pin the VM to a caller-managed sidecar.
	 */
	sidecar?: AgentOsSidecarConfig;
	/**
	 * Operator-tunable runtime limits. Unset fields use built-in defaults that match the
	 * runtime's historical constants, so omitting this leaves behavior unchanged.
	 */
	limits?: AgentOsLimits;
	/**
	 * Called when a bounded limit inside the VM runtime approaches capacity
	 * (~80%, edge-triggered with hysteresis so it does not spam). Use it to alert
	 * on a slow consumer or a runaway guest before the limit is actually hit.
	 */
	onLimitWarning?: LimitWarningHandler;
}

export interface AgentOsRuntimeAdmin {
	kernel: Kernel;
	rootView: VirtualFileSystem;
	env: Record<string, string>;
	sidecar: AgentOsSidecar;
}

function toRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

interface NormalizedPackageRef {
	path: string;
}

function normalizePackageRef(value: unknown): NormalizedPackageRef | undefined {
	// The single package reference is `packagePath`: the packed `.aospkg` file
	// (registry-built packages export `{ packagePath }`), or a package dir for
	// local transition fixtures. A raw string is shorthand for the same path.
	if (typeof value === "string") {
		return { path: value };
	}
	const record = toRecord(value);
	if (typeof record.packagePath === "string") {
		return { path: record.packagePath };
	}
	if (typeof record.path === "string") {
		return { path: record.path };
	}
	// Recognizably-legacy shapes fail loudly: silently dropping a software
	// entry boots a VM with missing packages and no diagnostic.
	for (const legacy of ["packageTar", "packageDir", "dir"]) {
		if (typeof record[legacy] === "string") {
			throw new Error(
				`agentOS package ref uses removed field "${legacy}" (value: ${JSON.stringify(record[legacy])}); ` +
					"packages are referenced by a single `packagePath` — update the package " +
					"(rebuild @agentos-software/* dependencies) or pass { packagePath }",
			);
		}
	}
	return undefined;
}

type CreateTimeSoftware =
	| { kind: "path"; path: string }
	| { kind: "registry"; name: string; version?: string }
	| { kind: "url"; url: string; digest?: string };

// Every create-time entry must be recognized: silently dropping one would boot
// a VM without the package and with no diagnostic.
function classifySoftwareEntry(entry: unknown): CreateTimeSoftware {
	const ref = normalizePackageRef(entry);
	if (ref) return { kind: "path", path: ref.path };
	const record = toRecord(entry);
	if (typeof record.registry === "string") {
		if (record.version !== undefined && typeof record.version !== "string") {
			throw new Error(
				`agentOS \`software\` registry entry "${record.registry}" has a non-string version; pass { registry, version: "0.4.2" }`,
			);
		}
		return {
			kind: "registry",
			name: record.registry,
			...(record.version !== undefined
				? { version: record.version as string }
				: {}),
		};
	}
	if (typeof record.url === "string") {
		if (record.digest !== undefined && typeof record.digest !== "string") {
			throw new Error(
				`agentOS \`software\` URL entry ${record.url} has a non-string digest; pass { url, digest: "sha256:<64 lowercase hex>" }`,
			);
		}
		return {
			kind: "url",
			url: record.url,
			...(record.digest !== undefined
				? { digest: record.digest as string }
				: {}),
		};
	}
	throw new Error(
		`agentOS \`software\` entry is not a package ref (got ${entry === null ? "null" : typeof entry}); pass { packagePath }, { registry: "<name>" }, or { url, digest }`,
	);
}

function packageResolverWireOptions(
	options: PackageResolverOptions | undefined,
): {
	max_package_bytes?: bigint;
	max_source_url_bytes?: bigint;
	download_timeout_ms?: bigint;
	connect_timeout_ms?: bigint;
	max_redirects?: number;
	allow_insecure_local_http?: boolean;
} {
	if (!options) return {};
	return {
		...(options.maxPackageBytes !== undefined
			? { max_package_bytes: BigInt(options.maxPackageBytes) }
			: {}),
		...(options.maxSourceUrlBytes !== undefined
			? { max_source_url_bytes: BigInt(options.maxSourceUrlBytes) }
			: {}),
		...(options.downloadTimeoutMs !== undefined
			? { download_timeout_ms: BigInt(options.downloadTimeoutMs) }
			: {}),
		...(options.connectTimeoutMs !== undefined
			? { connect_timeout_ms: BigInt(options.connectTimeoutMs) }
			: {}),
		...(options.maxRedirects !== undefined
			? { max_redirects: options.maxRedirects }
			: {}),
		...(options.allowInsecureLocalHttp !== undefined
			? { allow_insecure_local_http: options.allowInsecureLocalHttp }
			: {}),
	};
}

const CLOSED_SHELL_ID_RETENTION_LIMIT = 2048;

class BoundedSet<T, V = undefined> {
	readonly limit: number;
	#entries = new Map<T, V | undefined>();

	constructor(limit: number) {
		if (!Number.isInteger(limit) || limit <= 0) {
			throw new Error(`BoundedSet limit must be a positive integer: ${limit}`);
		}
		this.limit = limit;
	}

	add(value: T, associated?: V): void {
		if (this.#entries.has(value)) {
			this.#entries.delete(value);
		}
		this.#entries.set(value, associated);
		if (this.#entries.size <= this.limit) {
			return;
		}
		const oldest = this.#entries.keys().next();
		if (!oldest.done) {
			this.#entries.delete(oldest.value);
		}
	}

	has(value: T): boolean {
		return this.#entries.has(value);
	}

	get(value: T): V | undefined {
		return this.#entries.get(value);
	}

	delete(value: T): boolean {
		return this.#entries.delete(value);
	}

	get size(): number {
		return this.#entries.size;
	}
}

function isOverlayMountConfig(
	config: MountConfig,
): config is OverlayMountConfig {
	return "filesystem" in config;
}

function isNativeMountConfig(config: MountConfig): config is NativeMountConfig {
	return "plugin" in config;
}

interface HostDirMountPluginConfig {
	hostPath: string;
	readOnly?: boolean;
}

interface SandboxAgentMountPluginConfig {
	baseUrl: string;
	token?: string;
	headers?: Record<string, string>;
	basePath?: string;
	timeoutMs?: number;
	maxFullReadBytes?: number;
}

interface S3MountPluginCredentials {
	accessKeyId: string;
	secretAccessKey: string;
}

interface GoogleDriveMountPluginCredentials {
	clientEmail: string;
	privateKey: string;
}

interface S3MountPluginConfig {
	bucket: string;
	prefix?: string;
	region?: string;
	credentials?: S3MountPluginCredentials;
	endpoint?: string;
	chunkSize?: number;
	inlineThreshold?: number;
}

interface GoogleDriveMountPluginConfig {
	credentials: GoogleDriveMountPluginCredentials;
	folderId: string;
	keyPrefix?: string;
	chunkSize?: number;
	inlineThreshold?: number;
}

function asMountConfigJsonObject(
	value: MountConfigJsonValue | undefined,
): MountConfigJsonObject {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as MountConfigJsonObject;
	}
	return {};
}

function getHostDirMountPluginConfig(
	config: MountConfigJsonValue | undefined,
): HostDirMountPluginConfig | null {
	const object = asMountConfigJsonObject(config);
	if (typeof object.hostPath !== "string") {
		return null;
	}

	const hostPathConfig: HostDirMountPluginConfig = {
		hostPath: object.hostPath,
	};
	if (typeof object.readOnly === "boolean") {
		hostPathConfig.readOnly = object.readOnly;
	}
	return hostPathConfig;
}

function getSandboxAgentMountPluginConfig(
	config: MountConfigJsonValue | undefined,
): SandboxAgentMountPluginConfig | null {
	const object = asMountConfigJsonObject(config);
	if (typeof object.baseUrl !== "string") {
		return null;
	}

	const sandboxConfig: SandboxAgentMountPluginConfig = {
		baseUrl: object.baseUrl,
	};
	if (typeof object.token === "string") {
		sandboxConfig.token = object.token;
	}
	if (typeof object.basePath === "string") {
		sandboxConfig.basePath = object.basePath;
	}
	if (typeof object.timeoutMs === "number") {
		sandboxConfig.timeoutMs = object.timeoutMs;
	}
	if (typeof object.maxFullReadBytes === "number") {
		sandboxConfig.maxFullReadBytes = object.maxFullReadBytes;
	}
	if (
		object.headers &&
		typeof object.headers === "object" &&
		!Array.isArray(object.headers)
	) {
		const headers = Object.entries(object.headers)
			.filter(([, value]) => typeof value === "string")
			.map(([name, value]) => [name, value as string]);
		if (headers.length > 0) {
			sandboxConfig.headers = Object.fromEntries(headers);
		}
	}

	return sandboxConfig;
}

function getS3MountPluginConfig(
	config: MountConfigJsonValue | undefined,
): S3MountPluginConfig | null {
	const object = asMountConfigJsonObject(config);
	if (typeof object.bucket !== "string") {
		return null;
	}

	const s3Config: S3MountPluginConfig = {
		bucket: object.bucket,
	};
	if (typeof object.prefix === "string") {
		s3Config.prefix = object.prefix;
	}
	if (typeof object.region === "string") {
		s3Config.region = object.region;
	}
	if (typeof object.endpoint === "string") {
		s3Config.endpoint = object.endpoint;
	}
	if (typeof object.chunkSize === "number") {
		s3Config.chunkSize = object.chunkSize;
	}
	if (typeof object.inlineThreshold === "number") {
		s3Config.inlineThreshold = object.inlineThreshold;
	}
	if (
		object.credentials &&
		typeof object.credentials === "object" &&
		!Array.isArray(object.credentials) &&
		typeof object.credentials.accessKeyId === "string" &&
		typeof object.credentials.secretAccessKey === "string"
	) {
		s3Config.credentials = {
			accessKeyId: object.credentials.accessKeyId,
			secretAccessKey: object.credentials.secretAccessKey,
		};
	}

	return s3Config;
}

function getGoogleDriveMountPluginConfig(
	config: MountConfigJsonValue | undefined,
): GoogleDriveMountPluginConfig | null {
	const object = asMountConfigJsonObject(config);
	if (typeof object.folderId !== "string") {
		return null;
	}
	if (
		!object.credentials ||
		typeof object.credentials !== "object" ||
		Array.isArray(object.credentials) ||
		typeof object.credentials.clientEmail !== "string" ||
		typeof object.credentials.privateKey !== "string"
	) {
		return null;
	}

	const googleDriveConfig: GoogleDriveMountPluginConfig = {
		credentials: {
			clientEmail: object.credentials.clientEmail,
			privateKey: object.credentials.privateKey,
		},
		folderId: object.folderId,
	};
	if (typeof object.keyPrefix === "string") {
		googleDriveConfig.keyPrefix = object.keyPrefix;
	}
	if (typeof object.chunkSize === "number") {
		googleDriveConfig.chunkSize = object.chunkSize;
	}
	if (typeof object.inlineThreshold === "number") {
		googleDriveConfig.inlineThreshold = object.inlineThreshold;
	}

	return googleDriveConfig;
}

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SIDECAR_BINARY = join(REPO_ROOT, "target/debug/agentos-sidecar");
const SIDECAR_BUILD_INPUTS = [
	join(REPO_ROOT, "Cargo.toml"),
	join(REPO_ROOT, "Cargo.lock"),
	join(REPO_ROOT, "crates/vm-host-interface"),
	join(REPO_ROOT, "crates/executor-v8-runtime"),
	join(REPO_ROOT, "crates/executor-contract"),
	join(REPO_ROOT, "crates/executor-node-v8"),
	join(REPO_ROOT, "crates/executor-python-v8-pyodide"),
	join(REPO_ROOT, "crates/executor-wasm-v8"),
	join(REPO_ROOT, "crates/vm-kernel"),
	join(REPO_ROOT, "crates/acp-protocol"),
	join(REPO_ROOT, "crates/sidecar"),
	join(REPO_ROOT, "crates/vm"),
	join(REPO_ROOT, "crates/vm/src/core"),
	join(REPO_ROOT, "crates/sidecar-protocol"),
	join(REPO_ROOT, "crates/executor-v8-runtime"),
	join(REPO_ROOT, "crates/executor-wasm-abi"),
	join(REPO_ROOT, "crates/vfs-core"),
	join(REPO_ROOT, "crates/vm-config"),
	join(REPO_ROOT, "packages/build-tools/bridge-src"),
	join(REPO_ROOT, "packages/build-tools/package.json"),
	join(REPO_ROOT, "packages/build-tools/scripts/build-v8-bridge.mjs"),
	join(REPO_ROOT, "packages/core/fixtures/base-filesystem.json"),
	join(REPO_ROOT, "packages/core/fixtures/base-filesystem.json"),
	join(REPO_ROOT, "pnpm-lock.yaml"),
] as const;
let ensuredSidecarBinary: string | null = null;

function collectConfiguredLowerPaths(
	config?: RootFilesystemConfig,
): Set<string> {
	const paths = new Set<string>();

	for (const lower of config?.type === "native" ? [] : (config?.lowers ?? [])) {
		if (lower.kind !== "snapshot-export") {
			continue;
		}
		for (const entry of lower.source.filesystem.entries) {
			paths.add(entry.path);
		}
	}

	return paths;
}

function createKernelBootstrapLower(
	config: RootFilesystemConfig | undefined,
	extraEntries: FilesystemEntry[] = [],
): RootSnapshotExport | null {
	if (config?.type === "native") return null;
	const existingPaths = collectConfiguredLowerPaths(config);
	// Only explicit caller entries are serialized here. Directory defaults and
	// the no-base environment sentinel belong to sidecar root construction.
	const entries = sortFilesystemEntries(extraEntries).filter(
		(entry) => !existingPaths.has(entry.path),
	);
	return entries.length > 0 ? createSnapshotExport(entries) : null;
}

function toSnapshotModeString(
	mode: number | undefined,
	kind: RootFilesystemEntry["kind"],
): string {
	const fallback =
		kind === "directory" ? 0o755 : kind === "symlink" ? 0o777 : 0o644;
	return `0${((mode ?? fallback) & 0o7777).toString(8)}`;
}

function convertSidecarRootSnapshotEntries(
	entries: RootFilesystemEntry[],
): FilesystemEntry[] {
	return entries.map((entry) => {
		const baseEntry: FilesystemEntry = {
			path: entry.path,
			type: entry.kind,
			mode: toSnapshotModeString(entry.mode, entry.kind),
			uid: entry.uid ?? 0,
			gid: entry.gid ?? 0,
		};

		if (entry.kind === "file") {
			return {
				...baseEntry,
				content: entry.content ?? "",
				encoding: entry.encoding ?? "utf8",
			};
		}

		if (entry.kind === "symlink") {
			if (entry.target === undefined) {
				throw new Error(
					`sidecar root snapshot for ${entry.path} is missing a symlink target`,
				);
			}
			return {
				...baseEntry,
				target: entry.target,
			};
		}

		return baseEntry;
	});
}

async function ensureSidecarBinary(): Promise<string> {
	// A published install has no in-repo Cargo workspace to build from: resolve
	// the override, an installed platform package, or a verified download.
	if (
		process.env.AGENTOS_SIDECAR_BIN ||
		!existsSync(join(REPO_ROOT, "Cargo.toml"))
	) {
		return resolveSidecarBinary();
	}
	if (
		ensuredSidecarBinary &&
		existsSync(ensuredSidecarBinary) &&
		!sidecarBinaryNeedsBuild()
	) {
		return ensuredSidecarBinary;
	}

	if (sidecarBinaryNeedsBuild()) {
		const cargoBinary = findCargoBinary();
		if (cargoBinary) {
			execFileSync(cargoBinary, ["build", "-q", "-p", "agentos-sidecar"], {
				cwd: REPO_ROOT,
				stdio: "pipe",
			});
		} else if (!existsSync(SIDECAR_BINARY)) {
			execFileSync(
				resolveCargoBinary(),
				["build", "-q", "-p", "agentos-sidecar"],
				{
					cwd: REPO_ROOT,
					stdio: "pipe",
				},
			);
		}
	}

	ensuredSidecarBinary = SIDECAR_BINARY;
	return ensuredSidecarBinary;
}

function sidecarBinaryNeedsBuild(): boolean {
	if (!existsSync(SIDECAR_BINARY)) {
		return true;
	}

	const binaryMtimeMs = statSync(SIDECAR_BINARY).mtimeMs;
	return SIDECAR_BUILD_INPUTS.some(
		(path) => existsSync(path) && latestMtimeMs(path) > binaryMtimeMs,
	);
}

function latestMtimeMs(path: string): number {
	const stats = statSync(path);
	if (!stats.isDirectory()) {
		return stats.mtimeMs;
	}

	let latest = stats.mtimeMs;
	for (const entry of readdirSync(path)) {
		latest = Math.max(latest, latestMtimeMs(join(path, entry)));
	}
	return latest;
}

async function resolveCompatLocalMounts(
	mounts?: MountConfig[],
): Promise<LocalCompatMount[]> {
	if (!mounts) {
		return [];
	}

	const resolved: LocalCompatMount[] = [];
	for (const mount of mounts) {
		if (isNativeMountConfig(mount)) {
			continue;
		}

		if (!isOverlayMountConfig(mount)) {
			resolved.push({
				path: posixPath.normalize(mount.path),
				fs: mount.driver,
				readOnly: mount.readOnly ?? false,
			});
			continue;
		}

		const mode = mount.filesystem.mode ?? "ephemeral";
		const fs =
			mode === "read-only"
				? mount.filesystem.store.createOverlayFilesystem({
						mode: "read-only",
						lowers: mount.filesystem.lowers,
					})
				: mount.filesystem.store.createOverlayFilesystem({
						upper: await mount.filesystem.store.createWritableLayer(),
						lowers: mount.filesystem.lowers,
					});

		resolved.push({
			path: posixPath.normalize(mount.path),
			fs,
			readOnly: mode === "read-only",
		});
	}

	return resolved;
}

function collectSidecarMountPlan(options: { mounts?: MountConfig[] }): {
	sidecarMounts: Array<ReturnType<typeof serializeMountConfigForSidecar>>;
	hostMounts: HostMountInfo[];
	hostPathMappings: HostMountInfo[];
} {
	const sidecarMounts: Array<
		ReturnType<typeof serializeMountConfigForSidecar>
	> = [];
	const hostMounts: HostMountInfo[] = [];
	const hostPathMappings: HostMountInfo[] = [];
	const seenMounts = new Set<string>();

	function pushMount(mount: NativeMountConfig): void {
		const serialized = serializeMountConfigForSidecar(mount);
		const key = `${serialized.guestPath}\0${serialized.plugin.id}\0${JSON.stringify(
			serialized.plugin.config,
		)}`;
		if (seenMounts.has(key)) {
			return;
		}
		seenMounts.add(key);
		sidecarMounts.push(serialized);

		if (mount.plugin.id === "host_dir") {
			const config = getHostDirMountPluginConfig(mount.plugin.config);
			if (config) {
				hostPathMappings.push({
					vmPath: posixPath.normalize(mount.path),
					hostPath: resolveHostPath(config.hostPath),
					readOnly: mount.readOnly ?? config.readOnly ?? true,
				});
			}
			if (config && options.mounts?.some((candidate) => candidate === mount)) {
				hostMounts.push({
					vmPath: posixPath.normalize(mount.path),
					hostPath: resolveHostPath(config.hostPath),
					readOnly: mount.readOnly ?? config.readOnly ?? true,
				});
			}
		}
	}

	for (const mount of options.mounts ?? []) {
		if (!isNativeMountConfig(mount)) {
			sidecarMounts.push({
				guestPath: mount.path,
				readOnly: isOverlayMountConfig(mount)
					? (mount.filesystem.mode ?? "ephemeral") === "read-only"
					: (mount.readOnly ?? false),
				plugin: {
					id: "js_bridge",
					config: {},
				},
			});
			continue;
		}
		pushMount(mount);
	}

	hostMounts.sort((left, right) => right.vmPath.length - left.vmPath.length);
	hostPathMappings.sort(
		(left, right) => right.vmPath.length - left.vmPath.length,
	);
	return { sidecarMounts, hostMounts, hostPathMappings };
}

function collectHostFunctionBootstrapCommands(
	hostFunctions: ResolvedHostFunctions[],
): string[] {
	if (hostFunctions.length === 0) {
		return [];
	}

	return [
		"agentos",
		...hostFunctions.map(
			(hostFunctionCollection) => `agentos-${hostFunctionCollection.name}`,
		),
	];
}

function validationMessage(error: unknown): string {
	if (
		typeof error === "object" &&
		error !== null &&
		"issues" in error &&
		Array.isArray((error as { issues?: unknown[] }).issues)
	) {
		return (
			error as { issues: Array<{ message: string; path?: unknown[] }> }
		).issues
			.map((issue) => {
				const path =
					Array.isArray(issue.path) && issue.path.length > 0
						? ` at "${issue.path.join(".")}"`
						: "";
				return `${issue.message}${path}`;
			})
			.join("; ");
	}
	return error instanceof Error ? error.message : String(error);
}

function hostFunctionToSidecarDefinition(
	definition: HostFunction,
): SidecarRegisteredHostCallbackDefinition {
	return {
		description: hostFunctionDescription(definition),
		inputSchema: zodToJsonSchema(definition.inputSchema),
		...(definition.timeout !== undefined
			? { timeoutMs: definition.timeout }
			: {}),
		...(definition.examples && definition.examples.length > 0
			? {
					examples: definition.examples.map((example) => ({
						description: example.description,
						input: example.input,
					})),
				}
			: {}),
	};
}

function combineInstructions(
	additionalInstructions: string | undefined,
	hostFunctionReference: string,
): string | null {
	const parts = [additionalInstructions, hostFunctionReference]
		.map((part) => part?.trim())
		.filter((part): part is string => Boolean(part));
	if (parts.length === 0) {
		return null;
	}
	return parts.join("\n\n");
}

function buildHostFunctionReference(
	hostFunctions: ResolvedHostFunctions[],
): string {
	if (hostFunctions.length === 0) {
		return "";
	}

	const lines = [
		"## Available Host Functions",
		"",
		"Run `agentos list-host-functions` to see all available host functions.",
		"",
	];

	for (const hostFunctionCollection of hostFunctions) {
		lines.push(`### ${hostFunctionCollection.name}`);
		lines.push("");
		for (const [functionName, definition] of Object.entries(
			hostFunctionCollection.functions,
		)) {
			const sidecarHostFunction = hostFunctionToSidecarDefinition(definition);
			const signature = buildHostFunctionFlagSignature(
				sidecarHostFunction.inputSchema,
			);
			const suffix = signature.length > 0 ? ` ${signature}` : "";
			const description = hostFunctionDescription(definition);
			lines.push(
				description.length > 0
					? `- \`agentos-${hostFunctionCollection.name} ${functionName}${suffix}\` - ${description}`
					: `- \`agentos-${hostFunctionCollection.name} ${functionName}${suffix}\``,
			);
		}
		lines.push("");

		const functionsWithExamples = Object.entries(
			hostFunctionCollection.functions,
		).filter(
			([, definition]) => definition.examples && definition.examples.length > 0,
		);
		if (functionsWithExamples.length > 0) {
			lines.push("**Examples:**");
			lines.push("");
			for (const [functionName, definition] of functionsWithExamples) {
				for (const example of definition.examples ?? []) {
					const args = inputToHostFunctionFlags(example.input);
					const suffix = args.length > 0 ? ` ${args}` : "";
					lines.push(
						`- ${example.description}: \`agentos-${hostFunctionCollection.name} ${functionName}${suffix}\``,
					);
				}
			}
			lines.push("");
		}

		lines.push(
			`Run \`agentos-${hostFunctionCollection.name} <function> --help\` for details.`,
		);
		lines.push("");
	}

	return lines.join("\n");
}

function buildHostFunctionFlagSignature(schema: unknown): string {
	return describeHostFunctionFlags(schema)
		.map((flag) => {
			if (flag.required) {
				return `${flag.name} <${flag.type}>`;
			}
			return `[${flag.name} <${flag.type}>]`;
		})
		.join(" ");
}

function describeHostFunctionFlags(
	schema: unknown,
): Array<{ name: string; type: string; required: boolean }> {
	const schemaObject = asRecord(schema);
	const properties = asRecord(schemaObject.properties);
	const required = Array.isArray(schemaObject.required)
		? new Set(
				schemaObject.required.filter(
					(item): item is string => typeof item === "string",
				),
			)
		: new Set<string>();

	return Object.entries(properties).map(([fieldName, fieldSchema]) => ({
		name: `--${camelToKebab(fieldName)}`,
		type: describeHostFunctionFlagType(fieldSchema),
		required: required.has(fieldName),
	}));
}

function describeHostFunctionFlagType(schema: unknown): string {
	const schemaObject = asRecord(schema);
	const type =
		typeof schemaObject.type === "string" ? schemaObject.type : undefined;
	if (type === "array") {
		const itemType = describeJsonSchemaScalarType(schemaObject.items);
		return `${itemType}[]`;
	}
	if (type === "string") {
		const enumValues = Array.isArray(schemaObject.enum)
			? schemaObject.enum.filter(
					(item): item is string => typeof item === "string",
				)
			: [];
		return enumValues.length > 0 ? enumValues.join("|") : "string";
	}
	return type ?? "string";
}

function describeJsonSchemaScalarType(schema: unknown): string {
	const schemaObject = asRecord(schema);
	return typeof schemaObject.type === "string" ? schemaObject.type : "string";
}

function inputToHostFunctionFlags(input: unknown): string {
	const inputObject = asRecord(input);
	return Object.entries(inputObject)
		.flatMap(([key, value]) => {
			const flag = `--${camelToKebab(key)}`;
			if (value === true) {
				return [flag];
			}
			if (value === false) {
				return [`--no-${camelToKebab(key)}`];
			}
			if (Array.isArray(value)) {
				return value.map((item) => `${flag} ${hostFunctionCliString(item)}`);
			}
			return [`${flag} ${hostFunctionCliString(value)}`];
		})
		.join(" ");
}

function hostFunctionCliString(value: unknown): string {
	return typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
}

function camelToKebab(value: string): string {
	return value.replace(
		/[A-Z]/g,
		(ch, index) => `${index > 0 ? "-" : ""}${ch.toLowerCase()}`,
	);
}

function asRecord(value: unknown): Record<string, unknown> {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return {};
}

async function handleHostCallback(
	request: SidecarRequestFrame,
	context: HostCallbackContext,
): Promise<SidecarResponsePayload> {
	const payload = request.payload;
	if (payload.type !== "host_callback") {
		return {
			type: "host_callback_result",
			invocation_id: "unknown",
			error: `unsupported sidecar request type: ${payload.type}`,
		};
	}

	if (payload.callback_key === "agentos") {
		const command = parseHostCommandCallbackInput(payload.input);
		if (!command || command.command !== payload.callback_key) {
			return {
				type: "host_callback_result",
				invocation_id: payload.invocation_id,
				error: `Invalid registry callback for "${payload.callback_key}"`,
			};
		}
		try {
			return {
				type: "host_callback_result",
				invocation_id: payload.invocation_id,
				result: await handleHostCommandCallback(command, context),
			};
		} catch (error) {
			return {
				type: "host_callback_result",
				invocation_id: payload.invocation_id,
				error: validationMessage(error),
			};
		}
	}

	const definition = context.hostFunctionMap.get(payload.callback_key);
	if (!definition) {
		return {
			type: "host_callback_result",
			invocation_id: payload.invocation_id,
			error: `Unknown host function "${payload.callback_key}"`,
		};
	}

	// The sidecar checks the `hostFunction` permission scope before it forwards a
	// host function call, so a call that reaches the host is already permitted.

	const parsed = definition.inputSchema.safeParse(payload.input);
	if (!parsed.success) {
		return {
			type: "host_callback_result",
			invocation_id: payload.invocation_id,
			error: validationMessage(parsed.error),
		};
	}

	try {
		return {
			type: "host_callback_result",
			invocation_id: payload.invocation_id,
			result: await executeHostFunction(
				definition,
				payload.callback_key,
				parsed.data,
			),
		};
	} catch (error) {
		return {
			type: "host_callback_result",
			invocation_id: payload.invocation_id,
			error: validationMessage(error),
		};
	}
}

function buildHostFunctionMap(
	hostFunctions: ResolvedHostFunctions[],
): Map<string, HostFunction> {
	const hostFunctionMap = new Map<string, HostFunction>();
	for (const hostFunctionCollection of hostFunctions) {
		for (const [functionName, definition] of Object.entries(
			hostFunctionCollection.functions,
		)) {
			hostFunctionMap.set(
				`${hostFunctionCollection.name}:${functionName}`,
				definition,
			);
		}
	}
	return hostFunctionMap;
}

interface HostCommandCallbackInput {
	type: "command";
	command: string;
	args: string[];
	cwd: string;
}

interface HostCallbackContext {
	hostFunctions: ResolvedHostFunctions[];
	hostFunctionMap: ReadonlyMap<string, HostFunction>;
}

function parseHostCommandCallbackInput(
	input: unknown,
): HostCommandCallbackInput | null {
	const value = asRecord(input);
	if (
		value.type !== "command" ||
		typeof value.command !== "string" ||
		typeof value.cwd !== "string" ||
		!Array.isArray(value.args) ||
		!value.args.every((arg): arg is string => typeof arg === "string")
	) {
		return null;
	}
	return {
		type: "command",
		command: value.command,
		args: value.args,
		cwd: value.cwd,
	};
}

async function handleHostCommandCallback(
	command: HostCommandCallbackInput,
	context: HostCallbackContext,
): Promise<unknown> {
	const directHostFunctions = context.hostFunctions.find(
		(hostFunctionCollection) =>
			`agentos-${hostFunctionCollection.name}` === command.command,
	);
	if (command.command === "agentos") {
		return handleAgentOsRegistryCommand(command, context);
	}
	if (directHostFunctions) {
		return handleAgentOsHostFunctionCommand(
			command,
			context,
			directHostFunctions,
		);
	}
	throw new Error(`Unknown host callback command "${command.command}"`);
}

async function handleAgentOsRegistryCommand(
	command: HostCommandCallbackInput,
	context: HostCallbackContext,
): Promise<unknown> {
	const [subcommand, collectionName, functionName, ...functionArgs] =
		command.args;
	if (!subcommand || isHelpFlag(subcommand)) {
		return {
			usage:
				"agentos <command>: list-host-functions [collection], <collection> --help, or <collection> <function> ...",
		};
	}
	if (subcommand === "list-host-functions" || subcommand === "list-bindings") {
		return collectionName
			? describeHostFunctionsPayload(context.hostFunctions, collectionName)
			: listHostFunctionsPayload(context.hostFunctions);
	}
	const hostFunctionCollection = context.hostFunctions.find(
		(collection) => collection.name === subcommand,
	);
	if (!hostFunctionCollection) {
		throw new Error(
			`No host function collection "${subcommand}". Available: ${hostFunctionsNames(context.hostFunctions)}`,
		);
	}
	if (!collectionName || isHelpFlag(collectionName)) {
		return describeHostFunctionsPayload(context.hostFunctions, subcommand);
	}
	if (functionName && isHelpFlag(functionName)) {
		return describeHostFunctionPayload(hostFunctionCollection, collectionName);
	}
	return invokeHostFunction({
		hostFunctionCollection,
		functionName: collectionName,
		args: [functionName, ...functionArgs].filter(
			(value): value is string => typeof value === "string",
		),
	});
}

async function handleAgentOsHostFunctionCommand(
	command: HostCommandCallbackInput,
	context: HostCallbackContext,
	hostFunctionCollection: ResolvedHostFunctions,
): Promise<unknown> {
	const [functionName, helpOrFirstArg, ...rest] = command.args;
	if (!functionName || isHelpFlag(functionName)) {
		return describeHostFunctionsPayload(
			context.hostFunctions,
			hostFunctionCollection.name,
		);
	}
	if (helpOrFirstArg && isHelpFlag(helpOrFirstArg)) {
		return describeHostFunctionPayload(hostFunctionCollection, functionName);
	}
	return invokeHostFunction({
		hostFunctionCollection,
		functionName,
		args: [helpOrFirstArg, ...rest].filter(
			(value): value is string => typeof value === "string",
		),
	});
}

async function invokeHostFunction({
	hostFunctionCollection,
	functionName,
	args,
}: {
	hostFunctionCollection: ResolvedHostFunctions;
	functionName: string;
	args: string[];
}): Promise<unknown> {
	const definition = hostFunctionCollection.functions[functionName];
	if (!definition) {
		throw new Error(
			`No host function "${functionName}" in collection "${hostFunctionCollection.name}". Available: ${hostFunctionNames(hostFunctionCollection)}`,
		);
	}
	// The sidecar checks the `hostFunction` permission scope for registry commands
	// before forwarding them, the same as for collection commands.
	const callbackKey = `${hostFunctionCollection.name}:${functionName}`;
	const input = await parseHostFunctionInput(definition, args);
	return executeHostFunction(definition, callbackKey, input);
}

async function executeHostFunction(
	definition: HostFunction,
	callbackKey: string,
	input: unknown,
): Promise<unknown> {
	const parsed = definition.inputSchema.safeParse(input);
	if (!parsed.success) {
		throw new Error(validationMessage(parsed.error));
	}

	return Promise.race([
		Promise.resolve(definition.execute(parsed.data)),
		new Promise<never>((_, reject) => {
			if (definition.timeout === undefined) {
				return;
			}
			setTimeout(
				() =>
					reject(
						new Error(
							`Host function "${callbackKey}" timed out after ${definition.timeout}ms`,
						),
					),
				definition.timeout,
			);
		}),
	]);
}

async function parseHostFunctionInput(
	definition: HostFunction,
	args: string[],
): Promise<unknown> {
	if (args[0] === "--json") {
		const value = args[1];
		if (value === undefined) {
			throw new Error("Flag --json requires a value");
		}
		return JSON.parse(value);
	}
	if (args[0] === "--json-file") {
		throw new Error(
			"EACCES: host function file input requires runtime process authorization",
		);
	}
	return parseHostFunctionArgv(
		hostFunctionToSidecarDefinition(definition).inputSchema,
		args,
	);
}

function parseHostFunctionArgv(
	schema: unknown,
	argv: string[],
): Record<string, unknown> {
	const schemaObject = asRecord(schema);
	const properties = asRecord(schemaObject.properties);
	const required = Array.isArray(schemaObject.required)
		? new Set(
				schemaObject.required.filter(
					(value): value is string => typeof value === "string",
				),
			)
		: new Set<string>();
	const flagToField = new Map<string, [string, unknown]>();
	for (const [fieldName, fieldSchema] of Object.entries(properties)) {
		flagToField.set(camelToKebab(fieldName), [fieldName, fieldSchema]);
	}

	const input: Record<string, unknown> = {};
	for (let index = 0; index < argv.length; ) {
		const arg = argv[index];
		if (!arg?.startsWith("--")) {
			throw new Error(`Unexpected positional argument: "${arg}"`);
		}
		const rawFlag = arg.slice(2);
		const negated = rawFlag.startsWith("no-");
		const flagName = negated ? rawFlag.slice(3) : rawFlag;
		const entry = flagToField.get(flagName);
		if (!entry) {
			throw new Error(`Unknown flag: --${rawFlag}`);
		}
		const [fieldName, fieldSchema] = entry;
		const fieldType = jsonSchemaType(fieldSchema);
		if (negated) {
			if (fieldType !== "boolean") {
				throw new Error(`Unknown flag: --${rawFlag}`);
			}
			input[fieldName] = false;
			index += 1;
			continue;
		}
		if (fieldType === "boolean") {
			input[fieldName] = true;
			index += 1;
			continue;
		}
		const value = argv[index + 1];
		if (value === undefined) {
			throw new Error(`Flag --${rawFlag} requires a value`);
		}
		if (fieldType === "number" || fieldType === "integer") {
			const number = Number(value);
			if (!Number.isFinite(number)) {
				throw new Error(`Flag --${rawFlag} expects a number, got "${value}"`);
			}
			input[fieldName] = number;
			index += 2;
			continue;
		}
		if (fieldType === "array") {
			const current = Array.isArray(input[fieldName])
				? (input[fieldName] as unknown[])
				: [];
			const itemSchema = asRecord(fieldSchema).items;
			const itemType = jsonSchemaType(itemSchema);
			current.push(
				itemType === "number" || itemType === "integer" ? Number(value) : value,
			);
			input[fieldName] = current;
			index += 2;
			continue;
		}
		input[fieldName] = value;
		index += 2;
	}

	for (const fieldName of required) {
		if (!(fieldName in input)) {
			throw new Error(`Missing required flag: --${camelToKebab(fieldName)}`);
		}
	}
	return input;
}

function listHostFunctionsPayload(
	hostFunctions: ResolvedHostFunctions[],
): unknown {
	return {
		hostFunctions: hostFunctions.map((hostFunctionCollection) => ({
			name: hostFunctionCollection.name,
			functions: Object.keys(hostFunctionCollection.functions),
		})),
	};
}

function describeHostFunctionsPayload(
	hostFunctions: ResolvedHostFunctions[],
	collectionName: string,
): unknown {
	const hostFunctionCollection = hostFunctions.find(
		(collection) => collection.name === collectionName,
	);
	if (!hostFunctionCollection) {
		throw new Error(
			`No host function collection "${collectionName}". Available: ${hostFunctionsNames(hostFunctions)}`,
		);
	}
	return {
		name: hostFunctionCollection.name,
		functions: Object.fromEntries(
			Object.entries(hostFunctionCollection.functions).map(
				([functionName, definition]) => [
					functionName,
					{
						description: hostFunctionDescription(definition),
						flags: describeHostFunctionFlags(
							hostFunctionToSidecarDefinition(definition).inputSchema,
						),
					},
				],
			),
		),
	};
}

function describeHostFunctionPayload(
	hostFunctionCollection: ResolvedHostFunctions,
	functionName: string,
): unknown {
	const definition = hostFunctionCollection.functions[functionName];
	if (!definition) {
		throw new Error(
			`No host function "${functionName}" in collection "${hostFunctionCollection.name}". Available: ${hostFunctionNames(hostFunctionCollection)}`,
		);
	}
	return {
		collection: hostFunctionCollection.name,
		function: functionName,
		description: hostFunctionDescription(definition),
		flags: describeHostFunctionFlags(
			hostFunctionToSidecarDefinition(definition).inputSchema,
		),
		examples:
			definition.examples?.map((example) => ({
				description: example.description,
				input: example.input,
			})) ?? [],
	};
}

function hostFunctionsNames(hostFunctions: ResolvedHostFunctions[]): string {
	return hostFunctions
		.map((hostFunctionCollection) => hostFunctionCollection.name)
		.join(", ");
}

function hostFunctionNames(
	hostFunctionCollection: ResolvedHostFunctions,
): string {
	return Object.keys(hostFunctionCollection.functions).join(", ");
}

function isHelpFlag(value: string): boolean {
	return value === "--help" || value === "-h";
}

function jsonSchemaType(schema: unknown): string | undefined {
	const schemaObject = asRecord(schema);
	return typeof schemaObject.type === "string" ? schemaObject.type : undefined;
}

async function registerHostFunctionsOnSidecar(
	client: SidecarProcess,
	session: AuthenticatedSession,
	vm: CreatedVm,
	hostFunctions: ResolvedHostFunctions[],
): Promise<string> {
	if (hostFunctions.length === 0) {
		return "";
	}

	for (const hostFunctionCollection of hostFunctions) {
		await client.registerHostCallbacks(session, vm, {
			name: hostFunctionCollection.name,
			description: "",
			commandAliases: [`agentos-${hostFunctionCollection.name}`],
			registryCommandAliases: ["agentos"],
			callbacks: Object.fromEntries(
				Object.entries(hostFunctionCollection.functions).map(
					([functionName, definition]) => [
						functionName,
						hostFunctionToSidecarDefinition(definition),
					],
				),
			),
		});
	}

	return buildHostFunctionReference(hostFunctions);
}

function executionIdentity(options: {
	contextId?: string;
}): executionProtocol.ExecutionIdentityOptions {
	return {
		contextId: options.contextId ?? null,
	};
}

function executionOutput(
	options: Pick<LanguageExecutionOptions, "contextId" | "output">,
	background = false,
): executionProtocol.ExecutionOutputOptions {
	if (options.output?.retainEvents && !options.contextId && !background) {
		throw new Error(
			"retainEvents is available only for spawned processes; use output.capture for attached runs",
		);
	}
	const capture = options.output?.capture;
	return {
		capture:
			capture === "all"
				? executionProtocol.ExecutionOutputCapture.All
				: capture === "stderr"
					? executionProtocol.ExecutionOutputCapture.Stderr
					: capture === "none"
						? executionProtocol.ExecutionOutputCapture.None
						: null,
		retainEvents: options.output?.retainEvents ?? null,
	};
}

function executionBytes(
	data: string | Uint8Array | undefined,
): ArrayBuffer | null {
	if (data === undefined) return null;
	// Buffer.slice() retains the original backing store. Own exactly the
	// supplied view so bytes outside it cannot cross the execution boundary.
	const bytes =
		typeof data === "string"
			? new TextEncoder().encode(data)
			: new Uint8Array(data);
	return bytes.buffer;
}

function processExecutionOptions(
	options: LanguageExecutionOptions = {},
	internal?: { background?: boolean; executionId?: string },
): executionProtocol.ProcessExecutionOptions {
	const background = internal?.background ?? false;
	return {
		identity: executionIdentity(options),
		output: executionOutput(options, background),
		operationId: internal?.executionId ?? null,
		background,
		cwd: options.cwd ?? null,
		env: options.env ? new Map(Object.entries(options.env)) : null,
		args: options.args ?? [],
		stdin: executionBytes(options.stdin),
		timeoutMs: protocolTimeout(options.timeoutMs),
		pty: options.pty
			? {
					cols:
						options.pty.cols === undefined
							? null
							: protocolUnsigned(options.pty.cols, 0xffff, "pty.cols"),
					rows:
						options.pty.rows === undefined
							? null
							: protocolUnsigned(options.pty.rows, 0xffff, "pty.rows"),
				}
			: null,
	};
}

function protocolUnsigned(
	value: number,
	maximum: number,
	name: string,
): number {
	if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
		throw new RangeError(`${name} must be an integer between 0 and ${maximum}`);
	}
	return value;
}

function protocolTimeout(value: number | undefined): bigint | null {
	if (value === undefined) return null;
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError("timeoutMs must be a non-negative safe integer");
	}
	return BigInt(value);
}

function safeProtocolNumber(value: bigint, name: string): number {
	const result = Number(value);
	if (!Number.isSafeInteger(result)) {
		throw new RangeError(`${name} exceeds JavaScript's safe integer range`);
	}
	return result;
}

function mapExecutionState(
	state: executionProtocol.ExecutionState,
): ContextDescriptor["state"] {
	const mapped = state.toLowerCase();
	return (
		mapped === "creating" ? "idle" : mapped
	) as ContextDescriptor["state"];
}

function mapExecutionOutcome(
	outcome: executionProtocol.ExecutionOutcome,
): CodeExecutionResult["outcome"] {
	return outcome === executionProtocol.ExecutionOutcome.TimedOut
		? "timed_out"
		: (outcome.toLowerCase() as CodeExecutionResult["outcome"]);
}

function mapExecutionDescriptor(
	descriptor: executionProtocol.ExecutionDescriptor,
): ContextDescriptor {
	return {
		contextId: descriptor.executionId,
		state: mapExecutionState(descriptor.state),
		...(descriptor.retainedLanguage
			? {
					language:
						descriptor.retainedLanguage ===
						executionProtocol.RetainedExecutionLanguage.JavaScript
							? ("javascript" as const)
							: ("python" as const),
				}
			: {}),
		createdAtMs: safeProtocolNumber(descriptor.createdAtMs, "createdAtMs"),
		...(descriptor.lastStartedAtMs !== null
			? {
					lastStartedAtMs: safeProtocolNumber(
						descriptor.lastStartedAtMs,
						"lastStartedAtMs",
					),
				}
			: {}),
		...(descriptor.lastCompletedAtMs !== null
			? {
					lastCompletedAtMs: safeProtocolNumber(
						descriptor.lastCompletedAtMs,
						"lastCompletedAtMs",
					),
				}
			: {}),
	};
}

function mapExecutionError(
	error: executionProtocol.ExecutionErrorData | null,
): CodeExecutionResult["error"] {
	if (!error) return undefined;
	return {
		code: error.code,
		name: error.name,
		message: error.message,
		...(error.stack ? { stack: error.stack } : {}),
		...(error.details
			? { details: JSON.parse(error.details) as JsonValue }
			: {}),
	};
}

function mapExecutionResult(
	result: executionProtocol.ExecutionCompletedResponse,
): MappedExecutionResult {
	const base = {
		...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
		...(result.exitSignal != null ? { exitSignal: result.exitSignal } : {}),
		...(result.stdout !== null
			? { stdout: new TextDecoder().decode(result.stdout) }
			: {}),
		...(result.stderr !== null
			? { stderr: new TextDecoder().decode(result.stderr) }
			: {}),
		...(result.stdoutTruncated !== null
			? { stdoutTruncated: result.stdoutTruncated }
			: {}),
		...(result.stderrTruncated !== null
			? { stderrTruncated: result.stderrTruncated }
			: {}),
		...(result.evaluationValue
			? { evaluationValue: JSON.parse(result.evaluationValue) as JsonValue }
			: {}),
		...(result.typeScriptCheckResult
			? {
					typeScriptCheckResult: JSON.parse(
						result.typeScriptCheckResult,
					) as JsonValue,
				}
			: {}),
	};
	const outcome = mapExecutionOutcome(result.outcome);
	if (outcome === "succeeded") {
		return { ...base, outcome } as MappedExecutionResult;
	}
	return {
		...base,
		outcome,
		error: mapExecutionError(result.error) ?? {
			code: "execution_failed",
			name: "ExecutionError",
			message: `execution completed with ${outcome}`,
		},
	} as MappedExecutionResult;
}

type MappedExecutionResult = CodeExecutionResult & {
	evaluationValue?: JsonValue;
	typeScriptCheckResult?: JsonValue;
};

function mapTypeScriptCheckResult(
	result: MappedExecutionResult,
): TypeScriptCheckResult {
	if (result.outcome !== "succeeded") {
		return { ...result, diagnostics: [] };
	}
	const data = result.typeScriptCheckResult;
	if (!data || Array.isArray(data) || typeof data !== "object") {
		throw new Error("TypeScript checker returned no diagnostic result");
	}
	const hasErrors = data.hasErrors;
	const diagnostics = data.diagnostics;
	if (typeof hasErrors !== "boolean" || !Array.isArray(diagnostics)) {
		throw new Error("TypeScript checker returned an invalid diagnostic result");
	}
	return {
		...result,
		hasErrors,
		diagnostics: diagnostics as unknown as TypeScriptDiagnostic[],
	};
}

interface InternalExecutionOutputEvent {
	executionId: string;
	generation: number;
	processId?: string;
	sequence: number;
	channel: "stdout" | "stderr" | "pty";
	chunk: Uint8Array;
	timestampMs: number;
}

interface InternalExecutionCompletedEvent {
	exitSignal?: number;
	executionId: string;
	generation: number;
	outcome: CodeExecutionResult["outcome"];
	exitCode?: number;
	error?: CodeExecutionResult["error"];
}

interface InternalExecutionOutputPage {
	events: InternalExecutionOutputEvent[];
	nextCursor: string;
	hasMore: boolean;
	truncated: boolean;
}

interface InternalBackgroundExecution {
	executionId: string;
	pid: number;
	createdAtMs: number;
	completed: boolean;
	completion: Promise<void>;
}

function mapExecutionOutputEvent(
	event: executionProtocol.ExecutionOutputEvent,
): InternalExecutionOutputEvent {
	return {
		executionId: event.executionId,
		generation: safeProtocolNumber(event.generation, "execution generation"),
		...(event.processId ? { processId: event.processId } : {}),
		sequence: safeProtocolNumber(event.sequence, "execution output sequence"),
		channel:
			event.channel.toLowerCase() as InternalExecutionOutputEvent["channel"],
		chunk: new Uint8Array(event.chunk),
		timestampMs: safeProtocolNumber(event.timestampMs, "execution timestamp"),
	};
}

function mapExecutionCompletedEvent(
	event: executionProtocol.ExecutionCompletedEvent,
): InternalExecutionCompletedEvent {
	return {
		executionId: event.executionId,
		generation: safeProtocolNumber(event.generation, "execution generation"),
		outcome: mapExecutionOutcome(event.outcome),
		...(event.exitCode !== null ? { exitCode: event.exitCode } : {}),
		...(event.exitSignal != null ? { exitSignal: event.exitSignal } : {}),
		...(event.error ? { error: mapExecutionError(event.error) } : {}),
	};
}

export class AgentOs {
	#kernel: Kernel;
	readonly sidecar: AgentOsSidecar;
	private _processes = new Map<
		number,
		{
			proc: ManagedProcess;
			command: string;
			args: string[];
			startedAtMs: number;
			retainEvents: boolean;
			processId?: string;
			exit?: ProcessExit;
			outputHandlers: Set<(event: ProcessOutput) => void>;
			exitHandlers: Set<(event: ProcessExit) => void>;
		}
	>();
	private _languageProcesses = new Map<
		number,
		{
			executionId: string;
			descriptor: ProcessDescriptor;
			exit?: ProcessExit;
			outputHandlers: Set<(event: ProcessOutput) => void>;
			exitHandlers: Set<(event: ProcessExit) => void>;
		}
	>();
	private _pendingProcessRegistrations = 0;
	private _languageProcessIds = new Map<string, number>();
	private _executionOutputHandlers = new Map<
		string,
		Set<(event: InternalExecutionOutputEvent) => void>
	>();
	private _executionCompletedHandlers = new Map<
		string,
		Set<(event: InternalExecutionCompletedEvent) => void>
	>();
	// No completion event can arrive after the sidecar exits, so its close
	// rejects every execution still waiting for one.
	private _pendingCompletionRejects = new Set<(error: Error) => void>();
	private _sidecarCloseError: Error | null = null;
	/** Set while dispose() runs; resolves once running processes are settled. */
	private _vmDisposal: Promise<void> | null = null;
	private _shells = new Map<string, ShellEntry>();
	// Value is the recorded exit code (undefined until/unless the exit
	// resolves) so waitShell can still report it after the entry is dropped.
	private _closedShellIds = new BoundedSet<string, ShellExit>(
		CLOSED_SHELL_ID_RETENTION_LIMIT,
	);
	private _closedShellErrors = new BoundedSet<string, unknown>(
		CLOSED_SHELL_ID_RETENTION_LIMIT,
	);
	private _pendingShellExitPromises = new Map<string, Promise<ShellExit>>();
	private _shellCounter = 0;
	private _softwareRoots: SoftwareRoot[];
	private readonly _installedSoftware = new Map<string, InstalledSoftware>();
	private _softwareRegistry: SoftwareRegistryOptions | undefined;
	private _packageResolver: PackageResolverOptions | undefined;
	private _vmMutationActive = false;
	private _cronManager!: CronManager;
	private _hostFunctions: ResolvedHostFunctions[] = [];
	private _hostFunctionReference = "";
	private _hostMounts: HostMountInfo[];
	private _env: Record<string, string>;
	private _rootFilesystem: VirtualFileSystem;
	private _sidecarLease: AgentOsSidecarVmLease<AgentOsVmAdmin> | null = null;
	private _disposalPromise: Promise<void> | null = null;
	private readonly _sidecarClient: SidecarProcess;
	private readonly _sidecarSession: AuthenticatedSession;
	private readonly _sidecarVm: CreatedVm;
	private readonly _disposeSidecarEventListener: () => void;
	private readonly _disposeSidecarCloseListener: () => void;
	private readonly _limitWarningHandler?: LimitWarningHandler;
	private readonly _disposeHooks: Array<() => void | Promise<void>> = [];

	/**
	 * Execute commands and manage child processes in the VM.
	 *
	 * `exec` evaluates a command with the configured shell, while `execFile`
	 * invokes an executable directly with an argv array.
	 */
	readonly process = {
		exec: this._exec.bind(this),
		execFile: this._execFile.bind(this),
		spawn: async (
			command: string,
			args: string[] = [],
			options?: ProcessSpawnOptions,
		) => this._spawnProcess(command, args, options),
		get: this._getProcess.bind(this),
		list: this._listProcesses.bind(this),
		tree: this._processTree.bind(this),
		wait: this._waitProcess.bind(this),
		signal: this._signalProcess.bind(this),
		kill: this._killProcess.bind(this),
		writeStdin: this._writeProcessStdin.bind(this),
		closeStdin: this._closeProcessStdin.bind(this),
		resizePty: this._resizeProcessPty.bind(this),
		readOutput: this._readProcessOutput.bind(this),
	};

	readonly javascript = {
		execute: this._executeJavaScript.bind(this),
		evaluate: this._evaluateJavaScript.bind(this),
		executeFile: this._executeJavaScriptFile.bind(this),
		spawn: this._spawnJavaScript.bind(this),
		spawnFile: this._spawnJavaScriptFile.bind(this),
		npm: {
			install: this._installNpmPackages.bind(this),
			runScript: this._executeNpmScript.bind(this),
			runPackage: this._executeNpmPackage.bind(this),
		},
	};

	readonly typescript = {
		execute: this._executeTypeScript.bind(this),
		evaluate: this._evaluateTypeScript.bind(this),
		executeFile: this._executeTypeScriptFile.bind(this),
		spawn: this._spawnTypeScript.bind(this),
		spawnFile: this._spawnTypeScriptFile.bind(this),
		check: this._checkTypeScript.bind(this),
		checkProject: this._checkTypeScriptProject.bind(this),
	};

	readonly python = {
		execute: this._executePython.bind(this),
		evaluate: this._evaluatePython.bind(this),
		executeFile: this._executePythonFile.bind(this),
		executeModule: this._executePythonModule.bind(this),
		spawn: this._spawnPython.bind(this),
		spawnFile: this._spawnPythonFile.bind(this),
		spawnModule: this._spawnPythonModule.bind(this),
		install: this._installPythonPackages.bind(this),
	};

	readonly contexts = {
		get: this._getContext.bind(this),
		list: this._listContexts.bind(this),
		reset: this._resetContext.bind(this),
		delete: this._deleteContext.bind(this),
	};

	readonly terminal = {
		open: this._openTerminal.bind(this),
		write: this._writeTerminal.bind(this),
		resize: this._resizeTerminal.bind(this),
		wait: this._waitTerminal.bind(this),
		waitExit: this._waitTerminalExit.bind(this),
		close: this._closeTerminal.bind(this),
	};

	readonly filesystem = {
		readFile: this._readFile.bind(this),
		readFileRange: this._readFileRange.bind(this),
		writeFile: this._writeFile.bind(this),
		readFiles: this._readFiles.bind(this),
		writeFiles: this._writeFiles.bind(this),
		stat: this._stat.bind(this),
		mkdir: this._mkdir.bind(this),
		readdir: this._readdir.bind(this),
		readdirEntries: this._readdirEntries.bind(this),
		readdirRecursive: this._readdirRecursive.bind(this),
		exists: this._exists.bind(this),
		move: this._move.bind(this),
		remove: this._remove.bind(this),
		export: this._exportRootFilesystem.bind(this),
		mount: this._mountFs.bind(this),
		unmount: this._unmountFs.bind(this),
		listMounts: this._listMounts.bind(this),
	};

	/** Replace the trusted owner's complete permission policy. Omitted scopes
	 * resolve to sidecar defaults, as with initial configuration. This changes
	 * future admission; existing authorized streams retain their capabilities.
	 * Creation-time loopback exemptions remain part of the VM configuration.
	 */
	async configurePermissions(
		permissions: Permissions,
		options: { loopbackExemptPorts?: number[] } = {},
	): Promise<void> {
		return this._withVmMutation(async () => {
			if (!(this.#kernel instanceof SidecarKernelProxy))
				throw Object.assign(
					new Error(
						"permission reconfiguration requires the native Core runtime",
					),
					{ code: "ENOTSUP" },
				);
			const ports = options.loopbackExemptPorts;
			if (
				ports &&
				(ports.length > 65535 ||
					ports.some(
						(port) => !Number.isInteger(port) || port < 1 || port > 65535,
					))
			)
				throw new RangeError(
					"loopbackExemptPorts must contain at most65535 ports from1 through65535",
				);
			const policy = serializePermissionsForSidecar(permissions);
			if (!policy)
				throw new TypeError(
					"configurePermissions requires a permission policy",
				);
			await this.#kernel.configurePermissions(policy, ports);
		});
	}

	readonly network = {
		httpRequest: this._httpRequest.bind(this),
		connect: this._connectGuest.bind(this),
	};

	readonly software = {
		list: this._listSoftware.bind(this),
		link: this._linkSoftware.bind(this),
		install: this._installSoftware.bind(this),
		uninstall: this._uninstallSoftware.bind(this),
		installed: this._installedSoftwareList.bind(this),
	};

	readonly cron = {
		schedule: this._scheduleCron.bind(this),
		list: this._listCronJobs.bind(this),
		cancel: this._cancelCronJob.bind(this),
	};

	private constructor(
		kernel: Kernel,
		sidecar: AgentOsSidecar,
		softwareRoots: SoftwareRoot[],
		hostMounts: HostMountInfo[],
		env: Record<string, string>,
		rootFilesystem: VirtualFileSystem,
		sidecarClient: SidecarProcess,
		sidecarSession: AuthenticatedSession,
		sidecarVm: CreatedVm,
		limitWarningHandler?: LimitWarningHandler,
	) {
		this.#kernel = kernel;
		this.sidecar = sidecar;
		this._softwareRoots = softwareRoots;
		this._hostMounts = hostMounts;
		this._env = env;
		this._rootFilesystem = rootFilesystem;
		this._sidecarClient = sidecarClient;
		this._sidecarSession = sidecarSession;
		this._sidecarVm = sidecarVm;
		this._limitWarningHandler = limitWarningHandler;
		this._disposeSidecarEventListener = this._sidecarClient.onEvent((event) => {
			this._handleSidecarEvent(event);
		});
		this._disposeSidecarCloseListener = this._sidecarClient.onClose((error) => {
			this._sidecarCloseError = error;
			for (const reject of this._pendingCompletionRejects) reject(error);
		});
		agentOsRuntimeAdmins.set(this, {
			kernel,
			rootView: rootFilesystem,
			env,
			sidecar,
		});
	}

	static async createSidecar(
		options: AgentOsCreateSidecarOptions = {},
	): Promise<AgentOsSidecar> {
		return createAgentOsSidecarInternal(options);
	}

	static async getSharedSidecar(
		options: AgentOsSharedSidecarOptions = {},
	): Promise<AgentOsSidecar> {
		return getSharedAgentOsSidecarInternal(options);
	}

	static async create<HOST_FUNCTIONS extends HostFunctionSchemas>(
		callerOptions?: AgentOsOptions<HOST_FUNCTIONS>,
	): Promise<AgentOs> {
		let options: AgentOsOptions | undefined = parseAgentOsOptions(
			callerOptions as AgentOsOptions | undefined,
		);
		// Default software is resolved from immutable `.aospkg` files vendored in
		// this package. Runtime package resolution never consults npm.
		const defaultSoftware =
			options?.defaultSoftware === false ? [] : resolveDefaultSoftware();
		const software: unknown[] =
			options?.defaultSoftware === false
				? (options.software ?? [])
				: [...defaultSoftware, ...(options?.software ?? [])];
		// Packages are projected by the SIDECAR: the client forwards only the
		// package `path` over `configureVm` and the sidecar reads metadata from
		// the packed vbare manifest (chunk1 of the `.aospkg`).
		const flatSoftware = software.flat();
		// Honor the AgentOsOptions.defaultSoftware contract ("entries already present
		// in `software` are not duplicated"): the default bundle and an explicitly
		// passed one resolve to the same package paths, so dedup by path. Without
		// this the sidecar rejects the second projection with a duplicate-command
		// error (e.g. coreutils' `[`).
		const seenPackagePaths = new Set<string>();
		const sidecarPackages: { path: string }[] = [];
		const pendingSoftware: Exclude<CreateTimeSoftware, { kind: "path" }>[] = [];
		for (const entry of flatSoftware) {
			const classified = classifySoftwareEntry(entry);
			if (classified.kind !== "path") {
				pendingSoftware.push(classified);
				continue;
			}
			if (seenPackagePaths.has(classified.path)) continue;
			seenPackagePaths.add(classified.path);
			sidecarPackages.push({ path: classified.path });
		}
		// Resolve registry names before allocating a sidecar, so an unknown
		// package or release fails without booting a VM. The packages themselves
		// are downloaded and verified by the sidecar once the VM exists.
		const seenSoftwareUrls = new Set<string>();
		const postBootSoftware: Extract<SoftwarePackageSource, { type: "url" }>[] =
			[];
		for (const pending of pendingSoftware) {
			const source =
				pending.kind === "registry"
					? await resolveRegistrySoftware(pending.name, {
							version: pending.version,
							registry: options?.softwareRegistry,
						}).then((resolved) => ({
							type: "url" as const,
							url: resolved.url,
							expectedDigest: resolved.digest,
						}))
					: {
							type: "url" as const,
							url: pending.url,
							expectedDigest: pending.digest,
						};
			if (seenSoftwareUrls.has(source.url)) continue;
			seenSoftwareUrls.add(source.url);
			postBootSoftware.push(source);
		}
		// All package software is projected into `/opt/agentos` by the sidecar. The
		// client stages nothing host-side and parses no package manifests.
		const localMounts = await resolveCompatLocalMounts(options?.mounts);
		// Keys become command names, so resolve and check them before anything
		// else in `create()` allocates a sidecar or a sandbox.
		const resolvedHostFunctions = options?.hostFunctions
			? resolveHostFunctions(options.hostFunctions)
			: [];

		// Resolve the sidecar handle before starting an external sandbox so option
		// validation failures cannot leak provider resources.
		const sidecar = await resolveAgentOsSidecar(options?.sidecar);
		// Provider setup can yield before the VM lease takes its own hold. Keep
		// this selected generation alive throughout that admission window.
		const sidecarState = getSidecarState(sidecar);
		acquireSharedSidecarHold(sidecarState);
		let sandboxDisposeHooks: ReturnType<typeof getSandboxDisposeHooks>;
		try {
			options = await resolveSandboxOptions(options);
			sandboxDisposeHooks = getSandboxDisposeHooks(options);
		} catch (error) {
			releaseSharedSidecarHold(sidecarState);
			throw error;
		}
		const hostFunctions = resolvedHostFunctions;

		const createVmAdmin = async (
			sharedFromPrepare?: SharedSidecarNativeProcess,
		): Promise<AgentOsVmAdmin> => {
			// The `/opt/agentos` projection is built by the sidecar from the
			// forwarded `packages` (it owns the staging dir + read-only mount, and
			// runtime `linkSoftware` appends to that live dir). The client no longer
			// stages packages host-side.
			const hostFunctionBootstrapCommands =
				collectHostFunctionBootstrapCommands(hostFunctions);
			const bootstrapLower = createKernelBootstrapLower(
				options?.rootFilesystem,
			);
			let hostFunctionReference = "";
			let rootBridge: SidecarKernelProxy | null = null;
			let kernel: Kernel | null = null;
			let client: SidecarProcess | null = null;
			let createdNativeVm: CreatedVm | null = null;
			let nativeSession: AuthenticatedSession | null = null;
			let cleanedUp = false;

			const cleanup = async (): Promise<void> => {
				if (cleanedUp) {
					return;
				}
				cleanedUp = true;
				// Runs after the sidecar disposed the VM, so teardown callbacks work.
				if (client && createdNativeVm) {
					client.setVmSidecarRequestHandler(createdNativeVm.vmId, null);
				}
			};

			try {
				const env: Record<string, string> =
					options?.environment !== undefined
						? { ...options.environment }
						: getBaseEnvironment();
				// Guest command paths. The sidecar owns the `/opt/agentos` projection and
				// reports the exact projected package commands after `configureVm`.
				// HostFunction-shim commands are added below.
				const commandGuestPaths = new Map<string, string>();
				const { sidecarMounts, hostMounts, hostPathMappings } =
					collectSidecarMountPlan({
						mounts: options?.mounts,
					});
				// Reuse the sidecar handle's single shared native process; this VM
				// becomes another tenant of it rather than spawning its own process.
				const shared =
					sharedFromPrepare ??
					(await ensureSharedSidecarNativeProcess(sidecar));
				client = shared.client;
				const session = shared.session;
				nativeSession = session;
				const sidecarPermissions = serializePermissionsForSidecar(
					options?.permissions,
				);
				const createVmConfig: CreateVmConfig = {
					defaultsProfile: options?.defaultsProfile ?? "agent_os",
					wasmBackend: options?.wasmBackend,
					...(options?.environment !== undefined
						? { env: { ...options.environment } }
						: {}),
					database: options?.database,
					...(options?.user ? { user: options.user } : {}),
					rootFilesystem: serializeRootFilesystemForSidecar(
						options?.rootFilesystem,
						bootstrapLower,
					),
					...(sidecarPermissions ? { permissions: sidecarPermissions } : {}),
					limits: options?.limits,
					loopbackExemptPorts: options?.loopbackExemptPorts ?? [],
					...(hostFunctionBootstrapCommands.length > 0
						? { bootstrapCommands: hostFunctionBootstrapCommands }
						: {}),
					...(options?.rootFilesystem?.type === "native"
						? {
								nativeRoot: {
									plugin: {
										id: options.rootFilesystem.plugin.id,
										config: options.rootFilesystem.plugin.config ?? {},
									},
									readOnly: options.rootFilesystem.readOnly ?? false,
								},
							}
						: {}),
					// 0.3: the Node builtin allow-list moved from configureVm to
					// VM creation. `undefined` => engine default allow-list;
					// `[]` => deny all; `[..]` => exactly those. Platform and
					// module resolution keep their engine defaults (full Node
					// emulation), matching the prior behavior where Agent OS only
					// constrained the builtin allow-list.
					...(options?.allowedNodeBuiltins !== undefined ||
					options?.highResolutionTime !== undefined ||
					options?.snapshotEntrypoints !== undefined
						? {
								jsRuntime: {
									platform: "node" as const,
									moduleResolution: "node" as const,
									...(options?.allowedNodeBuiltins !== undefined
										? { allowedBuiltins: options.allowedNodeBuiltins }
										: {}),
									...(options?.highResolutionTime !== undefined
										? { highResolutionTime: options.highResolutionTime }
										: {}),
									...(options?.snapshotEntrypoints !== undefined
										? { snapshotEntrypoints: options.snapshotEntrypoints }
										: {}),
								},
							}
						: {}),
				};
				const nativeVm = await client.createVm(session, {
					runtime: "java_script",
					config: createVmConfig,
				});
				createdNativeVm = nativeVm;
				// Scope the readiness wait to THIS VM's ownership; on a shared process
				// other VMs are emitting their own lifecycle events concurrently.
				await client.waitForEvent(
					(event) =>
						event.payload.type === "vm_lifecycle" &&
						event.payload.state === "ready" &&
						event.ownership.scope === "vm" &&
						event.ownership.vm_id === nativeVm.vmId,
					10_000,
				);

				const configuredVm = await client.configureVm(session, nativeVm, {
					mounts: sidecarMounts,
					permissions: undefined,
					commandPermissions: {},
					loopbackExemptPorts: options?.loopbackExemptPorts,
					packages: sidecarPackages,
					packagesMountAt: OPT_AGENTOS_ROOT,
					hostFunctionShimCommands: hostFunctionBootstrapCommands,
				});
				for (const command of configuredVm.projectedCommands) {
					commandGuestPaths.set(command.name, command.guestPath);
				}
				if (hostFunctions.length > 0) {
					hostFunctionReference = await registerHostFunctionsOnSidecar(
						client,
						session,
						nativeVm,
						hostFunctions,
					);
					commandGuestPaths.set("agentos", "/bin/agentos");
					for (const hostFunctionCollection of hostFunctions) {
						commandGuestPaths.set(
							`agentos-${hostFunctionCollection.name}`,
							`/bin/agentos-${hostFunctionCollection.name}`,
						);
					}
				}

				rootBridge = new SidecarKernelProxy({
					client,
					session,
					vm: nativeVm,
					env,
					cwd: "/workspace",
					localMounts,
					sidecarMounts,
					permissions: undefined,
					commandPermissions: {},
					loopbackExemptPorts: options?.loopbackExemptPorts,
					// Retained for runtime mount reconfigures: `configure_vm` is
					// replace-on-write for the whole payload, so post-boot mountFs
					// must resend the boot packages and host-function shims.
					packages: sidecarPackages,
					packagesMountAt: OPT_AGENTOS_ROOT,
					hostFunctionShimCommands: hostFunctionBootstrapCommands,
					commandGuestPaths,
					onDispose: cleanup,
					// The native process is owned by the AgentOsSidecar handle and
					// shared across VMs; disposing this VM must not kill the process.
					ownsClient: false,
				});

				kernel = rootBridge as unknown as Kernel;
				const snapshotClient = client;

				return {
					env,
					hostMounts,
					kernel,
					rootView: rootBridge.createRootView(),
					sidecarMounts,
					sidecarPermissions: undefined,
					commandPermissions: {},
					loopbackExemptPorts: options?.loopbackExemptPorts,
					sidecarClient: client,
					sidecarSession: session,
					sidecarVm: nativeVm,
					snapshotRootFilesystem: async (maxBytes) =>
						createSnapshotExport(
							convertSidecarRootSnapshotEntries(
								await snapshotClient.snapshotRootFilesystem(
									session,
									nativeVm,
									maxBytes,
								),
							),
						),
					hostFunctions,
					hostFunctionReference,
					async dispose() {
						if (kernel) {
							const currentKernel = kernel;
							await currentKernel.dispose();
							kernel = null;
						}
						if (rootBridge) {
							const currentRootBridge = rootBridge;
							await currentRootBridge.dispose();
							rootBridge = null;
							return;
						}
						await cleanup();
					},
				};
			} catch (error) {
				// The native process is shared and owned by the sidecar handle, so
				// never dispose the client here — only tear down this VM's resources.
				if (kernel) {
					await kernel.dispose().catch((cleanupError) => {
						console.error(
							"[agentOS] kernel cleanup failed after VM creation failed",
							cleanupError,
						);
					});
				}
				if (rootBridge) {
					await rootBridge.dispose().catch((cleanupError) => {
						console.error(
							"[agentOS] root bridge cleanup failed after VM creation failed",
							cleanupError,
						);
					});
				} else {
					if (createdNativeVm && nativeSession && client) {
						await client
							.disposeVm(nativeSession, createdNativeVm)
							.catch((cleanupError) => {
								console.error(
									"[agentOS] native VM cleanup failed after VM creation failed",
									cleanupError,
								);
							});
					}
					await cleanup();
				}
				throw error;
			}
		};

		let sidecarLease: AgentOsSidecarVmLease<AgentOsVmAdmin> | null = null;
		let createdVm!: AgentOs;

		try {
			let sharedNativeProcess: SharedSidecarNativeProcess | undefined;
			sidecarLease = await leaseAgentOsSidecarVm(sidecar, {
				prepare: async () => {
					sharedNativeProcess = await ensureSharedSidecarNativeProcess(sidecar);
				},
				createVm: async () => createVmAdmin(sharedNativeProcess),
			});
			const vmAdmin = sidecarLease.admin;

			const vm = new AgentOs(
				vmAdmin.kernel,
				sidecar,
				[],
				vmAdmin.hostMounts,
				vmAdmin.env,
				vmAdmin.rootView,
				vmAdmin.sidecarClient,
				vmAdmin.sidecarSession,
				vmAdmin.sidecarVm,
				options?.onLimitWarning,
			);
			vm._sidecarLease = sidecarLease;
			vm._softwareRegistry = options?.softwareRegistry;
			vm._packageResolver = options?.packageResolver;
			vm._hostFunctions = vmAdmin.hostFunctions;
			vm._hostFunctionReference = vmAdmin.hostFunctionReference;
			vm._disposeHooks.push(...sandboxDisposeHooks);
			vm._installSidecarRequestHandler();
			vm._cronManager = new CronManager(
				vm,
				options?.scheduleDriver ?? new TimerScheduleDriver(),
			);
			createdVm = vm;
		} catch (error) {
			const cleanupErrors: unknown[] = [];
			try {
				await sidecarLease?.dispose();
			} catch (disposeError) {
				cleanupErrors.push(disposeError);
			}
			const sandboxCleanupResults = await Promise.allSettled(
				sandboxDisposeHooks.map((hook) => hook()),
			);
			cleanupErrors.push(
				...sandboxCleanupResults.flatMap((result) =>
					result.status === "rejected" ? [result.reason] : [],
				),
			);
			if (cleanupErrors.length > 0) {
				throw new AggregateError(
					[error, ...cleanupErrors],
					"agentOS VM creation and cleanup failed",
				);
			}
			throw error;
		} finally {
			// A successful lease now owns its own hold; failed admission has
			// finished its cleanup before releasing this reservation.
			releaseSharedSidecarHold(sidecarState);
		}

		// Registry and URL entries install through the same sidecar path as
		// `software.install`, so the bytes are digest-verified before the VM is
		// returned. A failed install disposes the VM instead of returning one
		// without the requested software.
		try {
			for (const source of postBootSoftware) {
				await createdVm._installSoftware(source);
			}
		} catch (error) {
			try {
				await createdVm.dispose();
			} catch (disposeError) {
				throw new AggregateError(
					[error, disposeError],
					"AgentOS VM software install and cleanup failed",
				);
			}
			throw error;
		}
		return createdVm;
	}

	async createContext(contextId: string): Promise<void> {
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			{ type: "create_context", request: { contextId } },
		);
		if (response.type !== "execution_descriptor") {
			throw new Error(`unexpected createContext response: ${response.type}`);
		}
	}

	private async _executionOperation(
		payload: Parameters<SidecarProcess["sendVmRequest"]>[2],
		options: LanguageExecutionOptions,
		background = false,
	): Promise<CodeExecutionResult | InternalBackgroundExecution> {
		if (options.signal?.aborted) {
			throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
		}
		let executionId: string | undefined;
		const earlyOutput: InternalExecutionOutputEvent[] = [];
		const completedBeforeAdmission = new Set<string>();
		const {
			completion,
			resolve: resolveCompletion,
			release: releaseCompletion,
		} = this._pendingCompletion();
		let warnedAboutEarlyEvents = false;
		const warnAboutEarlyEvents = () => {
			if (warnedAboutEarlyEvents) return;
			warnedAboutEarlyEvents = true;
			console.warn(
				"[agentos] execution admission received more than 1024 early events; use process.readOutput() to replay any omitted output",
			);
		};
		const deliverOutput = (event: InternalExecutionOutputEvent) => {
			if (event.channel === "stderr") options.onStderr?.(event.chunk);
			else options.onStdout?.(event.chunk);
		};
		const unsubscribeOutput = this._onExecutionOutput("*", (event) => {
			if (executionId === undefined) {
				if (earlyOutput.length < 1_024) earlyOutput.push(event);
				else warnAboutEarlyEvents();
				return;
			}
			if (event.executionId === executionId) deliverOutput(event);
		});
		let completed = false;
		const unsubscribeCompleted = this._onExecutionCompleted("*", (event) => {
			if (executionId === undefined) {
				if (completedBeforeAdmission.size < 1_024) {
					completedBeforeAdmission.add(event.executionId);
				} else warnAboutEarlyEvents();
				return;
			}
			if (event.executionId === executionId) {
				completed = true;
				resolveCompletion();
			}
		});
		let response: Awaited<ReturnType<SidecarProcess["sendVmRequest"]>>;
		try {
			response = await this._sidecarClient.sendVmRequest(
				this._sidecarSession,
				this._sidecarVm,
				payload,
			);
		} catch (error) {
			unsubscribeOutput();
			unsubscribeCompleted();
			releaseCompletion();
			throw error;
		}
		if (response.type !== "execution_accepted") {
			unsubscribeOutput();
			unsubscribeCompleted();
			releaseCompletion();
			throw new Error(`unexpected execution response: ${response.type}`);
		}
		const descriptor = response.response.execution;
		executionId = response.response.operationId;
		for (const event of earlyOutput) {
			if (event.executionId === executionId) deliverOutput(event);
		}
		completed = completedBeforeAdmission.has(executionId);
		if (completed) resolveCompletion();
		const abort = () => {
			// Admitted executions report cancellation through their structured result.
			void this._cancelExecution(response.response.operationId).catch(
				(error) => {
					console.error("[agentos] failed to cancel aborted execution", error);
				},
			);
		};
		options.signal?.addEventListener("abort", abort, { once: true });
		if (options.signal?.aborted) abort();
		const cleanup = () => {
			unsubscribeOutput();
			unsubscribeCompleted();
			releaseCompletion();
			options.signal?.removeEventListener("abort", abort);
		};
		if (background) {
			if (!descriptor || descriptor.pid === null) {
				cleanup();
				throw new Error("spawned execution admission returned no process id");
			}
			if (completed) cleanup();
			else {
				const unsubscribeBackgroundCompletion = this._onExecutionCompleted(
					descriptor.executionId,
					() => {
						unsubscribeBackgroundCompletion();
						cleanup();
					},
				);
			}
			return {
				executionId: descriptor.executionId,
				pid: descriptor.pid,
				completed,
				completion,
				createdAtMs: safeProtocolNumber(
					descriptor.createdAtMs,
					"process startedAtMs",
				),
			};
		}
		try {
			await completion;
			return await this._waitExecutionResult(response.response.operationId);
		} finally {
			cleanup();
		}
	}

	private async _spawnLanguageOperation(
		buildPayload: (
			options: LanguageExecutionOptions,
			executionId: string,
		) => Parameters<SidecarProcess["sendVmRequest"]>[2],
		options: LanguageSpawnOptions,
		language: "javascript" | "python",
	): Promise<ProcessDescriptor> {
		if ("contextId" in options) {
			throw new Error(
				"contextId is not supported for spawned processes; contexts are for attached operations",
			);
		}
		const releaseRegistrySlot = this._reserveProcessRegistrySlot();
		const executionId = `process-${randomUUID()}`;
		const internalOptions: LanguageExecutionOptions = {
			...options,
			output: options.output,
		};
		try {
			const admitted = (await this._executionOperation(
				buildPayload(internalOptions, executionId),
				internalOptions,
				true,
			)) as InternalBackgroundExecution;
			const descriptor: ProcessDescriptor = {
				pid: admitted.pid,
				state: "running",
				language,
				startedAtMs: admitted.createdAtMs,
			};
			this._languageProcesses.set(admitted.pid, {
				executionId: admitted.executionId,
				descriptor,
				outputHandlers: new Set(),
				exitHandlers: new Set(),
			});
			this._languageProcessIds.set(admitted.executionId, admitted.pid);
			releaseRegistrySlot();
			const reconcileCompletion = async () => {
				if (!this._languageProcesses.get(admitted.pid)?.exit) {
					await this._waitProcess(admitted.pid);
				}
			};
			if (admitted.completed) await reconcileCompletion();
			else {
				void admitted.completion.then(reconcileCompletion).catch((error) => {
					// dispose() settles the exit of every process it terminates.
					if (this._vmDisposal !== null) return;
					console.error(
						"[agentos] failed to reconcile spawned process completion",
						error,
					);
				});
			}
			if (options.signal) {
				const abort = () => {
					void this._killProcess(admitted.pid);
				};
				options.signal.addEventListener("abort", abort, { once: true });
			}
			return (
				this._languageProcesses.get(admitted.pid)?.descriptor ?? descriptor
			);
		} finally {
			releaseRegistrySlot();
		}
	}

	private async _exec(
		command: string,
		options: LanguageExecutionOptions = {},
	): Promise<CodeExecutionResult> {
		return (await this._executionOperation(
			{
				type: "shell_execution",
				request: { process: processExecutionOptions(options), command },
			},
			options,
		)) as CodeExecutionResult;
	}

	private async _execFile(
		command: string,
		args: readonly string[] = [],
		options: Omit<LanguageExecutionOptions, "args"> = {},
	): Promise<CodeExecutionResult> {
		const operationOptions = { ...options, args: [...args] };
		return (await this._executionOperation(
			{
				type: "argv_execution",
				request: {
					process: processExecutionOptions(operationOptions),
					command,
				},
			},
			operationOptions,
		)) as CodeExecutionResult;
	}

	/** @deprecated Use `process.exec()` for lifecycle-aware execution. */
	async exec(
		command: string,
		options?: KernelExecOptions,
	): Promise<KernelExecResult> {
		checkExecutionCpuLimit(options?.cpuTimeLimitMs);
		checkExecutionTimingMitigation(options?.timingMitigation);
		return this.#kernel.exec(command, options);
	}

	/** @deprecated Use `process.execFile()` for lifecycle-aware execution. */
	async execArgv(
		command: string,
		args: readonly string[] = [],
		options?: KernelExecOptions,
	): Promise<KernelExecResult> {
		checkExecutionCpuLimit(options?.cpuTimeLimitMs);
		checkExecutionTimingMitigation(options?.timingMitigation);
		const kernel = this.#kernel as unknown as {
			execArgv(
				command: string,
				args?: readonly string[],
				options?: KernelExecOptions,
			): Promise<KernelExecResult>;
		};
		return kernel.execArgv(command, args, options);
	}

	private async _executeJavaScript(
		source: string,
		options: JavaScriptExecutionOptions = {},
	): Promise<CodeExecutionResult> {
		return (await this._executionOperation(
			{
				type: "javascript_execution",
				request: {
					process: processExecutionOptions(options),
					source,
					format:
						options.format === "commonjs"
							? executionProtocol.JavaScriptModuleFormat.CommonJs
							: executionProtocol.JavaScriptModuleFormat.Module,
					filePath: options.filePath ?? null,
					inputs: options.inputs ? JSON.stringify(options.inputs) : null,
				},
			},
			options,
		)) as CodeExecutionResult;
	}

	private async _evaluationOperation<T>(
		payload: Parameters<SidecarProcess["sendVmRequest"]>[2],
		options: LanguageExecutionOptions,
	): Promise<CodeEvaluationResult<T>> {
		const result = (await this._executionOperation(
			payload,
			options,
		)) as CodeExecutionResult;
		if (result.outcome !== "succeeded") return result;
		const value = (result as MappedExecutionResult).evaluationValue;
		if (value === undefined) {
			throw new Error(
				"successful evaluation did not return a JSON-serializable value",
			);
		}
		return { ...result, value: value as T } as CodeEvaluationResult<T>;
	}

	private _evaluateJavaScript<T = JsonValue>(
		expression: string,
		options?: JavaScriptEvaluationOptions,
	): Promise<CodeEvaluationResult<T>>;
	private async _evaluateJavaScript<T = JsonValue>(
		expression: string,
		options: JavaScriptEvaluationOptions = {},
	): Promise<CodeEvaluationResult<T>> {
		return this._evaluationOperation<T>(
			{
				type: "javascript_evaluation",
				request: {
					process: processExecutionOptions(options),
					expression,
					format:
						options.format === "commonjs"
							? executionProtocol.JavaScriptModuleFormat.CommonJs
							: executionProtocol.JavaScriptModuleFormat.Module,
					filePath: options.filePath ?? null,
					inputs: options.inputs ? JSON.stringify(options.inputs) : null,
				},
			},
			options,
		);
	}

	private async _executeJavaScriptFile(
		path: string,
		options: LanguageExecutionOptions = {},
	): Promise<CodeExecutionResult> {
		return (await this._executionOperation(
			{
				type: "javascript_file_execution",
				request: { process: processExecutionOptions(options), path },
			},
			options,
		)) as CodeExecutionResult;
	}

	private _spawnJavaScript(
		source: string,
		options: LanguageSpawnOptions = {},
	): Promise<ProcessDescriptor> {
		return this._spawnLanguageOperation(
			(operationOptions, executionId) => ({
				type: "javascript_execution",
				request: {
					process: processExecutionOptions(operationOptions, {
						background: true,
						executionId,
					}),
					source,
					format: executionProtocol.JavaScriptModuleFormat.Module,
					filePath: null,
					inputs: null,
				},
			}),
			options,
			"javascript",
		);
	}

	private _spawnJavaScriptFile(
		path: string,
		options: LanguageSpawnOptions = {},
	): Promise<ProcessDescriptor> {
		return this._spawnLanguageOperation(
			(operationOptions, executionId) => ({
				type: "javascript_file_execution",
				request: {
					process: processExecutionOptions(operationOptions, {
						background: true,
						executionId,
					}),
					path,
				},
			}),
			options,
			"javascript",
		);
	}

	private async _executeTypeScript(
		source: string,
		options: TypeScriptExecutionOptions = {},
	): Promise<CodeExecutionResult> {
		return (await this._executionOperation(
			{
				type: "typescript_execution",
				request: {
					process: processExecutionOptions(options),
					source,
					filePath: options.filePath ?? null,
					tsconfigPath: options.tsconfigPath ?? null,
					compilerOptions: options.compilerOptions
						? JSON.stringify(options.compilerOptions)
						: null,
					inputs: options.inputs ? JSON.stringify(options.inputs) : null,
				},
			},
			options,
		)) as CodeExecutionResult;
	}

	private _evaluateTypeScript<T = JsonValue>(
		expression: string,
		options?: TypeScriptEvaluationOptions,
	): Promise<CodeEvaluationResult<T>>;
	private async _evaluateTypeScript<T = JsonValue>(
		expression: string,
		options: TypeScriptEvaluationOptions = {},
	): Promise<CodeEvaluationResult<T>> {
		return this._evaluationOperation<T>(
			{
				type: "typescript_evaluation",
				request: {
					process: processExecutionOptions(options),
					expression,
					filePath: options.filePath ?? null,
					tsconfigPath: options.tsconfigPath ?? null,
					compilerOptions: options.compilerOptions
						? JSON.stringify(options.compilerOptions)
						: null,
					inputs: options.inputs ? JSON.stringify(options.inputs) : null,
				},
			},
			options,
		);
	}

	private async _executeTypeScriptFile(
		path: string,
		options: TypeScriptFileExecutionOptions = {},
	): Promise<CodeExecutionResult> {
		return (await this._executionOperation(
			{
				type: "typescript_file_execution",
				request: {
					process: processExecutionOptions(options),
					path,
					tsconfigPath: options.tsconfigPath ?? null,
					compilerOptions: options.compilerOptions
						? JSON.stringify(options.compilerOptions)
						: null,
				},
			},
			options,
		)) as CodeExecutionResult;
	}

	private _spawnTypeScript(
		source: string,
		options: LanguageSpawnOptions = {},
	): Promise<ProcessDescriptor> {
		return this._spawnLanguageOperation(
			(operationOptions, executionId) => ({
				type: "typescript_execution",
				request: {
					process: processExecutionOptions(operationOptions, {
						background: true,
						executionId,
					}),
					source,
					filePath: null,
					tsconfigPath: null,
					compilerOptions: null,
					inputs: null,
				},
			}),
			options,
			"javascript",
		);
	}

	private _spawnTypeScriptFile(
		path: string,
		options: LanguageSpawnOptions = {},
	): Promise<ProcessDescriptor> {
		return this._spawnLanguageOperation(
			(operationOptions, executionId) => ({
				type: "typescript_file_execution",
				request: {
					process: processExecutionOptions(operationOptions, {
						background: true,
						executionId,
					}),
					path,
					tsconfigPath: null,
					compilerOptions: null,
				},
			}),
			options,
			"javascript",
		);
	}

	private async _checkTypeScript(
		source: string,
		options: TypeScriptCheckOptions = {},
	): Promise<TypeScriptCheckResult> {
		const result = (await this._executionOperation(
			{
				type: "typescript_check",
				request: {
					identity: executionIdentity(options),
					output: executionOutput(options),
					source,
					cwd: options.cwd ?? null,
					filePath: options.filePath ?? null,
					tsconfigPath: options.tsconfigPath ?? null,
					compilerOptions: options.compilerOptions
						? JSON.stringify(options.compilerOptions)
						: null,
					timeoutMs: protocolTimeout(options.timeoutMs),
				},
			},
			options,
		)) as MappedExecutionResult;
		return mapTypeScriptCheckResult(result);
	}

	private async _checkTypeScriptProject(
		options: Omit<TypeScriptCheckOptions, "filePath" | "compilerOptions"> = {},
	): Promise<TypeScriptCheckResult> {
		const result = (await this._executionOperation(
			{
				type: "typescript_project_check",
				request: {
					identity: executionIdentity(options),
					output: executionOutput(options),
					cwd: options.cwd ?? null,
					tsconfigPath: options.tsconfigPath ?? null,
					timeoutMs: protocolTimeout(options.timeoutMs),
				},
			},
			options,
		)) as MappedExecutionResult;
		return mapTypeScriptCheckResult(result);
	}

	private async _installNpmPackages(
		options?: NpmProjectInstallOptions,
	): Promise<CodeExecutionResult>;
	private async _installNpmPackages(
		packages: string | string[],
		options?: NpmPackageInstallOptions,
	): Promise<CodeExecutionResult>;
	private async _installNpmPackages(
		packagesOrOptions: string | string[] | NpmProjectInstallOptions = {},
		maybeOptions: NpmPackageInstallOptions = {},
	): Promise<CodeExecutionResult> {
		if (
			typeof packagesOrOptions === "string" ||
			Array.isArray(packagesOrOptions)
		) {
			const packages = Array.isArray(packagesOrOptions)
				? packagesOrOptions
				: [packagesOrOptions];
			return (await this._executionOperation(
				{
					type: "npm_package_install",
					request: {
						identity: executionIdentity(maybeOptions),
						output: executionOutput(maybeOptions),
						cwd: maybeOptions.cwd ?? null,
						env: maybeOptions.env
							? new Map(Object.entries(maybeOptions.env))
							: null,
						timeoutMs: protocolTimeout(maybeOptions.timeoutMs),
						packages,
						dev: maybeOptions.dev ?? null,
						global: maybeOptions.global ?? null,
					},
				},
				maybeOptions,
			)) as CodeExecutionResult;
		}
		const options = packagesOrOptions;
		return (await this._executionOperation(
			{
				type: "npm_project_install",
				request: {
					identity: executionIdentity(options),
					output: executionOutput(options),
					cwd: options.cwd ?? null,
					env: options.env ? new Map(Object.entries(options.env)) : null,
					timeoutMs: protocolTimeout(options.timeoutMs),
					frozen: options.frozen ?? null,
				},
			},
			options,
		)) as CodeExecutionResult;
	}

	private async _executeNpmScript(
		script: string,
		options: LanguageExecutionOptions = {},
	): Promise<CodeExecutionResult> {
		return (await this._executionOperation(
			{
				type: "npm_script_execution",
				request: { process: processExecutionOptions(options), script },
			},
			options,
		)) as CodeExecutionResult;
	}

	private async _executeNpmPackage(
		packageSpec: string,
		options: LanguageExecutionOptions & { binary?: string } = {},
	): Promise<CodeExecutionResult> {
		return (await this._executionOperation(
			{
				type: "npm_package_execution",
				request: {
					process: processExecutionOptions(options),
					packageSpec,
					binary: options.binary ?? null,
				},
			},
			options,
		)) as CodeExecutionResult;
	}

	private async _executePython(
		source: string,
		options: InlineExecutionOptions = {},
	): Promise<CodeExecutionResult> {
		return (await this._executionOperation(
			{
				type: "python_execution",
				request: {
					process: processExecutionOptions(options),
					source,
					inputs: options.inputs ? JSON.stringify(options.inputs) : null,
				},
			},
			options,
		)) as CodeExecutionResult;
	}

	private _evaluatePython<T = JsonValue>(
		expression: string,
		options?: InlineExecutionOptions,
	): Promise<CodeEvaluationResult<T>>;
	private async _evaluatePython<T = JsonValue>(
		expression: string,
		options: InlineExecutionOptions = {},
	): Promise<CodeEvaluationResult<T>> {
		return this._evaluationOperation<T>(
			{
				type: "python_evaluation",
				request: {
					process: processExecutionOptions(options),
					expression,
					inputs: options.inputs ? JSON.stringify(options.inputs) : null,
				},
			},
			options,
		);
	}

	private async _executePythonFile(
		path: string,
		options: LanguageExecutionOptions = {},
	): Promise<CodeExecutionResult> {
		return (await this._executionOperation(
			{
				type: "python_file_execution",
				request: { process: processExecutionOptions(options), path },
			},
			options,
		)) as CodeExecutionResult;
	}

	private async _executePythonModule(
		module: string,
		options: LanguageExecutionOptions = {},
	): Promise<CodeExecutionResult> {
		return (await this._executionOperation(
			{
				type: "python_module_execution",
				request: { process: processExecutionOptions(options), module },
			},
			options,
		)) as CodeExecutionResult;
	}

	private _spawnPython(
		source: string,
		options: LanguageSpawnOptions = {},
	): Promise<ProcessDescriptor> {
		return this._spawnLanguageOperation(
			(operationOptions, executionId) => ({
				type: "python_execution",
				request: {
					process: processExecutionOptions(operationOptions, {
						background: true,
						executionId,
					}),
					source,
					inputs: null,
				},
			}),
			options,
			"python",
		);
	}

	private _spawnPythonFile(
		path: string,
		options: LanguageSpawnOptions = {},
	): Promise<ProcessDescriptor> {
		return this._spawnLanguageOperation(
			(operationOptions, executionId) => ({
				type: "python_file_execution",
				request: {
					process: processExecutionOptions(operationOptions, {
						background: true,
						executionId,
					}),
					path,
				},
			}),
			options,
			"python",
		);
	}

	private _spawnPythonModule(
		module: string,
		options: LanguageSpawnOptions = {},
	): Promise<ProcessDescriptor> {
		return this._spawnLanguageOperation(
			(operationOptions, executionId) => ({
				type: "python_module_execution",
				request: {
					process: processExecutionOptions(operationOptions, {
						background: true,
						executionId,
					}),
					module,
				},
			}),
			options,
			"python",
		);
	}

	private async _installPythonPackages(
		options?: PythonInstallOptions,
	): Promise<CodeExecutionResult>;
	private async _installPythonPackages(
		packages: string | string[],
		options?: PythonInstallOptions,
	): Promise<CodeExecutionResult>;
	private async _installPythonPackages(
		packagesOrOptions: string | string[] | PythonInstallOptions = {},
		maybeOptions: PythonInstallOptions = {},
	): Promise<CodeExecutionResult> {
		const packages =
			typeof packagesOrOptions === "string"
				? [packagesOrOptions]
				: Array.isArray(packagesOrOptions)
					? packagesOrOptions
					: [];
		const options =
			typeof packagesOrOptions === "string" || Array.isArray(packagesOrOptions)
				? maybeOptions
				: packagesOrOptions;
		return (await this._executionOperation(
			{
				type: "python_install",
				request: {
					identity: executionIdentity(options),
					output: executionOutput(options),
					cwd: options.cwd ?? null,
					env: options.env ? new Map(Object.entries(options.env)) : null,
					timeoutMs: protocolTimeout(options.timeoutMs),
					packages,
					upgrade: options.upgrade ?? null,
					requirementsFile: options.requirementsFile ?? null,
					indexUrl: options.indexUrl ?? null,
					extraIndexUrls: options.extraIndexUrls ?? [],
				},
			},
			options,
		)) as CodeExecutionResult;
	}

	private async _getContext(contextId: string): Promise<ContextDescriptor> {
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			{ type: "get_execution", request: { executionId: contextId } },
		);
		if (response.type !== "execution_descriptor") {
			throw new Error(`unexpected getContext response: ${response.type}`);
		}
		return mapExecutionDescriptor(response.response.execution);
	}

	private async _listContexts(): Promise<ContextDescriptor[]> {
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			{ type: "list_executions" },
		);
		if (response.type !== "execution_list") {
			throw new Error(`unexpected listContexts response: ${response.type}`);
		}
		return response.response.executions.map(mapExecutionDescriptor);
	}

	private async _waitExecutionResult(
		executionId: string,
	): Promise<MappedExecutionResult> {
		const {
			completion,
			resolve: resolveCompletion,
			release: releaseCompletion,
		} = this._pendingCompletion();
		const unsubscribe = this._onExecutionCompleted(executionId, () => {
			resolveCompletion();
		});
		let response: Awaited<ReturnType<SidecarProcess["sendVmRequest"]>>;
		try {
			try {
				response = await this._sidecarClient.sendVmRequest(
					this._sidecarSession,
					this._sidecarVm,
					{ type: "wait_execution", request: { executionId } },
				);
			} catch (error) {
				if (
					!(error instanceof SidecarRejectedError) ||
					error.detail.code !== "execution_busy"
				) {
					throw error;
				}
				await completion;
				response = await this._sidecarClient.sendVmRequest(
					this._sidecarSession,
					this._sidecarVm,
					{ type: "wait_execution", request: { executionId } },
				);
			}
		} finally {
			unsubscribe();
			releaseCompletion();
		}
		if (response.type !== "execution_completed") {
			throw new Error(`unexpected waitExecution response: ${response.type}`);
		}
		return mapExecutionResult(response.response);
	}

	private async _cancelExecution(executionId: string): Promise<void> {
		await this._descriptorLifecycleRequest("cancel_execution", executionId);
	}

	private async _signalExecution(
		executionId: string,
		signal: ExecutionSignal,
	): Promise<void> {
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			{ type: "signal_execution", request: { executionId, signal } },
		);
		if (response.type !== "execution_descriptor") {
			throw new Error(`unexpected signalExecution response: ${response.type}`);
		}
	}

	private async _resetContext(contextId: string): Promise<void> {
		await this._descriptorLifecycleRequest("reset_execution", contextId);
	}

	private async _descriptorLifecycleRequest(
		type: "cancel_execution" | "reset_execution",
		executionId: string,
	): Promise<ContextDescriptor> {
		const payload =
			type === "cancel_execution"
				? ({ type, request: { executionId } } as const)
				: ({ type, request: { executionId } } as const);
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			payload,
		);
		if (response.type !== "execution_descriptor") {
			throw new Error(`unexpected ${type} response: ${response.type}`);
		}
		return mapExecutionDescriptor(response.response.execution);
	}

	private async _deleteContext(contextId: string): Promise<void> {
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			{ type: "delete_execution", request: { executionId: contextId } },
		);
		if (response.type !== "execution_deleted") {
			throw new Error(`unexpected deleteContext response: ${response.type}`);
		}
	}

	private async _writeExecutionStdin(
		executionId: string,
		data: string | Uint8Array,
	): Promise<void> {
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			{
				type: "write_execution_stdin",
				request: { executionId, chunk: executionBytes(data) as ArrayBuffer },
			},
		);
		if (response.type !== "execution_io") {
			throw new Error(
				`unexpected writeExecutionStdin response: ${response.type}`,
			);
		}
	}

	private async _closeExecutionStdin(executionId: string): Promise<void> {
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			{ type: "close_execution_stdin", request: { executionId } },
		);
		if (response.type !== "execution_io") {
			throw new Error(
				`unexpected closeExecutionStdin response: ${response.type}`,
			);
		}
	}

	private async _resizeExecutionPty(
		executionId: string,
		size: { cols: number; rows: number },
	): Promise<void> {
		const cols = protocolUnsigned(size.cols, 0xffff, "size.cols");
		const rows = protocolUnsigned(size.rows, 0xffff, "size.rows");
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			{
				type: "resize_execution_pty",
				request: { executionId, cols, rows },
			},
		);
		if (response.type !== "execution_io") {
			throw new Error(
				`unexpected resizeExecutionPty response: ${response.type}`,
			);
		}
	}

	private async _readExecutionOutput(
		executionId: string,
		options: { cursor?: string; limit?: number } = {},
	): Promise<InternalExecutionOutputPage> {
		const limit =
			options.limit === undefined
				? null
				: protocolUnsigned(options.limit, 0xffff_ffff, "limit");
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			{
				type: "read_execution_output",
				request: {
					executionId,
					cursor: options.cursor ?? null,
					limit,
				},
			},
		);
		if (response.type !== "execution_output_page") {
			throw new Error(
				`unexpected readExecutionOutput response: ${response.type}`,
			);
		}
		return {
			events: response.response.events.map(mapExecutionOutputEvent),
			nextCursor: response.response.nextCursor,
			hasMore: response.response.hasMore,
			truncated: response.response.truncated,
		};
	}

	private _onExecutionOutput(
		executionId: string,
		handler: (event: InternalExecutionOutputEvent) => void,
	): () => void {
		const handlers =
			this._executionOutputHandlers.get(executionId) ?? new Set();
		handlers.add(handler);
		this._executionOutputHandlers.set(executionId, handlers);
		return () => {
			handlers.delete(handler);
			if (handlers.size === 0)
				this._executionOutputHandlers.delete(executionId);
		};
	}

	/**
	 * Settle every language process after DisposeVm. A process that finished
	 * before the dispose was already settled by the completion the dispose
	 * delivered. On success the sidecar terminated the rest, so each reports a
	 * signalled exit. On failure their termination is unproven, so their waits
	 * fail with the disposal error.
	 */
	private _settleLanguageProcessesAfterDisposal(failure: Error | null): void {
		if (!failure) {
			for (const [pid, process] of this._languageProcesses) {
				if (process.exit) continue;
				const exit: ProcessExit = {
					pid,
					outcome: "signalled",
					exitCode: 137,
					exitSignal: 9,
					signal: "SIGKILL",
				};
				process.exit = exit;
				process.descriptor = {
					...process.descriptor,
					state: "exited",
					exitCode: exit.exitCode,
					exitSignal: exit.exitSignal,
				};
				for (const handler of process.exitHandlers) {
					try {
						handler(exit);
					} catch (error) {
						console.error("agentOS process exit handler failed", error);
					}
				}
			}
		}
		const pendingError =
			failure ??
			new Error(
				"ERR_AGENTOS_VM_DISPOSED: the VM was disposed before the execution reported completion",
			);
		for (const reject of this._pendingCompletionRejects) reject(pendingError);
		this._pendingCompletionRejects.clear();
		this._languageProcesses.clear();
		this._languageProcessIds.clear();
	}

	/** A completion signal that rejects if the sidecar exits before it resolves. */
	private _pendingCompletion(): {
		completion: Promise<void>;
		resolve: () => void;
		release: () => void;
	} {
		let resolve!: () => void;
		let reject!: (error: Error) => void;
		const completion = new Promise<void>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		// Callers await the signal only on some paths; an unawaited rejection
		// must not surface as an unhandled rejection.
		completion.catch(() => {});
		this._pendingCompletionRejects.add(reject);
		return {
			completion,
			resolve,
			release: () => this._pendingCompletionRejects.delete(reject),
		};
	}

	private _onExecutionCompleted(
		executionId: string,
		handler: (event: InternalExecutionCompletedEvent) => void,
	): () => void {
		const handlers =
			this._executionCompletedHandlers.get(executionId) ?? new Set();
		handlers.add(handler);
		this._executionCompletedHandlers.set(executionId, handlers);
		return () => {
			handlers.delete(handler);
			if (handlers.size === 0)
				this._executionCompletedHandlers.delete(executionId);
		};
	}

	private _trackProcess(
		proc: ManagedProcess,
		command: string,
		args: string[],
		retainEvents: boolean,
		outputHandlers: Set<(event: ProcessOutput) => void>,
		exitHandlers: Set<(event: ProcessExit) => void>,
	): ProcessDescriptor {
		const entry = {
			proc,
			command,
			args,
			startedAtMs: Date.now(),
			retainEvents,
			processId: proc.processId,
			exit: undefined as ProcessExit | undefined,
			outputHandlers,
			exitHandlers,
		};
		this._processes.set(proc.pid, entry);

		// NOTE: do NOT delete from `_processes` on exit — the public API contract
		// (getProcess/listProcesses/stopProcess, see process-management.test.ts)
		// requires exited processes to stay queryable (running:false, exitCode set).
		// `_processes` is a process table for this VM's lifetime; it is freed wholesale
		// in dispose(). (H5: the leak was that dispose() never cleared it.)
		void proc
			.wait()
			.then((code) => {
				this._recordProcessExit(proc.pid, code, proc.exitSignal ?? null, proc);
			})
			.catch((error) => {
				// A failed wait is not an exit event. Explicit process.wait calls retain
				// the error, and callers may still signal an unconfirmed live process.
				console.error(
					`[agentOS] process ${proc.pid} exit observation failed`,
					error,
				);
			});

		return {
			pid: proc.pid,
			state: "running",
			command,
			startedAtMs: entry.startedAtMs,
		};
	}

	private _recordProcessExit(
		pid: number,
		exitCode: number,
		exitSignal: number | null,
		expectedProcess: ManagedProcess,
	): void {
		const entry = this._processes.get(pid);
		if (!entry || entry.proc !== expectedProcess || entry.exit) return;
		const exit: ProcessExit = {
			pid,
			exitCode,
			outcome: exitSignal !== null ? "signalled" : "exited",
			...(exitSignal !== null
				? { exitSignal, signal: toSidecarSignalName(exitSignal) }
				: {}),
		};
		entry.exit = exit;
		for (const handler of entry.exitHandlers) {
			try {
				handler(exit);
			} catch (error) {
				console.error("[agentOS] process exit handler failed", error);
			}
		}
	}

	private _reserveProcessRegistrySlot(): () => void {
		this._pruneExitedProcesses(this._pendingProcessRegistrations + 1);
		const retained = this._processes.size + this._languageProcesses.size;
		const admitted = retained + this._pendingProcessRegistrations + 1;
		if (admitted > PROCESS_REGISTRY_LIMIT) {
			throw Object.assign(
				new Error(
					`process registry limit ${PROCESS_REGISTRY_LIMIT} reached; wait for an exited process to be evicted or raise PROCESS_REGISTRY_LIMIT`,
				),
				{
					code: "ERR_AGENTOS_RESOURCE_LIMIT",
					limitName: "process_registry_entries",
					configuredLimit: PROCESS_REGISTRY_LIMIT,
					requested: admitted,
					configurationPath: "PROCESS_REGISTRY_LIMIT",
					unit: "processes",
					scope: "vm",
					operation: "process.spawn",
					retryable: true,
				},
			);
		}
		this._pendingProcessRegistrations += 1;
		if (admitted >= PROCESS_REGISTRY_LIMIT * 0.8) {
			console.warn(
				"[agentos] process registry admission approaches PROCESS_REGISTRY_LIMIT",
				{ admitted, limit: PROCESS_REGISTRY_LIMIT },
			);
		}
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			this._pendingProcessRegistrations -= 1;
		};
	}

	private _pruneExitedProcesses(reserveSlots: number): void {
		const retained = this._processes.size + this._languageProcesses.size;
		const target = Math.max(0, PROCESS_REGISTRY_LIMIT - reserveSlots);
		let removeCount = retained - target;
		if (removeCount <= 0) return;

		const exited = [
			...[...this._processes.entries()]
				.filter(([, entry]) => entry.exit !== undefined)
				.map(([pid, entry]) => ({
					kind: "process" as const,
					pid,
					startedAtMs: entry.startedAtMs,
				})),
			...[...this._languageProcesses.entries()]
				.filter(([, entry]) => entry.exit !== undefined)
				.map(([pid, entry]) => ({
					kind: "language" as const,
					pid,
					startedAtMs: entry.descriptor.startedAtMs,
				})),
		].sort(
			(left, right) =>
				left.startedAtMs - right.startedAtMs || left.pid - right.pid,
		);

		for (const entry of exited) {
			if (removeCount <= 0) break;
			if (entry.kind === "process") {
				this._processes.delete(entry.pid);
			} else {
				const language = this._languageProcesses.get(entry.pid);
				if (language) this._languageProcessIds.delete(language.executionId);
				this._languageProcesses.delete(entry.pid);
			}
			removeCount -= 1;
		}
	}

	private _spawnProcess(
		command: string,
		args: string[] = [],
		options: ProcessSpawnOptions = {},
	): ProcessDescriptor {
		const releaseRegistrySlot = this._reserveProcessRegistrySlot();
		const outputHandlers = new Set<(event: ProcessOutput) => void>();
		const exitHandlers = new Set<(event: ProcessExit) => void>();
		let proc: ManagedProcess;
		try {
			proc = this.#kernel.spawn(command, args, {
				cwd: options.cwd,
				env: options.env,
				stdin: options.stdin,
				timeout: options.timeoutMs,
				streamStdin: options.streamStdin ?? true,
				retainOutput: options.output?.retainEvents ?? false,
				onStdout: (data, metadata) => {
					options?.onStdout?.(data);
					for (const h of outputHandlers) {
						h({ pid: proc.pid, stream: "stdout", data, ...metadata });
					}
				},
				onStderr: (data, metadata) => {
					options?.onStderr?.(data);
					for (const h of outputHandlers) {
						h({ pid: proc.pid, stream: "stderr", data, ...metadata });
					}
				},
			});

			return this._trackProcess(
				proc,
				command,
				args,
				options.output?.retainEvents ?? false,
				outputHandlers,
				exitHandlers,
			);
		} finally {
			releaseRegistrySlot();
		}
	}

	spawn(
		command: string,
		args: string[] = [],
		options?: ProcessSpawnOptions,
	): ProcessDescriptor {
		return this._spawnProcess(command, args, options);
	}

	/** Write data to a process's stdin. */
	private _writeProcessStdin(
		pid: number,
		data: string | Uint8Array,
	): Promise<void> {
		const language = this._languageProcesses.get(pid);
		if (language) {
			return this._writeExecutionStdin(language.executionId, data);
		}
		const entry = this._processes.get(pid);
		if (!entry) throw new Error(`Process not found: ${pid}`);
		return entry.proc.writeStdin(data);
	}

	/** Close a process's stdin stream. */
	private _closeProcessStdin(pid: number): Promise<void> {
		const language = this._languageProcesses.get(pid);
		if (language) {
			return this._closeExecutionStdin(language.executionId);
		}
		const entry = this._processes.get(pid);
		if (!entry) throw new Error(`Process not found: ${pid}`);
		return entry.proc.closeStdin();
	}

	/** Subscribe to stdout and stderr from a process. */
	onProcessOutput(
		pid: number,
		handler: (event: ProcessOutput) => void,
	): () => void {
		const entry = this._processes.get(pid) ?? this._languageProcesses.get(pid);
		if (!entry) throw new Error(`Process not found: ${pid}`);
		entry.outputHandlers.add(handler);
		return () => {
			entry.outputHandlers.delete(handler);
		};
	}

	/** Subscribe to process exit. Returns an unsubscribe function. */
	onProcessExit(
		pid: number,
		handler: (event: ProcessExit) => void,
	): () => void {
		const entry = this._processes.get(pid) ?? this._languageProcesses.get(pid);
		if (!entry) throw new Error(`Process not found: ${pid}`);
		// If already exited, call immediately.
		if ("exit" in entry && entry.exit) {
			handler(entry.exit);
			return () => {};
		}
		entry.exitHandlers.add(handler);
		return () => {
			entry.exitHandlers.delete(handler);
		};
	}

	/** Wait for a process to exit. Returns the exit code. */
	private async _waitProcess(pid: number): Promise<ProcessExit> {
		const language = this._languageProcesses.get(pid);
		if (language) {
			if (language.exit) return language.exit;
			let result: MappedExecutionResult;
			try {
				result = await this._waitExecutionResult(language.executionId);
			} catch (error) {
				// Disposal terminates the process in the sidecar and settles its
				// exit here, so a wait it interrupts reports that exit.
				if (this._vmDisposal !== null) {
					await this._vmDisposal;
					if (language.exit) return language.exit;
				}
				throw error;
			}
			if (language.exit) return language.exit;
			if (result.exitCode === undefined) {
				throw Object.assign(
					new Error(
						`termination_failed: background execution ${language.executionId} completed without an exit status`,
					),
					{
						code: "termination_failed",
						executionId: language.executionId,
					},
				);
			}
			const exit: ProcessExit = {
				pid,
				outcome:
					result.outcome === "timed_out"
						? "timed_out"
						: result.exitSignal !== undefined
							? "signalled"
							: "exited",
				...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
				...(result.exitSignal !== undefined
					? {
							exitSignal: result.exitSignal,
							signal: toSidecarSignalName(result.exitSignal),
						}
					: {}),
			};
			language.exit = exit;
			language.descriptor = {
				...language.descriptor,
				state: "exited",
				exitCode: exit.exitCode,
				exitSignal: exit.exitSignal,
			};
			for (const handler of language.exitHandlers) handler(exit);
			return exit;
		}
		const entry = this._processes.get(pid);
		if (!entry) throw new Error(`Process not found: ${pid}`);
		if (entry.exit) return entry.exit;
		const exitCode = await entry.proc.wait();
		const exitSignal = entry.proc.exitSignal ?? null;
		this._recordProcessExit(pid, exitCode, exitSignal, entry.proc);
		// Disposal can retire the registry before the owned process confirms exit.
		// Return that process's observed pair without re-inserting it or touching a replacement.
		return (
			entry.exit ?? {
				pid,
				exitCode,
				outcome: exitSignal !== null ? "signalled" : "exited",
				...(exitSignal !== null
					? { exitSignal, signal: toSidecarSignalName(exitSignal) }
					: {}),
			}
		);
	}

	private _assertSafeAbsolutePath(path: string): void {
		if (!path.startsWith("/")) {
			throw new Error(`Path must be absolute: ${path}`);
		}
		if (posixPath.normalize(path) !== path) {
			throw new Error(`Path must be normalized: ${path}`);
		}
	}

	private _assertWritableAbsolutePath(path: string): void {
		this._assertSafeAbsolutePath(path);
		if (path === "/proc" || path.startsWith("/proc/")) {
			throw new Error(`Path is read-only: ${path}`);
		}
	}

	private _vfs(): VirtualFileSystem {
		return (this.#kernel as unknown as { vfs: VirtualFileSystem }).vfs;
	}

	/** One bounded positional read. Kernel pread quotas still govern length. */
	private async _readFileRange(
		path: string,
		offset: number,
		length: number,
	): Promise<Uint8Array> {
		this._assertSafeAbsolutePath(path);
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!Number.isSafeInteger(length) ||
			length < 0
		) {
			throw new RangeError(
				"readFileRange offset and length must be non-negative safe integers",
			);
		}
		return this._vfs().pread(path, offset, length);
	}

	private async _readFile(path: string): Promise<Uint8Array> {
		this._assertSafeAbsolutePath(path);
		return this.#kernel.readFile(path);
	}

	private async _writeFile(
		path: string,
		content: string | Uint8Array,
	): Promise<void> {
		this._assertWritableAbsolutePath(path);
		return this.#kernel.writeFile(path, content);
	}

	private async _writeFiles(
		entries: BatchWriteEntry[],
	): Promise<BatchWriteResult[]> {
		if (this.#kernel instanceof SidecarKernelProxy) {
			const results: BatchWriteResult[] = entries.map((entry) => ({
				path: entry.path,
				success: true,
			}));
			const writable: Array<{ index: number; entry: BatchWriteEntry }> = [];
			entries.forEach((entry, index) => {
				try {
					this._assertWritableAbsolutePath(entry.path);
					writable.push({ index, entry });
				} catch (err: unknown) {
					results[index] = {
						path: entry.path,
						success: false,
						error: err instanceof Error ? err.message : String(err),
					};
				}
			});
			const errors = await this.#kernel.writeFiles(
				writable.map(({ entry }) => entry),
			);
			errors.forEach((error, position) => {
				if (error !== null) {
					const { index, entry } = writable[position];
					results[index] = { path: entry.path, success: false, error };
				}
			});
			return results;
		}
		const results: BatchWriteResult[] = [];
		for (const entry of entries) {
			try {
				this._assertWritableAbsolutePath(entry.path);
				// Create parent directories as needed
				const parentDir = entry.path.substring(0, entry.path.lastIndexOf("/"));
				if (parentDir) {
					await this._mkdirp(parentDir);
				}
				await this.#kernel.writeFile(entry.path, entry.content);
				results.push({ path: entry.path, success: true });
			} catch (err: unknown) {
				results.push({
					path: entry.path,
					success: false,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		return results;
	}

	private async _readFiles(paths: string[]): Promise<BatchReadResult[]> {
		const results: BatchReadResult[] = [];
		for (const path of paths) {
			try {
				this._assertSafeAbsolutePath(path);
				const content = await this.#kernel.readFile(path);
				results.push({ path, content });
			} catch (err: unknown) {
				results.push({
					path,
					content: null,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		return results;
	}

	/** Recursively create directories (mkdir -p). */
	private async _mkdirp(path: string): Promise<void> {
		this._assertWritableAbsolutePath(path);
		// `kernel.mkdir` is already recursive (it defaults to recursive=true on both
		// the sidecar and compat kernels) and creating an existing directory is
		// a no-op, so a single call is sufficient. Do NOT probe each ancestor with
		// `exists()` first: on the sidecar every read-side op
		// (exists/stat/readFile) triggers a full shadow-tree walk, so a per-component
		// exists() loop makes `mkdir -p` cost O(components * tree).
		await this.#kernel.mkdir(path);
	}

	private async _mkdir(
		path: string,
		options?: { recursive?: boolean },
	): Promise<void> {
		if (options?.recursive) {
			return this._mkdirp(path);
		}
		this._assertSafeAbsolutePath(path);
		return this.#kernel.mkdir(path);
	}

	private async _readdir(path: string): Promise<string[]> {
		this._assertSafeAbsolutePath(path);
		return this.#kernel.readdir(path);
	}

	private async _readdirEntries(path: string): Promise<ReaddirEntry[]> {
		this._assertSafeAbsolutePath(path);
		const entries = await this.#kernel.readdirRecursive(path, { maxDepth: 0 });
		return entries.map((entry) => ({
			name: entry.name,
			isDirectory: entry.isDirectory,
			isSymbolicLink: entry.isSymbolicLink,
		}));
	}

	private async _readdirRecursive(
		path: string,
		options?: ReaddirRecursiveOptions,
	): Promise<DirEntry[]> {
		this._assertSafeAbsolutePath(path);
		const exclude = options?.exclude ? new Set(options.exclude) : undefined;
		const entries = await this.#kernel.readdirRecursive(path, {
			maxDepth: options?.maxDepth,
		});
		const excludedPrefixes: string[] = [];
		const results: DirEntry[] = [];

		for (const entry of entries) {
			if (
				excludedPrefixes.some(
					(prefix) =>
						entry.path === prefix || entry.path.startsWith(`${prefix}/`),
				)
			) {
				continue;
			}
			if (exclude?.has(entry.name)) {
				if (entry.isDirectory && !entry.isSymbolicLink) {
					excludedPrefixes.push(entry.path);
				}
				continue;
			}
			results.push({
				path: entry.path,
				type: entry.isSymbolicLink
					? "symlink"
					: entry.isDirectory
						? "directory"
						: "file",
				size: entry.size,
			});
		}

		return results;
	}

	private async _stat(path: string): Promise<VirtualStat> {
		this._assertSafeAbsolutePath(path);
		return this.#kernel.stat(path);
	}

	private async _exists(path: string): Promise<boolean> {
		this._assertSafeAbsolutePath(path);
		return this.#kernel.exists(path);
	}

	private async _exportRootFilesystem(
		options: ExportRootFilesystemOptions,
	): Promise<RootSnapshotExport> {
		if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) {
			throw new RangeError("maxBytes must be a positive safe integer");
		}
		const nativeSnapshot = this._sidecarLease?.admin.snapshotRootFilesystem;
		const snapshot = nativeSnapshot
			? await nativeSnapshot(options.maxBytes)
			: createSnapshotExport(
					await snapshotVirtualFilesystem(this._rootFilesystem),
				);
		const size = Buffer.byteLength(JSON.stringify(snapshot));
		if (size > options.maxBytes) {
			throw new RangeError(
				`root filesystem export is ${size} bytes, limit is ${options.maxBytes}; raise maxBytes to export this filesystem`,
			);
		}
		return snapshot;
	}

	/**
	 * Mount a filesystem into the running VM. Resolves once the mount has been
	 * delivered to the sidecar, so guest code can use it immediately
	 * after the returned promise settles; a delivery failure rejects instead of
	 * leaving the mount silently host-only.
	 */
	private async _mountFs(descriptor: DynamicMountDescriptor): Promise<void> {
		return this._withVmMutation(async () => {
			this._assertSafeAbsolutePath(descriptor.path);
			if (!(this.#kernel instanceof SidecarKernelProxy)) {
				throw new Error("portable dynamic mounts require the native sidecar");
			}
			await this.#kernel.mountDescriptor({
				guestPath: descriptor.path,
				readOnly: descriptor.readOnly ?? false,
				plugin: {
					id: descriptor.plugin.id,
					config: descriptor.plugin.config ?? {},
				},
			});
		});
	}

	private async _unmountFs(path: string): Promise<void> {
		return this._withVmMutation(async () => {
			this._assertSafeAbsolutePath(path);
			if (!(this.#kernel instanceof SidecarKernelProxy)) {
				throw new Error("portable dynamic mounts require the native sidecar");
			}
			await this.#kernel.unmountDescriptor(path);
		});
	}

	private async _listMounts(): Promise<MountInfo[]> {
		if (!(this.#kernel instanceof SidecarKernelProxy)) return [];
		return this.#kernel.listMounts();
	}

	private async _move(from: string, to: string): Promise<void> {
		this._assertWritableAbsolutePath(from);
		this._assertWritableAbsolutePath(to);
		await this.#kernel.movePath(from, to);
	}

	private async _remove(
		path: string,
		options?: { recursive?: boolean },
	): Promise<void> {
		this._assertWritableAbsolutePath(path);
		await this.#kernel.removePath(path, {
			recursive: options?.recursive ?? false,
		});
	}

	/** @deprecated Use `filesystem.readFile()`. */
	readFile(path: string): Promise<Uint8Array> {
		return this.filesystem.readFile(path);
	}

	/** @deprecated Use `filesystem.writeFile()`. */
	writeFile(path: string, content: string | Uint8Array): Promise<void> {
		return this.filesystem.writeFile(path, content);
	}

	/** @deprecated Use `filesystem.writeFiles()`. */
	writeFiles(entries: BatchWriteEntry[]): Promise<BatchWriteResult[]> {
		return this.filesystem.writeFiles(entries);
	}

	/** @deprecated Use `filesystem.readFiles()`. */
	readFiles(paths: string[]): Promise<BatchReadResult[]> {
		return this.filesystem.readFiles(paths);
	}

	/** @deprecated Use `filesystem.mkdir()`. */
	mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
		return this.filesystem.mkdir(path, options);
	}

	/** @deprecated Use `filesystem.readdir()`. */
	readdir(path: string): Promise<string[]> {
		return this.filesystem.readdir(path);
	}

	/** @deprecated Use `filesystem.readdirEntries()`. */
	readdirEntries(path: string): Promise<ReaddirEntry[]> {
		return this.filesystem.readdirEntries(path);
	}

	/** @deprecated Use `filesystem.readdirRecursive()`. */
	readdirRecursive(
		path: string,
		options?: ReaddirRecursiveOptions,
	): Promise<DirEntry[]> {
		return this.filesystem.readdirRecursive(path, options);
	}

	/** @deprecated Use `filesystem.stat()`. */
	stat(path: string): Promise<VirtualStat> {
		return this.filesystem.stat(path);
	}

	/** @deprecated Use `filesystem.exists()`. */
	exists(path: string): Promise<boolean> {
		return this.filesystem.exists(path);
	}

	/** @deprecated Use `filesystem.export()`. */
	exportRootFilesystem(
		options: ExportRootFilesystemOptions,
	): Promise<RootSnapshotExport> {
		return this.filesystem.export(options);
	}

	/** @deprecated Use `filesystem.mount()`. */
	mountFs(descriptor: DynamicMountDescriptor): Promise<void> {
		return this.filesystem.mount(descriptor);
	}

	/** @deprecated Use `filesystem.unmount()`. */
	unmountFs(path: string): Promise<void> {
		return this.filesystem.unmount(path);
	}

	/** @deprecated Use `filesystem.listMounts()`. */
	listMounts(): Promise<MountInfo[]> {
		return this.filesystem.listMounts();
	}

	/** @deprecated Use `filesystem.move()`. */
	move(from: string, to: string): Promise<void> {
		return this.filesystem.move(from, to);
	}

	/** @deprecated Use `filesystem.remove()`. */
	remove(path: string, options?: { recursive?: boolean }): Promise<void> {
		return this.filesystem.remove(path, options);
	}

	private async _httpRequest(request: HttpRequest): Promise<HttpResponse> {
		this._assertSafeAbsolutePath(request.path.split("?")[0] || "/");
		const method = request.method?.toUpperCase() ?? "GET";
		const body =
			typeof request.body === "string"
				? request.body
				: request.body === undefined
					? undefined
					: new TextDecoder().decode(request.body);
		const responsePayload = JSON.parse(
			await this._sidecarClient.vmFetch(this._sidecarSession, this._sidecarVm, {
				port: request.port,
				method,
				path: request.path,
				headersJson: JSON.stringify(request.headers ?? {}),
				...(method !== "GET" && method !== "HEAD" && body !== undefined
					? { body }
					: {}),
			}),
		) as {
			status: number;
			statusText?: string;
			headers?: Array<[string, string]>;
			body?: string;
		};
		const headers: Record<string, string> = {};
		for (const [key, value] of responsePayload.headers ?? []) {
			headers[key] = value;
		}
		return {
			status: responsePayload.status,
			statusText: responsePayload.statusText ?? "",
			headers,
			body: new Uint8Array(Buffer.from(responsePayload.body ?? "", "base64")),
		};
	}

	/** @deprecated Use `network.httpRequest()`. */
	httpRequest(request: HttpRequest): Promise<HttpResponse> {
		return this.network.httpRequest(request);
	}

	/**
	 * Fetch an HTTP endpoint inside the VM while preserving duplicate response
	 * headers and arbitrary binary bodies. This compatibility surface supports
	 * fetch-like callers that proxy requests into a guest VM.
	 */
	async fetch(port: number, request: Request): Promise<Response> {
		const url = new URL(request.url);
		const responsePayload = JSON.parse(
			await this._sidecarClient.vmFetch(this._sidecarSession, this._sidecarVm, {
				port,
				method: request.method,
				path: `${url.pathname}${url.search}`,
				headersJson: JSON.stringify(headersToRecord(request.headers)),
				...(request.method !== "GET" && request.method !== "HEAD"
					? {
							bodyBase64: Buffer.from(await request.arrayBuffer()).toString(
								"base64",
							),
						}
					: {}),
			}),
		) as {
			status: number;
			statusText?: string;
			headers?: Array<[string, string]>;
			body?: string;
		};
		const headers = new Headers();
		for (const [key, value] of responsePayload.headers ?? []) {
			headers.append(key, value);
		}
		return new Response(Buffer.from(responsePayload.body ?? "", "base64"), {
			status: responsePayload.status,
			statusText: responsePayload.statusText ?? "",
			headers,
		});
	}

	/** Connect a trusted client to a TCP listener inside this VM, never host loopback. */
	private async _connectGuest(port: number): Promise<{
		read(maxBytes?: number): Promise<{ body: Uint8Array; done: boolean }>;
		write(bytes: Uint8Array): Promise<void>;
		end(): Promise<void>;
		close(): Promise<void>;
	}> {
		const call = async (
			operation:
				| "socket-open"
				| "socket-read"
				| "socket-write"
				| "socket-end"
				| "socket-close",
			fields: {
				streamId?: string;
				bodyBase64?: string;
				maxBytes?: number;
			} = {},
		) =>
			JSON.parse(
				await this._sidecarClient.vmFetch(
					this._sidecarSession,
					this._sidecarVm,
					{
						port,
						method: "GET",
						path: "/",
						headersJson: "{}",
						streamOperation: operation,
						...fields,
					},
				),
			);
		const { streamId } = (await call("socket-open")) as { streamId: string };
		return {
			async read(maxBytes = 65536) {
				const result = (await call("socket-read", { streamId, maxBytes })) as {
					body: string;
					done: boolean;
				};
				return {
					body: new Uint8Array(Buffer.from(result.body, "base64")),
					done: result.done,
				};
			},
			async write(bytes) {
				for (let offset = 0; offset < bytes.byteLength; ) {
					const bodyBase64 = Buffer.from(
						bytes.subarray(offset, offset + 65536),
					).toString("base64");
					const { written } = (await call("socket-write", {
						streamId,
						bodyBase64,
					})) as { written: number };
					if (
						written <= 0 ||
						written > Math.min(65536, bytes.byteLength - offset)
					)
						throw new Error("Invalid guest connection write acknowledgement");
					offset += written;
				}
			},
			async end() {
				await call("socket-end", { streamId });
			},
			async close() {
				await call("socket-close", { streamId });
			},
		};
	}

	async fetchStreamStart(
		port: number,
		request: Request,
	): Promise<{
		streamId: string;
		status: number;
		statusText: string;
		headers: Array<[string, string]>;
	}> {
		const url = new URL(request.url);
		return JSON.parse(
			await this._sidecarClient.vmFetch(this._sidecarSession, this._sidecarVm, {
				port,
				method: request.method,
				path: `${url.pathname}${url.search}`,
				headersJson: JSON.stringify(headersToRecord(request.headers)),
				...(request.method !== "GET" && request.method !== "HEAD"
					? {
							bodyBase64: Buffer.from(await request.arrayBuffer()).toString(
								"base64",
							),
						}
					: {}),
				streamOperation: "start",
			}),
		) as {
			streamId: string;
			status: number;
			statusText: string;
			headers: Array<[string, string]>;
		};
	}

	async fetchStreamRead(
		streamId: string,
		maxBytes = 64 * 1024,
	): Promise<{ body: Uint8Array; done: boolean }> {
		const response = JSON.parse(
			await this._sidecarClient.vmFetch(this._sidecarSession, this._sidecarVm, {
				port: 0,
				method: "GET",
				path: "/",
				headersJson: "{}",
				streamOperation: "read",
				streamId,
				maxBytes,
			}),
		) as { body: string; done: boolean };
		return {
			body: new Uint8Array(Buffer.from(response.body, "base64")),
			done: response.done,
		};
	}

	async fetchStreamCancel(streamId: string): Promise<void> {
		await this._sidecarClient.vmFetch(this._sidecarSession, this._sidecarVm, {
			port: 0,
			method: "GET",
			path: "/",
			headersJson: "{}",
			streamOperation: "cancel",
			streamId,
		});
	}

	private _openTerminal(options?: ShellOptions): { shellId: string } {
		// Include closed-but-not-yet-exited terminals: close is not proof of exit.
		if (this._pendingShellExitPromises.size >= TERMINAL_LIMIT) {
			throw Object.assign(
				new Error(
					`terminal limit ${TERMINAL_LIMIT} reached; wait for existing terminals to exit or raise TERMINAL_LIMIT`,
				),
				{
					code: "ERR_AGENTOS_RESOURCE_LIMIT",
					limitName: "active_terminals",
					configuredLimit: TERMINAL_LIMIT,
					requested: TERMINAL_LIMIT + 1,
					configurationPath: "TERMINAL_LIMIT",
					unit: "terminals",
					scope: "vm",
					retryable: true,
				},
			);
		}
		if (this._pendingShellExitPromises.size + 1 >= TERMINAL_LIMIT * 0.8) {
			console.warn(
				"[agentos] terminal admission approaches TERMINAL_LIMIT; close unused terminals",
				{
					active: this._pendingShellExitPromises.size + 1,
					limit: TERMINAL_LIMIT,
				},
			);
		}
		const shellId = `shell-${++this._shellCounter}`;
		this._closedShellIds.delete(shellId);
		const dataHandlers = new Set<(event: ShellData) => void>();
		const stderrHandlers = new Set<(event: ShellData) => void>();
		const exitHandlers = new Set<(event: ShellExit) => void>();

		const handle = this.#kernel.openShell({
			...options,
			onStderr: (data) => {
				for (const handler of stderrHandlers) handler({ shellId, data });
			},
		});
		handle.onData = (data) => {
			for (const handler of dataHandlers) handler({ shellId, data });
		};

		const entry: ShellEntry = {
			handle,
			dataHandlers,
			stderrHandlers,
			exitHandlers,
			exitPromise: Promise.resolve({ shellId, exitCode: 0 }),
		};
		const exitPromise = handle.wait();
		const finalize = (exit?: ShellExit) => {
			this._pendingShellExitPromises.delete(shellId);
			if (this._shells.get(shellId) === entry) {
				this._shells.delete(shellId);
			}
			// Record the exit code even when closeShell already dropped the
			// entry, so a waitShell issued after exit still resolves with it.
			this._closedShellIds.add(shellId, exit);
		};
		entry.exitPromise = exitPromise.then(
			(exitCode) => {
				const exit: ShellExit = {
					shellId,
					exitCode,
					...(handle.exitSignal != null
						? { exitSignal: handle.exitSignal }
						: {}),
				};
				finalize(exit);
				for (const handler of exitHandlers) handler(exit);
				return exit;
			},
			(error) => {
				this._closedShellErrors.add(shellId, error);
				finalize();
				throw error;
			},
		);
		// Preserve rejection for wait() without leaving an unobserved promise.
		void entry.exitPromise.catch((error: unknown) => {
			console.error("[agentos] terminal ended without a confirmed exit", {
				shellId,
				error,
			});
		});
		this._pendingShellExitPromises.set(shellId, entry.exitPromise);
		this._shells.set(shellId, entry);
		return { shellId };
	}

	async connectTerminal(options?: ConnectTerminalOptions): Promise<number> {
		return this.#kernel.connectTerminal(options);
	}

	/** Write data to a shell's PTY input. */
	private _writeTerminal(
		shellId: string,
		data: string | Uint8Array,
	): Promise<void> {
		const entry = this._shells.get(shellId);
		if (!entry) throw new Error(`Shell not found: ${shellId}`);
		return entry.handle.write(data);
	}

	/**
	 * Subscribe to ordered PTY output (stdout and stderr). Returns an unsubscribe
	 * function. `OpenShellOptions.onStderr` is a diagnostic tap for callers that
	 * need channel identity; do not render both surfaces.
	 */
	onShellData(
		shellId: string,
		handler: (event: ShellData) => void,
	): () => void {
		const entry = this._shells.get(shellId);
		if (!entry) throw new Error(`Shell not found: ${shellId}`);
		entry.dataHandlers.add(handler);
		return () => {
			entry.dataHandlers.delete(handler);
		};
	}

	/** Subscribe to the stderr-only diagnostic stream for a shell. */
	onShellStderr(
		shellId: string,
		handler: (event: ShellData) => void,
	): () => void {
		const entry = this._shells.get(shellId);
		if (!entry) throw new Error(`Shell not found: ${shellId}`);
		entry.stderrHandlers.add(handler);
		return () => entry.stderrHandlers.delete(handler);
	}

	/** Subscribe to shell exit. */
	onShellExit(
		shellId: string,
		handler: (event: ShellExit) => void,
	): () => void {
		const entry = this._shells.get(shellId);
		if (!entry) {
			const exit = this._closedShellIds.get(shellId);
			if (exit !== undefined) {
				handler(exit);
				return () => {};
			}
			throw new Error(`Shell not found: ${shellId}`);
		}
		entry.exitHandlers.add(handler);
		return () => entry.exitHandlers.delete(handler);
	}

	/** Notify a shell of terminal resize. */
	private _resizeTerminal(shellId: string, cols: number, rows: number): void {
		const entry = this._shells.get(shellId);
		if (!entry) throw new Error(`Shell not found: ${shellId}`);
		entry.handle.resize(cols, rows);
	}

	/**
	 * Wait for a shell to exit and return its process exit code. Resolves
	 * immediately for a shell that has already exited (within the closed-shell
	 * retention window).
	 */
	private async _waitTerminal(shellId: string): Promise<number> {
		return (await this._waitTerminalExit(shellId)).exitCode;
	}

	private _waitTerminalExit(shellId: string): Promise<ShellExit> {
		const entry = this._shells.get(shellId);
		if (!entry) {
			// Close removes I/O admission before the process necessarily exits.
			const pending = this._pendingShellExitPromises.get(shellId);
			if (pending) return pending;
			if (this._closedShellErrors.has(shellId)) {
				return Promise.reject(this._closedShellErrors.get(shellId));
			}
			const exit = this._closedShellIds.get(shellId);
			if (exit !== undefined) return Promise.resolve(exit);
			throw new Error(`Shell not found: ${shellId}`);
		}
		return entry.exitPromise;
	}

	/** Kill a shell process and remove it from tracking. */
	private _closeTerminal(shellId: string): void {
		const entry = this._shells.get(shellId);
		if (!entry) {
			if (this._closedShellIds.has(shellId)) {
				return;
			}
			throw new Error(`Shell not found: ${shellId}`);
		}
		entry.handle.kill();
		this._shells.delete(shellId);
		this._closedShellIds.add(shellId);
	}

	/** @deprecated Use `terminal.open()`. */
	openShell(options?: ShellOptions): { shellId: string } {
		return this.terminal.open(options);
	}

	/** @deprecated Use `terminal.write()`. */
	writeShell(shellId: string, data: string | Uint8Array): Promise<void> {
		return this.terminal.write(shellId, data);
	}

	/** @deprecated Use `terminal.resize()`. */
	resizeShell(shellId: string, cols: number, rows: number): void {
		this.terminal.resize(shellId, cols, rows);
	}

	/** @deprecated Use `terminal.wait()`. */
	waitShell(shellId: string): Promise<number> {
		return this.terminal.wait(shellId);
	}

	/** @deprecated Use `terminal.close()`. */
	closeShell(shellId: string): void {
		this.terminal.close(shellId);
	}

	private _resolveVmPathToHostPath(vmPath: string): string | null {
		const normalizedVmPath = posixPath.normalize(vmPath);
		for (const mount of this._hostMounts) {
			if (
				normalizedVmPath === mount.vmPath ||
				normalizedVmPath.startsWith(`${mount.vmPath}/`)
			) {
				const relativePath = posixPath.relative(mount.vmPath, normalizedVmPath);
				if (!relativePath) {
					return mount.hostPath;
				}
				return join(mount.hostPath, ...relativePath.split("/").filter(Boolean));
			}
		}
		return null;
	}

	/** Returns info about all processes spawned via spawn(). */
	private async _listProcesses(): Promise<ProcessDescriptor[]> {
		return [
			...[...this._processes.values()].map(
				({ proc, command, startedAtMs, exit }): ProcessDescriptor => ({
					pid: proc.pid,
					command,
					state: exit || proc.exitCode !== null ? "exited" : "running",
					...(proc.exitCode !== null ? { exitCode: proc.exitCode } : {}),
					...(proc.exitSignal != null ? { exitSignal: proc.exitSignal } : {}),
					startedAtMs,
				}),
			),
			...[...this._languageProcesses.values()].map((entry) => entry.descriptor),
		];
	}

	private _trackedProcessTopology() {
		return new Map(
			[...this._processes.values()].flatMap((entry) =>
				entry.processId
					? [
							[
								entry.processId,
								{
									processId: entry.processId,
									pid: entry.proc.pid,
									command: entry.command,
									args: entry.args,
									startTime: entry.startedAtMs,
									exitCode: entry.exit?.exitCode ?? entry.proc.exitCode,
									exitSignal: entry.exit
										? (entry.exit.exitSignal ?? null)
										: (entry.proc.exitSignal ?? null),
								},
							] as const,
						]
					: [],
			),
		);
	}

	/** Returns all kernel processes across all active runtimes (WASM and Node). */
	private _listAllProcesses(): KernelProcessInfo[] {
		if (this.#kernel instanceof SidecarKernelProxy) {
			return this.#kernel.snapshotProcesses(this._trackedProcessTopology());
		}
		return [...this.#kernel.processes.values()];
	}

	/** Returns processes organized as a tree using ppid relationships. */
	private async _processTree(): Promise<ProcessTreeNode[]> {
		const records =
			this.#kernel instanceof SidecarKernelProxy
				? await this.#kernel.currentProcessTopology(
						this._trackedProcessTopology(),
					)
				: this._listAllProcesses().map((info) => ({
						info,
						key: `kernel:${info.pid}`,
						parentKey: `kernel:${info.ppid}`,
					}));
		const roots = buildProcessForest<KernelProcessInfo, ProcessTreeNode>(
			records,
			(proc, children) => ({
				pid: proc.pid,
				ppid: proc.ppid,
				command: proc.command,
				state: proc.status,
				...(proc.exitCode !== null ? { exitCode: proc.exitCode } : {}),
				...(proc.exitSignal != null ? { exitSignal: proc.exitSignal } : {}),
				startedAtMs: proc.startTime,
				children,
			}),
		);
		const kernelKeys = new Set(records.map((record) => record.key));
		for (const process of this._languageProcesses.values()) {
			// Language admission returns a raw kernel PID and bypasses the proxy's
			// synthetic spawn registry. A matching display PID is not identity.
			if (!kernelKeys.has(`kernel:${process.descriptor.pid}`)) {
				roots.push({
					...process.descriptor,
					children: [],
				});
			}
		}
		return roots;
	}

	/** Returns info about a specific process by PID. Throws if not found. */
	private async _getProcess(pid: number): Promise<ProcessDescriptor> {
		const language = this._languageProcesses.get(pid);
		if (language) return language.descriptor;
		const entry = this._processes.get(pid);
		if (!entry) {
			throw new Error(`Process not found: ${pid}`);
		}
		return {
			pid: entry.proc.pid,
			command: entry.command,
			state: entry.exit || entry.proc.exitCode !== null ? "exited" : "running",
			...(entry.proc.exitCode !== null
				? { exitCode: entry.proc.exitCode }
				: {}),
			...(entry.proc.exitSignal != null
				? { exitSignal: entry.proc.exitSignal }
				: {}),
			startedAtMs: entry.startedAtMs,
		};
	}

	private async _signalProcess(
		pid: number,
		signal: ExecutionSignal,
	): Promise<void> {
		const language = this._languageProcesses.get(pid);
		if (language) {
			await this._signalExecution(language.executionId, signal);
			return;
		}
		const entry = this._processes.get(pid);
		if (!entry) {
			throw new Error(`Process not found: ${pid}`);
		}
		if (entry.proc.exitCode !== null) return;
		const number = signal === "SIGKILL" ? 9 : signal === "SIGINT" ? 2 : 15;
		entry.proc.kill(number);
	}

	/** Send SIGKILL to force-kill a process. No-op if already exited. */
	private async _killProcess(pid: number): Promise<void> {
		await this._signalProcess(pid, "SIGKILL");
	}

	private async _resizeProcessPty(
		pid: number,
		size: { cols: number; rows: number },
	): Promise<void> {
		const language = this._languageProcesses.get(pid);
		if (!language) {
			throw new Error(`Process ${pid} does not have a managed PTY`);
		}
		await this._resizeExecutionPty(language.executionId, size);
	}

	private async _readProcessOutput(
		pid: number,
		options: ReplayReadOptions = {},
	): Promise<OutputReplay> {
		const { maxEvents } = replayPageLimits(options);
		const language = this._languageProcesses.get(pid);
		if (language) {
			const page = await this._readExecutionOutput(language.executionId, {
				limit: maxEvents,
				cursor:
					options.after === undefined ? undefined : `1:${options.after + 1}`,
			});
			const replay = replayPage(
				pid,
				page.events.map((event) => ({
					pid,
					sequence: event.sequence,
					channel: event.channel,
					chunk: event.chunk,
					timestampMs: event.timestampMs,
				})),
				options,
				page.truncated ? (options.after ?? -1) + 1 : undefined,
				page.hasMore,
			);
			return {
				...replay,
				exitCode: language.exit?.exitCode ?? null,
				exitSignal: language.exit?.exitSignal ?? null,
			};
		}
		const entry = this._processes.get(pid);
		if (!entry) throw new Error(`Process not found: ${pid}`);
		if (!entry.retainEvents) {
			throw new Error(
				`Process ${pid} was not spawned with output.retainEvents enabled`,
			);
		}
		if (!entry.processId) {
			throw new Error(
				`Process ${pid} does not expose a sidecar replay identity`,
			);
		}
		const wireLimits = replayWirePageLimits(options);
		const response = await this._sidecarClient.sendVmRequest(
			this._sidecarSession,
			this._sidecarVm,
			{
				type: "read_process_output",
				process_id: entry.processId,
				...(options.after === undefined ? {} : { after: options.after }),
				max_events: wireLimits.maxEvents,
				max_bytes: wireLimits.maxBytes,
			},
		);
		if (response.type !== "process_output_page") {
			throw new Error(
				`unexpected readProcessOutput response: ${response.type}`,
			);
		}
		const exitCode = response.response.exitCode;
		if (exitCode !== null && this._processes.get(pid) === entry) {
			if (this.#kernel instanceof SidecarKernelProxy) {
				this.#kernel.reconcileReplayExit(
					entry.processId,
					exitCode,
					response.response.exitSignal,
				);
			}
			this._recordProcessExit(
				pid,
				exitCode,
				response.response.exitSignal ?? null,
				entry.proc,
			);
		}
		return {
			pid,
			exitCode: entry.exit?.exitCode ?? exitCode,
			exitSignal: entry.exit
				? (entry.exit.exitSignal ?? null)
				: response.response.exitSignal,
			events: response.response.events.map((event) => ({
				pid,
				sequence: safeProtocolNumber(event.sequence, "process output sequence"),
				channel: event.channel.toLowerCase() as "stdout" | "stderr",
				chunk: new Uint8Array(event.chunk),
				timestampMs: safeProtocolNumber(
					event.timestampMs,
					"process output timestamp",
				),
			})),
			nextCursor:
				response.response.nextCursor === null
					? null
					: safeProtocolNumber(
							response.response.nextCursor,
							"process output cursor",
						),
			hasMore: response.response.hasMore,
			truncated: response.response.truncated,
		};
	}

	private async _withVmMutation<T>(operation: () => Promise<T>): Promise<T> {
		if (this._vmMutationActive) {
			throw new Error(
				"invalid_state: another VM mount or software mutation is already in progress; wait for it to finish before retrying",
			);
		}
		this._vmMutationActive = true;
		try {
			return await operation();
		} finally {
			this._vmMutationActive = false;
		}
	}

	private async _linkSoftware(descriptor: PackageDescriptor): Promise<void> {
		return this._withVmMutation(async () => {
			// Forward to the sidecar, which owns the `/opt/agentos` projection and
			// appends the package to its live host-backed staging dir; the commands
			// appear under `/opt/agentos/bin` immediately. The sidecar rejects a
			// duplicate command, surfaced here as a thrown error.
			const commands = await this._sidecarClient.linkPackage(
				this._sidecarSession,
				this._sidecarVm,
				descriptor,
			);
			if (this.#kernel instanceof SidecarKernelProxy) {
				this.#kernel.registerCommandGuestPaths(
					new Map(
						commands.projectedCommands.map((command) => [
							command.name,
							command.guestPath,
						]),
					),
				);
			}
		});
	}

	private async _installSoftware(
		source: SoftwarePackageSource,
	): Promise<InstalledSoftware> {
		return this._withVmMutation(async () => {
			let wireSource: LivePackageAcquisitionSource;
			switch (source.type) {
				case "url":
					wireSource = {
						type: "url",
						url: source.url,
						expected_digest: source.expectedDigest,
					};
					break;
				case "path":
					wireSource = {
						type: "path",
						path: source.path,
						expected_digest: source.expectedDigest,
					};
					break;
				case "registry": {
					// Resolved on this host; the sidecar verifies the bytes against
					// the manifest digest exactly as for an explicit URL source.
					const resolved = await resolveRegistrySoftware(source.name, {
						version: source.version,
						registry: this._softwareRegistry,
					});
					wireSource = {
						type: "url",
						url: resolved.url,
						expected_digest: resolved.digest,
					};
					break;
				}
				default:
					throw new Error(
						`unsupported software source type ${JSON.stringify((source as { type?: unknown }).type)}; use "registry", "url", or "path"`,
					);
			}
			const result = await this._sidecarClient.installPackage(
				this._sidecarSession,
				this._sidecarVm,
				{
					source: wireSource,
					...packageResolverWireOptions(this._packageResolver),
				},
			);
			const packageInfo = result.package;
			const installed: InstalledSoftware = {
				packageId: packageInfo.package_id,
				digest: packageInfo.digest,
				sizeBytes: packageInfo.size,
				packageName: packageInfo.package_name,
				version: packageInfo.version,
				commands: [...packageInfo.commands],
			};
			this._installedSoftware.set(installed.packageId, installed);
			if (this.#kernel instanceof SidecarKernelProxy) {
				this.#kernel.registerCommandGuestPaths(
					new Map(
						result.projected_commands.map((command) => [
							command.name,
							command.guest_path,
						]),
					),
				);
			}
			return { ...installed, commands: [...installed.commands] };
		});
	}

	private async _uninstallSoftware(
		packageId: string,
	): Promise<InstalledSoftware> {
		return this._withVmMutation(async () => {
			const installed = this._installedSoftware.get(packageId);
			if (!installed) throw new Error(`Software not found: ${packageId}`);
			const removedCommands = await this._sidecarClient.unlinkPackage(
				this._sidecarSession,
				this._sidecarVm,
				packageId,
			);
			this._installedSoftware.delete(packageId);
			if (this.#kernel instanceof SidecarKernelProxy) {
				this.#kernel.unregisterCommandGuestPaths(removedCommands);
			}
			return { ...installed, commands: [...installed.commands] };
		});
	}

	private _installedSoftwareList(): InstalledSoftware[] {
		return [...this._installedSoftware.values()]
			.sort((left, right) => left.packageId.localeCompare(right.packageId))
			.map((software) => ({ ...software, commands: [...software.commands] }));
	}

	private async _listSoftware(): Promise<
		{ packageName: string; commands: string[] }[]
	> {
		return this._sidecarClient.providedCommands(
			this._sidecarSession,
			this._sidecarVm,
		);
	}
	private _handleSidecarEvent(
		event: Parameters<SidecarProcess["onEvent"]>[0] extends (
			event: infer T,
		) => void
			? T
			: never,
	): void {
		if (
			event.ownership.scope === "vm" &&
			(event.ownership.connection_id !== this._sidecarSession.connectionId ||
				event.ownership.session_id !== this._sidecarSession.sessionId ||
				event.ownership.vm_id !== this._sidecarVm.vmId)
		)
			return;
		if (event.payload.type === "execution_output") {
			const output = mapExecutionOutputEvent(event.payload.event);
			const pid = this._languageProcessIds.get(output.executionId);
			if (pid !== undefined) {
				const process = this._languageProcesses.get(pid);
				if (process) {
					const publicOutput: ProcessOutput = {
						pid,
						stream: output.channel === "stderr" ? "stderr" : "stdout",
						data: output.chunk,
						sequence: output.sequence,
						timestampMs: output.timestampMs,
					};
					for (const handler of process.outputHandlers) {
						try {
							handler(publicOutput);
						} catch (error) {
							console.error("AgentOS process output handler failed", error);
						}
					}
				}
			}
			for (const key of ["*", output.executionId]) {
				for (const handler of this._executionOutputHandlers.get(key) ?? []) {
					try {
						handler(output);
					} catch (error) {
						console.error("AgentOS execution output handler failed", error);
					}
				}
			}
			return;
		}
		if (event.payload.type === "execution_completed") {
			const completed = mapExecutionCompletedEvent(event.payload.event);
			const pid = this._languageProcessIds.get(completed.executionId);
			if (pid !== undefined) {
				const process = this._languageProcesses.get(pid);
				if (process && !process.exit && completed.exitCode !== undefined) {
					const exit: ProcessExit = {
						pid,
						outcome:
							completed.outcome === "timed_out"
								? "timed_out"
								: completed.exitSignal !== undefined
									? "signalled"
									: "exited",
						...(completed.exitCode !== undefined
							? { exitCode: completed.exitCode }
							: {}),
						...(completed.exitSignal !== undefined
							? {
									exitSignal: completed.exitSignal,
									signal: toSidecarSignalName(completed.exitSignal),
								}
							: {}),
					};
					process.exit = exit;
					process.descriptor = {
						...process.descriptor,
						state: "exited",
						exitCode: exit.exitCode,
						exitSignal: exit.exitSignal,
					};
					for (const handler of process.exitHandlers) {
						try {
							handler(exit);
						} catch (error) {
							console.error("AgentOS process exit handler failed", error);
						}
					}
				}
			}
			for (const key of ["*", completed.executionId]) {
				for (const handler of this._executionCompletedHandlers.get(key) ?? []) {
					try {
						handler(completed);
					} catch (error) {
						console.error("AgentOS execution completion handler failed", error);
					}
				}
			}
			return;
		}
		if (event.payload.type !== "structured") {
			return;
		}
		if (event.payload.name === "limit_warning") {
			this._handleLimitWarning(event.payload.detail);
		}
	}

	private _handleLimitWarning(detail: Record<string, string>): void {
		if (!this._limitWarningHandler) {
			return;
		}
		const toNumber = (value: string | undefined): number => {
			const parsed = Number(value);
			return Number.isFinite(parsed) ? parsed : 0;
		};
		try {
			this._limitWarningHandler({
				limit: detail.limit ?? "",
				category: detail.category ?? "",
				observed: toNumber(detail.observed),
				capacity: toNumber(detail.capacity),
				fillPercent: toNumber(detail.fillPercent),
			});
		} catch (error) {
			console.error("agentOS limit-warning handler failed", error);
		}
	}

	private _installSidecarRequestHandler(): void {
		const context: HostCallbackContext = {
			hostFunctions: this._hostFunctions,
			hostFunctionMap: buildHostFunctionMap(this._hostFunctions),
		};
		const vmId = this._sidecarVm.vmId;
		this._sidecarClient.setVmSidecarRequestHandler(vmId, (request) => {
			switch (request.payload.type) {
				case "host_callback":
					return handleHostCallback(request, context);
				case "js_bridge_call":
					return handleJsBridgeCall(request.payload, {
						filesystem: this.#kernel.vfs,
					});
				case "ext":
					return {
						type: "ext_result",
						envelope: {
							namespace: request.payload.envelope.namespace,
							payload: Buffer.from(
								"extension handlers are not configured",
								"utf8",
							),
						},
					};
			}
		});
	}

	// ── Cron ────────────────────────────────────────────────────

	/** Schedule a cron job. Returns a handle with the job ID and a cancel method. */
	private _scheduleCron(options: CronJobOptions): CronJob {
		return this._cronManager.schedule(options);
	}

	/** List all registered cron jobs. */
	private _listCronJobs(): CronJobInfo[] {
		return this._cronManager.list();
	}

	/** Cancel a cron job by ID. */
	private _cancelCronJob(id: string): void {
		this._cronManager.cancel(id);
	}

	/** @deprecated Use `cron.schedule()`. */
	scheduleCron(options: CronJobOptions): CronJob {
		return this.cron.schedule(options);
	}

	/** @deprecated Use `cron.list()`. */
	listCronJobs(): CronJobInfo[] {
		return this.cron.list();
	}

	/** @deprecated Use `cron.cancel()`. */
	cancelCronJob(id: string): void {
		this.cron.cancel(id);
	}

	/** Subscribe to cron lifecycle events (fire, complete, error). */
	onCronEvent(handler: CronEventHandler): void {
		this._cronManager.onEvent(handler);
	}

	dispose(): Promise<void> {
		this._disposalPromise ??= Promise.resolve().then(() =>
			this._disposeInternal(),
		);
		return this._disposalPromise;
	}

	private async _disposeInternal(): Promise<void> {
		this._cronManager.dispose();
		const errors: unknown[] = [];
		let settleDisposal!: () => void;
		this._vmDisposal = new Promise<void>((resolve) => {
			settleDisposal = resolve;
		});

		for (const entry of this._shells.values()) {
			entry.handle.kill();
		}
		const shellExitPromises = [...this._pendingShellExitPromises.values()];
		this._shells.clear();
		this._processes.clear();
		this._executionOutputHandlers.clear();
		await waitForTrackedExitPromises(
			shellExitPromises,
			SHELL_DISPOSE_TIMEOUT_MS,
		);

		// One request tears the VM down: the sidecar's DisposeVm terminates every
		// process still running in it, so there is no kill per process first.
		const sidecarLease = this._sidecarLease;
		const disposeVm = sidecarLease
			? sidecarLease.dispose()
			: this.#kernel.dispose();
		const hooks = this._disposeHooks.splice(0);
		let disposalError: Error | null = null;
		try {
			await disposeVm;
			if (this._sidecarLease === sidecarLease) this._sidecarLease = null;
		} catch (error) {
			errors.push(error);
			disposalError = error instanceof Error ? error : new Error(String(error));
		}
		// The event listener stays until DisposeVm resolves: the dispose
		// delivers the completion of every execution that finished before it,
		// so a process that exited just before reports its real exit status.
		this._disposeSidecarEventListener();
		this._disposeSidecarCloseListener();
		this._settleLanguageProcessesAfterDisposal(
			disposalError ?? this._sidecarCloseError,
		);
		this._executionCompletedHandlers.clear();
		settleDisposal();
		const hookResults = await Promise.allSettled(hooks.map((hook) => hook()));
		errors.push(
			...hookResults.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			),
		);
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) {
			throw new AggregateError(errors, "agentOS VM disposal failed");
		}
	}
}

const agentOsRuntimeAdmins = new WeakMap<AgentOs, AgentOsRuntimeAdmin>();

export function getAgentOsRuntimeAdmin(vm: AgentOs): AgentOsRuntimeAdmin {
	const admin = agentOsRuntimeAdmins.get(vm);
	if (!admin) {
		throw new Error("Agent OS runtime admin is not available for this VM");
	}
	return admin;
}

export function getAgentOsKernel(vm: AgentOs): Kernel {
	return getAgentOsRuntimeAdmin(vm).kernel;
}

async function resolveAgentOsSidecar(
	config: AgentOsSidecarConfig | undefined,
): Promise<AgentOsSidecar> {
	if (!config || config.kind === "shared") {
		return getSharedAgentOsSidecarInternal(
			config?.kind === "shared"
				? { pool: config.pool, runtime: config.runtime }
				: undefined,
		);
	}

	return config.handle;
}

interface CreateInProcessSidecarTransportOptions<
	TVmAdmin extends InProcessSidecarVmAdmin,
> {
	/**
	 * Optional pre-VM bootstrap step (such as spawning and authenticating the
	 * shared native sidecar process). While this runs, no VM exists on the
	 * sidecar yet, so `sidecar.dispose()` can fence/abort bootstrap and wait
	 * for the lease to unwind instead of rejecting with
	 * `ERR_AGENTOS_SIDECAR_CREATION_PENDING`.
	 */
	prepare?(): Promise<void>;
	createVm(
		sessionBootstrap: AgentOsSidecarSessionBootstrap,
		vmBootstrap: AgentOsSidecarVmBootstrap,
	): Promise<TVmAdmin>;
}

interface InProcessSidecarTransport<TVmAdmin extends InProcessSidecarVmAdmin>
	extends AgentOsSidecarTransport {
	getVmAdmin(vmId: string): TVmAdmin | undefined;
}

interface AgentOsSidecarLeaseRecord {
	creating?: boolean;
	bootstrapSettled?: Promise<void>;
	dispose(): Promise<void>;
	releaseAfterOwnerExit?(): void;
}

interface SharedSidecarNativeProcess {
	client: SidecarProcess;
	session: AuthenticatedSession;
}

interface AgentOsSidecarState {
	description: AgentOsSidecarDescription;
	runtime: AgentOsSidecarRuntimeConfig;
	activeLeases: Set<AgentOsSidecarLeaseRecord>;
	disposePromise?: Promise<void>;
	naturalExitAttempted?: boolean;
	naturalExitDisposal?: Promise<void>;
	nativeFailure?: { error: unknown; reported: boolean };
	sharedPool?: string;
	/**
	 * The single sidecar process shared by every VM leased from this
	 * handle. Spawned lazily on first VM creation and reused thereafter so VMs
	 * are cheap incremental tenants of one process rather than one-process-each.
	 */
	nativeProcess?: Promise<SharedSidecarNativeProcess>;
	nativeClient?: SidecarProcess;
	/** True while the initial binary resolution/spawn/handshake is still pending. */
	nativeHandshakePending?: boolean;
	/** True when the initial handshake failed so no session was established. */
	nativeHandshakeFailed?: boolean;
	/** True only while the native disposer owns graceful exit and escalation. */
	nativeDisposalActive?: boolean;
	/**
	 * The shared sidecar's child process + stdio, cached for synchronous
	 * ref/unref. Unref'd when no VM leases are active so a one-shot host process
	 * can exit after `dispose()`; re-ref'd while leases are live.
	 */
	sharedChild?: SidecarEventLoopHandle;
	/**
	 * Number of live "holds" on the shared sidecar's event-loop reference. A hold
	 * is taken for the WHOLE create→use→dispose lifetime of every VM lease (not
	 * just while it sits in `activeLeases`), so a VM that is still mid-creation
	 * still counts. The child + stdio are ref'd while this is >0 and unref'd at 0.
	 * A counter (not a boolean) so concurrent create/dispose cannot clobber each
	 * other — Node ref/unref is not itself counted.
	 */
	eventLoopHolds?: number;
}

const sidecarStates = new WeakMap<AgentOsSidecar, AgentOsSidecarState>();
const sharedSidecars = new Map<string, AgentOsSidecar>();

interface RefCountableHandle {
	ref?(): unknown;
	unref?(): unknown;
}

interface SidecarEventLoopHandle extends RefCountableHandle {
	exitCode?: number | null;
	signalCode?: string | null;
	stdin?: RefCountableHandle | null;
	stdout?: RefCountableHandle | null;
	stderr?: RefCountableHandle | null;
	stdio?: ReadonlyArray<RefCountableHandle | null>;
	kill?(signal?: string | number): unknown;
}

let sidecarProcessExitHookInstalled = false;
let sidecarNaturalExitCleanupScheduled = false;

function canRetireIdleSharedSidecar(state: AgentOsSidecarState): boolean {
	return (
		state.nativeProcess !== undefined &&
		state.activeLeases.size === 0 &&
		(state.eventLoopHolds ?? 0) === 0 &&
		!state.naturalExitAttempted &&
		state.disposePromise === undefined
	);
}

function retireIdleSharedSidecars(): void {
	sidecarNaturalExitCleanupScheduled = false;
	for (const sidecar of sharedSidecars.values()) {
		const state = getSidecarState(sidecar);
		if (!canRetireIdleSharedSidecar(state)) continue;
		state.naturalExitAttempted = true;
		// A promise alone cannot keep Node alive. Hold the real child and all
		// transport lanes until disposal observes its exit, including failures.
		acquireSharedSidecarHold(state);
		const retirement = sidecar.dispose().finally(() => {
			releaseSharedSidecarHold(state);
		});
		state.naturalExitDisposal = retirement;
		void retirement.then(
			() => {
				state.naturalExitDisposal = undefined;
			},
			(error: unknown) => {
				state.naturalExitDisposal = undefined;
				// Retain an unconfirmed owner for explicit acquisition/disposal to
				// retry, but never loop automatically on another beforeExit event.
				state.nativeFailure ??= { error, reported: true };
				console.error(
					"[agentOS] shared sidecar cleanup failed during host exit",
					state.description.sidecarId,
					error,
				);
				if (!process.exitCode || process.exitCode === "0") process.exitCode = 1;
			},
		);
	}
}

/**
 * Normal event-loop exhaustion drains idle pooled children and waits for exit.
 * Explicit process.exit() bypasses beforeExit; its synchronous fallback can
 * only signal children, not wait for them. Preserve the host's signal handlers.
 */
function ensureSidecarProcessExitCleanup(): void {
	if (sidecarProcessExitHookInstalled) return;
	sidecarProcessExitHookInstalled = true;
	process.on("beforeExit", () => {
		if (
			sidecarNaturalExitCleanupScheduled ||
			![...sharedSidecars.values()].some((sidecar) =>
				canRetireIdleSharedSidecar(getSidecarState(sidecar)),
			)
		)
			return;
		sidecarNaturalExitCleanupScheduled = true;
		// Let all user beforeExit listeners and their promise continuations
		// reserve VM creation before deciding which generations are still idle.
		setImmediate(retireIdleSharedSidecars);
	});
	process.on("exit", () => {
		for (const sidecar of sharedSidecars.values()) {
			try {
				sidecarStates.get(sidecar)?.sharedChild?.kill?.("SIGKILL");
			} catch (error) {
				console.error(
					"[agentOS] could not signal sidecar during host exit",
					error,
				);
			}
		}
	});
}

function sidecarChildHandle(
	client: unknown,
): SidecarEventLoopHandle | undefined {
	// SidecarProcess -> StdioSidecarProtocolClient.child (the spawned ChildProcess).
	const protocolClient = (
		client as
			| { protocolClient?: { child?: SidecarEventLoopHandle } }
			| undefined
	)?.protocolClient;
	return protocolClient?.child ?? undefined;
}

/**
 * Apply the current hold state to the shared sidecar's child + stdio: ref them
 * while ≥1 hold is live so in-flight VM work keeps the host process alive; unref
 * them at 0 so a one-shot script exits on its own after `dispose()`. The sidecar
 * process stays reusable until the host event loop drains, when beforeExit
 * retires it. Best-effort: never let ref/unref break VM lifecycle.
 */
function applySharedSidecarHold(state: AgentOsSidecarState): void {
	const child = state.sharedChild;
	if (!child) return;
	const hold = (state.eventLoopHolds ?? 0) > 0;
	// Include the complete stdio array, not just the named fd0-fd2 aliases.
	// Protocol v8 carries responses over fd3; leaving that control socket
	// referenced pins Node's event loop after the final VM lease is disposed.
	const handles = new Set<RefCountableHandle | null | undefined>([
		child,
		child.stdin,
		child.stdout,
		child.stderr,
		...(child.stdio ?? []),
	]);
	for (const handle of handles) {
		if (!handle) continue;
		try {
			if (hold) handle.ref?.();
			else handle.unref?.();
		} catch {
			// ref/unref is an optimization, not correctness-critical
		}
	}
}

/**
 * Take a hold for the entire create→use→dispose lifetime of one VM lease. Taken
 * BEFORE VM creation starts (not when the lease lands in `activeLeases`) so a VM
 * that is still mid-creation keeps the sidecar ref'd and a concurrent dispose
 * cannot unref it out from under the in-flight create.
 */
function acquireSharedSidecarHold(state: AgentOsSidecarState): void {
	state.eventLoopHolds = (state.eventLoopHolds ?? 0) + 1;
	if (state.eventLoopHolds === 1) applySharedSidecarHold(state);
}

/** Release a hold taken by {@link acquireSharedSidecarHold}; unref at 0. */
function releaseSharedSidecarHold(state: AgentOsSidecarState): void {
	const current = state.eventLoopHolds ?? 0;
	if (current <= 0) {
		// The `holdReleased` guard makes each lease release exactly once, so this
		// should be unreachable. Warn rather than silently floor, per the repo's
		// no-silent-masking rule, so an accounting bug surfaces instead of hiding.
		state.eventLoopHolds = 0;
		console.warn(
			"[agentos] shared sidecar event-loop hold released more than acquired",
		);
		return;
	}
	state.eventLoopHolds = current - 1;
	if (state.eventLoopHolds === 0) applySharedSidecarHold(state);
}

/**
 * Spawn-once accessor for a sidecar handle's shared native process. Concurrent
 * callers await the same promise, so one `AgentOsSidecar` maps to exactly one
 * `agent-os-sidecar` OS process for its whole lifetime.
 */
function ensureSharedSidecarNativeProcess(
	sidecar: AgentOsSidecar,
): Promise<SharedSidecarNativeProcess> {
	const state = getSidecarState(sidecar);
	if (!state.nativeProcess) {
		if (state.description.state !== "ready") {
			return Promise.reject(
				new Error(
					`Cannot start native sidecar ${state.description.sidecarId} while it is ${state.description.state}`,
				),
			);
		}
		ensureSidecarProcessExitCleanup();
		state.nativeHandshakePending = true;
		state.nativeHandshakeFailed = false;
		// Assigned before the first await below can observe it.
		let pending!: Promise<SharedSidecarNativeProcess>;
		pending = (async () => {
			let command: string;
			try {
				command = await ensureSidecarBinary();
			} catch (error) {
				// Nothing was spawned. A later acquisition retries resolution, for
				// example after a transient sidecar download failure.
				if (state.nativeProcess === pending) {
					state.nativeProcess = undefined;
					state.nativeHandshakePending = false;
				}
				throw error;
			}
			if (state.description.state !== "ready") {
				if (state.nativeProcess === pending) {
					state.nativeProcess = undefined;
					state.nativeHandshakePending = false;
				}
				throw new Error("agentOS sidecar disposal began during VM creation");
			}
			let client: SidecarProcess;
			try {
				client = SidecarProcess.spawn({
					cwd: REPO_ROOT,
					command,
					args: sidecarRuntimeArgs(state.runtime),
				});
			} catch (error) {
				if (state.nativeProcess === pending) {
					state.nativeProcess = undefined;
					state.nativeHandshakePending = false;
				}
				throw error;
			}
			// Track the child immediately — BEFORE the handshake await — so a
			// failed `authenticateAndOpenSession()` can still reap it (otherwise
			// the spawned child is untracked, unreapable, and pins the loop).
			state.nativeClient = client;
			const child = sidecarChildHandle(client);
			state.sharedChild = child;
			if (!child) {
				// We reached into @rivet-dev/agentos internals to get the child for
				// idle-unref. If that shape ever changes this returns undefined and
				// the optimization silently stops working (one-shot scripts would
				// hang again). Make it loud rather than a silent regression.
				console.warn(
					"[agentos] could not resolve the shared sidecar child handle; " +
						"standalone scripts may not exit cleanly after dispose(). " +
						"This usually means @rivet-dev/agentos internals changed.",
				);
			}
			// Apply the current hold state to the just-spawned child.
			applySharedSidecarHold(state);
			try {
				const session = await client.authenticateAndOpenSession();
				state.nativeHandshakePending = false;
				// A transport that fails for good (process exit, silence watchdog,
				// event buffer overflow, undecodable frame) leaves the VMs out of
				// reach. Fence admission and retain the failed owner. A later shared
				// acquisition drains it before replacing the pool generation.
				client.onClose((error) => {
					if (!state.nativeDisposalActive) {
						state.nativeFailure ??= { error, reported: false };
						state.description.state = "disposing";
						child?.kill?.("SIGKILL");
					}
					// Intentional disposal also closes the protocol. Its owner is
					// already waiting for graceful exit and owns any forced fallback.
				});
				return { client, session };
			} catch (error) {
				// Authentication failure is not proof of child exit. Terminate any
				// still-running unauthenticated child and preserve the spawned client
				// so explicit disposal can wait for and confirm its exit.
				state.nativeHandshakePending = false;
				state.nativeHandshakeFailed = true;
				if (!state.nativeDisposalActive) {
					state.nativeFailure ??= { error, reported: false };
					state.description.state = "disposing";
					child?.kill?.("SIGKILL");
				}
				throw error;
			}
		})();
		state.nativeProcess = pending;
		return pending;
	}
	return state.nativeProcess;
}

/** Dispose a sidecar handle's shared native process, if one was spawned. */
async function disposeSharedSidecarNativeProcess(
	state: AgentOsSidecarState,
	options?: { immediate?: boolean },
): Promise<void> {
	const pending = state.nativeProcess;
	if (!pending) {
		return;
	}
	let client = state.nativeClient;
	if (!client) {
		try {
			client = (await pending).client;
		} catch {
			if (!state.nativeClient) {
				if (state.nativeProcess === pending) {
					state.nativeProcess = undefined;
					state.sharedChild = undefined;
					state.nativeHandshakePending = false;
					state.nativeHandshakeFailed = false;
				}
				return;
			}
			client = state.nativeClient;
		}
	}
	const child = state.sharedChild ?? sidecarChildHandle(client);
	try {
		state.nativeDisposalActive = true;
		if (options?.immediate) {
			await client.dispose({ immediate: true });
		} else {
			await client.dispose();
		}
	} catch (error) {
		// A reported shutdown/nonzero-exit error does not imply cleanup failed.
		// Node records these fields only after the child has exited. Without
		// that evidence retain the owner so explicit disposal can be retried.
		if (child?.exitCode != null || child?.signalCode != null) {
			if (state.nativeProcess === pending) {
				state.nativeProcess = undefined;
				state.nativeClient = undefined;
				state.sharedChild = undefined;
				state.nativeHandshakePending = false;
				state.nativeHandshakeFailed = false;
			}
		}
		throw error;
	} finally {
		state.nativeDisposalActive = false;
	}
	if (state.nativeProcess === pending) {
		state.nativeProcess = undefined;
		state.nativeClient = undefined;
		state.sharedChild = undefined;
		state.nativeHandshakePending = false;
		state.nativeHandshakeFailed = false;
	}
}

export class AgentOsSidecar {
	constructor(
		sidecarId: string,
		placement: AgentOsSidecarPlacement,
		sharedPool?: string,
		runtime?: AgentOsSidecarRuntimeConfig,
	) {
		sidecarStates.set(this, {
			description: {
				sidecarId,
				placement: cloneSidecarPlacement(placement),
				state: "ready",
				activeVmCount: 0,
			},
			activeLeases: new Set(),
			sharedPool,
			runtime: normalizeSidecarRuntimeConfig(runtime),
		});
	}

	describe(): AgentOsSidecarDescription {
		const state = getSidecarState(this);
		return cloneSidecarDescription(state.description);
	}

	dispose(): Promise<void> {
		const state = getSidecarState(this);
		if (state.disposePromise !== undefined) return state.disposePromise;
		if (
			state.description.state === "disposed" &&
			!state.nativeProcess &&
			state.activeLeases.size === 0
		)
			return Promise.resolve();
		state.description.state = "disposing";
		// Publish the shared attempt before invoking any user-owned lease cleanup.
		state.disposePromise = Promise.resolve()
			.then(async () => {
				const errors: unknown[] = [];
				if ([...state.activeLeases].some((lease) => lease.creating)) {
					throw Object.assign(
						new Error(
							"agentOS sidecar VM creation is pending; retain this owner and retry disposal after creation settles",
						),
						{ code: "ERR_AGENTOS_SIDECAR_CREATION_PENDING" },
					);
				}
				const hadNativeOwner = state.nativeProcess !== undefined;
				let nativeDisposalAttempted = false;
				// If the native sidecar never completed its handshake (still pending or
				// already failed), no session or VMs exist on it. Terminate it at once
				// so bootstrapping leases waiting on the handshake reject immediately
				// rather than waiting on the 30s silence watchdog or 5s graceful budget.
				if (
					hadNativeOwner &&
					(state.nativeHandshakePending || state.nativeHandshakeFailed)
				) {
					nativeDisposalAttempted = true;
					try {
						await disposeSharedSidecarNativeProcess(state, { immediate: true });
					} catch (error) {
						errors.push(error);
					}
				}
				const pendingBootstraps = [...state.activeLeases]
					.map((lease) => lease.bootstrapSettled)
					.filter((promise): promise is Promise<void> => promise !== undefined);
				if (pendingBootstraps.length > 0) {
					await Promise.all(pendingBootstraps);
				}
				if ([...state.activeLeases].some((lease) => lease.creating)) {
					throw Object.assign(
						new Error(
							"agentOS sidecar VM creation is pending; retain this owner and retry disposal after creation settles",
						),
						{ code: "ERR_AGENTOS_SIDECAR_CREATION_PENDING" },
					);
				}
				for (const lease of [...state.activeLeases]) {
					try {
						await lease.dispose();
						state.activeLeases.delete(lease);
					} catch (error) {
						// A lease may have removed itself before its cleanup rejected.
						// The sidecar remains the final owner until teardown succeeds.
						state.activeLeases.add(lease);
						errors.push(error);
					}
				}
				state.description.activeVmCount = state.activeLeases.size;
				// Explicit process teardown is the final cleanup boundary even when a
				// VM's own teardown failed (for example a quarantined generation).
				if (!nativeDisposalAttempted && state.nativeProcess !== undefined) {
					nativeDisposalAttempted = true;
					try {
						await disposeSharedSidecarNativeProcess(state);
					} catch (error) {
						errors.push(error);
					}
				}
				if (
					(hadNativeOwner || nativeDisposalAttempted) &&
					!state.nativeProcess
				) {
					for (const lease of state.activeLeases)
						lease.releaseAfterOwnerExit?.();
					state.activeLeases.clear();
					state.description.activeVmCount = 0;
				}
				if (state.activeLeases.size === 0 && !state.nativeProcess) {
					state.description.state = "disposed";
					if (
						state.sharedPool &&
						sharedSidecars.get(state.sharedPool) === this
					) {
						sharedSidecars.delete(state.sharedPool);
					}
				}
				if (errors.length === 1) throw errors[0];
				if (errors.length > 1)
					throw new AggregateError(errors, "agentOS sidecar disposal failed");
			})
			.finally(() => {
				if (state.description.state !== "disposed")
					state.disposePromise = undefined;
			});
		return state.disposePromise;
	}
}

function createAgentOsSidecarInternal(
	options: AgentOsCreateSidecarOptions = {},
): AgentOsSidecar {
	const sidecarId = options.sidecarId ?? `agentos-sidecar-${randomUUID()}`;
	return new AgentOsSidecar(
		sidecarId,
		{
			kind: "explicit",
			sidecarId,
		},
		undefined,
		options.runtime,
	);
}

/**
 * Test-only escape hatch: dispose every cached shared sidecar so vitest
 * workers can exit cleanly. The shared sidecar is normally process-global and
 * keeps its native subprocess alive across `AgentOs.create()` calls; without
 * this hook the vitest worker can hold open piped stdio handles after the
 * test suite finishes and stall `pnpm test` indefinitely.
 */
export async function __disposeAllSharedSidecarsForTesting(): Promise<void> {
	const sidecars = Array.from(sharedSidecars.values());
	const errors: Error[] = [];
	for (const sidecar of sidecars) {
		try {
			await sidecar.dispose();
		} catch (error) {
			errors.push(error instanceof Error ? error : new Error(String(error)));
		}
	}
	if (errors.length > 0) {
		throw new Error(
			`failed to dispose shared sidecars: ${errors.map((error) => error.message).join("; ")}`,
		);
	}
}

async function getSharedAgentOsSidecarInternal(
	options: AgentOsSharedSidecarOptions = {},
): Promise<AgentOsSidecar> {
	const pool = options.pool ?? "default";
	const validateRuntime = (sidecar: AgentOsSidecar): void => {
		if (options.runtime !== undefined) {
			const requested = normalizeSidecarRuntimeConfig(options.runtime);
			const configured = getSidecarState(sidecar).runtime;
			if (!sidecarRuntimeConfigsEqual(requested, configured)) {
				throw new Error(
					`Shared sidecar pool ${JSON.stringify(pool)} already exists with different runtime settings`,
				);
			}
		}
	};
	let existing = sharedSidecars.get(pool);
	if (existing) {
		const retirement = getSidecarState(existing).naturalExitDisposal;
		if (retirement !== undefined) {
			validateRuntime(existing);
			await retirement;
			// User work can revive the host during shutdown. Join retirement,
			// then acquire the current generation rather than a disposing owner.
			existing = sharedSidecars.get(pool);
		}
	}
	if (existing && existing.describe().state !== "disposed") {
		validateRuntime(existing);
		const state = getSidecarState(existing);
		const failure = state.nativeFailure;
		if (failure) {
			const errors: unknown[] = [failure.error];
			try {
				await existing.dispose();
			} catch (error) {
				// Failed teardown is only recoverable once the old owner confirms
				// it released the process and leases. Keep unconfirmed owners pooled.
				if (
					state.description.state !== "disposed" ||
					state.nativeProcess !== undefined
				)
					throw error;
				errors.push(error);
			}
			if (!failure.reported) {
				failure.reported = true;
				console.error(
					"[agentOS] failed shared sidecar was disposed before replacement",
					...errors,
				);
			}
			// Another acquisition may already have replaced this generation while
			// we joined its cleanup. Never overwrite that new owner.
			existing = sharedSidecars.get(pool);
		}
	}
	if (existing && existing.describe().state !== "disposed") {
		validateRuntime(existing);
		return existing;
	}

	const sidecar = new AgentOsSidecar(
		`agentos-shared-sidecar:${pool}`,
		{ kind: "shared", ...(pool ? { pool } : {}) },
		pool,
		options.runtime,
	);
	sharedSidecars.set(pool, sidecar);
	return sidecar;
}

function normalizeSidecarRuntimeConfig(
	runtime: AgentOsSidecarRuntimeConfig | undefined,
): AgentOsSidecarRuntimeConfig {
	const result: AgentOsSidecarRuntimeConfig = {};
	const checked = (value: number, path: string) => {
		if (!Number.isSafeInteger(value) || value <= 0)
			throw new Error(`${path} must be a positive safe integer`);
		return value;
	};
	if (runtime?.blocking?.maxQueuedBytes !== undefined)
		result.blocking = {
			maxQueuedBytes: checked(
				runtime.blocking.maxQueuedBytes,
				"runtime.blocking.maxQueuedBytes",
			),
		};
	if (runtime?.executor?.maxActiveVms !== undefined)
		result.executor = {
			maxActiveVms: checked(
				runtime.executor.maxActiveVms,
				"runtime.executor.maxActiveVms",
			),
		};
	for (const field of [
		"maxInFlightRequests",
		"maxTerminalFrames",
		"maxTerminalBytes",
		"maxControlFrames",
		"maxControlBytes",
	] as const) {
		const value = runtime?.protocol?.[field];
		if (value !== undefined) {
			result.protocol ??= {};
			result.protocol[field] = checked(value, `runtime.protocol.${field}`);
		}
	}
	return result;
}

function sidecarRuntimeConfigsEqual(
	left: AgentOsSidecarRuntimeConfig,
	right: AgentOsSidecarRuntimeConfig,
): boolean {
	return (
		left.blocking?.maxQueuedBytes === right.blocking?.maxQueuedBytes &&
		left.executor?.maxActiveVms === right.executor?.maxActiveVms &&
		left.protocol?.maxInFlightRequests ===
			right.protocol?.maxInFlightRequests &&
		left.protocol?.maxTerminalFrames === right.protocol?.maxTerminalFrames &&
		left.protocol?.maxTerminalBytes === right.protocol?.maxTerminalBytes &&
		left.protocol?.maxControlFrames === right.protocol?.maxControlFrames &&
		left.protocol?.maxControlBytes === right.protocol?.maxControlBytes
	);
}

function sidecarRuntimeArgs(runtime: AgentOsSidecarRuntimeConfig): string[] {
	const args: string[] = [];
	if (runtime.blocking?.maxQueuedBytes !== undefined)
		args.push("--max-blocking-bytes", String(runtime.blocking.maxQueuedBytes));
	if (runtime.executor?.maxActiveVms !== undefined)
		args.push("--max-active-vms", String(runtime.executor.maxActiveVms));
	for (const [field, flag] of [
		["maxInFlightRequests", "--max-in-flight-requests"],
		["maxTerminalFrames", "--max-terminal-frames"],
		["maxTerminalBytes", "--max-terminal-bytes"],
		["maxControlFrames", "--max-control-frames"],
		["maxControlBytes", "--max-control-bytes"],
	] as const) {
		const value = runtime.protocol?.[field];
		if (value !== undefined) args.push(flag, String(value));
	}
	return args;
}

async function leaseAgentOsSidecarVm<TVmAdmin extends InProcessSidecarVmAdmin>(
	sidecar: AgentOsSidecar,
	options: CreateInProcessSidecarTransportOptions<TVmAdmin>,
): Promise<AgentOsSidecarVmLease<TVmAdmin>> {
	const state = getSidecarState(sidecar);
	if (state.description.state !== "ready") {
		throw new Error(
			`Cannot lease VM from sidecar ${state.description.sidecarId} while it is ${state.description.state}`,
		);
	}

	let transport: InProcessSidecarTransport<TVmAdmin> | undefined;
	const client: AgentOsSidecarClient = createAgentOsSidecarClient({
		async createOwnershipTransport(sessionBootstrap) {
			transport = await createInProcessSidecarTransport(
				sessionBootstrap,
				options,
			);
			return transport;
		},
	});

	// Hold the shared sidecar's event-loop ref for this lease's WHOLE lifetime —
	// taken now, before VM creation, so a concurrent dispose cannot unref the
	// sidecar while this create is still in flight. Released exactly once on
	// dispose or on a failed create.
	acquireSharedSidecarHold(state);
	let holdReleased = false;
	const releaseHold = () => {
		if (holdReleased) return;
		holdReleased = true;
		releaseSharedSidecarHold(state);
	};

	let disposed = false;
	let disposePromise: Promise<void> | undefined;
	const disposeLease = (): Promise<void> => {
		if (disposePromise !== undefined) return disposePromise;
		if (disposed) return Promise.resolve();
		disposePromise = Promise.resolve().then(async () => {
			await client.dispose();
			disposed = true;
			state.activeLeases.delete(leaseRecord);
			state.description.activeVmCount = state.activeLeases.size;
			releaseHold();
		});
		return disposePromise;
	};
	let resolveBootstrap!: () => void;
	const bootstrapSettled = new Promise<void>((resolve) => {
		resolveBootstrap = resolve;
	});
	const leaseRecord: AgentOsSidecarLeaseRecord = {
		creating: false,
		bootstrapSettled,
		dispose: disposeLease,
		releaseAfterOwnerExit: releaseHold,
	};
	state.activeLeases.add(leaseRecord);
	state.description.activeVmCount = state.activeLeases.size;

	try {
		const session = await client.createOwnershipSession({
			placement: cloneSidecarPlacement(state.description.placement),
		});
		if (state.description.state !== "ready") {
			throw new Error("agentOS sidecar disposal began during VM creation");
		}
		if (options.prepare) {
			await options.prepare();
			if (state.description.state !== "ready") {
				throw new Error("agentOS sidecar disposal began during VM creation");
			}
		}
		leaseRecord.creating = true;
		leaseRecord.bootstrapSettled = undefined;
		resolveBootstrap();
		const vm = await session.createVm();
		const admin = transport?.getVmAdmin(vm.vmId);
		if (!admin) {
			throw new Error(`Sidecar VM admin was not registered for ${vm.vmId}`);
		}

		if (state.description.state !== "ready") {
			throw new Error("agentOS sidecar disposal began during VM creation");
		}
		leaseRecord.creating = false;
		return { sidecar, session, vm, admin, dispose: disposeLease };
	} catch (error) {
		try {
			await disposeLease();
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"agentOS VM creation and cleanup failed; sidecar owner retained",
			);
		} finally {
			leaseRecord.creating = false;
			leaseRecord.bootstrapSettled = undefined;
			resolveBootstrap();
		}
		throw error;
	}
}

async function createInProcessSidecarTransport<
	TVmAdmin extends InProcessSidecarVmAdmin,
>(
	sessionBootstrap: AgentOsSidecarSessionBootstrap,
	options: CreateInProcessSidecarTransportOptions<TVmAdmin>,
): Promise<InProcessSidecarTransport<TVmAdmin>> {
	const vmAdmins = new Map<string, TVmAdmin>();
	let disposed = false;
	let disposePromise: Promise<void> | undefined;
	const adminDisposals = new Map<string, Promise<void>>();

	function disposeVmAdmin(vmId: string): Promise<void> {
		const pending = adminDisposals.get(vmId);
		if (pending) return pending;
		const admin = vmAdmins.get(vmId);
		if (!admin) return Promise.resolve();
		const attempt = Promise.resolve().then(async () => {
			await admin.dispose();
			vmAdmins.delete(vmId);
			adminDisposals.delete(vmId);
		});
		adminDisposals.set(vmId, attempt);
		return attempt;
	}

	return {
		async createVm(vmBootstrap) {
			if (disposed || disposePromise !== undefined) {
				throw new Error(
					`Cannot create VM ${vmBootstrap.vmId} for disposed sidecar session ${sessionBootstrap.sessionId}`,
				);
			}

			const admin = await options.createVm(sessionBootstrap, vmBootstrap);
			vmAdmins.set(vmBootstrap.vmId, admin);
		},

		async disposeVm(vmId) {
			await disposeVmAdmin(vmId);
		},

		dispose() {
			if (disposePromise !== undefined) return disposePromise;
			disposePromise = Promise.resolve().then(async () => {
				const errors: unknown[] = [];
				for (const vmId of [...vmAdmins.keys()]) {
					try {
						await disposeVmAdmin(vmId);
					} catch (error) {
						errors.push(error);
					}
				}
				if (errors.length === 1) throw errors[0];
				if (errors.length > 1)
					throw new AggregateError(errors, "agentOS VM admin disposal failed");
				disposed = true;
			});
			return disposePromise;
		},

		getVmAdmin(vmId) {
			return vmAdmins.get(vmId);
		},
	};
}

function getSidecarState(sidecar: AgentOsSidecar): AgentOsSidecarState {
	const state = sidecarStates.get(sidecar);
	if (!state) {
		throw new Error("Unknown Agent OS sidecar handle");
	}
	return state;
}

function cloneSidecarDescription(
	description: AgentOsSidecarDescription,
): AgentOsSidecarDescription {
	return {
		...description,
		placement: cloneSidecarPlacement(description.placement),
	};
}

function cloneSidecarPlacement(
	placement: AgentOsSidecarPlacement,
): AgentOsSidecarPlacement {
	if (placement.kind === "shared") {
		return {
			kind: "shared",
			...(placement.pool ? { pool: placement.pool } : {}),
		};
	}

	return {
		kind: "explicit",
		sidecarId: placement.sidecarId,
	};
}
