import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { AgentOs } from "../src/index.js";

function captureProgram(command: string): string {
	return `
const { exec, execFile, execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const stdout = "a" + "ü".repeat(100_000) + "€".repeat(40_000) + "😀".repeat(40_000);
const stderr = "b" + "é".repeat(100_000) + "中".repeat(40_000) + "🚀".repeat(40_000);
const script = 'process.stdout.write("a" + "ü".repeat(100_000) + "€".repeat(40_000) + "😀".repeat(40_000)); process.stderr.write("b" + "é".repeat(100_000) + "中".repeat(40_000) + "🚀".repeat(40_000));';
const command = ${JSON.stringify(command)};
function capture(method, childScript, expectedCode, expectedStderr) {
  return new Promise((resolve, reject) => {
    const callback = (error, out, err) => {
      try {
        assert.equal(error?.code ?? 0, expectedCode);
        assert.equal(out === stdout, true, method + " stdout");
        assert.equal(err === expectedStderr, true, method + " stderr");
        resolve(method + ":" + expectedCode);
      } catch (error) { reject(error); }
    };
    if (method === "exec") exec(JSON.stringify(command) + " -e '" + childScript + "'", callback);
    else execFile(command, ["-e", childScript], callback);
  });
}
(async () => {
  const rows = [];
  for (const method of ["exec", "execFile"]) {
    rows.push(await capture(method, script, 0, stderr));
    rows.push(await capture(method, script + ' process.stderr.write(Buffer.from([0xe2,0x82])); process.exitCode = 7;', 7, stderr + "\\ufffd"));
  }
  assert.equal(execFileSync(command, ["-e", 'process.stdout.write("a" + "ü".repeat(100_000) + "€".repeat(40_000) + "😀".repeat(40_000));'], { encoding: "utf8" }) === stdout, true);
  console.log(JSON.stringify(rows));
})().catch(error => { console.error(error); process.exitCode = 1; });
`;
}

describe("async child process UTF-8 output", () => {
	test("matches native Node for large stdout and stderr, including command failure", async () => {
		const native = spawnSync(
			process.execPath,
			["-e", captureProgram(process.execPath)],
			{
				encoding: "utf8",
				timeout: 15_000,
			},
		);
		expect(native.status, native.stderr).toBe(0);
		const expected = ["exec:0", "exec:7", "execFile:0", "execFile:7"];
		expect(JSON.parse(native.stdout)).toEqual(expected);

		const vm = await AgentOs.create();
		try {
			const result = await vm.javascript.execute(captureProgram("node"), {
				timeoutMs: 20_000,
				output: { capture: "all" },
			});
			expect(result.exitCode, result.stderr).toBe(0);
			expect(JSON.parse(result.stdout)).toEqual(expected);
		} finally {
			await vm.dispose();
		}
	}, 30_000);
});
