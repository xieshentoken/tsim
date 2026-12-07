import { createHash } from "node:crypto";
import { types } from "node:util";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { CollaborationError, maxJsonBytes, type ErrorCode, type JsonValue } from "./contracts.ts";

const maxDepth = 24;
const maxNodes = 16_384;
export const maxRecordBytes = maxJsonBytes + 8 * 1024;

/** Validate the JS input before JSON encoding can drop values or call user-defined getters. */
export function canonicalJson(input: unknown, maxBytes: number, code: ErrorCode): string {
	let nodes = 0;
	let bytes = 0;
	const fail = () => { throw new CollaborationError(code); };
	const add = (length: number) => {
		bytes += length;
		if (bytes > maxBytes) fail();
	};
	const countString = (value: string) => {
		if (value.length > maxBytes) fail();
		add(Buffer.byteLength(JSON.stringify(value)));
	};
	const ancestors = new Set<object>();
	const visit = (value: unknown, depth: number): JsonValue => {
		if (++nodes > maxNodes || depth > maxDepth) fail();
		if (typeof value === "string") {
			countString(value);
			return value;
		}
		if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
			add(JSON.stringify(value).length);
			return value;
		}
		if (typeof value !== "object" || value === null || ancestors.has(value) || types.isProxy(value)) throw new CollaborationError(code);
		ancestors.add(value);
		if (Array.isArray(value) && value.length > maxNodes - nodes) fail();
		const names = Reflect.ownKeys(value);
		const read = (key: string): JsonValue => {
			const property = Object.getOwnPropertyDescriptor(value, key);
			if (!property?.enumerable || !Object.hasOwn(property, "value")) throw new CollaborationError(code);
			return visit(property.value, depth + 1);
		};
		let result: JsonValue;
		if (Array.isArray(value)) {
			if (Object.getPrototypeOf(value) !== Array.prototype || names.length !== value.length + 1) fail();
			add(2 + Math.max(0, value.length - 1));
			result = Array.from({ length: value.length }, (_, index) => read(String(index)));
		} else {
			if (names.length > maxNodes - nodes) fail();
			add(2 + Math.max(0, names.length - 1));
			const prototype: unknown = Object.getPrototypeOf(value);
			if (prototype !== Object.prototype && prototype !== null) fail();
			const keys = names.map(key => {
				if (typeof key !== "string" || key === "__proto__" || key === "constructor" || key === "prototype") {
					throw new CollaborationError(code);
				}
				return key;
			}).sort();
			result = Object.fromEntries(keys.map(key => {
				countString(key);
				add(1);
				return [key, read(key)];
			}));
		}
		ancestors.delete(value);
		return result;
	};
	return JSON.stringify(visit(input, 0));
}

export function checkJson<T extends TSchema>(schema: T, input: unknown, code: ErrorCode = "VALIDATION_FAILED"): Static<T> {
	const checked: unknown = JSON.parse(canonicalJson(input, maxJsonBytes, code));
	if (!Value.Check(schema, checked)) throw new CollaborationError(code);
	return checked;
}

export function hashJson(value: unknown): string {
	return createHash("sha256").update(canonicalJson(value, maxRecordBytes, "VALIDATION_FAILED")).digest("hex");
}
