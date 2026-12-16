import type { ChildProcess } from "node:child_process";
import { tracingChannel } from "node:diagnostics_channel";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { AgentOs } from "../src/agent-os.js";

interface SpawnEventContext {
	process?: ChildProcess;
}

function isPidAlive(pid: number | undefined): boolean {
	if (pid === undefined) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForExit(child: ChildProcess, timeoutMs = 2_000) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			child.off("exit", done);
			resolve();
		}, timeoutMs);
		const done = () => {
			clearTimeout(timer);
			resolve();
		};
		child.once("exit", done);
	});
}

describe("AgentOsSidecar.dispose() during VM creation and handshake", () => {
	const originalSidecarBin = process.env.AGENTOS_SIDECAR_BIN;
	const originalStandinMode = process.env.AGENTOS_TEST_STANDIN_MODE;
	let tempDir = "";
	let standinBin = "";
	let trackedChildren: ChildProcess[] = [];
	const spawnChannel = tracingChannel("child_process.spawn");
	const spawnSubscribers = {
		end(context: unknown) {
			const child = (context as SpawnEventContext).process;
			if (child && child.spawnfile === standinBin) {
				trackedChildren.push(child);
			}
		},
	};

	beforeAll(() => {
		tempDir = mkdtempSync(join(tmpdir(), "agentos-sidecar-dispose-test-"));
		const scriptPath = join(tempDir, "standin-sidecar.mjs");
		standinBin = join(tempDir, "standin-sidecar.sh");
		// Stand-in sidecar driven by AGENTOS_TEST_STANDIN_MODE. Using `exec node`
		// keeps a single OS PID with no background subshell children.
		writeFileSync(
			scriptPath,
			`import { Socket } from "node:net";
const mode = process.env.AGENTOS_TEST_STANDIN_MODE ?? "silent";
if (mode === "bad-frame") {
  const control = new Socket({ fd: 3, readable: true, writable: true });
  control.on("error", () => {});
  // Length-prefixed (u32 BE = 4) invalid BARE frame payload, then stay alive.
  control.write(Buffer.from([0x00, 0x00, 0x00, 0x04, 0xff, 0xff, 0xff, 0xff]));
  setInterval(() => {}, 10_000);
} else if (mode === "dies") {
  setTimeout(() => process.exit(3), 200);
} else if (mode === "close-then-dies") {
  const control = new Socket({ fd: 3, readable: true, writable: true });
  control.on("error", () => {});
  control.destroy();
  process.stdout.end();
  setTimeout(() => process.exit(3), 300);
} else if (mode === "immediate-exit-3") {
  process.exit(3);
} else {
  // "silent": never replies to authenticate, stays alive until killed.
  setInterval(() => {}, 10_000);
}
`,
			"utf8",
		);
		writeFileSync(
			standinBin,
			`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}\n`,
			"utf8",
		);
		chmodSync(standinBin, 0o755);
		spawnChannel.subscribe(spawnSubscribers);
	});

	afterEach(async () => {
		if (originalSidecarBin === undefined) {
			delete process.env.AGENTOS_SIDECAR_BIN;
		} else {
			process.env.AGENTOS_SIDECAR_BIN = originalSidecarBin;
		}
		if (originalStandinMode === undefined) {
			delete process.env.AGENTOS_TEST_STANDIN_MODE;
		} else {
			process.env.AGENTOS_TEST_STANDIN_MODE = originalStandinMode;
		}
		for (const child of trackedChildren) {
			if (child.exitCode === null && child.signalCode === null) {
				try {
					child.kill("SIGKILL");
				} catch {
					// Already exited.
				}
			}
			await waitForExit(child, 2_000);
		}
		trackedChildren = [];
	});

	afterAll(() => {
		spawnChannel.unsubscribe(spawnSubscribers);
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	async function waitForSpawn(timeoutMs = 2_000): Promise<ChildProcess> {
		const deadline = Date.now() + timeoutMs;
		while (trackedChildren.length === 0 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		const child = trackedChildren[0];
		if (!child) {
			throw new Error("timed out waiting for stand-in sidecar spawn");
		}
		return child;
	}

	test("handshake fails while sidecar keeps running (bad-frame): dispose kills it promptly and waits for exit", async () => {
		process.env.AGENTOS_SIDECAR_BIN = standinBin;
		process.env.AGENTOS_TEST_STANDIN_MODE = "bad-frame";

		for (const disposeAfterCreateRejects of [false, true]) {
			trackedChildren = [];
			const sidecar = await AgentOs.createSidecar();
			const createResult = AgentOs.create({
				sidecar: { kind: "explicit", handle: sidecar },
				defaultSoftware: false,
			}).then(
				(vm) => ({ status: "fulfilled" as const, vm }),
				(reason: unknown) => ({ status: "rejected" as const, reason }),
			);

			const child = await waitForSpawn();
			if (disposeAfterCreateRejects) {
				const outcome = await createResult;
				expect(outcome.status).toBe("rejected");
			}

			const startedAt = Date.now();
			await sidecar.dispose();
			const elapsedMs = Date.now() - startedAt;

			// Must not wait for the 5s graceful budget or 30s silence watchdog.
			expect(elapsedMs).toBeLessThan(2_000);
			expect(
				child.exitCode !== null || child.signalCode !== null,
				"child must have exited before dispose() resolved",
			).toBe(true);
			expect(isPidAlive(child.pid)).toBe(false);
			expect(sidecar.describe()).toMatchObject({
				state: "disposed",
				activeVmCount: 0,
			});

			const outcome = await createResult;
			expect(outcome.status).toBe("rejected");
		}
	}, 15_000);

	test("handshake hangs (silent sidecar): dispose ends process immediately without waiting 30s watchdog", async () => {
		process.env.AGENTOS_SIDECAR_BIN = standinBin;
		process.env.AGENTOS_TEST_STANDIN_MODE = "silent";

		const sidecar = await AgentOs.createSidecar();
		let createSettled = false;
		const createResult = AgentOs.create({
			sidecar: { kind: "explicit", handle: sidecar },
			defaultSoftware: false,
		}).then(
			(vm) => {
				createSettled = true;
				return { status: "fulfilled" as const, vm };
			},
			(reason: unknown) => {
				createSettled = true;
				return { status: "rejected" as const, reason };
			},
		);

		const child = await waitForSpawn();
		// Let the silent child sit in authenticateAndOpenSession() briefly.
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(createSettled).toBe(false);
		expect(isPidAlive(child.pid)).toBe(true);

		const startedAt = Date.now();
		await sidecar.dispose();
		const elapsedMs = Date.now() - startedAt;

		expect(elapsedMs).toBeLessThan(2_000);
		expect(child.signalCode).toBe("SIGKILL");
		expect(child.exitCode).toBeNull();
		expect(isPidAlive(child.pid)).toBe(false);
		expect(sidecar.describe()).toMatchObject({
			state: "disposed",
			activeVmCount: 0,
		});

		const outcome = await createResult;
		expect(outcome.status).toBe("rejected");
	}, 15_000);

	test("process exits during handshake: dispose resolves only after child exit event", async () => {
		process.env.AGENTOS_SIDECAR_BIN = standinBin;

		// Case A: child closes stdio/control streams before exiting 300ms later.
		process.env.AGENTOS_TEST_STANDIN_MODE = "close-then-dies";
		{
			trackedChildren = [];
			const sidecar = await AgentOs.createSidecar();
			const createResult = AgentOs.create({
				sidecar: { kind: "explicit", handle: sidecar },
				defaultSoftware: false,
			}).then(
				(vm) => ({ status: "fulfilled" as const, vm }),
				(reason: unknown) => ({ status: "rejected" as const, reason }),
			);

			const child = await waitForSpawn();
			const createOutcome = await createResult;
			expect(createOutcome.status).toBe("rejected");

			const startedAt = Date.now();
			await sidecar.dispose();
			const elapsedMs = Date.now() - startedAt;

			expect(elapsedMs).toBeLessThan(2_000);
			expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
			expect(isPidAlive(child.pid)).toBe(false);
			expect(sidecar.describe()).toMatchObject({
				state: "disposed",
				activeVmCount: 0,
			});
		}

		// Case B: child already exited non-zero before dispose() ran; dispose()
		// still confirms exit, marks handle disposed, and surfaces the exit code.
		process.env.AGENTOS_TEST_STANDIN_MODE = "immediate-exit-3";
		{
			trackedChildren = [];
			const sidecar = await AgentOs.createSidecar();
			const createResult = AgentOs.create({
				sidecar: { kind: "explicit", handle: sidecar },
				defaultSoftware: false,
			}).then(
				(vm) => ({ status: "fulfilled" as const, vm }),
				(reason: unknown) => ({ status: "rejected" as const, reason }),
			);

			const child = await waitForSpawn();
			await waitForExit(child, 2_000);
			expect(child.exitCode).toBe(3);

			const createOutcome = await createResult;
			expect(createOutcome.status).toBe("rejected");

			await expect(sidecar.dispose()).rejects.toThrow(
				/sidecar exited with code 3/,
			);
			expect(isPidAlive(child.pid)).toBe(false);
			expect(sidecar.describe()).toMatchObject({
				state: "disposed",
				activeVmCount: 0,
			});
		}
	}, 15_000);

	test("dispose-before-spawn race: no process spawned after dispose begins and create() rejects promptly", async () => {
		process.env.AGENTOS_SIDECAR_BIN = standinBin;
		process.env.AGENTOS_TEST_STANDIN_MODE = "silent";

		for (const microtasks of [0, 1, 2, 3, 4, 5, 6, 8, 12]) {
			trackedChildren = [];
			const sidecar = await AgentOs.createSidecar();
			const createResult = AgentOs.create({
				sidecar: { kind: "explicit", handle: sidecar },
				defaultSoftware: false,
			}).then(
				(vm) => ({ status: "fulfilled" as const, vm }),
				(reason: unknown) => ({ status: "rejected" as const, reason }),
			);

			for (let i = 0; i < microtasks; i += 1) {
				await Promise.resolve();
			}

			const startedAt = Date.now();
			await sidecar.dispose();
			const elapsedMs = Date.now() - startedAt;

			expect(elapsedMs).toBeLessThan(2_000);
			expect(sidecar.describe()).toMatchObject({
				state: "disposed",
				activeVmCount: 0,
			});

			// Any child that spawned before dispose began must already be dead.
			for (const child of trackedChildren) {
				expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
				expect(isPidAlive(child.pid)).toBe(false);
			}

			// Wait briefly to confirm no late spawn happens after dispose() resolved.
			const countAtReturn = trackedChildren.length;
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(trackedChildren.length).toBe(countAtReturn);

			// For the early microtask windows (before spawn), nothing was spawned.
			if (microtasks <= 5) {
				expect(trackedChildren).toHaveLength(0);
			}

			const outcome = await createResult;
			expect(outcome.status).toBe("rejected");

			// Second dispose is idempotent.
			await sidecar.dispose();
		}
	}, 15_000);
});
