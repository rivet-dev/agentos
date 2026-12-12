// Standalone script: dispose a VM while one of its host functions has not
// settled, then let node exit on its own (no process.exit()). Imports the built
// package entry, like a consumer.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const entry = pathToFileURL(
	resolve(import.meta.dirname, "../../dist/index.js"),
).href;
const { AgentOs } = await import(entry);

let markStarted;
const started = new Promise((resolve) => {
	markStarted = resolve;
});
const vm = await AgentOs.create({
	defaultSoftware: false,
	hostFunctions: {
		demo: {
			wait: {
				inputSchema: z.object({}),
				execute: () => {
					markStarted();
					return new Promise(() => {});
				},
			},
		},
	},
});
const { pid } = await vm.process.spawn("agentos-demo", ["wait"]);
vm.process.wait(pid).catch(() => {});
await started;
await vm.dispose().catch((error) => {
	console.log(`DISPOSE_REJECTED ${error?.message ?? error}`);
});

console.log("SCRIPT_DONE");
// Intentionally NO process.exit(): the process must terminate on its own.
