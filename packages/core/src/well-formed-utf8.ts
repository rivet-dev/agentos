/**
 * BARE protocol strings must be valid UTF-8 on the wire. JavaScript allows lone
 * surrogate code units; @rivetkit/bare-ts's fast UTF-8 encoder writes those as
 * invalid UTF-8 bytes, which makes serde_bare decoding fail in the sidecar.
 */
export function toWellFormedUtf8String(value: string): string {
	return value.toWellFormed();
}

export function sanitizeBareProtocolStrings<T>(value: T): T {
	if (typeof value === "string") {
		return toWellFormedUtf8String(value) as T;
	}
	if (value === null || typeof value !== "object") {
		return value;
	}
	if (ArrayBuffer.isView(value)) {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((entry) => sanitizeBareProtocolStrings(entry)) as T;
	}
	if (value instanceof Map) {
		const sanitized = new Map<unknown, unknown>();
		for (const [key, entry] of value) {
			const sanitizedKey =
				typeof key === "string" ? toWellFormedUtf8String(key) : key;
			sanitized.set(sanitizedKey, sanitizeBareProtocolStrings(entry));
		}
		return sanitized as T;
	}
	const sanitized: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		sanitized[key] = sanitizeBareProtocolStrings(entry);
	}
	return sanitized as T;
}
