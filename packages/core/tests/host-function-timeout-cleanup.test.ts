import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { AgentOs } from "../src/agent-os.js";
import { resolveHostFunctions } from "../src/host-functions.js";
import type { HostFunctionCollection } from "../src/index.js";

type SidecarRequestHandler = (request: {
	payload: {
		type: "host_callback";
		invocation_id: string;
		callback_key: string;
		input: unknown;
	};
}) => Promise<{
	type: "host_callback_result";
	invocation_id: string;
	result?: unknown;
	error?: string;
}>;

function makeAgentOs(hostFunctions: Record<string, HostFunctionCollection>): {
	vm: AgentOs;
	handler: SidecarRequestHandler;
} {
	let capturedHandler: SidecarRequestHandler | undefined;
	const noop = () => {};
	const kernelMock = { dispose: async () => {} };
	const sidecarClientMock = {
		onEvent: () => noop,
		onClose: () => noop,
		setVmSidecarRequestHandler: (
			_vmId: string,
			handler: SidecarRequestHandler,
		) => {
			capturedHandler = handler;
		},
	};

	const vm = new (AgentOs as unknown as new (...args: unknown[]) => AgentOs)(
		kernelMock,
		{},
		[],
		[],
		{},
		{},
		sidecarClientMock,
		{},
		{ vmId: "vm-test" },
	);
	(vm as unknown as { _cronManager: { dispose: () => void } })._cronManager = {
		dispose: noop,
	};
	(
		vm as unknown as { _hostFunctions: ReturnType<typeof resolveHostFunctions> }
	)._hostFunctions = resolveHostFunctions(hostFunctions);
	(
		vm as unknown as { _installSidecarRequestHandler: () => void }
	)._installSidecarRequestHandler();

	if (!capturedHandler) {
		throw new Error("Expected sidecar request handler to be registered");
	}
	return { vm, handler: capturedHandler };
}

describe("host function timeout cleanup", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("clears timeout timer when host function resolves before deadline", async () => {
		const { handler } = makeAgentOs({
			demo: {
				ping: {
					inputSchema: z.object({}),
					timeout: 15_000,
					execute: () => "pong",
				},
			},
		});

		const response = await handler({
			payload: {
				type: "host_callback",
				invocation_id: "inv-1",
				callback_key: "demo:ping",
				input: {},
			},
		});

		expect(response).toEqual({
			type: "host_callback_result",
			invocation_id: "inv-1",
			result: "pong",
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	test("clears timeout timer when host function rejects before deadline", async () => {
		const { handler } = makeAgentOs({
			demo: {
				fail: {
					inputSchema: z.object({}),
					timeout: 15_000,
					execute: async () => {
						throw new Error("boom");
					},
				},
			},
		});

		const response = await handler({
			payload: {
				type: "host_callback",
				invocation_id: "inv-2",
				callback_key: "demo:fail",
				input: {},
			},
		});

		expect(response).toEqual({
			type: "host_callback_result",
			invocation_id: "inv-2",
			error: "boom",
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	test("rejects with timeout error when host function exceeds deadline", async () => {
		const { handler } = makeAgentOs({
			demo: {
				slow: {
					inputSchema: z.object({}),
					timeout: 100,
					execute: () => new Promise(() => {}),
				},
			},
		});

		const promise = handler({
			payload: {
				type: "host_callback",
				invocation_id: "inv-3",
				callback_key: "demo:slow",
				input: {},
			},
		});

		await vi.advanceTimersByTimeAsync(100);
		const response = await promise;

		expect(response).toEqual({
			type: "host_callback_result",
			invocation_id: "inv-3",
			error: 'Host function "demo:slow" timed out after 100ms',
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	test("works normally when timeout is not configured", async () => {
		const { handler } = makeAgentOs({
			demo: {
				ping: {
					inputSchema: z.object({}),
					execute: () => "pong",
				},
			},
		});

		const response = await handler({
			payload: {
				type: "host_callback",
				invocation_id: "inv-4",
				callback_key: "demo:ping",
				input: {},
			},
		});

		expect(response).toEqual({
			type: "host_callback_result",
			invocation_id: "inv-4",
			result: "pong",
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	test("clears timeout timer in waitForTrackedExitPromises during dispose", async () => {
		const { vm } = makeAgentOs({});
		(
			vm as unknown as {
				_pendingShellExitPromises: Map<number, Promise<unknown>>;
			}
		)._pendingShellExitPromises.set(1, Promise.resolve());

		await vm.dispose();

		expect(vi.getTimerCount()).toBe(0);
	});
});
