import { exposeCustomGlobal } from "../global-exposure.js";
import { stringDecoderStdlibModuleNs } from "../prelude.js";
import { __export } from "../vendor/esbuild-runtime.js";
import {
	bindAsyncContextFrame,
	getAsyncContextFrame,
	kAsyncContextFrame,
	runInAsyncContextFrame,
} from "./async-context.js";
import { _stderr, _stdout } from "./console.js";
import { _fdClose, encodeBridgeBytes, fs } from "./fs.js";
import { normalizeChildProcessSignal } from "./os.js";
import { routeAsyncCallbackError } from "./process.js";
import { ipcInfo, openIpcChannel } from "./process-ipc.js";
import { setImmediate } from "./timers.js";

var child_process_exports = {};
__export(child_process_exports, {
	ChildProcess: () => ChildProcess,
	default: () => child_process_default,
	exec: () => exec,
	execFile: () => execFile,
	execFileSync: () => execFileSync,
	execSync: () => execSync,
	fork: () => fork,
	spawn: () => spawn,
	spawnSync: () => spawnSync,
});
var childProcessInstances = /* @__PURE__ */ new Map();
var earlyChildProcessEvents = /* @__PURE__ */ new Map();
const MAX_EARLY_CHILD_PROCESS_IDS = 64;
const MAX_EARLY_CHILD_PROCESS_EVENTS = 256;
const CHILD_PROCESS_EXIT_DRAIN_MAX_MS = 1_000;
const CHILD_PROCESS_EVENT_ROUTES = Symbol.for(
	"agentos.childProcessEventRoutes",
);
const childProcessEventRoutes = (() => {
	const existing = globalThis[CHILD_PROCESS_EVENT_ROUTES];
	if (existing instanceof Map) return existing;
	const routes = /* @__PURE__ */ new Map();
	Object.defineProperty(globalThis, CHILD_PROCESS_EVENT_ROUTES, {
		value: routes,
		configurable: false,
		enumerable: false,
		writable: false,
	});
	return routes;
})();
function publishChildProcessEvent(eventType, payload) {
	const route = childProcessEventRoutes.get(payload?.sessionId);
	if (typeof route !== "function") return;
	try {
		route(eventType, payload);
	} catch (error) {
		queueMicrotask(() => {
			throw error;
		});
	}
}
// fds handed to a live child as its inherited stdout/stderr. Node keeps the
// underlying file open for the child's lifetime even after the parent closes
// its own descriptor (the child dup'd it at fork). We emulate that: the parent's
// fs.closeSync on such an fd is deferred until the child exits, so async child
// output can still be written to the fd. Per fd we track the number of live
// children holding it and whether the parent already requested a close.
var _childInheritedFds = /* @__PURE__ */ new Map();
function retainChildInheritedFd(fd, closeOnRelease = false) {
	if (typeof fd !== "number") return;
	const entry = _childInheritedFds.get(fd);
	if (entry) {
		entry.holders += 1;
		entry.closePending ||= closeOnRelease;
	} else {
		_childInheritedFds.set(fd, { holders: 1, closePending: closeOnRelease });
	}
}
function deferCloseIfChildInheritedFd(fd) {
	const entry = _childInheritedFds.get(fd);
	if (!entry) return false;
	entry.closePending = true;
	return true;
}
function releaseChildInheritedFd(fd) {
	const entry = _childInheritedFds.get(fd);
	if (!entry) return;
	entry.holders -= 1;
	if (entry.holders > 0) return;
	_childInheritedFds.delete(fd);
	if (entry.closePending) {
		try {
			_fdClose.applySyncPromise(void 0, [fd]);
		} catch {}
	}
}
function normalizeChildProcessSessionId(payload) {
	if (!payload || typeof payload !== "object") {
		return null;
	}
	if (typeof payload.sessionId === "string" && payload.sessionId.length > 0) {
		return payload.sessionId;
	}
	if (
		typeof payload.sessionId === "number" &&
		Number.isFinite(payload.sessionId)
	) {
		return payload.sessionId;
	}
	return null;
}
function normalizeChildProcessBridgePayload(payload) {
	if (payload && typeof payload === "object") {
		return payload;
	}
	if (typeof payload === "string") {
		try {
			const parsed = JSON.parse(payload);
			return parsed && typeof parsed === "object" ? parsed : payload;
		} catch {}
	}
	return payload;
}
const CHILD_PROCESS_IPC_FRAME_PREFIX = "\x1EAGENTOS_IPC:";
const CHILD_PROCESS_IPC_MAX_GRAPH_NODES = 65536;
const CHILD_PROCESS_IPC_MAX_GRAPH_DEPTH = 512;
function createIpcSerializationLimitError(limit) {
	const error = new Error(
		`ERR_RESOURCE_BUDGET_EXCEEDED: advanced child_process IPC message exceeds ${limit}`,
	);
	error.code = "ERR_RESOURCE_BUDGET_EXCEEDED";
	return error;
}
function encodeAdvancedIpcMessage(message) {
	const seen = /* @__PURE__ */ new Map();
	const nodes = [];
	function encode(value, depth) {
		if (depth > CHILD_PROCESS_IPC_MAX_GRAPH_DEPTH) {
			throw createIpcSerializationLimitError(
				`maximum graph depth ${CHILD_PROCESS_IPC_MAX_GRAPH_DEPTH}`,
			);
		}
		if (
			value === null ||
			typeof value === "string" ||
			typeof value === "boolean"
		)
			return value;
		if (typeof value === "number") {
			if (Number.isNaN(value)) return { $t: "nan" };
			if (value === Infinity) return { $t: "+inf" };
			if (value === -Infinity) return { $t: "-inf" };
			if (Object.is(value, -0)) return { $t: "-0" };
			return value;
		}
		if (typeof value === "undefined") return { $t: "undefined" };
		if (typeof value === "bigint")
			return { $t: "bigint", value: String(value) };
		if (typeof value === "function" || typeof value === "symbol") {
			const error = new TypeError(
				`${typeof value} could not be cloned by advanced child_process IPC`,
			);
			error.code = "ERR_IPC_MESSAGE_SERIALIZATION";
			throw error;
		}
		const existing = seen.get(value);
		if (existing !== undefined) return { $r: existing };
		if (nodes.length >= CHILD_PROCESS_IPC_MAX_GRAPH_NODES) {
			throw createIpcSerializationLimitError(
				`maximum graph nodes ${CHILD_PROCESS_IPC_MAX_GRAPH_NODES}`,
			);
		}
		const index = nodes.length;
		seen.set(value, index);
		nodes.push(null);
		let node: Record<string, unknown>;
		if (Array.isArray(value)) {
			node = {
				type: "array",
				values: value.map((entry) => encode(entry, depth + 1)),
			};
		} else if (value instanceof Date) {
			node = { type: "date", value: value.toISOString() };
		} else if (value instanceof RegExp) {
			node = {
				type: "regexp",
				source: value.source,
				flags: value.flags,
				lastIndex: value.lastIndex,
			};
		} else if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) {
			node = { type: "buffer", value: value.toString("base64") };
		} else if (value instanceof ArrayBuffer) {
			const bytes = new Uint8Array(value);
			node = {
				type: "arraybuffer",
				value:
					typeof Buffer !== "undefined"
						? Buffer.from(bytes).toString("base64")
						: btoa(String.fromCharCode(...bytes)),
			};
		} else if (ArrayBuffer.isView(value)) {
			const bytes = new Uint8Array(
				value.buffer,
				value.byteOffset,
				value.byteLength,
			);
			node = {
				type: "typedarray",
				name: value.constructor?.name || "Uint8Array",
				value:
					typeof Buffer !== "undefined"
						? Buffer.from(bytes).toString("base64")
						: btoa(String.fromCharCode(...bytes)),
			};
		} else if (value instanceof Map) {
			node = {
				type: "map",
				values: Array.from(value, ([key, entry]) => [
					encode(key, depth + 1),
					encode(entry, depth + 1),
				]),
			};
		} else if (value instanceof Set) {
			node = {
				type: "set",
				values: Array.from(value, (entry) => encode(entry, depth + 1)),
			};
		} else if (value instanceof Error) {
			node = {
				type: "error",
				name: value.name,
				message: value.message,
				stack: value.stack,
				values: Object.keys(value).map((key) => [
					key,
					encode(value[key], depth + 1),
				]),
			};
		} else {
			node = {
				type: "object",
				values: Object.keys(value).map((key) => [
					key,
					encode(value[key], depth + 1),
				]),
			};
		}
		nodes[index] = node;
		return { $r: index };
	}
	return JSON.stringify({
		__agentOSAdvancedIpc: 1,
		root: encode(message, 0),
		nodes,
	});
}
function decodeAdvancedIpcMessage(envelope) {
	if (
		!Array.isArray(envelope.nodes) ||
		envelope.nodes.length > CHILD_PROCESS_IPC_MAX_GRAPH_NODES
	) {
		throw createIpcSerializationLimitError(
			`maximum graph nodes ${CHILD_PROCESS_IPC_MAX_GRAPH_NODES}`,
		);
	}
	const shells = envelope.nodes.map((node) => {
		switch (node?.type) {
			case "array":
				return [];
			case "date":
				return new Date(node.value);
			case "regexp": {
				const value = new RegExp(node.source, node.flags);
				value.lastIndex = node.lastIndex || 0;
				return value;
			}
			case "buffer":
				return typeof Buffer !== "undefined"
					? Buffer.from(node.value, "base64")
					: Uint8Array.from(atob(node.value), (character) =>
							character.charCodeAt(0),
						);
			case "arraybuffer": {
				const bytes =
					typeof Buffer !== "undefined"
						? Buffer.from(node.value, "base64")
						: Uint8Array.from(atob(node.value), (character) =>
								character.charCodeAt(0),
							);
				return Uint8Array.from(bytes).buffer;
			}
			case "typedarray": {
				const bytes =
					typeof Buffer !== "undefined"
						? Buffer.from(node.value, "base64")
						: Uint8Array.from(atob(node.value), (character) =>
								character.charCodeAt(0),
							);
				const ctor = globalThis[node.name];
				const buffer = Uint8Array.from(bytes).buffer;
				return typeof ctor === "function" && ctor.BYTES_PER_ELEMENT
					? new ctor(buffer)
					: new Uint8Array(buffer);
			}
			case "map":
				return /* @__PURE__ */ new Map();
			case "set":
				return /* @__PURE__ */ new Set();
			case "error": {
				const value = new Error(node.message);
				value.name = node.name || "Error";
				if (node.stack !== undefined) value.stack = node.stack;
				return value;
			}
			default:
				return {};
		}
	});
	function decode(token, depth) {
		if (depth > CHILD_PROCESS_IPC_MAX_GRAPH_DEPTH) {
			throw createIpcSerializationLimitError(
				`maximum graph depth ${CHILD_PROCESS_IPC_MAX_GRAPH_DEPTH}`,
			);
		}
		if (token === null || typeof token !== "object") return token;
		if (Object.hasOwn(token, "$r")) {
			if (
				!Number.isInteger(token.$r) ||
				token.$r < 0 ||
				token.$r >= shells.length
			) {
				throw new TypeError("invalid advanced child_process IPC reference");
			}
			return shells[token.$r];
		}
		switch (token.$t) {
			case "undefined":
				return undefined;
			case "nan":
				return NaN;
			case "+inf":
				return Infinity;
			case "-inf":
				return -Infinity;
			case "-0":
				return -0;
			case "bigint":
				return BigInt(token.value);
			default:
				return token;
		}
	}
	for (let index = 0; index < envelope.nodes.length; index += 1) {
		const node = envelope.nodes[index];
		const shell = shells[index];
		if (node.type === "array") {
			for (const value of node.values) shell.push(decode(value, 1));
		} else if (node.type === "object" || node.type === "error") {
			for (const [key, value] of node.values || [])
				shell[key] = decode(value, 1);
		} else if (node.type === "map") {
			for (const [key, value] of node.values)
				shell.set(decode(key, 1), decode(value, 1));
		} else if (node.type === "set") {
			for (const value of node.values) shell.add(decode(value, 1));
		}
	}
	return decode(envelope.root, 0);
}
function encodeChildProcessIpcFrame(message, serialization) {
	const mode = serialization ?? "json";
	const json =
		mode === "advanced"
			? encodeAdvancedIpcMessage(message)
			: JSON.stringify(message);
	const jsonBytes =
		typeof Buffer !== "undefined"
			? Buffer.byteLength(json, "utf8")
			: new TextEncoder().encode(json).byteLength;
	if (
		CHILD_PROCESS_IPC_FRAME_PREFIX.length + 4 * Math.ceil(jsonBytes / 3) + 1 >
		8 * 1024 * 1024
	)
		throw Object.assign(new Error("IPC encoded frame exceeds 8388608 bytes"), {
			code: "ERR_RESOURCE_BUDGET_EXCEEDED",
		});
	const encoded =
		typeof Buffer !== "undefined"
			? Buffer.from(json, "utf8").toString("base64")
			: btoa(json);
	return `${CHILD_PROCESS_IPC_FRAME_PREFIX}${encoded}\n`;
}
function decodeChildProcessIpcFramePayload(payload) {
	const json =
		typeof Buffer !== "undefined"
			? Buffer.from(payload, "base64").toString("utf8")
			: atob(payload);
	const parsed = JSON.parse(json);
	return parsed?.__agentOSAdvancedIpc === 1
		? decodeAdvancedIpcMessage(parsed)
		: parsed;
}
function splitChildProcessIpcFrames(buffer, chunk) {
	const text = `${buffer}${typeof Buffer !== "undefined" ? Buffer.from(chunk).toString("utf8") : String(chunk)}`;
	const messages = [];
	const output = [];
	let cursor = 0;
	while (true) {
		const frameStart = text.indexOf(CHILD_PROCESS_IPC_FRAME_PREFIX, cursor);
		if (frameStart === -1) {
			output.push(text.slice(cursor));
			return { buffer: "", messages, output: output.join("") };
		}
		output.push(text.slice(cursor, frameStart));
		const payloadStart = frameStart + CHILD_PROCESS_IPC_FRAME_PREFIX.length;
		const frameEnd = text.indexOf("\n", payloadStart);
		if (frameEnd === -1) {
			return {
				buffer: text.slice(frameStart),
				messages,
				output: output.join(""),
			};
		}
		try {
			messages.push(
				decodeChildProcessIpcFramePayload(text.slice(payloadStart, frameEnd)),
			);
		} catch (error) {
			output.push(text.slice(frameStart, frameEnd + 1));
		}
		cursor = frameEnd + 1;
	}
}
// When a child stdout/stderr is wired to an inherited numeric fd, write the
// bytes straight to that descriptor (matching native node, where the child's
// output lands in the inherited file/pipe rather than on child.stdout). Returns
// true when the data was consumed by the fd so the caller skips stream emission.
function writeChildOutputToInheritedFd(fd, buf) {
	if (typeof fd !== "number") return false;
	const bytes =
		typeof Buffer !== "undefined" && Buffer.isBuffer(buf)
			? buf
			: typeof Buffer !== "undefined"
				? Buffer.from(buf)
				: buf;
	for (let offset = 0; offset < bytes.length; ) {
		const written = fs.writeSync(
			fd,
			bytes,
			offset,
			bytes.length - offset,
			null,
		);
		if (
			!Number.isInteger(written) ||
			written <= 0 ||
			written > bytes.length - offset
		) {
			throw Object.assign(
				new Error("Inherited descriptor write made no progress"),
				{
					code: "EIO",
				},
			);
		}
		offset += written;
	}
	return true;
}
// Sync-path (spawnSync/execSync/execFileSync) fd inheritance: write the already
// captured output value (string or Buffer) to the inherited descriptor.
function redirectSyncOutputToInheritedFd(fd, output) {
	if (typeof fd !== "number" || output == null) return false;
	try {
		const bytes =
			typeof output === "string"
				? typeof Buffer !== "undefined"
					? Buffer.from(output)
					: output
				: typeof Buffer !== "undefined" && Buffer.isBuffer(output)
					? output
					: typeof Buffer !== "undefined"
						? Buffer.from(output)
						: output;
		fs.writeSync(fd, bytes, 0, bytes.length, null);
	} catch {}
	return true;
}
// Native readiness may arrive before the scheduled spawn notification. Keep
// publication idempotent and before output/exit; a handled spawn listener error
// belongs to that callback, not to the pending native payload being delivered.
function publishSuccessfulChildSpawn(child) {
	if (child._spawnPublished) return;
	child._spawnPublished = true;
	try {
		child.emit("spawn");
	} catch (error) {
		const outcome = routeAsyncCallbackError(error);
		if (!outcome.handled) throw outcome.rethrow;
	}
}
function routeChildProcessEvent(sessionId, type, data) {
	const child = childProcessInstances.get(sessionId);
	return runInAsyncContextFrame(
		child?.[kAsyncContextFrame],
		deliverChildProcessEvent,
		void 0,
		[child, sessionId, type, data],
	);
}
// Called by routeChildProcessEvent while the child's async frame is active.
// Stop this emission after a handled listener failure, but keep the native event
// loop and child owner alive for later output and normal exit/close retirement.
function deliverChildProcessEvent(child, sessionId, type, data) {
	try {
		return deliverChildProcessEventInner(child, sessionId, type, data);
	} catch (error) {
		const outcome = routeAsyncCallbackError(error);
		if (!outcome.handled) throw outcome.rethrow;
	}
}
function deliverChildProcessEventInner(child, sessionId, type, data) {
	if (!child) {
		let events = earlyChildProcessEvents.get(sessionId);
		if (!events) {
			if (earlyChildProcessEvents.size >= MAX_EARLY_CHILD_PROCESS_IDS) {
				earlyChildProcessEvents.delete(
					earlyChildProcessEvents.keys().next().value,
				);
			}
			events = [];
			earlyChildProcessEvents.set(sessionId, events);
		}
		if (events.length < MAX_EARLY_CHILD_PROCESS_EVENTS) {
			events.push({ type, data });
		}
		return;
	}
	if (type === "stdout" || type === "stderr" || type === "exit") {
		publishSuccessfulChildSpawn(child);
	}
	if (type === "stdout") {
		const buf = typeof Buffer !== "undefined" ? Buffer.from(data) : data;

		if (writeChildOutputToInheritedFd(child._stdoutFd, buf)) return;
		child.stdout.emit("data", buf);
	} else if (type === "stderr") {
		const buf = typeof Buffer !== "undefined" ? Buffer.from(data) : data;
		if (writeChildOutputToInheritedFd(child._stderrFd, buf)) return;
		child.stderr.emit("data", buf);
	} else if (type === "exit") {
		if (
			child._ipcChannel &&
			!child._ipcChannel.closed &&
			!child._ipcExitDrained
		) {
			child._ipcExitDrained = true;
			void child._ipcChannel
				.afterPeerExit()
				.then(() => routeChildProcessEvent(sessionId, type, data));
			return;
		}
		const signalCode =
			data && typeof data === "object" ? (data.signal ?? null) : null;
		const exitCode = data && typeof data === "object" ? data.code : data;
		if (child._exitScheduled) return;
		child._exitScheduled = true;
		const drainDeadline = Date.now() + CHILD_PROCESS_EXIT_DRAIN_MAX_MS;
		const finalizeExit = () => {
			// Effect's Node stream adapter consumes child output through the paused
			// `readable`/`read()` contract. Let that registered consumer drain bytes
			// already delivered before publishing exit: otherwise the process scope
			// can close its stream fiber while those bytes are still buffered. This
			// normally completes on the next turn and adds no fixed exit delay.
			const waitingForReadableConsumer = [child.stdout, child.stderr].some(
				(stream) =>
					stream._bufferedChunks.length > 0 &&
					hasOutputListeners(stream, "readable"),
			);
			if (waitingForReadableConsumer && Date.now() < drainDeadline) {
				scheduleOutputFlush(child.stdout);
				scheduleOutputFlush(child.stderr);
				setTimeout(finalizeExit, 0);
				return;
			}
			if (waitingForReadableConsumer && typeof console !== "undefined") {
				console.error(
					`ERR_AGENTOS_CHILD_STDIO_DRAIN_TIMEOUT: child ${sessionId} output was not consumed within ${CHILD_PROCESS_EXIT_DRAIN_MAX_MS}ms`,
				);
			}
			const wasConnected = child.connected;
			child.connected = false;
			child._pendingSignalCode = null;
			child.signalCode = signalCode;
			child.exitCode = signalCode == null ? exitCode : null;
			if (child.stdin) {
				child.stdin.writable = false;
				child.stdin.destroyed = true;
			}
			if (wasConnected) child.emit("disconnect");
			if (Array.isArray(child._inheritedFds)) {
				for (const fd of child._inheritedFds) releaseChildInheritedFd(fd);
				child._inheritedFds = [];
			}
			// Publish stdout/stderr EOF before exit/close. Retained readable buffers
			// and the owning stream consumer preserve bytes and complete reduction;
			// this task boundary does not fence arbitrary asynchronous user work.
			// EOF retires each pipe's liveness like Node's stream handle, even
			// while its bytes still wait for a consumer.
			releaseChildStdioHandle(child.stdout);
			releaseChildStdioHandle(child.stderr);
			child.stdout.emit("end");
			child.stderr.emit("end");
			const publishExit = () => {
				// A consumer can attach after finalizeExit's first drain check (Effect
				// does this while resuming the spawn fiber). Recheck immediately before
				// close so that attaching during this window cannot strand buffered
				// output and complete the command with an empty result.
				const waitingForLateReadableConsumer = [
					child.stdout,
					child.stderr,
				].some(
					(stream) =>
						stream._bufferedChunks.length > 0 &&
						hasOutputListeners(stream, "readable"),
				);
				if (waitingForLateReadableConsumer && Date.now() < drainDeadline) {
					scheduleOutputFlush(child.stdout);
					scheduleOutputFlush(child.stderr);
					setTimeout(publishExit, 0);
					return;
				}
				if (waitingForLateReadableConsumer && typeof console !== "undefined") {
					console.error(
						`ERR_AGENTOS_CHILD_STDIO_DRAIN_TIMEOUT: child ${sessionId} output was not consumed within ${CHILD_PROCESS_EXIT_DRAIN_MAX_MS}ms`,
					);
				}
				child.emit("exit", child.exitCode, child.signalCode);
				child.emit("close", child.exitCode, child.signalCode);
				childProcessInstances.delete(sessionId);
				if (typeof _unregisterHandle === "function") {
					_unregisterHandle(`child:${sessionId}`);
				}
			};
			// Preserve a task boundary after EOF. The owning stream/result controls
			// verify consumption without fencing arbitrary user async callbacks.
			setImmediate(publishExit);
		};
		// Yield through the task queue before EOF. Conditional readable drain
		// retries above retain their timers and existing absolute deadline.
		setImmediate(finalizeExit);
	}
}
var childProcessDispatch = (eventTypeOrSessionId, payloadOrType, data) => {
	if (typeof eventTypeOrSessionId === "number") {
		routeChildProcessEvent(eventTypeOrSessionId, payloadOrType, data);
		return;
	}
	const payload = (() => {
		if (payloadOrType && typeof payloadOrType === "object") {
			return payloadOrType;
		}
		if (typeof payloadOrType === "string") {
			try {
				return JSON.parse(payloadOrType);
			} catch {
				return null;
			}
		}
		return null;
	})();
	const sessionId = normalizeChildProcessSessionId(payload);
	if (sessionId == null) {
		return;
	}
	if (
		eventTypeOrSessionId === "child_stdout" ||
		eventTypeOrSessionId === "child_stderr"
	) {
		const directData = payload?.data;
		let bytes: Uint8Array;
		if (typeof Buffer !== "undefined" && Buffer.isBuffer(directData)) {
			bytes = Buffer.from(directData);
		} else if (directData instanceof Uint8Array) {
			bytes =
				typeof Buffer !== "undefined"
					? Buffer.from(
							directData.buffer,
							directData.byteOffset,
							directData.byteLength,
						)
					: directData;
		} else if (ArrayBuffer.isView(directData)) {
			bytes =
				typeof Buffer !== "undefined"
					? Buffer.from(
							directData.buffer,
							directData.byteOffset,
							directData.byteLength,
						)
					: new Uint8Array(
							directData.buffer,
							directData.byteOffset,
							directData.byteLength,
						);
		} else {
			const encoded =
				typeof payload?.dataBase64 === "string"
					? payload.dataBase64
					: typeof directData === "string"
						? directData
						: directData?.__agentOSType === "bytes" &&
								typeof directData?.base64 === "string"
							? directData.base64
							: "";
			bytes =
				typeof Buffer !== "undefined"
					? Buffer.from(encoded, "base64")
					: new Uint8Array(
							atob(encoded)
								.split("")
								.map((char) => char.charCodeAt(0)),
						);
		}
		routeChildProcessEvent(
			sessionId,
			eventTypeOrSessionId === "child_stdout" ? "stdout" : "stderr",
			bytes,
		);
		publishChildProcessEvent(eventTypeOrSessionId, {
			sessionId,
			data: bytes,
		});
		return;
	}
	if (eventTypeOrSessionId === "child_exit") {
		const code =
			typeof payload?.code === "number"
				? payload.code
				: Number(payload?.code ?? 1);
		const signal = typeof payload?.signal === "string" ? payload.signal : null;
		routeChildProcessEvent(sessionId, "exit", { code, signal });
		publishChildProcessEvent(eventTypeOrSessionId, { sessionId, code, signal });
	}
};
exposeCustomGlobal("_childProcessDispatch", childProcessDispatch);
// Child output is a retained readable facade, not a Readable subclass. Own the
// pipe lifecycle here so source EOF also reaches a real Writable destination.
function pipeChildOutput(source, destination, options) {
	let active = true;
	let ended = false;
	const shouldEnd =
		options?.end !== false &&
		destination !== _stdout &&
		destination !== _stderr;
	function cleanup() {
		if (!active) return;
		active = false;
		source.off("data", onData);
		source.off("end", onEnd);
		source.off("close", cleanup);
		destination?.removeListener?.("finish", cleanup);
		destination?.removeListener?.("close", cleanup);
		destination?.removeListener?.("error", onError);
		source._pipeListeners.delete(cleanup);
		destination?.emit?.("unpipe", source);
	}
	function fail(error) {
		try {
			cleanup();
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"child output pipe failed and cleanup failed",
			);
		}
		throw error;
	}
	function onData(chunk) {
		try {
			destination?.write?.(chunk);
		} catch (error) {
			fail(error);
		}
	}
	function onEnd() {
		if (!active || ended) return;
		ended = true;
		if (shouldEnd) {
			try {
				destination?.end?.();
			} catch (error) {
				fail(error);
			}
		} else cleanup();
	}
	function onError(error) {
		try {
			cleanup();
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"child output pipe error and cleanup failed",
			);
		}
		// Our ownership listener must not turn an unhandled destination error
		// into success. Existing user error listeners remain authoritative.
		if (!(destination?.listenerCount?.("error") > 0)) throw error;
	}
	source._pipeListeners.set(cleanup, destination);
	source.on("data", onData);
	source.on("end", onEnd);
	source.on("close", cleanup);
	if (typeof destination?.prependListener === "function")
		destination.prependListener("error", onError);
	else destination?.on?.("error", onError);
	destination?.on?.("finish", cleanup);
	destination?.on?.("close", cleanup);
	destination?.emit?.("pipe", source);
	if (source.readableEnded) queueMicrotask(onEnd);
	return destination;
}
function unpipeChildOutput(source, destination) {
	if (destination === undefined) {
		for (const cleanup of Array.from(source._pipeListeners.keys())) cleanup();
	} else {
		// Like Node's ordered pipe registrations, unpipe(destination) removes
		// one registration; later pipes to the same destination remain owned.
		for (const [cleanup, target] of source._pipeListeners) {
			if (target === destination) {
				cleanup();
				break;
			}
		}
	}
	return source;
}
// Once callbacks share the ordinary insertion-ordered output listener list.
// Retire this registration before invocation; a later, unreached registration
// remains owned if an earlier callback throws or a callback reenters emit().
function onceChildOutput(source, event, listener) {
	let fired = false;
	function wrapped(...args) {
		if (fired) return;
		fired = true;
		removeChildOutputListener(source, event, wrapped);
		return Reflect.apply(listener, source, args);
	}
	wrapped.listener = listener;
	return source.on(event, wrapped);
}
function removeChildOutputListener(source, event, listener) {
	const listeners = source._listeners[event];
	if (listeners) {
		// Node removes the most recently added matching registration, including
		// a once wrapper addressed by its original user callback.
		for (let index = listeners.length - 1; index >= 0; index--) {
			const registered = listeners[index];
			if (registered === listener || registered.listener === listener) {
				listeners.splice(index, 1);
				break;
			}
		}
	}
	return source;
}
function hasOutputListeners(stream, event) {
	return (
		(stream._listeners[event]?.length ?? 0) > 0 ||
		(stream._onceListeners[event]?.length ?? 0) > 0
	);
}
// Node Readable fidelity: when setEncoding(enc) is configured on a child
// stdout/stderr stream, `data` chunks are delivered as strings decoded with
// that encoding (and the same string flows through the async iterator), exactly
// like node. Without an encoding the raw Buffer is delivered unchanged.
function decodeOutputChunk(stream, chunk) {
	const encoding = stream._readableEncoding;
	if (!encoding) {
		return chunk;
	}
	if (typeof chunk === "string") {
		return chunk;
	}
	if (typeof Buffer !== "undefined" && Buffer.isBuffer(chunk)) {
		return chunk.toString(encoding);
	}
	if (chunk instanceof Uint8Array) {
		return typeof Buffer !== "undefined"
			? Buffer.from(chunk).toString(encoding)
			: String(chunk);
	}
	return chunk;
}
function scheduleOutputFlush(stream) {
	if (stream._flushScheduled) {
		return;
	}
	stream._flushScheduled = true;
	queueMicrotask(() => {
		stream._flushScheduled = false;
		if (
			stream._bufferedChunks.length > 0 &&
			hasOutputListeners(stream, "data")
		) {
			const chunks = stream._bufferedChunks.splice(
				0,
				stream._bufferedChunks.length,
			);
			for (const chunk of chunks) {
				stream.emit("data", chunk);
			}
		} else if (
			stream._bufferedChunks.length > 0 &&
			hasOutputListeners(stream, "readable")
		) {
			stream.emit("readable");
		}
		if (
			stream._ended &&
			!stream._endEmitted &&
			stream._bufferedChunks.length === 0
		) {
			stream.emit("end");
		}
	});
}
function readBufferedOutputChunk(stream, size) {
	const chunk = stream._bufferedChunks.shift();
	if (chunk === void 0) {
		return null;
	}
	if (Number.isInteger(size) && size > 0 && chunk.length > size) {
		const head =
			typeof chunk === "string"
				? chunk.slice(0, size)
				: chunk.subarray(0, size);
		const tail =
			typeof chunk === "string" ? chunk.slice(size) : chunk.subarray(size);
		stream._bufferedChunks.unshift(tail);
		return head;
	}
	if (stream._ended && stream._bufferedChunks.length === 0)
		scheduleOutputFlush(stream);
	return chunk;
}
function checkStreamMaxListeners(stream, event) {
	if (!(stream._maxListenersWarned instanceof Set)) {
		stream._maxListenersWarned = /* @__PURE__ */ new Set();
	}
	if (stream._maxListeners > 0 && !stream._maxListenersWarned.has(event)) {
		const total =
			(stream._listeners[event]?.length ?? 0) +
			(stream._onceListeners[event]?.length ?? 0);
		if (total > stream._maxListeners) {
			stream._maxListenersWarned.add(event);
			const warning = `MaxListenersExceededWarning: Possible EventEmitter memory leak detected. ${total} ${event} listeners added. MaxListeners is ${stream._maxListeners}. Use emitter.setMaxListeners() to increase limit`;
			if (typeof console !== "undefined" && console.error) {
				console.error(warning);
			}
		}
	}
}
function createOutputAsyncIterator(stream) {
	const queuedChunks = [];
	const queuedErrors = [];
	const pendingResolves = [];
	let finished = false;
	const settlePending = () => {
		while (pendingResolves.length > 0) {
			const resolve = pendingResolves.shift();
			if (queuedErrors.length > 0) {
				resolve(Promise.reject(queuedErrors.shift()));
				continue;
			}
			if (queuedChunks.length > 0) {
				resolve(Promise.resolve({ done: false, value: queuedChunks.shift() }));
				continue;
			}
			if (finished) {
				resolve(Promise.resolve({ done: true, value: void 0 }));
				continue;
			}
			pendingResolves.unshift(resolve);
			break;
		}
	};
	const onData = (chunk) => {
		queuedChunks.push(chunk);
		settlePending();
	};
	const onEnd = () => {
		finished = true;
		settlePending();
	};
	const onError = (error) => {
		queuedErrors.push(error);
		finished = true;
		settlePending();
	};
	stream.on("data", onData);
	stream.on("end", onEnd);
	stream.on("close", onEnd);
	stream.on("error", onError);
	scheduleOutputFlush(stream);
	return {
		next() {
			if (queuedErrors.length > 0) {
				return Promise.reject(queuedErrors.shift());
			}
			if (queuedChunks.length > 0) {
				return Promise.resolve({ done: false, value: queuedChunks.shift() });
			}
			if (finished) {
				return Promise.resolve({ done: true, value: void 0 });
			}
			return new Promise((resolve) => {
				pendingResolves.push(resolve);
			});
		},
		return() {
			stream.off("data", onData);
			stream.off("end", onEnd);
			stream.off("close", onEnd);
			stream.off("error", onError);
			finished = true;
			settlePending();
			return Promise.resolve({ done: true, value: void 0 });
		},
		[Symbol.asyncIterator]() {
			return this;
		},
	};
}
// Node keeps a parent's event loop alive through three independent libuv
// handles per child: the process handle (`child.ref()`/`unref()`), each piped
// stdout/stderr until it reads EOF, and the IPC channel until it disconnects
// (`child.channel.ref()`/`unref()`). Mirror each as its own active handle so
// unref'ing one leaves the others' liveness intact, as in Node.
function retainChildStdioHandle(child, stream, name) {
	if (typeof _registerHandle !== "function" || child._sessionId == null) return;
	const id = `child-${name}:${child._sessionId}`;
	_registerHandle(id, `child_process ${name} pipe`);
	stream._livenessHandleId = id;
}
function releaseChildStdioHandle(stream) {
	const id = stream?._livenessHandleId;
	if (!id) return;
	stream._livenessHandleId = null;
	if (typeof _unregisterHandle === "function") _unregisterHandle(id);
}
// The parent's `child.channel`, like Node's internal Control: ref'd while
// connected unless the caller explicitly unrefs it.
class ChildProcessIpcControl {
	#handleId;
	#refed = false;
	#closed = false;
	constructor(sessionId) {
		this.#handleId = `child-ipc:${sessionId}`;
		this.ref();
	}
	ref() {
		if (this.#closed || this.#refed || typeof _registerHandle !== "function")
			return;
		_registerHandle(this.#handleId, "child_process IPC channel");
		this.#refed = true;
	}
	unref() {
		if (!this.#refed) return;
		this.#refed = false;
		if (typeof _unregisterHandle === "function")
			_unregisterHandle(this.#handleId);
	}
	_close() {
		this.unref();
		this.#closed = true;
	}
}
var _nextChildPid = 1e3;
var ChildProcess = class {
	_listeners = {};
	_onceListeners = {};
	_maxListeners = 10;
	_maxListenersWarned = /* @__PURE__ */ new Set();
	pid = _nextChildPid++;
	killed = false;
	exitCode = null;
	signalCode = null;
	_pendingSignalCode = null;
	connected = false;
	_sessionId = null;
	_spawnPublished = false;
	_handleId = null;
	_handleDescription = "";
	_handleRefed = false;
	_ipcEnabled = false;
	_ipcSerialization = "json";
	_ipcReady = false;
	_ipcQueuedMessages = [];
	_ipcQueuedBytes = 0;
	spawnfile = "";
	spawnargs = [];
	stdin;
	stdout;
	stderr;
	stdio;
	constructor() {
		this.stdin = {
			writable: true,
			destroyed: false,
			_listeners: {},
			_onceListeners: {},
			write(_data, encodingOrCallback, callback) {
				const done =
					typeof encodingOrCallback === "function"
						? encodingOrCallback
						: callback;
				if (done) {
					queueMicrotask(() => done(null));
				}
				return true;
			},
			end(dataOrCallback, encodingOrCallback, callback) {
				const done =
					typeof dataOrCallback === "function"
						? dataOrCallback
						: typeof encodingOrCallback === "function"
							? encodingOrCallback
							: callback;
				this.writable = false;
				if (done) {
					queueMicrotask(() => done());
				}
			},
			destroy() {
				this.writable = false;
				this.destroyed = true;
				this.emit("close");
				return this;
			},
			on(event, listener) {
				if (!this._listeners[event]) this._listeners[event] = [];
				this._listeners[event].push(listener);
				return this;
			},
			addListener(event, listener) {
				return this.on(event, listener);
			},
			once(event, listener) {
				if (!this._onceListeners[event]) this._onceListeners[event] = [];
				this._onceListeners[event].push(listener);
				return this;
			},
			off(event, listener) {
				if (this._listeners[event]) {
					const idx = this._listeners[event].indexOf(listener);
					if (idx !== -1) this._listeners[event].splice(idx, 1);
				}
				if (this._onceListeners[event]) {
					const idx = this._onceListeners[event].indexOf(listener);
					if (idx !== -1) this._onceListeners[event].splice(idx, 1);
				}
				return this;
			},
			removeListener(event, listener) {
				return this.off(event, listener);
			},
			emit(event, ...args) {
				let handled = false;
				if (this._listeners[event]) {
					this._listeners[event].forEach((fn) => {
						fn(...args);
						handled = true;
					});
				}
				if (this._onceListeners[event]) {
					this._onceListeners[event].forEach((fn) => {
						fn(...args);
						handled = true;
					});
					this._onceListeners[event] = [];
				}
				return handled;
			},
		};
		this.stdout = {
			readable: true,
			readableEnded: false,
			isTTY: false,
			destroyed: false,
			_listeners: {},
			_onceListeners: {},
			_bufferedChunks: [],
			_ended: false,
			_endEmitted: false,
			_flushScheduled: false,
			_maxListeners: 10,
			_maxListenersWarned: /* @__PURE__ */ new Set(),
			_pipeListeners: /* @__PURE__ */ new Map(),
			on(event, listener) {
				if (!this._listeners[event]) this._listeners[event] = [];
				this._listeners[event].push(listener);
				checkStreamMaxListeners(this, event);
				if (event === "data" || event === "readable" || event === "end") {
					scheduleOutputFlush(this);
				}
				return this;
			},
			addListener(event, listener) {
				return this.on(event, listener);
			},
			once(event, listener) {
				return onceChildOutput(this, event, listener);
			},
			off(event, listener) {
				return removeChildOutputListener(this, event, listener);
			},
			removeListener(event, listener) {
				return this.off(event, listener);
			},
			emit(event, ...args) {
				if (event === "data") {
					args[0] = decodeOutputChunk(this, args[0]);
					if (!hasOutputListeners(this, "data")) {
						this._bufferedChunks.push(args[0]);
						if (hasOutputListeners(this, "readable")) {
							scheduleOutputFlush(this);
						}
						return false;
					}
				}
				if (event === "end") {
					this._ended = true;
					if (this._bufferedChunks.length > 0) {
						scheduleOutputFlush(this);
						return false;
					}
					if (this._endEmitted) return false;
					this._endEmitted = true;
					this.readableEnded = true;
					this.readable = false;
					if (!hasOutputListeners(this, "end")) {
						return false;
					}
				}
				const listeners = this._listeners[event]?.slice() ?? [];
				for (const listener of listeners) Reflect.apply(listener, this, args);
				return true;
			},
			read(size) {
				return readBufferedOutputChunk(this, size);
			},
			setEncoding(encoding) {
				this._readableEncoding =
					encoding == null || encoding === "buffer" ? null : String(encoding);
				return this;
			},
			setMaxListeners(n) {
				this._maxListeners = n;
				return this;
			},
			getMaxListeners() {
				return this._maxListeners;
			},
			pipe(dest, options) {
				return pipeChildOutput(this, dest, options);
			},
			unpipe(dest) {
				return unpipeChildOutput(this, dest);
			},
			pause() {
				return this;
			},
			resume() {
				return this;
			},
			destroy() {
				this.readable = false;
				this._ended = true;
				this.destroyed = true;
				releaseChildStdioHandle(this);
				this.emit("close");
				return this;
			},
			[Symbol.asyncIterator]() {
				return createOutputAsyncIterator(this);
			},
		};
		this.stderr = {
			readable: true,
			readableEnded: false,
			isTTY: false,
			destroyed: false,
			_listeners: {},
			_onceListeners: {},
			_bufferedChunks: [],
			_ended: false,
			_endEmitted: false,
			_flushScheduled: false,
			_maxListeners: 10,
			_maxListenersWarned: /* @__PURE__ */ new Set(),
			_pipeListeners: /* @__PURE__ */ new Map(),
			on(event, listener) {
				if (!this._listeners[event]) this._listeners[event] = [];
				this._listeners[event].push(listener);
				checkStreamMaxListeners(this, event);
				if (event === "data" || event === "readable" || event === "end") {
					scheduleOutputFlush(this);
				}
				return this;
			},
			addListener(event, listener) {
				return this.on(event, listener);
			},
			once(event, listener) {
				return onceChildOutput(this, event, listener);
			},
			off(event, listener) {
				return removeChildOutputListener(this, event, listener);
			},
			removeListener(event, listener) {
				return this.off(event, listener);
			},
			emit(event, ...args) {
				if (event === "data") {
					args[0] = decodeOutputChunk(this, args[0]);
					if (!hasOutputListeners(this, "data")) {
						this._bufferedChunks.push(args[0]);
						if (hasOutputListeners(this, "readable")) {
							scheduleOutputFlush(this);
						}
						return false;
					}
				}
				if (event === "end") {
					this._ended = true;
					if (this._bufferedChunks.length > 0) {
						scheduleOutputFlush(this);
						return false;
					}
					if (this._endEmitted) return false;
					this._endEmitted = true;
					this.readableEnded = true;
					this.readable = false;
					if (!hasOutputListeners(this, "end")) {
						return false;
					}
				}
				const listeners = this._listeners[event]?.slice() ?? [];
				for (const listener of listeners) Reflect.apply(listener, this, args);
				return true;
			},
			read(size) {
				return readBufferedOutputChunk(this, size);
			},
			setEncoding(encoding) {
				this._readableEncoding =
					encoding == null || encoding === "buffer" ? null : String(encoding);
				return this;
			},
			setMaxListeners(n) {
				this._maxListeners = n;
				return this;
			},
			getMaxListeners() {
				return this._maxListeners;
			},
			pipe(dest, options) {
				return pipeChildOutput(this, dest, options);
			},
			unpipe(dest) {
				return unpipeChildOutput(this, dest);
			},
			pause() {
				return this;
			},
			resume() {
				return this;
			},
			destroy() {
				this.readable = false;
				this._ended = true;
				this.destroyed = true;
				releaseChildStdioHandle(this);
				this.emit("close");
				return this;
			},
			[Symbol.asyncIterator]() {
				return createOutputAsyncIterator(this);
			},
		};
		this.stdio = [this.stdin, this.stdout, this.stderr];
	}
	on(event, listener) {
		if (!this._listeners[event]) this._listeners[event] = [];
		this._listeners[event].push(listener);
		this._checkMaxListeners(event);
		if (event === "message") {
			this._flushQueuedIpcMessages();
		}
		return this;
	}
	addListener(event, listener) {
		return this.on(event, listener);
	}
	once(event, listener) {
		if (!this._onceListeners[event]) this._onceListeners[event] = [];
		this._onceListeners[event].push(listener);
		this._checkMaxListeners(event);
		if (event === "message") {
			this._flushQueuedIpcMessages();
		}
		return this;
	}
	off(event, listener) {
		if (this._listeners[event]) {
			const idx = this._listeners[event].indexOf(listener);
			if (idx !== -1) this._listeners[event].splice(idx, 1);
		}
		return this;
	}
	removeListener(event, listener) {
		return this.off(event, listener);
	}
	setMaxListeners(n) {
		this._maxListeners = n;
		return this;
	}
	getMaxListeners() {
		return this._maxListeners;
	}
	_checkMaxListeners(event) {
		if (!(this._maxListenersWarned instanceof Set)) {
			this._maxListenersWarned = /* @__PURE__ */ new Set();
		}
		if (this._maxListeners > 0 && !this._maxListenersWarned.has(event)) {
			const total =
				(this._listeners[event]?.length ?? 0) +
				(this._onceListeners[event]?.length ?? 0);
			if (total > this._maxListeners) {
				this._maxListenersWarned.add(event);
				const warning = `MaxListenersExceededWarning: Possible EventEmitter memory leak detected. ${total} ${event} listeners added to [ChildProcess]. MaxListeners is ${this._maxListeners}. Use emitter.setMaxListeners() to increase limit`;
				if (typeof console !== "undefined" && console.error) {
					console.error(warning);
				}
			}
		}
	}
	_hasIpcMessageListeners() {
		return (
			(this._listeners.message?.length ?? 0) > 0 ||
			(this._onceListeners.message?.length ?? 0) > 0
		);
	}
	_emitOrQueueIpcMessage(message, bytes = 0) {
		if (!this._hasIpcMessageListeners()) {
			if (
				this._ipcQueuedMessages.length >= 1024 ||
				this._ipcQueuedBytes + bytes > 8 * 1024 * 1024
			)
				throw Object.assign(
					new Error(
						"IPC pre-listener queue exceeded its encoded byte/message limit",
					),
					{ code: "ERR_RESOURCE_BUDGET_EXCEEDED" },
				);
			this._ipcQueuedMessages.push({ message, bytes });
			this._ipcQueuedBytes += bytes;
			return false;
		}
		return this.emit("message", message, void 0);
	}
	_flushQueuedIpcMessages() {
		if (this._ipcQueuedMessages.length === 0) {
			return;
		}
		queueMicrotask(() => {
			while (
				this._ipcQueuedMessages.length > 0 &&
				this._hasIpcMessageListeners()
			) {
				const queued = this._ipcQueuedMessages.shift();
				this._ipcQueuedBytes -= queued.bytes;
				this.emit("message", queued.message, void 0);
			}
		});
	}

	emit(event, ...args) {
		let handled = false;
		if (this._listeners[event]) {
			this._listeners[event].forEach((fn) => {
				fn(...args);
				handled = true;
			});
		}
		if (this._onceListeners[event]) {
			this._onceListeners[event].forEach((fn) => {
				fn(...args);
				handled = true;
			});
			this._onceListeners[event] = [];
		}
		return handled;
	}
	kill(_signal) {
		const normalizedSignal = normalizeChildProcessSignal(_signal);
		this.killed = true;
		this._pendingSignalCode = normalizedSignal.signalCode;
		return true;
	}
	ref() {
		if (
			!this._handleRefed &&
			this._handleId &&
			typeof _registerHandle === "function"
		) {
			_registerHandle(this._handleId, this._handleDescription, () =>
				this.kill(),
			);
			this._handleRefed = true;
		}
		return this;
	}
	unref() {
		if (
			this._handleRefed &&
			this._handleId &&
			typeof _unregisterHandle === "function"
		) {
			_unregisterHandle(this._handleId);
			this._handleRefed = false;
		}
		return this;
	}
	disconnect() {
		if (!this.connected) return;
		this.connected = false;
		this._ipcChannel?.disconnect();
	}

	send(message, sendHandleOrOptions, optionsOrCallback, maybeCallback) {
		const callback =
			typeof sendHandleOrOptions === "function"
				? sendHandleOrOptions
				: typeof optionsOrCallback === "function"
					? optionsOrCallback
					: maybeCallback;
		const frame = getAsyncContextFrame();
		const done =
			typeof callback === "function"
				? (...args) => runInAsyncContextFrame(frame, callback, undefined, args)
				: undefined;
		if (!this.connected || !this._ipcChannel) {
			const error = Object.assign(new Error("IPC channel is closed"), {
				code: "ERR_IPC_CHANNEL_CLOSED",
			});
			if (done) queueMicrotask(() => done(error));
			else
				queueMicrotask(() => {
					if (!this.emit("error", error)) throw error;
				});
			return false;
		}
		try {
			return this._ipcChannel.send(
				encodeChildProcessIpcFrame(message, this._ipcSerialization),
				done,
			);
		} catch (error) {
			if (done) queueMicrotask(() => done(error));
			else throw error;
			return false;
		}
	}
	_complete(stdout, stderr, code) {
		const signalCode = this.signalCode;
		this._pendingSignalCode = null;
		this.signalCode = signalCode ?? null;
		this.exitCode = signalCode == null ? code : null;
		if (stdout) {
			const buf = typeof Buffer !== "undefined" ? Buffer.from(stdout) : stdout;
			this.stdout.emit("data", buf);
		}
		if (stderr) {
			const buf = typeof Buffer !== "undefined" ? Buffer.from(stderr) : stderr;
			this.stderr.emit("data", buf);
		}
		this.emit("exit", this.exitCode, this.signalCode);
		this.stdout.emit("end");
		this.stderr.emit("end");
		queueMicrotask(() => this.emit("close", this.exitCode, this.signalCode));
	}
};
// Child output is framed as bytes, not text. Keep a decoder per stream so a
// UTF-8 character may span multiple frames without being replaced.
function createExecOutput() {
	const StringDecoder =
		stringDecoderStdlibModuleNs.StringDecoder ??
		stringDecoderStdlibModuleNs.default?.StringDecoder;
	let decoder = new StringDecoder("utf8");
	let output = "";
	let bytes = 0;
	let finished = false;
	return {
		append(data) {
			if (finished) return bytes;
			if (typeof data === "string") {
				// A caller may have explicitly configured the stream's encoding.
				output += decoder.end() + data;
				decoder = new StringDecoder("utf8");
				bytes += Buffer.byteLength(data);
			} else {
				const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
				output += decoder.write(chunk);
				bytes += chunk.length;
			}
			return bytes;
		},
		finish() {
			if (!finished) {
				output += decoder.end();
				finished = true;
			}
			return output;
		},
	};
}
function exec(command, options, callback) {
	if (typeof options === "function") {
		callback = options;
		options = {};
	}
	const child = spawn(command, [], {
		...options,
		shell: true,
	});
	child.spawnargs = [command];
	child.spawnfile = command;
	const maxBuffer = options?.maxBuffer ?? 1024 * 1024;
	const stdoutOutput = createExecOutput();
	const stderrOutput = createExecOutput();
	let maxBufferExceeded = false;
	let callbackSettled = false;
	let spawnError = null;
	const finishExec = (error, stdout, stderr) => {
		if (!callback || callbackSettled) {
			return;
		}
		callbackSettled = true;
		callback(error, stdout, stderr);
	};
	child.stdout.on("data", (data) => {
		if (maxBufferExceeded) return;
		if (stdoutOutput.append(data) > maxBuffer) {
			maxBufferExceeded = true;
			child.kill("SIGTERM");
		}
	});
	child.stderr.on("data", (data) => {
		if (maxBufferExceeded) return;
		if (stderrOutput.append(data) > maxBuffer) {
			maxBufferExceeded = true;
			child.kill("SIGTERM");
		}
	});
	child.on("close", (...args) => {
		const code = args[0];
		if (callback && !callbackSettled) {
			const stdout = stdoutOutput.finish();
			const stderr = stderrOutput.finish();
			if (maxBufferExceeded) {
				const err = new Error("stdout maxBuffer length exceeded");
				err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
				err.killed = true;
				err.cmd = command;
				err.stdout = stdout;
				err.stderr = stderr;
				finishExec(err, stdout, stderr);
			} else if (code !== 0 && spawnError == null) {
				const err = new Error("Command failed: " + command);
				err.code = code;
				err.killed = false;
				err.signal = null;
				err.cmd = command;
				err.stdout = stdout;
				err.stderr = stderr;
				finishExec(err, stdout, stderr);
			} else {
				finishExec(null, stdout, stderr);
			}
		}
	});
	child.on("error", (err) => {
		if (callback && !callbackSettled) {
			const stdout = stdoutOutput.finish();
			const stderr = stderrOutput.finish();
			const error = err instanceof Error ? err : new Error(String(err));
			spawnError = error;
			error.cmd = command;
			error.stdout = stdout;
			error.stderr = stderr;
			finishExec(error, stdout, stderr);
		}
	});
	return child;
}
function normalizedChildProcessEnvironment(environment) {
	const selected =
		environment ?? (typeof process !== "undefined" ? process.env : {});
	return Object.fromEntries(
		Object.entries(selected)
			.filter(([, value]) => value !== undefined)
			.map(([name, value]) => [name, String(value)]),
	);
}
function validateChildProcessCredentials(options) {
	for (const name of ["uid", "gid"]) {
		const value = options[name];
		if (
			value != null &&
			(!Number.isInteger(value) || value < -2147483648 || value > 2147483647)
		) {
			const error = new TypeError(
				`The "options.${name}" property must be int32. Received ${String(value)}`,
			);
			error.code = "ERR_INVALID_ARG_TYPE";
			throw error;
		}
	}
}
function execSync(command, options) {
	const opts = options || {};
	validateChildProcessCredentials(opts);
	if (typeof _childProcessSpawnSync === "undefined") {
		throw new Error(
			"child_process.execSync requires CommandExecutor to be configured",
		);
	}
	const effectiveCwd =
		opts.cwd ?? (typeof process !== "undefined" ? process.cwd() : "/");
	const maxBuffer = opts.maxBuffer ?? 1024 * 1024;
	const jsonResult = _childProcessSpawnSync.applySyncPromise(void 0, [
		command,
		JSON.stringify([]),
		JSON.stringify({
			cwd: effectiveCwd,
			env: normalizedChildProcessEnvironment(opts.env),
			argv0: opts.argv0 == null ? void 0 : String(opts.argv0),
			uid: opts.uid ?? void 0,
			gid: opts.gid ?? void 0,
			input: opts.input == null ? null : encodeBridgeBytes(opts.input),
			maxBuffer,
			shell: true,
			stdio: childProcessBridgeStdio(opts.stdio),
			timeout:
				Number.isInteger(opts.timeout) && opts.timeout > 0
					? opts.timeout
					: null,
			killSignal:
				normalizeChildProcessSignal(opts.killSignal).signalCode ?? "SIGTERM",
		}),
	]);
	const result =
		typeof jsonResult === "string" ? JSON.parse(jsonResult) : jsonResult;
	result.stdout = normalizeSyncOutput(result.stdout, opts.encoding);
	result.stderr = normalizeSyncOutput(result.stderr, opts.encoding);
	const execSyncStdio = Array.isArray(opts.stdio)
		? opts.stdio
		: opts.stdio === "inherit"
			? ["inherit", "inherit", "inherit"]
			: [];
	// Node fd inheritance for the sync path: the captured stdout/stderr is written
	// to the inherited descriptor and removed from the returned value, matching
	// native node where the redirected stream does not also come back as output.
	if (redirectSyncOutputToInheritedFd(execSyncStdio[1], result.stdout)) {
		result.stdout = typeof result.stdout === "string" ? "" : Buffer.from("");
	}
	redirectSyncOutputToInheritedFd(execSyncStdio[2], result.stderr);
	if (result.timedOut) {
		const err = new Error(`spawnSync ${command} ETIMEDOUT`);
		err.code = "ETIMEDOUT";
		err.status =
			result.signal == null && typeof result.code === "number"
				? result.code
				: null;
		err.signal = result.signal ?? null;
		err.stdout = result.stdout;
		err.stderr = result.stderr;
		err.output = [null, result.stdout, result.stderr];
		throw err;
	}
	if (result.maxBufferExceeded) {
		const err = new Error("stdout maxBuffer length exceeded");
		err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
		err.stdout = result.stdout;
		err.stderr = result.stderr;
		throw err;
	}
	if (result.code !== 0 || result.signal != null) {
		const err = new Error("Command failed: " + command);
		err.status = result.signal == null ? result.code : null;
		err.signal = result.signal ?? null;
		err.stdout = result.stdout;
		err.stderr = result.stderr;
		err.output = [null, result.stdout, result.stderr];
		throw err;
	}
	return result.stdout;
}
function normalizeChildProcessStdio(stdio) {
	return Array.isArray(stdio)
		? stdio
		: typeof stdio === "string"
			? [stdio, stdio, stdio]
			: ["pipe", "pipe", "pipe"];
}
function childProcessBridgeStdio(stdio) {
	return normalizeChildProcessStdio(stdio).map((mode) =>
		typeof mode === "string" ? mode : "pipe",
	);
}
function normalizeSyncOutput(value, encoding) {
	const bytes =
		typeof Buffer !== "undefined"
			? value?.__agentOSType === "bytes" && typeof value.base64 === "string"
				? Buffer.from(value.base64, "base64")
				: Buffer.from(value)
			: value;
	if (encoding == null || encoding === "buffer") {
		return bytes;
	}
	return typeof bytes === "string" ? bytes : bytes.toString(encoding);
}
function spawn(command, args, options) {
	let argsArray = [];
	let opts = {};
	if (!Array.isArray(args)) {
		opts = args || {};
	} else {
		argsArray = args;
		opts = options || {};
	}
	validateChildProcessCredentials(opts);
	const child = new ChildProcess();
	child[kAsyncContextFrame] = getAsyncContextFrame();
	if (opts.__agentOSForkIpc === true) {
		child._ipcEnabled = true;
		child.connected = true;
	}
	child.spawnfile = command;
	child.spawnargs = [command, ...argsArray];
	child.detached = opts.detached === true;
	const stdio = normalizeChildProcessStdio(opts.stdio);
	const ipcCount = stdio.filter((mode) => mode === "ipc").length;
	if (ipcCount > 1)
		throw Object.assign(new Error("multiple IPC channels are not allowed"), {
			code: "ERR_IPC_ONE_PIPE",
		});
	if (ipcCount === 1) {
		child._ipcEnabled = true;
		child.connected = true;
	}
	// Node fd inheritance: when stdio[1]/stdio[2] is a numeric fd the child's
	// stdout/stderr is wired to that (host/VFS) descriptor, so the bytes are
	// written there instead of being delivered on child.stdout/child.stderr
	// (which native node leaves null in that mode).
	child._stdoutFd = typeof stdio[1] === "number" ? stdio[1] : null;
	child._stderrFd = typeof stdio[2] === "number" ? stdio[2] : null;
	child._inheritedFds = [];
	for (const fd of [child._stdoutFd, child._stderrFd]) {
		if (typeof fd === "number") {
			retainChildInheritedFd(fd);
			child._inheritedFds.push(fd);
		}
	}
	if (typeof _childProcessSpawnStart !== "undefined") {
		let spawnResult: ReturnType<typeof normalizeChildProcessBridgePayload>;
		try {
			const effectiveCwd =
				opts.cwd ?? (typeof process !== "undefined" ? process.cwd() : "/");
			spawnResult = normalizeChildProcessBridgePayload(
				_childProcessSpawnStart.applySync(void 0, [
					command,
					JSON.stringify(argsArray),
					JSON.stringify({
						cwd: effectiveCwd,
						env: normalizedChildProcessEnvironment(opts.env),
						argv0: opts.argv0 == null ? void 0 : String(opts.argv0),
						uid: opts.uid ?? void 0,
						gid: opts.gid ?? void 0,
						shell: opts.shell === true || typeof opts.shell === "string",
						detached: opts.detached === true,
						pty:
							opts.agentosPty && typeof opts.agentosPty === "object"
								? {
										cols:
											Number.isInteger(opts.agentosPty.cols) &&
											opts.agentosPty.cols > 0
												? opts.agentosPty.cols
												: 80,
										rows:
											Number.isInteger(opts.agentosPty.rows) &&
											opts.agentosPty.rows > 0
												? opts.agentosPty.rows
												: 24,
									}
								: opts.agentosPty === true
									? { cols: 80, rows: 24 }
									: null,
						// A non-empty stdio vector marks this as Node child_process
						// ownership. The sidecar must return output to this bridge even
						// though the Linux kernel process inherits fd 1/2 internally.
						stdio: childProcessBridgeStdio(stdio),
						ipcSerialization:
							opts.serialization === "advanced" ? "advanced" : "json",
					}),
				]),
			);
		} catch (error) {
			const spawnError =
				error instanceof Error ? error : new Error(String(error));
			if (
				spawnError.code == null &&
				/command not found:/i.test(String(spawnError.message || ""))
			) {
				spawnError.code = "ENOENT";
			} else if (
				spawnError.code == null &&
				/ERR_NATIVE_BINARY_NOT_SUPPORTED\b/i.test(
					String(spawnError.message || ""),
				)
			) {
				spawnError.code = "ERR_NATIVE_BINARY_NOT_SUPPORTED";
			}
			queueMicrotask(() => {
				child.emit("error", spawnError);
			});
			return child;
		}
		const sessionId =
			typeof spawnResult === "object" && spawnResult !== null
				? spawnResult.childId
				: spawnResult;
		childProcessInstances.set(sessionId, child);
		child._sessionId = sessionId;
		if (child._ipcEnabled) {
			const info = ipcInfo(sessionId);
			if (!info)
				throw new Error("kernel did not publish the requested IPC endpoint");
			child._ipcSerialization = info.serialization;
			child._ipcReady = true;
			child._ipcChannel = openIpcChannel(sessionId, info, {
				drainMs: CHILD_PROCESS_EXIT_DRAIN_MAX_MS,
				message: bindAsyncContextFrame(
					child[kAsyncContextFrame],
					(payload, bytes) => {
						try {
							child._emitOrQueueIpcMessage(
								decodeChildProcessIpcFramePayload(payload),
								bytes,
							);
						} catch (error) {
							const outcome = routeAsyncCallbackError(error);
							if (!outcome.handled) throw outcome.rethrow;
						}
					},
				),
				error: bindAsyncContextFrame(child[kAsyncContextFrame], (error) => {
					if (!child.emit("error", error)) throw error;
				}),
				close: bindAsyncContextFrame(child[kAsyncContextFrame], () => {
					child.channel?._close();
					child.channel = null;
					if (!child._ipcDisconnectEmitted) {
						child.connected = false;
						child._ipcDisconnectEmitted = true;
						child.emit("disconnect");
					}
				}),
			});
		}
		if (child._ipcChannel && !child._ipcChannel.closed)
			child.channel = new ChildProcessIpcControl(sessionId);
		for (const [index, name] of [
			[1, "stdout"],
			[2, "stderr"],
		] as const) {
			const mode = stdio[index];
			if (mode == null || mode === "pipe" || mode === "overlapped")
				retainChildStdioHandle(child, child[name], name);
		}
		if (typeof _registerHandle === "function") {
			child._handleId = `child:${sessionId}`;
			child._handleDescription = `child_process: ${command} ${argsArray.join(" ")}`;
			_registerHandle(child._handleId, child._handleDescription, () =>
				child.kill(),
			);
			child._handleRefed = true;
		}
		queueMicrotask(() => {
			const events = earlyChildProcessEvents.get(sessionId);
			if (!events) return;
			earlyChildProcessEvents.delete(sessionId);
			for (const event of events) {
				routeChildProcessEvent(sessionId, event.type, event.data);
			}
		});
		child.stdin.write = (data, encodingOrCallback, callback) => {
			const done =
				typeof encodingOrCallback === "function"
					? encodingOrCallback
					: callback;
			if (!child.stdin.writable || child.stdin.destroyed) {
				const error = new Error(
					"Cannot call write after a stream was destroyed",
				);
				error.code = "ERR_STREAM_DESTROYED";
				queueMicrotask(() => {
					if (done) done(error);
					else child.stdin.emit("error", error);
				});
				return false;
			}
			if (typeof _childProcessStdinWrite === "undefined") return false;
			const bytes =
				typeof data === "string" ? new TextEncoder().encode(data) : data;
			try {
				_childProcessStdinWrite.applySync(void 0, [sessionId, bytes]);
			} catch (error) {
				if (done) {
					queueMicrotask(() => done(error));
					return false;
				}
				child.stdin.emit("error", error);
				return false;
			}
			if (done) {
				queueMicrotask(() => done(null));
			}
			return true;
		};
		child.stdin.end = (dataOrCallback, encodingOrCallback, callback) => {
			const done =
				typeof dataOrCallback === "function"
					? dataOrCallback
					: typeof encodingOrCallback === "function"
						? encodingOrCallback
						: callback;
			if (dataOrCallback != null && typeof dataOrCallback !== "function") {
				child.stdin.write(
					dataOrCallback,
					typeof encodingOrCallback === "string" ? encodingOrCallback : void 0,
				);
			}
			if (typeof _childProcessStdinClose !== "undefined") {
				try {
					_childProcessStdinClose.applySync(void 0, [sessionId]);
				} catch (error) {
					if (done) {
						queueMicrotask(() => done(error));
						return;
					}
					child.stdin.emit("error", error);
					return;
				}
			}
			child.stdin.writable = false;
			if (done) {
				queueMicrotask(() => done());
			}
		};
		child.stdin.destroy = () => {
			child.stdin.end();
			child.stdin.destroyed = true;
			child.stdin.emit("close");
			return child.stdin;
		};
		child.kill = (signal) => {
			if (typeof _childProcessKill === "undefined") return false;
			const normalizedSignal = normalizeChildProcessSignal(signal);
			_childProcessKill.applySync(void 0, [
				sessionId,
				normalizedSignal.bridgeSignal,
			]);
			child.killed = true;
			child._pendingSignalCode = normalizedSignal.signalCode;
			return true;
		};
		child.resizePty = (cols, rows) => {
			if (typeof _childProcessPtyResize === "undefined") {
				throw new Error("child_process PTY resize bridge is unavailable");
			}
			_childProcessPtyResize.applySync(void 0, [sessionId, cols, rows]);
			return child;
		};
		if (stdio[0] != null && stdio[0] !== "pipe") {
			child.stdin = null;
			child.stdio[0] = null;
		}
		child.pid =
			typeof spawnResult === "object" && spawnResult !== null
				? Number(spawnResult.pid) || -1
				: Number(sessionId) || -1;
		if (stdio[1] === "inherit" || stdio[1] === 1) {
			child.stdout.on("data", (chunk) => process.stdout.write(chunk));
		}
		if (stdio[2] === "inherit" || stdio[2] === 2) {
			child.stderr.on("data", (chunk) => process.stderr.write(chunk));
		}
		setImmediate(() =>
			runInAsyncContextFrame(
				child[kAsyncContextFrame],
				publishSuccessfulChildSpawn,
				void 0,
				[child],
			),
		);
		return child;
	}
	const err = new Error(
		"child_process.spawn requires CommandExecutor to be configured",
	);
	setTimeout(() => {
		child.emit("error", err);
		child._complete("", err.message, 1);
	}, 0);
	return child;
}
function spawnSync(command, args, options) {
	let argsArray = [];
	let opts = {};
	if (!Array.isArray(args)) {
		opts = args || {};
	} else {
		argsArray = args;
		opts = options || {};
	}
	validateChildProcessCredentials(opts);
	if (typeof _childProcessSpawnSync === "undefined") {
		return {
			pid: _nextChildPid++,
			output: [
				null,
				"",
				"child_process.spawnSync requires CommandExecutor to be configured",
			],
			stdout: "",
			stderr:
				"child_process.spawnSync requires CommandExecutor to be configured",
			status: 1,
			signal: null,
			error: new Error(
				"child_process.spawnSync requires CommandExecutor to be configured",
			),
		};
	}
	try {
		const effectiveCwd =
			opts.cwd ?? (typeof process !== "undefined" ? process.cwd() : "/");
		const maxBuffer = opts.maxBuffer;
		const useBufferOutput = opts.encoding == null || opts.encoding === "buffer";
		const timeout =
			Number.isInteger(opts.timeout) && opts.timeout > 0 ? opts.timeout : null;
		const killSignal =
			normalizeChildProcessSignal(opts.killSignal).signalCode ?? "SIGTERM";
		const jsonResult = _childProcessSpawnSync.applySyncPromise(void 0, [
			command,
			JSON.stringify(argsArray),
			JSON.stringify({
				cwd: effectiveCwd,
				env: normalizedChildProcessEnvironment(opts.env),
				argv0: opts.argv0 == null ? void 0 : String(opts.argv0),
				uid: opts.uid ?? void 0,
				gid: opts.gid ?? void 0,
				input: opts.input == null ? null : encodeBridgeBytes(opts.input),
				maxBuffer,
				shell: opts.shell === true || typeof opts.shell === "string",
				stdio: childProcessBridgeStdio(opts.stdio),
				timeout,
				killSignal,
			}),
		]);
		const result =
			typeof jsonResult === "string" ? JSON.parse(jsonResult) : jsonResult;
		const spawnSyncStdio = Array.isArray(opts.stdio)
			? opts.stdio
			: opts.stdio === "inherit"
				? ["inherit", "inherit", "inherit"]
				: [];
		let stdoutValue = normalizeSyncOutput(result.stdout, opts.encoding);
		let stderrValue = normalizeSyncOutput(result.stderr, opts.encoding);
		// Node fd inheritance: redirect captured output to the inherited descriptor
		// and null it out of the returned result, like native node.
		if (redirectSyncOutputToInheritedFd(spawnSyncStdio[1], stdoutValue)) {
			stdoutValue =
				useBufferOutput && typeof Buffer !== "undefined" ? Buffer.from("") : "";
		}
		if (redirectSyncOutputToInheritedFd(spawnSyncStdio[2], stderrValue)) {
			stderrValue =
				useBufferOutput && typeof Buffer !== "undefined" ? Buffer.from("") : "";
		}
		if (result.timedOut) {
			const err = new Error(`spawnSync ${command} ETIMEDOUT`);
			err.code = "ETIMEDOUT";
			return {
				pid: _nextChildPid++,
				output: [null, stdoutValue, stderrValue],
				stdout: stdoutValue,
				stderr: stderrValue,
				status:
					typeof result.code === "number" && result.signal == null
						? result.code
						: null,
				signal: result.signal ?? null,
				error: err,
			};
		}
		if (result.maxBufferExceeded) {
			const err = new Error("stdout maxBuffer length exceeded");
			err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
			return {
				pid: _nextChildPid++,
				output: [null, stdoutValue, stderrValue],
				stdout: stdoutValue,
				stderr: stderrValue,
				status:
					typeof result.code === "number" && result.signal == null
						? result.code
						: null,
				signal: result.signal ?? null,
				error: err,
			};
		}
		return {
			pid: _nextChildPid++,
			output: [null, stdoutValue, stderrValue],
			stdout: stdoutValue,
			stderr: stderrValue,
			status:
				typeof result.code === "number" && result.signal == null
					? result.code
					: null,
			signal: result.signal ?? null,
			error: void 0,
		};
	} catch (err) {
		if (
			err &&
			typeof err === "object" &&
			err.code == null &&
			/ERR_NATIVE_BINARY_NOT_SUPPORTED\b/i.test(String(err.message || err))
		) {
			err.code = "ERR_NATIVE_BINARY_NOT_SUPPORTED";
		}
		const errMsg = err instanceof Error ? err.message : String(err);
		const useBufferOutput = opts.encoding == null || opts.encoding === "buffer";
		const stdoutValue =
			useBufferOutput && typeof Buffer !== "undefined" ? Buffer.from("") : "";
		const stderrValue =
			useBufferOutput && typeof Buffer !== "undefined"
				? Buffer.from(errMsg)
				: errMsg;
		return {
			pid: _nextChildPid++,
			output: [null, stdoutValue, stderrValue],
			stdout: stdoutValue,
			stderr: stderrValue,
			status: 1,
			signal: null,
			error: err instanceof Error ? err : new Error(String(err)),
		};
	}
}
function execFile(file, args, options, callback) {
	let argsArray = [];
	let opts = {};
	let cb: ((...args: unknown[]) => void) | undefined;
	if (typeof args === "function") {
		cb = args;
	} else if (typeof options === "function") {
		argsArray = args.slice();
		cb = options;
	} else {
		argsArray = Array.isArray(args) ? args : [];
		opts = options || {};
		cb = callback;
	}
	const maxBuffer = opts.maxBuffer ?? 1024 * 1024;
	const child = spawn(file, argsArray, opts);
	const stdoutOutput = createExecOutput();
	const stderrOutput = createExecOutput();
	let maxBufferExceeded = false;
	child.stdout.on("data", (data) => {
		if (maxBufferExceeded) return;
		if (stdoutOutput.append(data) > maxBuffer) {
			maxBufferExceeded = true;
			child.kill("SIGTERM");
		}
	});
	child.stderr.on("data", (data) => {
		if (maxBufferExceeded) return;
		if (stderrOutput.append(data) > maxBuffer) {
			maxBufferExceeded = true;
			child.kill("SIGTERM");
		}
	});
	child.on("close", (...args2) => {
		const code = args2[0];
		if (cb) {
			const stdout = stdoutOutput.finish();
			const stderr = stderrOutput.finish();
			if (maxBufferExceeded) {
				const err = new Error("stdout maxBuffer length exceeded");
				err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
				err.killed = true;
				err.stdout = stdout;
				err.stderr = stderr;
				cb(err, stdout, stderr);
			} else if (code !== 0) {
				const err = new Error("Command failed: " + file);
				err.code = code;
				err.stdout = stdout;
				err.stderr = stderr;
				cb(err, stdout, stderr);
			} else {
				cb(null, stdout, stderr);
			}
		}
	});
	child.on("error", (err) => {
		if (cb) {
			cb(err, stdoutOutput.finish(), stderrOutput.finish());
		}
	});
	return child;
}
Object.defineProperty(execFile, Symbol.for("nodejs.util.promisify.custom"), {
	configurable: true,
	value(file, args, options) {
		return new Promise((resolve, reject) => {
			execFile(file, args, options, (error, stdout, stderr) => {
				if (error) {
					reject(error);
					return;
				}
				resolve({ stdout, stderr });
			});
		});
	},
});
function execFileSync(file, args, options) {
	let argsArray = [];
	let opts = {};
	if (!Array.isArray(args)) {
		opts = args || {};
	} else {
		argsArray = args;
		opts = options || {};
	}
	const maxBuffer = opts.maxBuffer ?? 1024 * 1024;
	const result = spawnSync(file, argsArray, { ...opts, maxBuffer });
	if (
		result.error &&
		String(result.error.code) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
	) {
		throw result.error;
	}
	if (result.status !== 0) {
		const err = new Error("Command failed: " + file);
		err.status = result.status ?? void 0;
		err.stdout = String(result.stdout);
		err.stderr = String(result.stderr);
		throw err;
	}
	if (opts.encoding === "buffer" || !opts.encoding) {
		return result.stdout;
	}
	return typeof result.stdout === "string"
		? result.stdout
		: result.stdout.toString(opts.encoding);
}
function fork(modulePath, args, options) {
	if (typeof modulePath !== "string" || modulePath.length === 0) {
		throw new TypeError('The "modulePath" argument must be of type string');
	}
	let argsArray = [];
	let opts = {};
	if (Array.isArray(args)) {
		argsArray = args.slice();
		opts = options || {};
	} else {
		opts = args || {};
	}
	const effectiveCwd =
		opts.cwd ?? (typeof process !== "undefined" ? process.cwd() : "/");
	const execArgv = Array.isArray(opts.execArgv)
		? opts.execArgv
		: typeof process !== "undefined" && Array.isArray(process.execArgv)
			? process.execArgv
			: [];
	const preloadModules = [];
	for (let index = 0; index < execArgv.length; index += 1) {
		const argument = String(execArgv[index]);
		if (argument === "--require" || argument === "-r") {
			if (index + 1 < execArgv.length)
				preloadModules.push(String(execArgv[++index]));
		} else if (argument.startsWith("--require=")) {
			preloadModules.push(argument.slice("--require=".length));
		}
	}
	const stdio =
		opts.stdio == null
			? opts.silent
				? ["pipe", "pipe", "pipe", "ipc"]
				: ["inherit", "inherit", "inherit", "ipc"]
			: typeof opts.stdio === "string"
				? [opts.stdio, opts.stdio, opts.stdio, "ipc"]
				: opts.stdio;
	if (stdio.filter((mode) => mode === "ipc").length !== 1)
		throw Object.assign(
			new Error("fork requires exactly one IPC stdio entry"),
			{ code: "ERR_CHILD_PROCESS_IPC_REQUIRED" },
		);
	const env = {
		...normalizedChildProcessEnvironment(opts.env),
		AGENTOS_NODE_EXEC_ARGV: JSON.stringify(execArgv.map(String)),
		AGENTOS_NODE_PRELOAD_MODULES: JSON.stringify(preloadModules),
	};
	const child = spawn(
		opts.execPath ||
			(typeof process !== "undefined" ? process.execPath : "node"),
		[modulePath, ...argsArray],
		{
			...opts,
			__agentOSForkIpc: true,
			stdio,
			cwd: effectiveCwd,
			env,
			shell: false,
		},
	);
	child._ipcEnabled = true;
	child._ipcSerialization =
		opts.serialization === "advanced" ? "advanced" : "json";
	child.connected = true;
	return child;
}
var childProcess = {
	ChildProcess,
	exec,
	execSync,
	spawn,
	spawnSync,
	execFile,
	execFileSync,
	fork,
};
exposeCustomGlobal("_childProcessModule", childProcess);
var child_process_default = childProcess;

export {
	_childInheritedFds,
	_nextChildPid,
	CHILD_PROCESS_EXIT_DRAIN_MAX_MS,
	CHILD_PROCESS_IPC_FRAME_PREFIX,
	ChildProcess,
	checkStreamMaxListeners,
	child_process_default,
	child_process_exports,
	childProcess,
	childProcessDispatch,
	childProcessInstances,
	createOutputAsyncIterator,
	decodeChildProcessIpcFramePayload,
	decodeOutputChunk,
	deferCloseIfChildInheritedFd,
	encodeChildProcessIpcFrame,
	exec,
	execFile,
	execFileSync,
	execSync,
	fork,
	hasOutputListeners,
	normalizeChildProcessBridgePayload,
	normalizeChildProcessSessionId,
	redirectSyncOutputToInheritedFd,
	releaseChildInheritedFd,
	retainChildInheritedFd,
	routeChildProcessEvent,
	scheduleOutputFlush,
	spawn,
	spawnSync,
	splitChildProcessIpcFrames,
	writeChildOutputToInheritedFd,
};
