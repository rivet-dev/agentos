#!/usr/bin/env node

/**
 * Prepack gate for `@rivet-dev/agentos`. The package ships the default
 * software as immutable `.aospkg` files under `dist/default-software`, and
 * `AgentOs.create()` reads them at runtime. A build with
 * `AGENTOS_CI_CODE_ONLY_BUILD=1` removes that directory, so refuse to pack
 * unless every package in `software/default-software.json` is staged.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

export function checkPackedDefaultSoftware({
	stagedDir = path.join(PACKAGE_ROOT, "dist/default-software"),
	listPath = path.join(REPO_ROOT, "software/default-software.json"),
} = {}) {
	const stagedListPath = path.join(stagedDir, "default-software.json");
	if (!existsSync(stagedListPath)) {
		throw new Error(
			`default software is not staged at ${stagedDir}; run a full ` +
				"`pnpm build` (without AGENTOS_CI_CODE_ONLY_BUILD) before packing",
		);
	}
	const expected = readFileSync(listPath, "utf8");
	const staged = readFileSync(stagedListPath, "utf8");
	if (staged !== expected) {
		throw new Error(
			`staged default software list ${stagedListPath} differs from ${listPath}; rebuild before packing`,
		);
	}
	const names = JSON.parse(staged);
	for (const name of names) {
		const artifact = path.join(stagedDir, `${name}.aospkg`);
		if (!existsSync(artifact) || statSync(artifact).size === 0) {
			throw new Error(`default software artifact is missing or empty: ${artifact}`);
		}
	}
	return names;
}

if (
	process.argv[1] !== undefined &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	try {
		const names = checkPackedDefaultSoftware();
		console.error(`verified ${names.length} staged default software artifacts`);
	} catch (error) {
		console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
