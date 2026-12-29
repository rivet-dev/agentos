import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { StringDecoder } from "node:string_decoder";
import test from "node:test";
import vm from "node:vm";
import { transform } from "esbuild";
import { withOwnedEsbuild } from "./with-owned-esbuild.mjs";

const require = createRequire(import.meta.url);
const { code } = await withOwnedEsbuild(require.resolve("esbuild"), async () => transform(
	await readFile(new URL("../bridge-src/builtins/child-process.ts", import.meta.url), "utf8"),
	{ loader: "ts", format: "cjs" },
));

// Load the actual bridge implementation, replacing only the native spawn/kill
// entries and unrelated imports. Feed output at deterministic byte boundaries.
function fixture() {
	const kills = [];
	const context = {
		module: { exports: {} },
		Buffer, Error, Uint8Array, queueMicrotask, process,
		_childProcessSpawnStart: { applySync() { return { childId: 1, pid: 1 }; } },
		_childProcessKill: { applySync(_receiver, args) { kills.push(args); } },
		require(name) {
			if (name.endsWith("global-exposure.js")) return { exposeCustomGlobal() {} };
			if (name.endsWith("esbuild-runtime.js")) return { __export() {} };
			if (name.endsWith("async-context.js")) return {
				kAsyncContextFrame: Symbol("frame"),
				getAsyncContextFrame() {},
				runInAsyncContextFrame(_frame, callback, receiver, args) {
					return Reflect.apply(callback, receiver, args);
				},
			};
			if (name.endsWith("os.js")) return {
				normalizeChildProcessSignal() { return { bridgeSignal: 15, signalCode: "SIGTERM" }; },
			};
			if (name.endsWith("timers.js")) return { setImmediate() {} };
			if (name.endsWith("prelude.js")) return { stringDecoderStdlibModuleNs: { StringDecoder } };
			if (["./console.js", "./fs.js", "./process.js", "./process-ipc.js"].includes(name)) return {};
			throw Error(`unexpected bridge dependency: ${name}`);
		},
	};
	vm.runInNewContext(code, context);
	return { cp: context.module.exports, kills };
}

function capture(cp, method, options = {}) {
	const calls = [];
	const callback = (...args) => calls.push(args);
	const child = method === "exec"
		? cp.exec("node", options, callback)
		: cp.execFile("node", [], options, callback);
	return { child, calls };
}

for (const method of ["exec", "execFile"]) {
	test(`${method} decodes split UTF-8 independently on stdout and stderr`, () => {
		const { cp } = fixture();
		const { child, calls } = capture(cp, method);
		const rawStdout = [];
		const rawStderr = [];
		child.stdout.on("data", (chunk) => rawStdout.push(chunk));
		child.stderr.on("data", (chunk) => rawStderr.push(chunk));
		const stdout = Buffer.from("\ufeffaü€😀Z");
		// Different text and chunk boundaries; include an incomplete final codepoint.
		const stderr = Buffer.concat([Buffer.from("é中🚀"), Buffer.from([0xe2, 0x82])]);
		for (let i = 0; i < Math.max(stdout.length, stderr.length); i++) {
			if (i < stdout.length) child.stdout.emit("data", stdout.subarray(i, i + 1));
			if (i < stderr.length) child.stderr.emit("data", stderr.subarray(i, i + 1));
		}
		child.emit("close", 0);
		assert.deepEqual(calls, [[null, stdout.toString("utf8"), stderr.toString("utf8")]]);
		assert.deepEqual(Buffer.concat(rawStdout), stdout);
		assert.deepEqual(Buffer.concat(rawStderr), stderr);
	});

	test(`${method} finalizes UTF-8 on a nonzero exit`, () => {
		const { cp } = fixture();
		const { child, calls } = capture(cp, method);
		const bytes = Buffer.from("é🚀");
		child.stdout.emit("data", bytes.subarray(0, 1));
		child.stdout.emit("data", bytes.subarray(1));
		child.stderr.emit("data", Buffer.from([0xf0, 0x9f]));
		child.emit("close", 7);
		assert.equal(calls.length, 1);
		const [error, stdout, stderr] = calls[0];
		assert.equal(error.code, 7);
		assert.equal(stdout, "é🚀");
		assert.equal(stderr, "\ufffd");
		assert.equal(error.stdout, stdout);
		assert.equal(error.stderr, stderr);
	});

	test(`${method} finalizes a pending UTF-8 sequence on a child error`, () => {
		const { cp } = fixture();
		const { child, calls } = capture(cp, method);
		child.stdout.emit("data", Buffer.from([0xf0]));
		child.stdout.emit("data", Buffer.from([0x9f]));
		child.stderr.emit("data", Buffer.from([0xe2]));
		child.emit("error", new Error("child error"));
		assert.equal(calls.length, 1);
		assert.equal(calls[0][1], "\ufffd");
		assert.equal(calls[0][2], "\ufffd");
	});

	test(`${method} counts maxBuffer in bytes even for split characters`, () => {
		for (const channel of ["stdout", "stderr"]) {
			const { cp, kills } = fixture();
			const { child, calls } = capture(cp, method, { maxBuffer: 3 });
			const bytes = Buffer.from("üü");
			const other = channel === "stdout" ? "stderr" : "stdout";
			child[other].emit("data", Buffer.from("abc"));
			child[channel].emit("data", bytes.subarray(0, 3));
			assert.equal(kills.length, 0, "maxBuffer is per stream");
			child[channel].emit("data", bytes.subarray(3));
			assert.equal(kills.length, 1);
			child[channel].emit("data", Buffer.from("ignored after overflow"));
			child.emit("close", 0);
			assert.equal(calls.length, 1);
			assert.equal(calls[0][0].code, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
			assert.equal(calls[0][1], channel === "stdout" ? "üü" : "abc");
			assert.equal(calls[0][2], channel === "stderr" ? "üü" : "abc");
		}
	});
}
