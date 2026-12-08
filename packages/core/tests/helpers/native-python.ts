// Native CPython reference for parity tests. It runs in a pinned Docker image
// (tests/fixtures/docker/python), never raw on the host, as this process's
// uid/gid so ownership, permission checks and created files match the host
// user. Directories a program touches are bind-mounted at their host paths.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type DockerFixtureMount,
	hostUser,
	runDockerFixtureCommand,
} from "@rivet-dev/agentos-test-harness/docker";

const PYTHON_FIXTURE = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../fixtures/docker/python",
);

export interface NativePythonOptions {
	/** Host directories to expose at the same absolute path. */
	directories?: string[];
	mounts?: DockerFixtureMount[];
	/** Share the host network, to reach a server the test runs on loopback. */
	hostNetwork?: boolean;
	timeoutMs?: number;
	maxBuffer?: number;
}

export interface NativePythonResult {
	status: number;
	stdout: string;
	stderr: string;
}

export async function runNativePython(
	program: string,
	args: string[],
	options: NativePythonOptions = {},
): Promise<NativePythonResult> {
	const result = await runDockerFixtureCommand({
		context: PYTHON_FIXTURE,
		label: "python",
		command: ["python3", "-c", program, ...args],
		user: hostUser(),
		env: { HOME: "/tmp", LANG: "C.UTF-8" },
		mounts: [
			...(options.directories ?? []).map((directory) => ({
				source: directory,
				target: directory,
			})),
			...(options.mounts ?? []),
		],
		hostNetwork: options.hostNetwork,
		timeoutMs: options.timeoutMs,
		maxBuffer: options.maxBuffer,
	});
	return {
		status: result.status,
		stdout: result.stdout.toString("utf8"),
		stderr: result.stderr.toString("utf8"),
	};
}
