import { createRequire } from "node:module";
import type { ClientConfigInput } from "rivetkit/client";
import type {
	AgentOsClient,
	AgentOsRegistry,
} from "./hosted/generated-contract.js";

const requireHostedTransport = createRequire(import.meta.url);

/**
 * `rivetkit` is an optional peer dependency: embedded-only installs do not pull
 * the RivetKit runtime, engine, or services binaries. Hosted callers install it
 * next to `@rivet-dev/agentos` at the version this package was built against.
 */
export class HostedTransportUnavailableError extends Error {
	constructor(cause: unknown) {
		super(
			"createAgentOsClient() requires the optional peer dependency `rivetkit`. " +
				"Install it next to @rivet-dev/agentos (npm install rivetkit) at the version " +
				"listed in @rivet-dev/agentos peerDependencies.",
			{ cause },
		);
		this.name = "HostedTransportUnavailableError";
	}
}

function loadHostedTransport(): typeof import("rivetkit/client") {
	// RivetKit has an explicit CJS export. Resolve it only for hosted callers so
	// importing the embedded API does not initialize another client runtime.
	try {
		return requireHostedTransport(
			"rivetkit/client",
		) as typeof import("rivetkit/client");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
			throw new HostedTransportUnavailableError(error);
		}
		throw error;
	}
}

/** Connect to the native hosted agentOS actor using its generated contract. */
export function createAgentOsClient(
	endpointOrConfig?: string | ClientConfigInput,
): AgentOsClient {
	const { createClient } = loadHostedTransport();
	return createClient<AgentOsRegistry>(
		endpointOrConfig,
	) as unknown as AgentOsClient;
}

export type {
	AgentOsActions,
	AgentOsActorConnection,
	AgentOsActorCreateInput,
	AgentOsActorHandle,
	AgentOsClient,
	AgentOsEvents,
	AgentOsRegistry,
	AgentOsRivetError,
} from "./hosted/generated-contract.js";
export {
	AGENTOS_API_VERSION,
	AGENTOS_CAPABILITIES,
	AGENTOS_CONTRACT,
	AGENTOS_CONTRACT_HASH,
	AGENTOS_CONTRACT_MAJOR,
} from "./hosted/generated-contract.js";
