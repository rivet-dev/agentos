/**
 * Native sidecar release assets and the checksums the clients verify them with.
 *
 * `@rivet-dev/agentos` and the `agentos-client` crate no longer bundle the
 * native binary. On first use they download
 * `https://releases.rivet.dev/agent-os/<version>/sidecar/agentos-sidecar-<target>`
 * and accept it only if its SHA-256 digest and size match the
 * `sidecar-checksums.json` written here into each package before it is packed.
 * The server's own `SHA256SUMS` exists for humans and the re-run guard; clients
 * never read it.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** npm platform package suffix -> Rust target triple used in asset names. */
export const SIDECAR_PLATFORM_TARGETS: Readonly<Record<string, string>> = {
	"linux-x64-gnu": "x86_64-unknown-linux-gnu",
	"linux-arm64-gnu": "aarch64-unknown-linux-gnu",
	"darwin-x64": "x86_64-apple-darwin",
	"darwin-arm64": "aarch64-apple-darwin",
};

/** Committed placeholders the publish workflow overwrites. */
export const SIDECAR_CHECKSUM_FILES = [
	"packages/core/sidecar-checksums.json",
	"crates/client/sidecar-checksums.json",
] as const;

const MAX_SIDECAR_BYTES = 1024 * 1024 * 1024;

export interface SidecarChecksums {
	version: string;
	assets: Record<string, { sha256: string; size: number }>;
}

function targetFor(platform: string): string {
	const target = SIDECAR_PLATFORM_TARGETS[platform];
	if (!target) throw new Error(`No release target is known for sidecar platform ${platform}`);
	return target;
}

async function sha256(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

/** The binary built for `platform`, as the `sidecar-<platform>` workflow artifact. */
async function artifactBinary(artifactsDir: string, platform: string): Promise<string> {
	const path = join(resolve(artifactsDir), `sidecar-${platform}`, "agentos-sidecar");
	const info = await lstat(path);
	if (!info.isFile() || info.size === 0 || info.size > MAX_SIDECAR_BYTES) {
		throw new Error(`Sidecar artifact ${path} must be a regular file of 1 byte to 1 GiB`);
	}
	return path;
}

export async function computeSidecarChecksums(
	artifactsDir: string,
	platforms: readonly string[],
	version: string,
): Promise<SidecarChecksums> {
	if (platforms.length === 0) throw new Error("No sidecar platforms to checksum");
	const assets: SidecarChecksums["assets"] = {};
	for (const platform of [...platforms].sort()) {
		const path = await artifactBinary(artifactsDir, platform);
		assets[targetFor(platform)] = {
			sha256: await sha256(path),
			size: (await lstat(path)).size,
		};
	}
	return { version, assets };
}

/** Write the checksum file into every package that downloads the sidecar. */
export async function writeSidecarChecksums(
	repoRoot: string,
	checksums: SidecarChecksums,
): Promise<string[]> {
	const content = `${JSON.stringify(checksums, null, "\t")}\n`;
	const written: string[] = [];
	for (const file of SIDECAR_CHECKSUM_FILES) {
		const path = join(repoRoot, file);
		await writeFile(path, content);
		written.push(path);
	}
	return written;
}

/** Fail a publish whose package would carry no or stale checksums. */
export async function assertSidecarChecksums(
	path: string,
	version: string,
	platforms: readonly string[],
): Promise<void> {
	const file = JSON.parse(await readFile(path, "utf8")) as Partial<SidecarChecksums>;
	if (file.version !== version || !file.assets || typeof file.assets !== "object") {
		throw new Error(`${path} does not carry sidecar checksums for ${version}`);
	}
	for (const platform of platforms) {
		const entry = file.assets[targetFor(platform)];
		if (!entry || !/^[0-9a-f]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size <= 0) {
			throw new Error(`${path} has no valid sidecar checksum for ${platform}`);
		}
	}
}

/**
 * Stage `agentos-sidecar-<target>` release assets plus a `SHA256SUMS` listing
 * from the workflow's `sidecar-<platform>` artifacts.
 */
export async function stageSidecarAssets(
	artifactsDir: string,
	outputDir: string,
	platforms: readonly string[],
	version: string,
): Promise<SidecarChecksums> {
	const out = resolve(outputDir);
	await mkdir(out, { recursive: true });
	const checksums = await computeSidecarChecksums(artifactsDir, platforms, version);
	for (const platform of platforms) {
		const destination = join(out, `agentos-sidecar-${targetFor(platform)}`);
		await copyFile(await artifactBinary(artifactsDir, platform), destination);
		await chmod(destination, 0o755);
	}
	const sums = Object.entries(checksums.assets)
		.map(([target, { sha256 }]) => `${sha256}  agentos-sidecar-${target}\n`)
		.join("");
	await writeFile(join(out, "SHA256SUMS"), sums);
	return checksums;
}
