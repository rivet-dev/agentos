import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentOs } from "../src/index.js";

// Prints the message of the error a child process call reports, or null.
const REPORT = `
const cp = require("node:child_process");
const report = (error) => console.log(JSON.stringify(error?.message ?? null));
const sync = (run) => {
	try { run(); } catch (error) { return report(error); }
	report(null);
};
`;

describe("failed child process messages", () => {
	let sidecar: Awaited<ReturnType<typeof AgentOs.createSidecar>>;
	let vm: AgentOs;

	beforeAll(async () => {
		sidecar = await AgentOs.createSidecar();
		vm = await AgentOs.create({
			sidecar: { kind: "explicit", handle: sidecar },
		});
	});

	afterAll(async () => {
		try {
			await vm?.dispose();
		} finally {
			await sidecar?.dispose();
		}
	});

	async function reportedMessage(call: string): Promise<unknown> {
		const result = await vm.execArgv("node", ["-e", REPORT + call]);
		expect(result.exitCode, result.stderr).toBe(0);
		return JSON.parse(result.stdout);
	}

	// Expected messages are what Node.js reports for the same call.
	it.each([
		[
			"execFileSync",
			`sync(() => cp.execFileSync("node", ["-e", "console.error('boom');process.exit(3)"], { stdio: "pipe" }));`,
			"Command failed: node -e console.error('boom');process.exit(3)\nboom\n",
		],
		[
			"execSync",
			`sync(() => cp.execSync("echo boom >&2; exit 3", { stdio: "pipe" }));`,
			"Command failed: echo boom >&2; exit 3\nboom\n",
		],
		[
			"execFile",
			`cp.execFile("node", ["-e", "console.error('boom');process.exit(3)"], report);`,
			"Command failed: node -e console.error('boom');process.exit(3)\nboom\n",
		],
		[
			"exec",
			`cp.exec("echo boom >&2; exit 3", report);`,
			"Command failed: echo boom >&2; exit 3\nboom\n",
		],
		[
			"promisified execFile",
			`require("node:util").promisify(cp.execFile)("node", ["-e", "console.error('boom');process.exit(3)"]).catch(report);`,
			"Command failed: node -e console.error('boom');process.exit(3)\nboom\n",
		],
	])("includes the arguments and stderr for %s", async (_, call, expected) => {
		expect(await reportedMessage(call)).toBe(expected);
	});

	it.each([
		[
			"execFileSync without stderr output",
			`sync(() => cp.execFileSync("node", ["-e", "process.exit(4)"], { stdio: "pipe" }));`,
			"Command failed: node -e process.exit(4)",
		],
		[
			"execSync without stderr output",
			`sync(() => cp.execSync("exit 4", { stdio: "pipe" }));`,
			"Command failed: exit 4",
		],
		[
			"execFile without stderr output",
			`cp.execFile("node", ["-e", "process.exit(4)"], report);`,
			"Command failed: node -e process.exit(4)\n",
		],
		[
			"exec without stderr output",
			`cp.exec("exit 4", report);`,
			"Command failed: exit 4\n",
		],
		[
			"execFileSync without arguments",
			`sync(() => cp.execFileSync("false", { stdio: "pipe" }));`,
			"Command failed: false",
		],
		[
			"execFileSync with argv0",
			`sync(() => cp.execFileSync("node", ["-e", "process.exit(4)"], { argv0: "custom", stdio: "pipe" }));`,
			"Command failed: custom -e process.exit(4)",
		],
		[
			"execFileSync with ignored stderr",
			`sync(() => cp.execFileSync("node", ["-e", "console.error('boom');process.exit(3)"], { stdio: ["pipe", "pipe", "ignore"] }));`,
			"Command failed: node -e console.error('boom');process.exit(3)",
		],
		[
			"execSync with ignored stderr",
			`sync(() => cp.execSync("echo boom >&2; exit 3", { stdio: ["pipe", "pipe", "ignore"] }));`,
			"Command failed: echo boom >&2; exit 3",
		],
		[
			"multi-line non-ASCII stderr read as text",
			`sync(() => cp.execFileSync("node", ["-e", "console.error('größer\\\\n🚀');process.exit(3)"], { encoding: "utf8", stdio: "pipe" }));`,
			"Command failed: node -e console.error('größer\\n🚀');process.exit(3)\ngrößer\n🚀\n",
		],
		[
			"execFileSync with default options",
			`sync(() => cp.execFileSync("node", ["-e", "console.error('boom');process.exit(3)"]));`,
			"Command failed: node -e console.error('boom');process.exit(3)\nboom\n",
		],
		[
			"execFileSync with inherited stdio",
			`sync(() => cp.execFileSync("node", ["-e", "console.error('boom');process.exit(3)"], { stdio: "inherit" }));`,
			"Command failed: node -e console.error('boom');process.exit(3)",
		],
		[
			"execSync with stderr sent to a file descriptor",
			`sync(() => cp.execSync("echo boom >&2; exit 3", { stdio: ["pipe", "pipe", 2] }));`,
			"Command failed: echo boom >&2; exit 3",
		],
		[
			"execFileSync with a stdio list that omits stderr",
			`sync(() => cp.execFileSync("node", ["-e", "console.error('boom');process.exit(3)"], { stdio: ["pipe"] }));`,
			"Command failed: node -e console.error('boom');process.exit(3)\nboom\n",
		],
		[
			"execFileSync with a null stderr entry",
			`sync(() => cp.execFileSync("node", ["-e", "console.error('boom');process.exit(3)"], { stdio: ["pipe", "pipe", null] }));`,
			"Command failed: node -e console.error('boom');process.exit(3)\nboom\n",
		],
		[
			"execFileSync with an empty argv0",
			`sync(() => cp.execFileSync("node", ["-e", "process.exit(4)"], { argv0: "", stdio: "pipe" }));`,
			"Command failed: node -e process.exit(4)",
		],
		[
			"execFile with argv0",
			`cp.execFile("node", ["-e", "process.exit(4)"], { argv0: "custom" }, report);`,
			"Command failed: node -e process.exit(4)\n",
		],
		[
			"execFile when the caller changes its argument list afterwards",
			`const args = ["-e", "process.exit(4)"]; cp.execFile("node", args, {}, report); args.push("later");`,
			"Command failed: node -e process.exit(4)\n",
		],
		[
			"execFile without arguments",
			`cp.execFile("false", report);`,
			"Command failed: false\n",
		],
		[
			"arguments with spaces and empty arguments",
			`sync(() => cp.execFileSync("node", ["-e", "process.exit(4)", "a b", "", "c"], { stdio: "pipe" }));`,
			"Command failed: node -e process.exit(4) a b  c",
		],
		[
			"execFileSync that also writes to stdout",
			`sync(() => cp.execFileSync("node", ["-e", "console.log('out');console.error('boom');process.exit(3)"], { stdio: "pipe" }));`,
			"Command failed: node -e console.log('out');console.error('boom');process.exit(3)\nboom\n",
		],
		[
			"stderr without a trailing newline",
			`cp.execFile("node", ["-e", "process.stderr.write('boom');process.exitCode = 3"], report);`,
			"Command failed: node -e process.stderr.write('boom');process.exitCode = 3\nboom",
		],
		[
			"stderr that arrives in several chunks",
			`cp.execFile("node", ["-e", "process.stderr.write('x'.repeat(200000));process.exitCode = 3"], report);`,
			`Command failed: node -e process.stderr.write('x'.repeat(200000));process.exitCode = 3\n${"x".repeat(200000)}`,
		],
		[
			"execSync ended by a signal",
			`sync(() => cp.execSync("echo boom >&2; kill -TERM $$", { stdio: "pipe" }));`,
			"Command failed: echo boom >&2; kill -TERM $$\nboom\n",
		],
		[
			"execFileSync ended by a signal",
			`sync(() => cp.execFileSync("node", ["-e", "console.error('boom');process.kill(process.pid, 'SIGKILL')"], { stdio: "pipe" }));`,
			"Command failed: node -e console.error('boom');process.kill(process.pid, 'SIGKILL')\nboom\n",
		],
		[
			"execFile ended by a signal",
			`cp.execFile("node", ["-e", "console.error('boom');process.kill(process.pid, 'SIGKILL')"], report);`,
			"Command failed: node -e console.error('boom');process.kill(process.pid, 'SIGKILL')\nboom\n",
		],
	])("matches Node.js for %s", async (_, call, expected) => {
		expect(await reportedMessage(call)).toBe(expected);
	});

	it("keeps the spawn error when execFile cannot find the program", async () => {
		const message = await reportedMessage(
			`cp.execFile("no-such-program", ["arg"], report);`,
		);
		expect(message).toContain("no-such-program");
		expect(message).not.toContain("Command failed");
	});

	it.each([
		[
			"execFileSync",
			`sync(() => cp.execFileSync("node", ["-e", "console.error('warning')"], { stdio: "pipe" }));`,
		],
		["exec", `cp.exec("echo warning >&2", report);`],
	])("reports no error when %s only writes to stderr", async (_, call) => {
		expect(await reportedMessage(call)).toBeNull();
	});
});
