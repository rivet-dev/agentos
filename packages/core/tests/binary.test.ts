import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	currentSidecarPlatform,
	resolvePublishedSidecarBinary,
	resolvePublishedSidecarBinaryFrom,
	resolveSidecarBinaryFrom,
	SidecarBinaryError,
} from "../src/sidecar/binary.js";

const VERSION = "9.8.7-test";
const platform = currentSidecarPlatform();
const BINARY = Buffer.from("#!/bin/sh\necho agentos-sidecar test binary\n");
const DIGEST = createHash("sha256").update(BINARY).digest("hex");

let root: string;
let packageRoot: string;
let cacheRoot: string;

function writePackage(
	assets: Record<string, { sha256: string; size: number }>,
) {
	writeFileSync(
		join(packageRoot, "package.json"),
		JSON.stringify({ name: "@rivet-dev/agentos", version: VERSION }),
	);
	writeFileSync(
		join(packageRoot, "sidecar-checksums.json"),
		JSON.stringify({ version: VERSION, assets }),
	);
}

function publishedAssets() {
	if (!platform) throw new Error("unsupported test platform");
	return { [platform.target]: { sha256: DIGEST, size: BINARY.length } };
}

function cachedPath() {
	if (!platform) throw new Error("unsupported test platform");
	return join(
		cacheRoot,
		"agentos",
		VERSION,
		platform.target,
		"agentos-sidecar",
	);
}

async function expectCode(promise: Promise<unknown>, code: string) {
	const error = await promise.then(
		() => {
			throw new Error(`expected SidecarBinaryError ${code}`);
		},
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(SidecarBinaryError);
	expect((error as SidecarBinaryError).code).toBe(code);
	return error as SidecarBinaryError;
}

/** Serves `body` for every request and counts them. */
async function serve(
	body: (request: number) => {
		status?: number;
		data: Buffer;
		length?: boolean;
	},
) {
	let requests = 0;
	const server: Server = createServer((_req, res) => {
		requests++;
		const reply = body(requests);
		res.statusCode = reply.status ?? 200;
		if (reply.length === false) {
			// Chunked encoding: no content-length for the client to pre-check.
			res.write(reply.data);
			res.end();
			return;
		}
		res.setHeader("content-length", reply.data.length);
		res.end(reply.data);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	vi.stubEnv(
		"AGENTOS_SIDECAR_DOWNLOAD_URL",
		`http://127.0.0.1:${port}/agent-os/`,
	);
	return {
		requests: () => requests,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "agentos-sidecar-resolve-"));
	packageRoot = join(root, "package");
	cacheRoot = join(root, "cache");
	mkdirSync(packageRoot);
	vi.stubEnv("AGENTOS_SIDECAR_BIN", "");
	vi.stubEnv("XDG_CACHE_HOME", cacheRoot);
	vi.stubEnv("AGENTOS_SIDECAR_DOWNLOAD_URL", "http://127.0.0.1:9/unreachable");
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

describe("agentOS sidecar binary resolution", () => {
	test("honors AGENTOS_SIDECAR_BIN when the file exists", () => {
		const binaryPath = join(root, "agentos-sidecar");
		writeFileSync(binaryPath, "#!/bin/sh\n", { mode: 0o755 });
		vi.stubEnv("AGENTOS_SIDECAR_BIN", binaryPath);
		expect(resolvePublishedSidecarBinary()).toBe(binaryPath);
	});

	test("rejects a missing AGENTOS_SIDECAR_BIN override", () => {
		vi.stubEnv("AGENTOS_SIDECAR_BIN", join(root, "missing"));
		expect(() => resolvePublishedSidecarBinary()).toThrow(
			/AGENTOS_SIDECAR_BIN is set to .* but the file does not exist/,
		);
	});
});

describe.skipIf(platform === null)(
	"agentOS sidecar platform package and download",
	() => {
		function installPlatformPackage(version: string) {
			if (!platform) throw new Error("unsupported test platform");
			const dir = join(
				packageRoot,
				"node_modules",
				...platform.packageName.split("/"),
			);
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({ name: platform.packageName, version }),
			);
			writeFileSync(join(dir, "agentos-sidecar"), BINARY, { mode: 0o755 });
			return join(dir, "agentos-sidecar");
		}

		test("prefers an explicitly installed platform package at the same version", async () => {
			writePackage(publishedAssets());
			const installed = installPlatformPackage(VERSION);
			expect(resolvePublishedSidecarBinaryFrom(packageRoot)).toBe(installed);
			await expect(resolveSidecarBinaryFrom(packageRoot)).resolves.toBe(
				installed,
			);
		});

		test("ignores an installed platform package at another version", async () => {
			writePackage(publishedAssets());
			installPlatformPackage("1.0.0");
			const server = await serve(() => ({ data: BINARY }));
			const stderr = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);
			try {
				await expect(resolveSidecarBinaryFrom(packageRoot)).resolves.toBe(
					cachedPath(),
				);
				expect(stderr.mock.calls.flat().join("\n")).toMatch(
					/agentos-sidecar-.*@1\.0\.0 is installed, but @rivet-dev\/agentos is 9\.8\.7-test; ignoring it/,
				);
			} finally {
				stderr.mockRestore();
				await server.close();
			}
		});

		test("reports the offline options when nothing is installed or published", async () => {
			writePackage({});
			expect(() => resolvePublishedSidecarBinaryFrom(packageRoot)).toThrow(
				/resolveSidecarBinary\(\)/,
			);
			const error = await expectCode(
				resolveSidecarBinaryFrom(packageRoot),
				"no_published_asset",
			);
			expect(error.message).toContain("AGENTOS_SIDECAR_BIN");
			expect(error.message).toContain(
				"npm install @rivet-dev/agentos-sidecar@",
			);
		});

		test("downloads, verifies, and caches once, then resolves from the cache", async () => {
			writePackage(publishedAssets());
			const server = await serve(() => ({ data: BINARY }));
			const stderr = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);
			try {
				const [first, concurrent] = await Promise.all([
					resolveSidecarBinaryFrom(packageRoot),
					resolveSidecarBinaryFrom(packageRoot),
				]);
				expect(first).toBe(cachedPath());
				expect(concurrent).toBe(cachedPath());
				expect(server.requests()).toBe(1);
				expect(readFileSync(first)).toEqual(BINARY);
				expect(statSync(first).mode & 0o777).toBe(0o755);
				expect(readdirSync(join(cachedPath(), ".."))).toEqual([
					"agentos-sidecar",
				]);

				expect(resolvePublishedSidecarBinaryFrom(packageRoot)).toBe(
					cachedPath(),
				);
				await expect(resolveSidecarBinaryFrom(packageRoot)).resolves.toBe(
					cachedPath(),
				);
				expect(server.requests()).toBe(1);
			} finally {
				stderr.mockRestore();
				await server.close();
			}
		});

		test("survives a server that closes the connection after a large body", async () => {
			const body = randomBytes(32 * 1024 * 1024);
			writePackage({
				[platform?.target ?? ""]: {
					sha256: createHash("sha256").update(body).digest("hex"),
					size: body.length,
				},
			});
			const server = createNetServer((socket) => {
				socket.once("data", () => {
					socket.write(
						`HTTP/1.0 200 OK\r\ncontent-length: ${body.length}\r\n\r\n`,
					);
					socket.end(body);
				});
			});
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const { port } = server.address() as AddressInfo;
			vi.stubEnv("AGENTOS_SIDECAR_DOWNLOAD_URL", `http://127.0.0.1:${port}`);
			mkdirSync(join(cachedPath(), ".."), { recursive: true });
			const abandoned = join(
				cachedPath(),
				"..",
				".agentos-sidecar.crashed.partial",
			);
			writeFileSync(abandoned, "partial");
			const stderr = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);
			try {
				await expect(resolveSidecarBinaryFrom(packageRoot)).resolves.toBe(
					cachedPath(),
				);
				expect(readFileSync(cachedPath()).equals(body)).toBe(true);
				expect(existsSync(abandoned)).toBe(false);
			} finally {
				stderr.mockRestore();
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		});

		test("discards a tampered download with a typed integrity error", async () => {
			writePackage(publishedAssets());
			const tampered = Buffer.from(BINARY);
			tampered[tampered.length - 2] ^= 1;
			const server = await serve(() => ({ data: tampered }));
			const stderr = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);
			try {
				const error = await expectCode(
					resolveSidecarBinaryFrom(packageRoot),
					"integrity_mismatch",
				);
				expect(error.message).toContain(DIGEST);
				expect(existsSync(cachedPath())).toBe(false);
				expect(readdirSync(join(cachedPath(), ".."))).toEqual([]);
			} finally {
				stderr.mockRestore();
				await server.close();
			}
		});

		test("stops a download that exceeds the published size", async () => {
			writePackage(publishedAssets());
			const server = await serve(() => ({
				data: Buffer.concat([BINARY, Buffer.alloc(4096)]),
				length: false,
			}));
			const stderr = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);
			try {
				await expectCode(resolveSidecarBinaryFrom(packageRoot), "size_limit");
				expect(readdirSync(join(cachedPath(), ".."))).toEqual([]);
			} finally {
				stderr.mockRestore();
				await server.close();
			}
		});

		test("reports HTTP failures with the offline options", async () => {
			writePackage(publishedAssets());
			const server = await serve(() => ({
				status: 404,
				data: Buffer.from("missing"),
			}));
			const stderr = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);
			try {
				const error = await expectCode(
					resolveSidecarBinaryFrom(packageRoot),
					"download_failed",
				);
				expect(error.message).toContain("HTTP 404");
				expect(error.message).toContain("AGENTOS_SIDECAR_BIN");
			} finally {
				stderr.mockRestore();
				await server.close();
			}
		});

		test("waits for another process's download instead of racing it", async () => {
			writePackage(publishedAssets());
			const server = await serve(() => ({ data: BINARY }));
			const lock = `${cachedPath()}.lock`;
			mkdirSync(join(cachedPath(), ".."), { recursive: true });
			writeFileSync(lock, "1\n");
			try {
				const pending = resolveSidecarBinaryFrom(packageRoot);
				await new Promise((resolve) => setTimeout(resolve, 600));
				writeFileSync(cachedPath(), BINARY, { mode: 0o755 });
				await expect(pending).resolves.toBe(cachedPath());
				expect(server.requests()).toBe(0);
				expect(existsSync(lock)).toBe(true);
			} finally {
				await server.close();
			}
		});

		test("takes over a lock whose holder stopped refreshing it", async () => {
			writePackage(publishedAssets());
			const server = await serve(() => ({ data: BINARY }));
			const lock = `${cachedPath()}.lock`;
			mkdirSync(join(cachedPath(), ".."), { recursive: true });
			writeFileSync(lock, "1\n");
			const old = new Date(Date.now() - 60_000);
			utimesSync(lock, old, old);
			const stderr = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);
			try {
				await expect(resolveSidecarBinaryFrom(packageRoot)).resolves.toBe(
					cachedPath(),
				);
				expect(server.requests()).toBe(1);
				expect(existsSync(lock)).toBe(false);
			} finally {
				stderr.mockRestore();
				await server.close();
			}
		});
	},
);
