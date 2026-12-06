import { afterAll, beforeAll, expect, test } from "vitest";
import { AgentOs } from "../src/index.js";

let vm: AgentOs;

beforeAll(async () => {
	vm = await AgentOs.create({
		defaultSoftware: false,
		permissions: {
			fs: "allow",
			process: "allow",
			childProcess: "allow",
			network: "deny",
		},
	});
	await vm.filesystem.writeFiles([
		{
			path: "/tmp/liveness-child.mjs",
			content: "setTimeout(() => process.exit(0), 1000);",
		},
		{ path: "/tmp/liveness-parent.mjs", content: parent },
	]);
});

afterAll(async () => {
	await vm?.dispose();
});

// The parent attaches only a `close` listener, so nothing but the child's own
// handles (process, stdio pipes, IPC channel) can keep it alive. `waited`
// reports whether the parent outlived the child's 1 s run.
const parent = `
import { fork, spawn } from "node:child_process";
const mode = process.argv[2];
const child = "/tmp/liveness-child.mjs";
const start = Date.now();
let cp;
switch (mode) {
	case "fork": cp = fork(child, [], { execArgv: [] }); break;
	case "fork-pipes": cp = fork(child, [], { execArgv: [], stdio: ["pipe", "pipe", "pipe", "ipc"] }); break;
	case "spawn-ipc": cp = spawn(process.execPath, [child], { stdio: ["ignore", "ignore", "ignore", "ipc"] }); break;
	case "spawn-pipe": cp = spawn(process.execPath, [child], { stdio: "pipe" }); break;
	case "spawn-ignore": cp = spawn(process.execPath, [child], { stdio: "ignore" }); break;
	case "fork-unref": cp = fork(child, [], { execArgv: [] }); cp.unref(); break;
	case "fork-channel-unref": cp = fork(child, [], { execArgv: [] }); cp.channel.unref(); break;
	case "fork-both-unref": cp = fork(child, [], { execArgv: [] }); cp.unref(); cp.channel.unref(); break;
	case "fork-ignore-both-unref": cp = fork(child, [], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] }); cp.unref(); cp.channel.unref(); break;
	case "fork-both-unref-ref": cp = fork(child, [], { execArgv: [] }); cp.unref(); cp.channel.unref(); cp.ref(); break;
	case "fork-channel-reref": cp = fork(child, [], { execArgv: [] }); cp.unref(); cp.channel.unref(); cp.channel.ref(); break;
	case "spawn-ignore-unref": cp = spawn(process.execPath, [child], { stdio: "ignore" }); cp.unref(); break;
	case "spawn-pipe-unref": cp = spawn(process.execPath, [child], { stdio: "pipe" }); cp.unref(); break;
	case "spawn-ipc-unref": cp = spawn(process.execPath, [child], { stdio: ["ignore", "ignore", "ignore", "ipc"] }); cp.unref(); break;
	default: throw new Error("unknown mode " + mode);
}
let closed = false;
cp.on("close", () => { closed = true; });
process.on("exit", () => {
	process.stdout.write(JSON.stringify({ closed, waited: Date.now() - start >= 750 }));
});
`;

async function run(mode: string) {
	const result = await vm.process.execFile(
		"node",
		["/tmp/liveness-parent.mjs", mode],
		{
			timeoutMs: 10_000,
			output: { capture: "all", maxBufferedBytes: 64 * 1024 },
		},
	);
	expect(result.exitCode, result.stderr).toBe(0);
	return JSON.parse(result.stdout) as { closed: boolean; waited: boolean };
}

// Expected values come from the same program on Node 22 (node:22-bookworm).
test.each([
	"fork",
	"fork-pipes",
	"spawn-ipc",
	"spawn-pipe",
	"spawn-ignore",
	// The process handle alone still keeps the parent alive.
	"fork-channel-unref",
	"fork-both-unref-ref",
])("a live %s child keeps a close-only parent alive until close", async (mode) => {
	expect(await run(mode)).toEqual({ closed: true, waited: true });
}, 20_000);

// Node waits for the still-ref'd IPC channel or stdio pipe to close, then may
// exit before handling the unref'd child's exit, so only `waited` is stable.
test.each([
	"fork-unref",
	"fork-channel-reref",
	"spawn-pipe-unref",
	"spawn-ipc-unref",
])("%s keeps the parent alive through its remaining handles", async (mode) => {
	expect((await run(mode)).waited).toBe(true);
}, 20_000);

test.each([
	"fork-both-unref",
	"fork-ignore-both-unref",
	"spawn-ignore-unref",
])("%s lets the parent exit before the child", async (mode) => {
	expect(await run(mode)).toEqual({ closed: false, waited: false });
}, 20_000);
