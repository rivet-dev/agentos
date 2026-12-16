import type { LiveSidecarEventSelector } from "./event-buffer.js";
import type { LiveOwnershipScope } from "./ownership.js";
import type {
	LiveEventFrame,
	LiveResponseFrame,
	LiveSidecarRequestHandler,
} from "./protocol-frames.js";
import type { LiveRequestPayload } from "./request-payloads.js";

export interface SidecarDisposeOptions {
	/**
	 * Skip graceful protocol shutdown and `gracefulExitMs`, immediately
	 * terminating the child process and waiting up to `forceExitMs` for
	 * confirmed exit. Used when no session has been established yet.
	 */
	immediate?: boolean;
}

export interface SidecarProcessTransport {
	setSidecarRequestHandler(handler: LiveSidecarRequestHandler | null): void;
	onEvent(handler: (event: LiveEventFrame) => void): () => void;
	onClose(handler: (error: Error) => void): () => void;
	sendRequest(input: {
		ownership: LiveOwnershipScope;
		payload: LiveRequestPayload;
	}): Promise<LiveResponseFrame>;
	waitForEvent(
		matcher: LiveSidecarEventSelector | ((event: LiveEventFrame) => boolean),
		timeoutMs?: number,
		options?: {
			signal?: AbortSignal;
		},
	): Promise<LiveEventFrame>;
	failPermanently(error: Error): void;
	dispose(options?: SidecarDisposeOptions): Promise<void>;
}
