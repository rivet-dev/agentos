import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { transform } from "./source-transform.mjs";

const nativeRequire = createRequire(import.meta.url);
const agentUrl = new URL("../src/agent-os.ts", import.meta.url);
const { code } = transform(
	`${await readFile(agentUrl, "utf8")}\nexport { executeHostFunction, waitForTrackedExitPromises };`,
	{
		loader: "ts",
		format: "cjs",
		define: { "import.meta.url": JSON.stringify(agentUrl.href) },
	},
);

function createFakeTimers() {
	let nextId = 1;
	const active = new Map();
	const scheduled = [];
	const cleared = [];

	function fakeSetTimeout(fn, delay) {
		const id = nextId++;
		const entry = { id, fn, delay };
		active.set(id, entry);
		scheduled.push(entry);
		return id;
	}

	function fakeClearTimeout(id) {
		cleared.push(id);
		active.delete(id);
	}

	function fireTimer(id) {
		const entry = active.get(id);
		assert.ok(entry, `expected active timer ${id}`);
		active.delete(id);
		entry.fn();
	}

	return {
		active,
		scheduled,
		cleared,
		setTimeout: fakeSetTimeout,
		clearTimeout: fakeClearTimeout,
		fireTimer,
	};
}

function loadAgent(timers) {
	const context = {
		module: { exports: {} },
		console,
		process,
		URL,
		Error,
		AggregateError,
		Promise,
		AbortController,
		Buffer,
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
		require(name) {
			if (name.startsWith("node:")) return nativeRequire(name);
			return {};
		},
	};
	vm.runInNewContext(code, context);
	return context.module.exports;
}

function passthroughSchema() {
	return {
		safeParse(value) {
			return { success: true, data: value };
		},
	};
}

test("executeHostFunction clears timeout timer when fast synchronous host function resolves", async () => {
	const timers = createFakeTimers();
	const { executeHostFunction } = loadAgent(timers);

	const result = await executeHostFunction(
		{
			inputSchema: passthroughSchema(),
			timeout: 15_000,
			execute: (input) => ({ echoed: input }),
		},
		"tools:ping-sync",
		{ ok: true },
	);

	assert.deepEqual(result, { echoed: { ok: true } });
	assert.equal(timers.scheduled.length, 1);
	assert.equal(timers.scheduled[0].delay, 15_000);
	assert.equal(timers.active.size, 0);
	assert.deepEqual(timers.cleared, [timers.scheduled[0].id]);
});

test("executeHostFunction clears timeout timer when fast async host function resolves", async () => {
	const timers = createFakeTimers();
	const { executeHostFunction } = loadAgent(timers);

	const result = await executeHostFunction(
		{
			inputSchema: passthroughSchema(),
			timeout: 15_000,
			execute: async (input) => ({ echoed: input }),
		},
		"tools:ping",
		{ ok: true },
	);

	assert.deepEqual(result, { echoed: { ok: true } });
	assert.equal(timers.scheduled.length, 1);
	assert.equal(timers.scheduled[0].delay, 15_000);
	assert.equal(timers.active.size, 0);
	assert.deepEqual(timers.cleared, [timers.scheduled[0].id]);
});

test("executeHostFunction clears timeout timer when host function rejects before timeout", async () => {
	const timers = createFakeTimers();
	const { executeHostFunction } = loadAgent(timers);
	const failure = new Error("handler failed");

	await assert.rejects(
		executeHostFunction(
			{
				inputSchema: passthroughSchema(),
				timeout: 15_000,
				execute: async () => {
					throw failure;
				},
			},
			"tools:fail",
			{},
		),
		(error) => error === failure,
	);

	assert.equal(timers.scheduled.length, 1);
	assert.equal(timers.active.size, 0);
	assert.deepEqual(timers.cleared, [timers.scheduled[0].id]);
});

test("executeHostFunction does not leave a timer active when execute throws synchronously", async () => {
	const timers = createFakeTimers();
	const { executeHostFunction } = loadAgent(timers);
	const failure = new Error("sync failure");

	await assert.rejects(
		executeHostFunction(
			{
				inputSchema: passthroughSchema(),
				timeout: 15_000,
				execute: () => {
					throw failure;
				},
			},
			"tools:sync-fail",
			{},
		),
		(error) => error === failure,
	);

	assert.equal(timers.active.size, 0);
});

test("executeHostFunction does not schedule a timer when timeout is undefined", async () => {
	const timers = createFakeTimers();
	const { executeHostFunction } = loadAgent(timers);

	const result = await executeHostFunction(
		{
			inputSchema: passthroughSchema(),
			execute: async () => "no-timeout",
		},
		"tools:untimed",
		{},
	);

	assert.equal(result, "no-timeout");
	assert.equal(timers.scheduled.length, 0);
	assert.equal(timers.active.size, 0);
});

test("executeHostFunction rejects with exact timeout error when slow call exceeds timeout", async () => {
	const timers = createFakeTimers();
	const { executeHostFunction } = loadAgent(timers);

	let settleSlow;
	const pending = executeHostFunction(
		{
			inputSchema: passthroughSchema(),
			timeout: 15_000,
			execute: () =>
				new Promise((resolve) => {
					settleSlow = resolve;
				}),
		},
		"tools:slow",
		{},
	);

	assert.equal(timers.scheduled.length, 1);
	assert.equal(timers.scheduled[0].delay, 15_000);
	timers.fireTimer(timers.scheduled[0].id);

	await assert.rejects(pending, {
		message: 'Host function "tools:slow" timed out after 15000ms',
	});
	assert.equal(timers.active.size, 0);
	assert.deepEqual(timers.cleared, [timers.scheduled[0].id]);
	settleSlow?.("late");
});

test("waitForTrackedExitPromises clears timeout timer when promises settle early", async () => {
	const timers = createFakeTimers();
	const { waitForTrackedExitPromises } = loadAgent(timers);

	await waitForTrackedExitPromises([Promise.resolve("exited")], 5_000);

	assert.equal(timers.scheduled.length, 1);
	assert.equal(timers.scheduled[0].delay, 5_000);
	assert.equal(timers.active.size, 0);
	assert.deepEqual(timers.cleared, [timers.scheduled[0].id]);
});

test("waitForTrackedExitPromises resolves when timeout elapses before promises settle", async () => {
	const timers = createFakeTimers();
	const { waitForTrackedExitPromises } = loadAgent(timers);

	let settleExit;
	const pending = waitForTrackedExitPromises(
		[
			new Promise((resolve) => {
				settleExit = resolve;
			}),
		],
		5_000,
	);

	assert.equal(timers.scheduled.length, 1);
	assert.equal(timers.scheduled[0].delay, 5_000);
	timers.fireTimer(timers.scheduled[0].id);

	await pending;
	assert.equal(timers.active.size, 0);
	assert.deepEqual(timers.cleared, [timers.scheduled[0].id]);
	settleExit?.();
});

test("waitForTrackedExitPromises does not schedule a timer for an empty list", async () => {
	const timers = createFakeTimers();
	const { waitForTrackedExitPromises } = loadAgent(timers);

	await waitForTrackedExitPromises([], 5_000);

	assert.equal(timers.scheduled.length, 0);
	assert.equal(timers.active.size, 0);
});
