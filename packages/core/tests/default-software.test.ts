import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveDefaultSoftware } from "../src/default-software.js";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "agentos-default-software-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function stage(softwareDir: string, list: string): void {
	mkdirSync(softwareDir, { recursive: true });
	writeFileSync(join(softwareDir, "default-software.json"), list);
}

/** The `import.meta.url` Node gives the module when it is loaded from `dir`. */
function moduleUrlIn(dir: string): string {
	return pathToFileURL(join(dir, "default-software.js")).href;
}

describe("resolveDefaultSoftware", () => {
	it.each([
		["plain", "project"],
		["space", "with space"],
		["leading and trailing space", " project "],
		["literal percent escape", "with%20space"],
		["literal escaped slash", "a%2Fb"],
		["lone percent sign", "100%"],
		["URL fragment delimiter", "c#"],
		["URL query delimiter", "what?"],
		["backslash", "back\\slash"],
		["newline", "line\nbreak"],
		["precomposed umlaut", "\u00fc"],
		["decomposed umlaut", "u\u0308"],
		["emoji", "🚀"],
	])("returns the filesystem path for an install path with: %s", (_, name) => {
		const softwareDir = join(root, name, "default-software");
		stage(softwareDir, JSON.stringify(["coreutils"]));

		expect(resolveDefaultSoftware(moduleUrlIn(join(root, name)))).toEqual([
			{ packagePath: join(softwareDir, "coreutils.aospkg") },
		]);
	});

	it("reads the staged dist directory when loaded from src", () => {
		const softwareDir = join(root, "with space", "dist", "default-software");
		stage(softwareDir, JSON.stringify(["coreutils"]));

		expect(
			resolveDefaultSoftware(moduleUrlIn(join(root, "with space", "src"))),
		).toEqual([{ packagePath: join(softwareDir, "coreutils.aospkg") }]);
	});

	it.each([
		["no packages", []],
		["several packages in list order", ["tar", "coreutils", "sed"]],
	])("resolves a list with %s", (_, names) => {
		const softwareDir = join(root, "default-software");
		stage(softwareDir, JSON.stringify(names));

		expect(resolveDefaultSoftware(moduleUrlIn(root))).toEqual(
			names.map((name) => ({
				packagePath: join(softwareDir, `${name}.aospkg`),
			})),
		);
	});

	it("throws when the software list is not staged", () => {
		expect(() => resolveDefaultSoftware(moduleUrlIn(root))).toThrow(
			expect.objectContaining({ code: "ENOENT" }),
		);
	});

	it.each([
		["empty", ""],
		["truncated", '["coreutils"'],
	])("throws when the software list is %s", (_, list) => {
		stage(join(root, "default-software"), list);

		expect(() => resolveDefaultSoftware(moduleUrlIn(root))).toThrow(
			SyntaxError,
		);
	});

	it("throws when the module is not loaded from a file URL", () => {
		expect(() =>
			resolveDefaultSoftware("https://example.com/default-software.js"),
		).toThrow(expect.objectContaining({ code: "ERR_INVALID_URL_SCHEME" }));
	});
});
