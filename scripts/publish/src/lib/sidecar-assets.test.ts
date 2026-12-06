import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	assertSidecarChecksums,
	SIDECAR_CHECKSUM_FILES,
	stageSidecarAssets,
	writeSidecarChecksums,
} from "./sidecar-assets.js";

test("stages target-named assets whose checksums the packages embed", async () => {
	const root = mkdtempSync(join(tmpdir(), "sidecar-assets-"));
	try {
		const platforms = ["linux-x64-gnu", "darwin-arm64"];
		for (const platform of platforms) {
			mkdirSync(join(root, "artifacts", `sidecar-${platform}`), { recursive: true });
			writeFileSync(join(root, "artifacts", `sidecar-${platform}`, "agentos-sidecar"), `binary ${platform}`);
		}
		const checksums = await stageSidecarAssets(join(root, "artifacts"), join(root, "out"), platforms, "1.2.3");
		const linux = join(root, "out", "agentos-sidecar-x86_64-unknown-linux-gnu");
		assert.equal(readFileSync(linux, "utf8"), "binary linux-x64-gnu");
		assert.equal(statSync(linux).mode & 0o777, 0o755);
		const digest = createHash("sha256").update("binary linux-x64-gnu").digest("hex");
		assert.deepEqual(checksums.assets["x86_64-unknown-linux-gnu"], { sha256: digest, size: 20 });
		assert.match(
			readFileSync(join(root, "out", "SHA256SUMS"), "utf8"),
			new RegExp(`^${digest}  agentos-sidecar-x86_64-unknown-linux-gnu$`, "m"),
		);

		for (const file of SIDECAR_CHECKSUM_FILES) mkdirSync(join(root, file, ".."), { recursive: true });
		const [written] = await writeSidecarChecksums(root, checksums);
		await assertSidecarChecksums(written, "1.2.3", platforms);
		await assert.rejects(assertSidecarChecksums(written, "1.2.4", platforms), /does not carry/);
		await assert.rejects(assertSidecarChecksums(written, "1.2.3", ["linux-arm64-gnu"]), /linux-arm64-gnu/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("committed placeholders carry no checksums", () => {
	const repo = join(import.meta.dirname, "../../../..");
	for (const file of SIDECAR_CHECKSUM_FILES) {
		assert.deepEqual(JSON.parse(readFileSync(join(repo, file), "utf8")), { version: "0.0.1", assets: {} });
	}
});
