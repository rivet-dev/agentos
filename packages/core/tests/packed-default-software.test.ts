import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkPackedDefaultSoftware } from "../scripts/check-packed-default-software.mjs";

const roots: string[] = [];

function fixture(names = ["coreutils", "sed"]) {
	const root = mkdtempSync(join(tmpdir(), "agentos-packed-software-"));
	roots.push(root);
	const listPath = join(root, "default-software.json");
	const stagedDir = join(root, "staged");
	const list = `${JSON.stringify(names)}\n`;
	writeFileSync(listPath, list);
	mkdirSync(stagedDir);
	writeFileSync(join(stagedDir, "default-software.json"), list);
	for (const name of names) {
		writeFileSync(join(stagedDir, `${name}.aospkg`), "package");
	}
	return { listPath, stagedDir };
}

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("@rivet-dev/agentos package contents", () => {
	it("ships dist, README and sidecar checksums but not the loose WASM command binaries", () => {
		const manifest = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		) as { files: string[] };
		expect(manifest.files).toEqual([
			"sidecar-checksums.json",
			"dist",
			"README.md",
		]);
	});

	it("accepts complete default software staging", () => {
		expect(checkPackedDefaultSoftware(fixture())).toEqual(["coreutils", "sed"]);
	});

	it("rejects a code-only build without staged default software", () => {
		const paths = fixture();
		rmSync(paths.stagedDir, { recursive: true });
		expect(() => checkPackedDefaultSoftware(paths)).toThrow(
			/default software is not staged/,
		);
	});

	it("rejects a staged list that differs from the repository list", () => {
		const paths = fixture();
		writeFileSync(paths.listPath, `${JSON.stringify(["coreutils"])}\n`);
		expect(() => checkPackedDefaultSoftware(paths)).toThrow(/differs from/);
	});

	it("rejects a missing or empty artifact", () => {
		const paths = fixture();
		writeFileSync(join(paths.stagedDir, "sed.aospkg"), "");
		expect(() => checkPackedDefaultSoftware(paths)).toThrow(/sed\.aospkg/);
	});
});
