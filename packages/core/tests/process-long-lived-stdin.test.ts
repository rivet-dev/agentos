import { afterAll, beforeAll, expect, test } from "vitest";
import { AgentOs } from "../src/index.js";

// A guest process lives for many event-loop passes. What one pass holds must
// be freed when the pass ends, or a long-lived guest that keeps receiving
// input fills its default heap and dies, although it keeps nothing itself.

const CHUNKS = 2_000;
const CHUNK_BYTES = 64 * 1024;
// Chunks the host may write ahead of the guest's acknowledgements.
const WINDOW_BYTES = 8 * CHUNK_BYTES;

let vm: AgentOs;

beforeAll(async () => {
	vm = await AgentOs.create({ defaultSoftware: false });
});

afterAll(async () => {
	await vm?.dispose();
});

test("a long-lived guest that receives 125 MiB of stdin in 64 KiB chunks keeps running under the default heap limit", async () => {
	// The guest keeps only a running byte count and acknowledges each chunk.
	const source = [
		"let bytes = 0;",
		"process.stdin.on('data', (chunk) => { bytes += chunk.length; process.stdout.write('ack ' + bytes + '\\n'); });",
		"process.stdin.on('end', () => process.stdout.write('done ' + bytes + '\\n'));",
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

	const chunk = "x".repeat(CHUNK_BYTES);
	let written = 0;
	while (written < CHUNKS && !exited) {
		if (written * CHUNK_BYTES - acked > WINDOW_BYTES) {
			await new Promise<void>((resolve) => wakers.push(resolve));
			continue;
		}
		await vm.process.writeStdin(pid, chunk);
		written += 1;
	}
	if (!exited) await vm.process.closeStdin(pid);

	expect({ exit: await exit, stderr }).toMatchObject({
		exit: { exitCode: 0 },
		stderr: "",
	});
	expect(done).toBe(`done ${CHUNKS * CHUNK_BYTES}`);
}, 120_000);
