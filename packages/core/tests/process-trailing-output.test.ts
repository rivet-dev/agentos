import coreutils from "@agentos-software/coreutils";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { AgentOs, NodeRuntime } from "../src/index.js";
import { createInMemoryFileSystem } from "../src/test-runtime.js";

// Completion waits for the ordered `process_exited` event instead of polling
// for late output, so a large final write immediately before exit must still
// arrive whole on every engine.
const FINAL_CHUNK_BYTES = 256 * 1024;
const ROUNDS = 5;
const SEQ_COUNT = 40_000;
const expectedSeq = `${Array.from({ length: SEQ_COUNT }, (_, i) => i + 1).join("\n")}\n`;

const nodeFinalWrite = [
	'const fs = require("node:fs");',
	"const write = (fd, byte) => {",
	`  const buf = Buffer.alloc(${FINAL_CHUNK_BYTES}, byte);`,
	"  for (let off = 0; off < buf.length; ) off += fs.writeSync(fd, buf, off);",
	"};",
	"write(1, 111);",
	"write(2, 101);",
	"process.exit(0);",
].join(" ");

const pythonFinalWrite = [
	"import sys",
	`sys.stdout.write('p' * ${FINAL_CHUNK_BYTES})`,
	`sys.stderr.write('q' * ${FINAL_CHUNK_BYTES})`,
	"sys.stdout.flush()",
	"sys.stderr.flush()",
].join("; ");

describe("trailing output before exit through AgentOs", () => {
	let vm: AgentOs;

	beforeAll(async () => {
		vm = await AgentOs.create({
			defaultSoftware: false,
			software: [coreutils],
		});
	}, 120_000);

	afterAll(async () => {
		await vm?.dispose();
	});

	test("WASM command output written right before exit is complete", async () => {
		for (let round = 0; round < ROUNDS; round += 1) {
			const argv = await vm.execArgv("seq", ["1", String(SEQ_COUNT)]);
			expect(argv.exitCode, argv.stderr).toBe(0);
			expect(argv.stdout.length).toBe(expectedSeq.length);
			expect(argv.stdout).toBe(expectedSeq);

			const shell = await vm.exec(`seq 1 ${SEQ_COUNT}`);
			expect(shell.exitCode, shell.stderr).toBe(0);
			expect(shell.stdout).toBe(expectedSeq);
		}
	}, 120_000);

	test("node output written right before exit is complete", async () => {
		for (let round = 0; round < ROUNDS; round += 1) {
			const result = await vm.execArgv("node", ["-e", nodeFinalWrite]);
			expect(result.exitCode, result.stderr.slice(0, 200)).toBe(0);
			expect(result.stdout).toBe("o".repeat(FINAL_CHUNK_BYTES));
			expect(result.stderr).toBe("e".repeat(FINAL_CHUNK_BYTES));
		}
	}, 120_000);

	test("python output written right before exit is complete", async () => {
		for (let round = 0; round < ROUNDS; round += 1) {
			const result = await vm.execArgv("python", ["-c", pythonFinalWrite]);
			expect(result.exitCode, result.stderr.slice(0, 200)).toBe(0);
			expect(result.stdout).toBe("p".repeat(FINAL_CHUNK_BYTES));
			expect(result.stderr).toBe("q".repeat(FINAL_CHUNK_BYTES));
		}
	}, 180_000);
});

describe("trailing output before exit through NodeRuntime", () => {
	let runtime: NodeRuntime;

	beforeAll(async () => {
		// Uses the in-repo WASM command build (packages/core/commands).
		runtime = await NodeRuntime.create({
			filesystem: createInMemoryFileSystem(),
		});
	}, 120_000);

	afterAll(async () => {
		await runtime?.dispose();
	});

	test("WASM command output written right before exit is complete", async () => {
		for (let round = 0; round < ROUNDS; round += 1) {
			const result = await runtime.execCommand("seq", ["1", String(SEQ_COUNT)]);
			expect(result.exitCode, result.stderr).toBe(0);
			expect(result.stdout).toBe(expectedSeq);
		}
	}, 120_000);

	test("node output written right before exit is complete", async () => {
		for (let round = 0; round < ROUNDS; round += 1) {
			const result = await runtime.execCommand("node", ["-e", nodeFinalWrite]);
			expect(result.exitCode, result.stderr.slice(0, 200)).toBe(0);
			expect(result.stdout).toBe("o".repeat(FINAL_CHUNK_BYTES));
			expect(result.stderr).toBe("e".repeat(FINAL_CHUNK_BYTES));
		}
	}, 120_000);
});
