/**
 * Tool schemas as the model providers see them. TypeBox writes a tuple in JSON Schema draft-4
 * form ("items" as an array), and DeepSeek then rejects the whole request, every tool included
 * (found on the first macOS launch, 2026-10-21). Tools may still declare [x, y, z] tuples for
 * their TypeScript types: on registration every tuple becomes an array of its item schema with
 * fixed length bounds, which accepts and rejects exactly the same arguments when all items share
 * one schema. Tuples of mixed item schemas become an array of their union, bounded the same way.
 */
import { isDeepStrictEqual } from "node:util";

type Json = unknown;

function isTuple(node: Record<string, unknown>): node is Record<string, unknown> & { items: Json[] } {
	return node.type === "array" && Array.isArray(node.items);
}

/** A deep copy of `schema` with every tuple replaced by a length-bounded array. */
export function providerSafeSchema<T>(schema: T): T {
	const walk = (node: Json): Json => {
		if (Array.isArray(node)) return node.map(walk);
		if (!node || typeof node !== "object") return node;
		const n = node as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(n)) out[k] = walk(v);
		if (isTuple(n)) {
			const items = (out.items as Json[]) ?? [];
			const distinct = items.filter((item, i) => items.findIndex((x) => isDeepStrictEqual(x, item)) === i);
			out.items = distinct.length === 1 ? distinct[0] : { anyOf: distinct };
			out.minItems = items.length;
			out.maxItems = items.length;
			delete out.additionalItems;
		}
		if (Array.isArray(n.prefixItems)) {
			const items = out.prefixItems as Json[];
			const distinct = items.filter((item, i) => items.findIndex((x) => isDeepStrictEqual(x, item)) === i);
			out.items = distinct.length === 1 ? distinct[0] : { anyOf: distinct };
			out.minItems = items.length;
			out.maxItems = items.length;
			delete out.prefixItems;
		}
		return out;
	};
	return walk(schema) as T;
}

/** The tools with provider-safe parameter schemas; everything else is unchanged. */
export function providerSafeTools<T extends { parameters: unknown }>(tools: T[]): T[] {
	return tools.map((t) => ({ ...t, parameters: providerSafeSchema(t.parameters) }));
}
