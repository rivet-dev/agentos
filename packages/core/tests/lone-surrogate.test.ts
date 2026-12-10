import coreutils from "@agentos-software/coreutils";
import { expect, test } from "vitest";
import { AgentOs } from "../src/index.js";
import { bodyWithCleanup } from "./helpers/native-owner-fixture.js";

const LONE_SURROGATE = "\ud800";

async function disposeAll(
	owners: Array<{ dispose: () => Promise<void> }>,
): Promise<void> {
	for (const owner of owners) {
		await owner.dispose();
	}
}

test("lone surrogates in guest strings do not kill a shared sidecar", async () => {
	const uncaught: unknown[] = [];
	const recordUncaught = (error: unknown) => uncaught.push(error);
	process.on("uncaughtException", recordUncaught);

	const sidecar = await AgentOs.createSidecar();
	const placement = { kind: "explicit", handle: sidecar } as const;
	let writer: AgentOs | undefined;
	let bystander: AgentOs | undefined;

	await bodyWithCleanup(
		async () => {
			writer = await AgentOs.create({
				defaultSoftware: false,
				software: [coreutils],
				sidecar: placement,
				permissions: {
					fs: "allow",
					process: "allow",
					childProcess: "allow",
					network: "deny",
				},
			});
			bystander = await AgentOs.create({
				defaultSoftware: false,
				software: [coreutils],
				sidecar: placement,
				permissions: {
					fs: "allow",
					process: "allow",
					childProcess: "allow",
					network: "deny",
				},
			});

			await writer.filesystem.writeFile("/tmp/surrogate-path", "ok");
			await writer.filesystem
				.writeFile(`/tmp/${LONE_SURROGATE}`, "contents")
				.catch(() => undefined);

			const execResult = await writer
				.exec(`echo ${LONE_SURROGATE}`)
				.catch((error: unknown) => error);
			expect(execResult).not.toMatchObject({ name: "SidecarProcessExited" });

			const hello = await bystander.exec("echo hello");
			expect(hello.exitCode).toBe(0);
			expect(hello.stdout).toBe("hello\n");

			expect(uncaught).toEqual([]);
		},
		async () => {
			process.off("uncaughtException", recordUncaught);
			await disposeAll([
				...(writer ? [{ dispose: () => writer.dispose() }] : []),
				...(bystander ? [{ dispose: () => bystander.dispose() }] : []),
				{ dispose: () => sidecar.dispose() },
			]);
		},
	);
}, 120_000);
