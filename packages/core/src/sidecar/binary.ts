/**
 * Resolution of the native `agentos-sidecar` binary for published installs.
 *
 * `@rivet-dev/agentos` does not depend on the ~150 MB platform binary. It is
 * resolved in this order, and the first hit wins:
 *
 *   1. `AGENTOS_SIDECAR_BIN`, an explicit absolute path.
 *   2. An installed `@rivet-dev/agentos-sidecar-<platform>` package (or the
 *      `@rivet-dev/agentos-sidecar` bundle that depends on it) at exactly this
 *      version. Installing it explicitly supports offline and air-gapped hosts.
 *   3. A verified download cached under
 *      `$XDG_CACHE_HOME/agentos/<version>/<target>/` (default `~/.cache`).
 *   4. A download of the release asset from
 *      `https://releases.rivet.dev/agent-os/<version>/sidecar/agentos-sidecar-<target>`
 *      (`AGENTOS_SIDECAR_DOWNLOAD_URL` replaces the base URL). The bytes must
 *      match the SHA-256 digest and size that the publish workflow embeds in
 *      this package (`sidecar-checksums.json`); the server is never trusted
 *      for a checksum.
 *
 * The Rust client (`crates/client/src/sidecar_binary.rs`) uses the same cache
 * layout, lock protocol, checksum file, and download location.
 */
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, readFileSync, statSync } from "node:fs";
import {
	chmod,
	mkdir,
	open,
	readdir,
	rename,
	stat,
	unlink,
	utimes,
} from "node:fs/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const SIDECAR_BIN_ENV = "AGENTOS_SIDECAR_BIN";
export const SIDECAR_DOWNLOAD_URL_ENV = "AGENTOS_SIDECAR_DOWNLOAD_URL";
export const SIDECAR_DOWNLOAD_TIMEOUT_ENV =
	"AGENTOS_SIDECAR_DOWNLOAD_TIMEOUT_MS";
export const DEFAULT_SIDECAR_DOWNLOAD_URL =
	"https://releases.rivet.dev/agent-os";
/** Whole-download deadline. Raise it with `AGENTOS_SIDECAR_DOWNLOAD_TIMEOUT_MS`. */
export const DEFAULT_SIDECAR_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
/** A download that receives no bytes for this long fails. */
const STALL_TIMEOUT_MS = 60 * 1000;
/** A lock file whose holder has not refreshed it for this long is abandoned. */
const LOCK_STALE_MS = 30 * 1000;
const LOCK_REFRESH_MS = 5 * 1000;
const LOCK_POLL_MS = 250;
/** No published sidecar may exceed this, whatever the checksum file says. */
const MAX_SIDECAR_BYTES = 1024 * 1024 * 1024;
const BINARY_NAME = "agentos-sidecar";

export type SidecarBinaryErrorCode =
	| "override_missing"
	| "unsupported_platform"
	| "no_published_asset"
	| "not_installed"
	| "download_failed"
	| "download_timeout"
	| "size_limit"
	| "integrity_mismatch"
	| "lock_timeout"
	| "cache_io";

/**
 * The sidecar binary could not be resolved. `code` names the failure; the
 * message names the option or environment variable that fixes it.
 */
export class SidecarBinaryError extends Error {
	readonly code: SidecarBinaryErrorCode;

	constructor(code: SidecarBinaryErrorCode, message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "SidecarBinaryError";
		this.code = code;
	}
}

function offlineHint(version: string): string {
	return (
		`For offline or air-gapped installs, run npm install @rivet-dev/agentos-sidecar@${version} ` +
		`(it carries the binary for this platform) or set ${SIDECAR_BIN_ENV} to an agentos-sidecar binary.`
	);
}

interface SidecarAssetChecksum {
	sha256: string;
	size: number;
}

interface SidecarChecksums {
	version: string;
	assets: Record<string, SidecarAssetChecksum>;
}

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function packageVersion(packageRoot: string): string {
	const pkg = JSON.parse(
		readFileSync(join(packageRoot, "package.json"), "utf8"),
	) as { version?: unknown };
	if (typeof pkg.version !== "string") {
		throw new Error("@rivet-dev/agentos package.json has no version");
	}
	return pkg.version;
}

/**
 * Checksums written by the publish workflow. A source checkout carries an empty
 * placeholder, so it can resolve only an override, an installed platform
 * package, or a cache entry.
 */
function readChecksums(packageRoot: string, version: string): SidecarChecksums {
	const path = join(packageRoot, "sidecar-checksums.json");
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new SidecarBinaryError(
			"no_published_asset",
			`failed to read the agentOS sidecar checksums at ${path}: ${(error as Error).message}`,
			error,
		);
	}
	const file = parsed as Partial<SidecarChecksums>;
	const assets: Record<string, SidecarAssetChecksum> = {};
	if (
		file.version === version &&
		file.assets &&
		typeof file.assets === "object"
	) {
		for (const [target, entry] of Object.entries(file.assets)) {
			if (
				entry &&
				typeof entry.sha256 === "string" &&
				/^[0-9a-f]{64}$/.test(entry.sha256) &&
				Number.isSafeInteger(entry.size) &&
				entry.size > 0 &&
				entry.size <= MAX_SIDECAR_BYTES
			) {
				assets[target] = { sha256: entry.sha256, size: entry.size };
			}
		}
	}
	return { version, assets };
}

/** glibc or musl, mirroring npm's `libc` field. */
function detectLinuxLibc(): "glibc" | "musl" {
	const report = process.report?.getReport?.() as
		| { header?: { glibcVersionRuntime?: string } }
		| undefined;
	if (report?.header?.glibcVersionRuntime) return "glibc";
	if (
		existsSync("/lib/ld-musl-x86_64.so.1") ||
		existsSync("/lib/ld-musl-aarch64.so.1")
	) {
		return "musl";
	}
	return "glibc";
}

interface SidecarPlatform {
	/** Rust target triple used in release asset names. */
	target: string;
	/** npm platform package. */
	packageName: string;
}

let linuxLibc: "glibc" | "musl" | undefined;

export function currentSidecarPlatform(): SidecarPlatform | null {
	const { platform, arch } = process;
	if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
		linuxLibc ??= detectLinuxLibc();
		const musl = linuxLibc === "musl";
		const cpu = arch === "x64" ? "x86_64" : "aarch64";
		return {
			target: `${cpu}-unknown-linux-${musl ? "musl" : "gnu"}`,
			packageName: `@rivet-dev/agentos-sidecar-linux-${arch}-${musl ? "musl" : "gnu"}`,
		};
	}
	if (platform === "darwin" && (arch === "x64" || arch === "arm64")) {
		return {
			target: `${arch === "x64" ? "x86_64" : "aarch64"}-apple-darwin`,
			packageName: `@rivet-dev/agentos-sidecar-darwin-${arch}`,
		};
	}
	return null;
}

function resolveOverride(): string | null {
	const override = process.env[SIDECAR_BIN_ENV];
	if (!override) return null;
	if (!existsSync(override)) {
		throw new SidecarBinaryError(
			"override_missing",
			`${SIDECAR_BIN_ENV} is set to ${override} but the file does not exist`,
		);
	}
	return override;
}

/**
 * An explicitly installed platform package. Resolution starts from this package
 * and then from the working directory, so a package installed by the
 * application is found under npm, pnpm, and Yarn's node_modules layouts.
 */
function resolvePlatformPackage(
	packageRoot: string,
	platform: SidecarPlatform,
	version: string,
): string | null {
	const requirers = [
		createRequire(join(packageRoot, "package.json")),
		createRequire(join(process.cwd(), "package.json")),
	];
	// `npm install @rivet-dev/agentos-sidecar` installs the platform package as
	// its optional dependency, which strict layouts expose only to the bundle.
	for (const require of [...requirers]) {
		try {
			requirers.push(
				createRequire(
					require.resolve("@rivet-dev/agentos-sidecar/package.json"),
				),
			);
			break;
		} catch {
			// The bundle is optional.
		}
	}
	for (const require of requirers) {
		let packageJsonPath: string;
		try {
			packageJsonPath = require.resolve(`${platform.packageName}/package.json`);
		} catch {
			continue;
		}
		const installed = (
			JSON.parse(readFileSync(packageJsonPath, "utf8")) as { version?: string }
		).version;
		const binary = join(dirname(packageJsonPath), BINARY_NAME);
		if (installed !== version || !existsSync(binary)) {
			// Another agentOS version in the same tree may own this package, so a
			// mismatch falls through to the cache and download instead of failing.
			warnSkippedPlatformPackage(
				packageJsonPath,
				installed !== version
					? `${platform.packageName}@${installed} is installed, but @rivet-dev/agentos is ${version}; ` +
							`ignoring it. Install ${platform.packageName}@${version} for offline use.`
					: `${platform.packageName}@${installed} is missing ${BINARY_NAME}; ignoring it.`,
			);
			continue;
		}
		return binary;
	}
	return null;
}

const warnedPlatformPackages = new Set<string>();

function warnSkippedPlatformPackage(packageJsonPath: string, message: string) {
	if (warnedPlatformPackages.has(packageJsonPath)) return;
	warnedPlatformPackages.add(packageJsonPath);
	console.error(`[agentos] ${message}`);
}

/** `$XDG_CACHE_HOME/agentos`, else `~/.cache/agentos`. */
export function sidecarCacheRoot(): string {
	const xdg = process.env.XDG_CACHE_HOME;
	return join(
		xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache"),
		"agentos",
	);
}

function cachePaths(version: string, target: string) {
	const directory = join(sidecarCacheRoot(), version, target);
	return {
		directory,
		binary: join(directory, BINARY_NAME),
		lock: join(directory, `${BINARY_NAME}.lock`),
	};
}

/**
 * A cache entry is published only by an atomic rename after its digest and
 * size were verified, so a size check detects truncation without rehashing
 * ~150 MB on every process start.
 */
function cachedBinary(
	path: string,
	expected: SidecarAssetChecksum | undefined,
) {
	try {
		const info = statSync(path);
		if (!info.isFile()) return null;
		if (expected && info.size !== expected.size) return null;
		return path;
	} catch {
		return null;
	}
}

interface ResolutionContext {
	version: string;
	platform: SidecarPlatform;
	checksum: SidecarAssetChecksum | undefined;
	paths: ReturnType<typeof cachePaths>;
}

function localResolution(
	packageRoot: string,
): { found: string } | { context: ResolutionContext } {
	const override = resolveOverride();
	if (override) return { found: override };
	const platform = currentSidecarPlatform();
	if (!platform) {
		throw new SidecarBinaryError(
			"unsupported_platform",
			`agentOS has no sidecar binary for ${process.platform}/${process.arch}. ` +
				`Supported: linux x64/arm64 (glibc) and macOS x64/arm64. ` +
				`Set ${SIDECAR_BIN_ENV} to a locally built agentos-sidecar binary.`,
		);
	}
	const version = packageVersion(packageRoot);
	const installed = resolvePlatformPackage(packageRoot, platform, version);
	if (installed) return { found: installed };
	const checksum = readChecksums(packageRoot, version).assets[platform.target];
	const paths = cachePaths(version, platform.target);
	const cached = cachedBinary(paths.binary, checksum);
	if (cached) return { found: cached };
	return { context: { version, platform, checksum, paths } };
}

/**
 * Resolve the sidecar binary without network access: an override, an installed
 * platform package, or a cached download. Throws `SidecarBinaryError` with code
 * `not_installed` when only a download would succeed; call
 * {@link resolveSidecarBinary} to download it.
 */
export function resolvePublishedSidecarBinary(): string {
	return resolvePublishedSidecarBinaryFrom(PACKAGE_ROOT);
}

/** @internal Resolution against an explicit package root, for tests. */
export function resolvePublishedSidecarBinaryFrom(packageRoot: string): string {
	const result = localResolution(packageRoot);
	if ("found" in result) return result.found;
	throw new SidecarBinaryError(
		"not_installed",
		`the agentOS sidecar ${result.context.version} for ${result.context.platform.target} is not ` +
			`installed or cached at ${result.context.paths.binary}. Await resolveSidecarBinary() ` +
			`to download it. ${offlineHint(result.context.version)}`,
	);
}

const pendingDownloads = new Map<string, Promise<string>>();

/**
 * Resolve the sidecar binary, downloading and caching the verified release
 * asset on first use. Concurrent callers in one process share one download;
 * other processes wait on the cache lock.
 */
export async function resolveSidecarBinary(): Promise<string> {
	return resolveSidecarBinaryFrom(PACKAGE_ROOT);
}

/** @internal Resolution against an explicit package root, for tests. */
export async function resolveSidecarBinaryFrom(
	packageRoot: string,
): Promise<string> {
	const result = localResolution(packageRoot);
	if ("found" in result) return result.found;
	const { context } = result;
	const key = context.paths.binary;
	let pending = pendingDownloads.get(key);
	if (!pending) {
		pending = downloadIntoCache(context).finally(() => {
			pendingDownloads.delete(key);
		});
		pendingDownloads.set(key, pending);
	}
	return pending;
}

function downloadTimeoutMs(): number {
	const raw = process.env[SIDECAR_DOWNLOAD_TIMEOUT_ENV];
	if (raw === undefined || raw === "")
		return DEFAULT_SIDECAR_DOWNLOAD_TIMEOUT_MS;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new SidecarBinaryError(
			"download_failed",
			`${SIDECAR_DOWNLOAD_TIMEOUT_ENV} must be a positive integer number of milliseconds, got ${JSON.stringify(raw)}`,
		);
	}
	return value;
}

export function sidecarDownloadUrl(version: string, target: string): string {
	const base = (
		process.env[SIDECAR_DOWNLOAD_URL_ENV] || DEFAULT_SIDECAR_DOWNLOAD_URL
	).replace(/\/+$/, "");
	let url: URL;
	try {
		url = new URL(
			`${base}/${encodeURIComponent(version)}/sidecar/${BINARY_NAME}-${target}`,
		);
	} catch (error) {
		throw new SidecarBinaryError(
			"download_failed",
			`${SIDECAR_DOWNLOAD_URL_ENV} is not a valid URL: ${JSON.stringify(base)}`,
			error,
		);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new SidecarBinaryError(
			"download_failed",
			`${SIDECAR_DOWNLOAD_URL_ENV} must be an http(s) URL, got ${url.protocol}`,
		);
	}
	return url.href;
}

async function downloadIntoCache(context: ResolutionContext): Promise<string> {
	const { version, platform, checksum, paths } = context;
	if (!checksum) {
		throw new SidecarBinaryError(
			"no_published_asset",
			`no published agentOS sidecar ${version} exists for ${platform.target}, so it cannot be ` +
				`downloaded. ${offlineHint(version)}`,
		);
	}
	const timeoutMs = downloadTimeoutMs();
	const url = sidecarDownloadUrl(version, platform.target);
	try {
		await mkdir(paths.directory, { recursive: true });
	} catch (error) {
		throw new SidecarBinaryError(
			"cache_io",
			`failed to create the agentOS sidecar cache ${paths.directory}: ${(error as Error).message}. ` +
				`Set XDG_CACHE_HOME to a writable directory. ${offlineHint(version)}`,
			error,
		);
	}
	const release = await acquireCacheLock(paths, checksum, timeoutMs);
	if (release === null) return paths.binary;
	try {
		// Another process may have finished between our check and the lock.
		if (cachedBinary(paths.binary, checksum)) return paths.binary;
		await removeAbandonedPartials(paths.directory);
		console.error(
			`[agentos] downloading sidecar ${version} for ${platform.target} ` +
				`(${(checksum.size / 1024 / 1024).toFixed(1)} MiB) from ${url}`,
		);
		await downloadVerified(version, url, paths, checksum, timeoutMs);
		console.error(`[agentos] cached verified sidecar at ${paths.binary}`);
		return paths.binary;
	} finally {
		await release();
	}
}

/**
 * Cross-process lock: the holder creates the lock file exclusively and keeps
 * its mtime fresh. A waiter returns `null` once the verified binary appears and
 * removes a lock its holder stopped refreshing. The Rust client uses the same
 * file and protocol.
 */
async function acquireCacheLock(
	paths: ReturnType<typeof cachePaths>,
	checksum: SidecarAssetChecksum,
	timeoutMs: number,
): Promise<(() => Promise<void>) | null> {
	const deadline = Date.now() + timeoutMs + LOCK_STALE_MS;
	for (;;) {
		try {
			const handle = await open(paths.lock, "wx");
			await handle.writeFile(`${process.pid}\n`);
			await handle.close();
			const refresh = setInterval(() => {
				const now = new Date();
				utimes(paths.lock, now, now).catch((error: unknown) => {
					console.error(
						`[agentos] failed to refresh sidecar cache lock ${paths.lock}: ${(error as Error).message}`,
					);
				});
			}, LOCK_REFRESH_MS);
			refresh.unref();
			return async () => {
				clearInterval(refresh);
				try {
					await unlink(paths.lock);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
						console.error(
							`[agentos] failed to remove sidecar cache lock ${paths.lock}: ${(error as Error).message}`,
						);
					}
				}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw new SidecarBinaryError(
					"cache_io",
					`failed to create the agentOS sidecar cache lock ${paths.lock}: ${(error as Error).message}`,
					error,
				);
			}
		}
		if (cachedBinary(paths.binary, checksum)) return null;
		try {
			const lock = await stat(paths.lock);
			if (Date.now() - lock.mtimeMs > LOCK_STALE_MS) {
				await unlink(paths.lock).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") throw error;
				});
				continue;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw new SidecarBinaryError(
					"cache_io",
					`failed to inspect the agentOS sidecar cache lock ${paths.lock}: ${(error as Error).message}`,
					error,
				);
			}
			continue;
		}
		if (Date.now() > deadline) {
			throw new SidecarBinaryError(
				"lock_timeout",
				`timed out after ${timeoutMs + LOCK_STALE_MS} ms waiting for another process to download ` +
					`the agentOS sidecar into ${paths.directory}. Raise ${SIDECAR_DOWNLOAD_TIMEOUT_ENV} or ` +
					`remove ${paths.lock} if no agentOS process is running.`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
	}
}

/**
 * GET `url` with Node's http(s) client, following up to five redirects. Not
 * `fetch`: Node 22's bundled undici can crash the process with an uncatchable
 * assertion when a server closes the socket while a large body is paused for
 * backpressure.
 */
function openResponse(
	url: string,
	signal: AbortSignal,
	redirectsLeft = 5,
): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		const target = new URL(url);
		const get = target.protocol === "https:" ? httpsGet : httpGet;
		const request = get(target, { signal }, (response) => {
			const status = response.statusCode ?? 0;
			const location = response.headers.location;
			if (status >= 300 && status < 400 && location) {
				response.resume();
				const next = new URL(location, target);
				if (
					redirectsLeft === 0 ||
					(next.protocol !== "https:" && next.protocol !== "http:") ||
					(target.protocol === "https:" && next.protocol !== "https:")
				) {
					reject(new Error(`refused redirect to ${next.href}`));
					return;
				}
				openResponse(next.href, signal, redirectsLeft - 1).then(
					resolve,
					reject,
				);
				return;
			}
			resolve(response);
		});
		request.on("error", reject);
	});
}

async function downloadVerified(
	version: string,
	url: string,
	paths: ReturnType<typeof cachePaths>,
	checksum: SidecarAssetChecksum,
	timeoutMs: number,
): Promise<void> {
	const temporary = join(
		paths.directory,
		`.${BINARY_NAME}.${randomUUID()}.partial`,
	);
	const controller = new AbortController();
	let failure: SidecarBinaryError | null = null;
	const fail = (error: SidecarBinaryError) => {
		failure ??= error;
		controller.abort(error);
	};
	const deadline = setTimeout(
		() =>
			fail(
				new SidecarBinaryError(
					"download_timeout",
					`downloading the agentOS sidecar from ${url} exceeded ${timeoutMs} ms. ` +
						`Raise ${SIDECAR_DOWNLOAD_TIMEOUT_ENV}. ${offlineHint(version)}`,
				),
			),
		timeoutMs,
	);
	let stall: NodeJS.Timeout | undefined;
	const armStall = () => {
		if (stall) clearTimeout(stall);
		stall = setTimeout(
			() =>
				fail(
					new SidecarBinaryError(
						"download_timeout",
						`downloading the agentOS sidecar from ${url} received no data for ${STALL_TIMEOUT_MS} ms. ${offlineHint(version)}`,
					),
				),
			STALL_TIMEOUT_MS,
		);
	};
	const downloadFailed = (error: unknown) =>
		failure ??
		(error instanceof SidecarBinaryError
			? error
			: new SidecarBinaryError(
					"download_failed",
					`failed to download the agentOS sidecar from ${url}: ${(error as Error).message}. ${offlineHint(version)}`,
					error,
				));
	let published = false;
	try {
		armStall();
		let response: IncomingMessage;
		try {
			response = await openResponse(url, controller.signal);
		} catch (error) {
			throw downloadFailed(error);
		}
		if (response.statusCode !== 200) {
			response.resume();
			throw new SidecarBinaryError(
				"download_failed",
				`failed to download the agentOS sidecar from ${url}: HTTP ${response.statusCode}. ${offlineHint(version)}`,
			);
		}
		const declared = response.headers["content-length"];
		if (declared !== undefined && Number(declared) !== checksum.size) {
			response.destroy();
			throw new SidecarBinaryError(
				"integrity_mismatch",
				`the agentOS sidecar at ${url} is ${declared} bytes, expected ${checksum.size}`,
			);
		}
		const hash = createHash("sha256");
		let received = 0;
		const meter = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				armStall();
				received += chunk.byteLength;
				if (received > checksum.size) {
					callback(
						new SidecarBinaryError(
							"size_limit",
							`the agentOS sidecar at ${url} exceeded its published size of ${checksum.size} bytes`,
						),
					);
					return;
				}
				hash.update(chunk);
				callback(null, chunk);
			},
		});
		try {
			await pipeline(
				response,
				meter,
				createWriteStream(temporary, { flags: "wx", mode: 0o700 }),
				{ signal: controller.signal },
			);
		} catch (error) {
			throw downloadFailed(error);
		}
		const digest = hash.digest("hex");
		if (received !== checksum.size || digest !== checksum.sha256) {
			throw new SidecarBinaryError(
				"integrity_mismatch",
				`the agentOS sidecar downloaded from ${url} failed verification: got ${received} bytes ` +
					`with sha256 ${digest}, expected ${checksum.size} bytes with sha256 ${checksum.sha256}. ` +
					"The download was discarded.",
			);
		}
		const handle = await open(temporary, "r+");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
		await chmod(temporary, 0o755);
		await rename(temporary, paths.binary);
		published = true;
	} catch (error) {
		if (error instanceof SidecarBinaryError) throw error;
		throw new SidecarBinaryError(
			"cache_io",
			`failed to write the agentOS sidecar into ${paths.directory}: ${(error as Error).message}`,
			error,
		);
	} finally {
		clearTimeout(deadline);
		if (stall) clearTimeout(stall);
		if (!published) {
			await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") {
					console.error(
						`[agentos] failed to remove partial sidecar download ${temporary}: ${error.message}`,
					);
				}
			});
		}
	}
}

/**
 * Remove downloads that a crashed process left behind. Only the lock holder
 * calls this, so no other process is writing them.
 */
async function removeAbandonedPartials(directory: string): Promise<void> {
	for (const entry of await readdir(directory)) {
		if (!entry.startsWith(`.${BINARY_NAME}.`) || !entry.endsWith(".partial")) {
			continue;
		}
		await unlink(join(directory, entry)).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") {
					console.error(
						`[agentos] failed to remove abandoned sidecar download ${entry}: ${error.message}`,
					);
				}
			},
		);
	}
}
