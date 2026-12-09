import { afterAll, beforeAll, expect, test } from "vitest";
import { AgentOs } from "../src/index.js";

// A long-lived guest that reads its input through readline "line" events must
// not keep the lines it has already handled.

const LINE_BYTES = 1024;
const LINES_PER_WRITE = 64;
const WRITES = 2_400;
// Writes the host may send ahead of the guest's acknowledgements.
const WINDOW_WRITES = 8;

let vm: AgentOs;

beforeAll(async () => {
	vm = await AgentOs.create({ defaultSoftware: false });
});

afterAll(async () => {
	await vm?.dispose();
});

test("a guest that reads 150 MiB of stdin through readline line events keeps running under the default heap limit", async () => {
	// The guest keeps only counters and acknowledges every write's worth of lines.
	const source = [
		"const lines = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });",
		"let count = 0;",
		`lines.on('line', () => { count += 1; if (count % ${LINES_PER_WRITE} === 0) process.stdout.write('ack ' + count + '\\n'); });`,
		"lines.on('close', () => process.stdout.write('done ' + count + '\\n'));",
	].join("\n");
	let acked = 0;
	let pending = "";
	let done: string | undefined;
	let stderr = "";
	const wakers: Array<() => void> = [];
	const wake = () => {
		for (const resolve of wakers.splice(0)) resolve();
	};
	const { pid } = await vm.process.spawn("node", ["-e", source], {
		onStdout: (bytes) => {
			const lines = (pending + Buffer.from(bytes).toString()).split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) {
				if (line.startsWith("ack ")) acked = Number(line.slice(4));
				else if (line.startsWith("done ")) done = line;
			}
			wake();
		},
		onStderr: (bytes) => {
			stderr += Buffer.from(bytes).toString();
		},
	});
	let exited = false;
	const exit = vm.process.wait(pid).finally(() => {
		exited = true;
		wake();
	});

	const write = `${"x".repeat(LINE_BYTES - 1)}\n`.repeat(LINES_PER_WRITE);
	let written = 0;
	while (written < WRITES && !exited) {
		if (written * LINES_PER_WRITE - acked > WINDOW_WRITES * LINES_PER_WRITE) {
			await new Promise<void>((resolve) => wakers.push(resolve));
			continue;
		}
		await vm.process.writeStdin(pid, write);
		written += 1;
	}
	if (!exited) await vm.process.closeStdin(pid);

	expect({ exit: await exit, stderr }).toMatchObject({
		exit: { exitCode: 0 },
		stderr: "",
	});
	expect(done).toBe(`done ${WRITES * LINES_PER_WRITE}`);
}, 120_000);

test("a callback-mode question() on piped stdin gets the next line as its answer", async () => {
	const source = [
		"const lines = require('node:readline').createInterface({ input: process.stdin });",
		"lines.question('name? ', (answer) => { process.stdout.write('answer:' + answer + '\\n'); lines.close(); });",
	].join("\n");
	let stdout = "";
	const { pid } = await vm.process.spawn("node", ["-e", source], {
		onStdout: (bytes) => {
			stdout += Buffer.from(bytes).toString();
		},
	});
	await vm.process.writeStdin(pid, "Ada\n");
	const exit = await Promise.race([
		vm.process.wait(pid),
		new Promise<"pending">((resolve) =>
			setTimeout(() => resolve("pending"), 10_000),
		),
	]);
	if (exit === "pending") await vm.process.kill(pid);
	expect({ exit, stdout }).toMatchObject({
		exit: { exitCode: 0 },
		stdout: "answer:Ada\n",
	});
}, 30_000);
