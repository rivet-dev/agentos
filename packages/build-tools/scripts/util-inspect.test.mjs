import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { inspect as nodeInspect } from "node:util";
import stdLibBrowser from "node-stdlib-browser";

// Exercise the exact util implementation resolved by build-v8-bridge.mjs,
// not the native util builtin exposed by the test runner.
const require = createRequire(import.meta.url);
const { inspect } = require(stdLibBrowser.util);

test("inspect matches Node for collection entries and modern primitives", () => {
	const values = [
		10n,
		-10n,
		Symbol(),
		Symbol("a"),
		new Map(),
		new Set(),
		new Map([["a", 1]]),
		new Set([1]),
		new Map([[10n, Symbol("a")]]),
		{ nested: new Map([[10n, new Set([Symbol("a")])]]) },
		[10n, Symbol("a")],
		Object.assign(new Map([["a", 1]]), { extra: 3 }),
	];
	for (const value of values) {
		for (const options of [{}, { colors: true }, { depth: 0 }]) {
			assert.equal(inspect(value, options), nodeInspect(value, options));
		}
	}
});

test("inspect bounds collection output and preserves explicit limits", () => {
	const map = new Map(Array.from({ length: 102 }, (_, i) => [i, i]));
	const set = new Set([1, 2, 3]);
	assert.match(inspect(map), /\.\.\. 2 more items/);
	assert.doesNotMatch(inspect(map), /100 => 100/);
	for (const options of [
		{ maxArrayLength: 0 },
		{ maxArrayLength: 1 },
		{ maxArrayLength: null },
		{ maxArrayLength: 1, sorted: true },
	]) {
		assert.equal(inspect(set, options), nodeInspect(set, options));
	}
});

test("inspect handles collection cycles and ignores spoofed collection tags", () => {
	const map = new Map();
	map.set(map, map);
	const set = new Set();
	set.add(set);
	// Retain the upstream polyfill's existing circular-marker convention.
	assert.equal(inspect(map), "Map(1) { [Circular] => [Circular] }");
	assert.equal(inspect(set), "Set(1) { [Circular] }");
	assert.equal(inspect({ [Symbol.toStringTag]: "Map", value: 1 }), "{ value: 1 }");
	const overridden = new Map([["key", 1]]);
	Object.defineProperty(overridden, "entries", { value() { throw new Error("not the native iterator"); } });
	assert.equal(inspect(overridden), nodeInspect(overridden));
});
