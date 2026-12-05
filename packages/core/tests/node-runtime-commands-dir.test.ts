import { afterEach, describe, expect, test, vi } from "vitest";

// Simulate a published install: neither the in-repo build output nor the
// staged `packages/core/commands` copy exists next to the package.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		existsSync: (path: import("node:fs").PathLike) =>
			String(path).endsWith("/commands") ? false : actual.existsSync(path),
	};
});

import {
	resolveNodeRuntimeCommandsDir,
	WasmCommandsNotFoundError,
} from "../src/node-runtime.js";

describe("resolveNodeRuntimeCommandsDir without bundled commands", () => {
	const previousEnv = process.env.AGENTOS_WASM_COMMANDS_DIR;

	afterEach(() => {
		if (previousEnv === undefined) {
			delete process.env.AGENTOS_WASM_COMMANDS_DIR;
		} else {
			process.env.AGENTOS_WASM_COMMANDS_DIR = previousEnv;
		}
	});

	test("prefers the explicit option, then the environment variable", () => {
		process.env.AGENTOS_WASM_COMMANDS_DIR = "/from/env";
		expect(resolveNodeRuntimeCommandsDir("/explicit")).toBe("/explicit");
		expect(resolveNodeRuntimeCommandsDir()).toBe("/from/env");
	});

	test("throws a typed error naming every searched directory", () => {
		delete process.env.AGENTOS_WASM_COMMANDS_DIR;
		let caught: unknown;
		try {
			resolveNodeRuntimeCommandsDir();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(WasmCommandsNotFoundError);
		const error = caught as WasmCommandsNotFoundError;
		expect(error.searched).toHaveLength(2);
		expect(error.searched[0]).toMatch(
			/toolchain\/target\/wasm32-wasip1\/release\/commands$/,
		);
		expect(error.searched[1]).toMatch(/packages\/core\/commands$/);
		expect(error.message).toContain("commandsDir");
		expect(error.message).toContain("AGENTOS_WASM_COMMANDS_DIR");
	});
});
