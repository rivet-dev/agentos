import { expect, test } from "vitest";
import { AgentOs } from "../src/index.js";

test("guest util.inspect and console.log preserve Map, Set, BigInt and Symbol", async () => {
	const vm = await AgentOs.create();
	try {
		const result = await vm.javascript.execute(
			`
const { inspect } = require("node:util");
console.log(new Map([["a", 1]]), 10n);
console.log(inspect(new Map([["a", 1]])), inspect(new Set([1])), inspect(10n), inspect(Symbol("a")));
console.log(inspect({ nested: new Map([[10n, new Set([Symbol("a")])]]) }));
console.log(inspect(new Set([1, 2, 3]), { maxArrayLength: 1 }));
console.log(inspect(new Map(), { depth: 0 }));
`,
			{ output: { capture: "all" } },
		);
		expect(result.stdout).toBe(
			"Map(1) { 'a' => 1 } 10n\n" +
				"Map(1) { 'a' => 1 } Set(1) { 1 } 10n Symbol(a)\n" +
				"{ nested: Map(1) { 10n => Set(1) { Symbol(a) } } }\n" +
				"Set(3) { 1, ... 2 more items }\n" +
				"Map(0) {}\n",
		);
	} finally {
		await vm.dispose();
	}
}, 30_000);
