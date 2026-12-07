import { expect, test } from "vitest";
import { AgentOs } from "../src/index.js";

// A Node signal listener runs to completion before the next listener starts,
// so a signal raised while a listener is still running must wait for that
// delivery to settle instead of opening a second kernel delivery scope that
// the first listener's settlement would then cross.
test("a signal raised inside a Node signal listener runs after that listener settles", async () => {
	const vm = await AgentOs.create({ permissions: { network: "deny" } });
	try {
		const result = await vm.process.execFile(
			"node",
			[
				"-e",
				`
const hold = setInterval(() => {}, 1000);
process.on('SIGHUP', () => {
  process.kill(process.pid, 'SIGINT');
  console.log('caught:SIGHUP');
});
process.on('SIGINT', () => {
  console.log('caught:SIGINT');
  clearInterval(hold);
});
process.kill(process.pid, 'SIGHUP');
`,
			],
			{ timeoutMs: 8_000, output: { capture: "all" } },
		);
		expect(result.exitCode, `${result.stderr}\n${result.stdout}`).toBe(0);
		expect(result.stdout).toBe("caught:SIGHUP\ncaught:SIGINT\n");
	} finally {
		await vm.dispose();
	}
}, 20_000);
