import { describe, expect, it } from "vitest";
import { decodeProtocolFrame } from "../src/generated-protocol.js";
import { encodeBareProtocolFrame } from "../src/protocol-frames.js";
import { SIDECAR_PROTOCOL_SCHEMA } from "../src/protocol-schema.js";
import {
	sanitizeBareProtocolStrings,
	toWellFormedUtf8String,
} from "../src/well-formed-utf8.js";

describe("well-formed UTF-8 for BARE strings", () => {
	it("replaces lone surrogates with U+FFFD", () => {
		expect(toWellFormedUtf8String("\ud800")).toBe("\uFFFD");
		expect(toWellFormedUtf8String("a\ud800b")).toBe("a\uFFFDb");
	});

	it("preserves Map values while sanitizing string keys and entries", () => {
		const input = new Map([["\ud800", "\udc00"]]);
		const sanitized = sanitizeBareProtocolStrings(input);
		expect(sanitized).toEqual(new Map([["\uFFFD", "\uFFFD"]]));
	});

	it("deep-sanitizes nested protocol-shaped objects", () => {
		const input = {
			nested: { text: "\udbff" },
			list: ["\udc00"],
		};
		expect(sanitizeBareProtocolStrings(input)).toEqual({
			nested: { text: "\uFFFD" },
			list: ["\uFFFD"],
		});
	});

	it("encodes request frames containing lone surrogates as valid UTF-8", () => {
		const frame = {
			frame_type: "request" as const,
			schema: SIDECAR_PROTOCOL_SCHEMA,
			request_id: 1,
			ownership: {
				scope: "connection" as const,
				connection_id: "conn-1",
			},
			payload: {
				type: "execute" as const,
				process_id: "proc-1",
				command: `echo ${"\ud800"}`,
				args: [],
			},
		};
		const bytes = encodeBareProtocolFrame(frame);
		expect(() => decodeProtocolFrame(bytes)).not.toThrow();
		const decoded = decodeProtocolFrame(bytes);
		expect(decoded.tag).toBe("RequestFrame");
	});
});
