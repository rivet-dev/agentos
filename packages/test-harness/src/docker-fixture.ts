/**
 * Host-side test fixtures in Docker.
 *
 * A test that compares agentOS with a real host program (an SSH or Git server,
 * an HTTP/3 proxy, a native reference interpreter or editor) runs that program
 * in a pinned Docker image built from a checked-in context directory, never raw
 * on the machine running the tests. Docker is required: a missing daemon is a
 * hard failure, never a skip.
 *
 * Each container gets a unique name, publishes ports only on an ephemeral
 * 127.0.0.1 port, has bounded memory, process count and lifetime, and is
 * removed on stop, on readiness failure, on timeout and on process exit.
 *
 * This module imports only Node built-ins so CI can run it directly to prebuild
 * images: `node packages/test-harness/src/docker-fixture.ts build <context>...`.
 */
import {
	type ChildProcessWithoutNullStreams,
	spawn,
	spawnSync,
} from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_LABEL = "dev.rivet.agentos.test-fixture";
const DEFAULT_LIFETIME_SECONDS = 900;
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_BUILD_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024;

export interface DockerFixtureMount {
	/** Absolute host path. */
	source: string;
	/** Absolute path inside the container. */
	target: string;
	readOnly?: boolean;
}

export interface DockerFixturePort {
	/** Container port, published on an ephemeral 127.0.0.1 host port. */
	port: number;
	protocol?: "tcp" | "udp";
}

interface DockerContainerOptions {
	/** Directory containing the fixture's Dockerfile and build inputs. */
	context: string;
	/** Short label used in the container name and diagnostics. */
	label: string;
	/** Program and arguments to run; the image must provide coreutils `timeout`. */
	command: string[];
	env?: Record<string, string>;
	mounts?: DockerFixtureMount[];
	/** `uid:gid` to run as; see `hostUser()`. Defaults to the image's user. */
	user?: string;
	workdir?: string;
	/**
	 * Share the host network namespace. Use only when the fixture must reach a
	 * server the test itself runs on host loopback; bind it to 127.0.0.1.
	 */
	hostNetwork?: boolean;
	memory?: string;
	pidsLimit?: number;
}

export interface DockerFixtureOptions extends DockerContainerOptions {
	/** Ports to publish on 127.0.0.1. Ignored with `hostNetwork`. */
	publish?: DockerFixturePort[];
	/** Hard cap on the container's lifetime. Default 900 seconds. */
	lifetimeSeconds?: number;
	/** Probe retried until it resolves or `readyTimeoutMs` passes. */
	ready: (fixture: DockerFixture) => Promise<void>;
	readyTimeoutMs?: number;
}

export interface DockerCommandOptions extends DockerContainerOptions {
	/** Bytes written to the command's stdin. */
	input?: string | Uint8Array;
	timeoutMs?: number;
	maxBuffer?: number;
}

export interface DockerFixtureExecOptions {
	user?: string;
	env?: Record<string, string>;
	workdir?: string;
	input?: string | Uint8Array;
	timeoutMs?: number;
	maxBuffer?: number;
}

export interface DockerCommandResult {
	status: number;
	stdout: Buffer;
	stderr: Buffer;
}

export interface DockerFixture {
	readonly name: string;
	readonly image: string;
	/** Host port published for a container port (127.0.0.1). */
	hostPort(port: number, protocol?: "tcp" | "udp"): number;
	/** Run a command in the container and return its exit status and output. */
	run(
		args: string[],
		options?: DockerFixtureExecOptions,
	): Promise<DockerCommandResult>;
	/** Like `run`, but rejects on a non-zero exit and returns stdout. */
	exec(args: string[], options?: DockerFixtureExecOptions): Promise<Buffer>;
	/** Start a streaming command in the container with stdin open. */
	spawn(
		args: string[],
		options?: Omit<
			DockerFixtureExecOptions,
			"input" | "timeoutMs" | "maxBuffer"
		>,
	): ChildProcessWithoutNullStreams;
	/** Remove the container. Safe to call more than once. */
	stop(): Promise<void>;
}

const liveContainers = new Set<string>();
let exitHookInstalled = false;
let dockerChecked = false;

/** `uid:gid` of this process, so files a fixture writes stay owned by the test. */
export function hostUser(): string {
	return `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
}

function installExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.once("exit", () => {
		for (const name of liveContainers) {
			const result = spawnSync("docker", ["rm", "--force", name], {
				encoding: "utf8",
				timeout: 15_000,
			});
			if (result.status !== 0) {
				process.stderr.write(
					`failed to remove Docker test fixture ${name} at exit: ${result.error?.message ?? result.stderr}\n`,
				);
			}
		}
	});
}

function removeContainer(name: string): void {
	const removed = spawnSync("docker", ["rm", "--force", name], {
		encoding: "utf8",
		timeout: 30_000,
	});
	if (removed.status !== 0 && !/No such container/i.test(removed.stderr)) {
		throw new Error(
			`failed to remove Docker test fixture ${name}: ${removed.error?.message ?? removed.stderr.trim()}`,
		);
	}
}

/** Throw a clear error unless the Docker CLI can reach a daemon. */
export function requireDocker(purpose = "This test"): void {
	if (dockerChecked) return;
	const result = spawnSync(
		"docker",
		["version", "--format", "{{.Server.Version}}"],
		{
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	if (result.error || result.status !== 0) {
		const detail = result.error?.message ?? result.stderr.trim();
		throw new Error(
			`${purpose} runs its host-side program in Docker, but Docker is unavailable (${detail}). ` +
				"Install Docker and make sure this user can reach the daemon (for example through the docker group). " +
				"Host-side fixtures never run raw on the host, and this test does not skip.",
		);
	}
	dockerChecked = true;
}

function contextFiles(directory: string, root = directory): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) files.push(...contextFiles(path, root));
		else if (entry.isFile()) files.push(relative(root, path));
		else
			throw new Error(
				`Docker fixture context ${root} contains unsupported entry ${path}`,
			);
	}
	return files.sort();
}

/** Content-addressed image tag, so concurrent runs of different revisions never share a tag. */
export function dockerFixtureImageTag(context: string): string {
	const directory = realpathSync(context);
	const hash = createHash("sha256");
	for (const file of contextFiles(directory)) {
		hash.update(`${file}\0`);
		hash.update(readFileSync(join(directory, file)));
		hash.update("\0");
	}
	const name = basename(directory)
		.toLowerCase()
		.replace(/[^a-z0-9_.-]/g, "-");
	return `agentos-test-fixture-${name}:${hash.digest("hex").slice(0, 16)}`;
}

/** Run a Docker CLI command; resolves with its status and output, never on a spawn error. */
function runDocker(
	args: string[],
	options: {
		input?: string | Uint8Array;
		timeoutMs?: number;
		maxBuffer?: number;
	} = {},
	onTimeout?: () => void,
): Promise<DockerCommandResult> {
	const timeoutMs = options.timeoutMs ?? 30_000;
	const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
	return new Promise((resolvePromise, reject) => {
		const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let size = 0;
		let failure: Error | undefined;
		const fail = (error: Error) => {
			if (failure) return;
			failure = error;
			child.kill("SIGKILL");
		};
		const collect = (target: Buffer[]) => (chunk: Buffer) => {
			size += chunk.length;
			if (size > maxBuffer) {
				fail(
					new Error(
						`docker ${args[0]} output exceeded ${maxBuffer} bytes; raise maxBuffer`,
					),
				);
				return;
			}
			target.push(chunk);
		};
		child.stdout.on("data", collect(stdout));
		child.stderr.on("data", collect(stderr));
		const timer = setTimeout(() => {
			onTimeout?.();
			fail(
				new Error(`docker ${args[0]} exceeded ${timeoutMs}ms; raise timeoutMs`),
			);
		}, timeoutMs);
		child.once("error", (error) => fail(error));
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			if (failure) {
				reject(failure);
				return;
			}
			resolvePromise({
				status: code ?? (signal ? 128 : 1),
				stdout: Buffer.concat(stdout),
				stderr: Buffer.concat(stderr),
			});
		});
		child.stdin.on("error", () => {
			// The command may exit without reading stdin; its status reports the outcome.
		});
		child.stdin.end(options.input ?? undefined);
	});
}

function checked(
	args: string[],
	result: DockerCommandResult,
): DockerCommandResult {
	if (result.status !== 0) {
		throw new Error(
			`\`${args.join(" ")}\` in Docker exited ${result.status}: ${result.stderr.toString("utf8").trim()}`,
		);
	}
	return result;
}

/** Build the fixture image unless an image for this exact context already exists. */
export async function ensureDockerFixtureImage(
	context: string,
	timeoutMs = DEFAULT_BUILD_TIMEOUT_MS,
): Promise<string> {
	requireDocker(`Docker fixture ${context}`);
	const tag = dockerFixtureImageTag(context);
	const inspect = spawnSync(
		"docker",
		["image", "inspect", "--format", "{{.Id}}", tag],
		{
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	if (inspect.status === 0) return tag;
	const args = [
		"buildx",
		"build",
		"--load",
		"--tag",
		tag,
		"--label",
		`${FIXTURE_LABEL}=1`,
		context,
	];
	process.stderr.write(`building Docker test fixture ${tag} from ${context}\n`);
	const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.on("data", (chunk) => process.stderr.write(chunk));
	child.stderr.on("data", (chunk) => process.stderr.write(chunk));
	const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
	try {
		const [code, signal] = await new Promise<
			[number | null, NodeJS.Signals | null]
		>((done, fail) => {
			child.once("error", fail);
			child.once("exit", (exitCode, exitSignal) =>
				done([exitCode, exitSignal]),
			);
		});
		if (code !== 0) {
			throw new Error(
				`building Docker test fixture ${tag} failed (exit ${code ?? signal}); limit ${timeoutMs}ms`,
			);
		}
	} finally {
		clearTimeout(timer);
	}
	return tag;
}

function containerName(label: string): string {
	return `agentos-fixture-${label}-${process.pid}-${randomBytes(4).toString("hex")}`;
}

function containerArgs(
	name: string,
	options: DockerContainerOptions,
	publish: DockerFixturePort[] = [],
): string[] {
	const args = [
		"--init",
		"--pull=never",
		"--name",
		name,
		"--label",
		`${FIXTURE_LABEL}=1`,
		"--memory",
		options.memory ?? "512m",
		"--pids-limit",
		String(options.pidsLimit ?? 256),
	];
	if (options.hostNetwork) args.push("--network", "host");
	else
		for (const { port, protocol = "tcp" } of publish)
			args.push("--publish", `127.0.0.1::${port}/${protocol}`);
	for (const { source, target, readOnly } of options.mounts ?? []) {
		args.push(
			"--mount",
			`type=bind,source=${source},target=${target}${readOnly ? ",readonly" : ""}`,
		);
	}
	if (options.user) args.push("--user", options.user);
	if (options.workdir) args.push("--workdir", options.workdir);
	for (const [key, value] of Object.entries(options.env ?? {}))
		args.push("--env", `${key}=${value}`);
	return args;
}

function execArgs(
	name: string,
	args: string[],
	options: { user?: string; env?: Record<string, string>; workdir?: string },
	interactive: boolean,
): string[] {
	const result = ["exec"];
	if (interactive) result.push("--interactive");
	if (options.user) result.push("--user", options.user);
	if (options.workdir) result.push("--workdir", options.workdir);
	for (const [key, value] of Object.entries(options.env ?? {}))
		result.push("--env", `${key}=${value}`);
	result.push(name, ...args);
	return result;
}

/**
 * Run one command in a fresh fixture container and remove it afterwards.
 * Resolves with the command's status and output; rejects on Docker failures
 * and on timeout, after removing the container.
 */
export async function runDockerFixtureCommand(
	options: DockerCommandOptions,
): Promise<DockerCommandResult> {
	const image = await ensureDockerFixtureImage(options.context);
	const name = containerName(options.label);
	const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
	const lifetime = Math.ceil(timeoutMs / 1000) + 30;
	const args = [
		"run",
		"--rm",
		"--interactive",
		...containerArgs(name, options),
		image,
		"timeout",
		"--signal=KILL",
		String(lifetime),
		...options.command,
	];
	installExitHook();
	liveContainers.add(name);
	try {
		return await runDocker(
			args,
			{ input: options.input, timeoutMs, maxBuffer: options.maxBuffer },
			() => removeContainer(name),
		);
	} finally {
		liveContainers.delete(name);
	}
}

/** Start a fixture container and wait until its readiness probe passes. */
export async function startDockerFixture(
	options: DockerFixtureOptions,
): Promise<DockerFixture> {
	const image = await ensureDockerFixtureImage(options.context);
	const name = containerName(options.label);
	const lifetime = options.lifetimeSeconds ?? DEFAULT_LIFETIME_SECONDS;
	// The lifetime cap removes a container whose test process died without cleanup.
	const args = [
		"run",
		"--rm",
		...containerArgs(name, options, options.publish),
		image,
		"timeout",
		"--signal=TERM",
		"--kill-after=5",
		String(lifetime),
		...options.command,
	];

	installExitHook();
	liveContainers.add(name);
	const child = spawn("docker", args, {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let spawnError: Error | undefined;
	let exited: string | undefined;
	child.once("error", (error) => {
		spawnError = error;
	});
	const exit = new Promise<void>((done) =>
		child.once("exit", (code, signal) => {
			exited = `${code ?? signal}`;
			done();
		}),
	);
	// Stream container output without retaining an unbounded buffer.
	child.stdout.on("data", (chunk) => process.stderr.write(chunk));
	child.stderr.on("data", (chunk) => process.stderr.write(chunk));

	const ports = new Map<string, number>();
	let stopped = false;
	const fixture: DockerFixture = {
		name,
		image,
		hostPort(port, protocol = "tcp") {
			const key = `${port}/${protocol}`;
			const value = ports.get(key);
			if (value === undefined)
				throw new Error(`Docker fixture ${name} does not publish ${key}`);
			return value;
		},
		async run(runArgs, runOptions = {}) {
			return await runDocker(
				execArgs(name, runArgs, runOptions, runOptions.input !== undefined),
				{
					input: runOptions.input,
					timeoutMs: runOptions.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
					maxBuffer: runOptions.maxBuffer,
				},
			);
		},
		async exec(execArgsList, execOptions) {
			return checked(execArgsList, await fixture.run(execArgsList, execOptions))
				.stdout;
		},
		spawn(spawnArgs, spawnOptions = {}) {
			return spawn("docker", execArgs(name, spawnArgs, spawnOptions, true), {
				stdio: ["pipe", "pipe", "pipe"],
			});
		},
		async stop() {
			if (stopped) return;
			stopped = true;
			try {
				removeContainer(name);
				if (
					child.exitCode === null &&
					child.signalCode === null &&
					!spawnError
				) {
					const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
					try {
						await exit;
					} finally {
						clearTimeout(timer);
					}
				}
			} finally {
				liveContainers.delete(name);
			}
		},
	};

	const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
	const deadline = Date.now() + readyTimeoutMs;
	let last: unknown;
	try {
		for (;;) {
			if (spawnError) throw spawnError;
			if (exited !== undefined)
				throw new Error(
					`Docker fixture ${name} exited before readiness (${exited})`,
				);
			try {
				if (!options.hostNetwork) {
					for (const { port, protocol = "tcp" } of options.publish ?? []) {
						const key = `${port}/${protocol}`;
						if (ports.has(key)) continue;
						const result = checked(
							["port", key],
							await runDocker(["port", name, key]),
						);
						ports.set(
							key,
							parsePublishedPort(result.stdout.toString("utf8"), name, key),
						);
					}
				}
				await options.ready(fixture);
				return fixture;
			} catch (error) {
				last = error;
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`Docker fixture ${name} was not ready within ${readyTimeoutMs}ms`,
					{ cause: last },
				);
			}
			await new Promise((done) => setTimeout(done, 200));
		}
	} catch (error) {
		await fixture.stop();
		throw error;
	}
}

/** A fixture that only runs `docker exec` commands: an idle container kept alive for the test. */
export function startIdleDockerFixture(
	options: Omit<DockerFixtureOptions, "command" | "ready"> & {
		ready?: DockerFixtureOptions["ready"];
	},
): Promise<DockerFixture> {
	return startDockerFixture({
		...options,
		command: ["sleep", "infinity"],
		ready:
			options.ready ?? (async (fixture) => void (await fixture.exec(["true"]))),
	});
}

function parsePublishedPort(output: string, name: string, key: string): number {
	for (const line of output.split("\n")) {
		const match = /^127\.0\.0\.1:(\d+)$/.exec(line.trim());
		if (match) return Number(match[1]);
	}
	throw new Error(
		`Docker fixture ${name} did not publish ${key} on 127.0.0.1: ${output.trim()}`,
	);
}

// CLI for CI: prebuild fixture images so test hooks never pay for a cold build.
if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const [command, ...contexts] = process.argv.slice(2);
	if (command !== "build" || contexts.length === 0) {
		process.stderr.write("usage: docker-fixture.ts build <context-dir>...\n");
		process.exit(2);
	}
	for (const context of contexts)
		process.stdout.write(
			`${await ensureDockerFixtureImage(resolve(context))}\n`,
		);
}
