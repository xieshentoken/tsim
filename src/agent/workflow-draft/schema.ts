import { Type, type Static } from "typebox";

const nonBlank = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: "\\S" });
const object = { additionalProperties: false };
const boundedValue = Type.Union([nonBlank(300), Type.Number()]);
const key = Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_.-]{0,63}$" });
const sha256 = Type.String({ pattern: "^[a-f0-9]{64}$" });
const revision = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 });
const category = Type.Optional(Type.Union([
	Type.Literal("environment"), Type.Literal("heat-source"), Type.Literal("boundary"), Type.Literal("material"),
	Type.Literal("measurement"), Type.Literal("acceptance"), Type.Literal("other"),
]));
const sourceIdentity = {
	attachmentId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" }),
	memberPath: Type.Optional(nonBlank(1024)),
};
const sourceLocator = Type.Union([
	Type.Object({ kind: Type.Literal("page"), page: Type.Integer({ minimum: 1, maximum: 1_000_000 }) }, object),
	Type.Object({ kind: Type.Literal("cell"), sheet: nonBlank(100), cell: Type.String({ pattern: "^[A-Za-z]{1,3}[1-9][0-9]{0,6}$" }) }, object),
	Type.Object({ kind: Type.Literal("line"), line: Type.Integer({ minimum: 1, maximum: 1_000_000 }) }, object),
	Type.Object({ kind: Type.Literal("excerpt") }, object),
]);
const quote = nonBlank(500);
const citationInput = Type.Object({ ...sourceIdentity, locator: sourceLocator, quote }, object);
const verifiedCitation = Type.Object({ ...sourceIdentity, fileName: nonBlank(1024), sha256, locator: nonBlank(160), quote }, object);
const field = { key, label: nonBlank(120), category };
const candidate = { value: boundedValue, unit: Type.Optional(nonBlank(40)), note: Type.Optional(nonBlank(500)) };
export const ModelSelection = Type.Object({ ...sourceIdentity, revision }, object);
export type ModelSelection = Static<typeof ModelSelection>;
export const DraftUpdate = Type.Object({
	revision,
	title: Type.Optional(nonBlank(120)),
	fields: Type.Array(Type.Object({
		...field,
		candidates: Type.Array(Type.Union([
			Type.Object({ ...candidate, kind: Type.Union([Type.Literal("measured"), Type.Literal("rated")]), citation: citationInput }, object),
			Type.Object({ ...candidate, kind: Type.Literal("assumed"), note: nonBlank(500), citation: Type.Optional(citationInput) }, object),
			Type.Object({ ...candidate, kind: Type.Literal("user"), userQuote: quote }, object),
		]), { maxItems: 6 }),
	}, object), { minItems: 1, maxItems: 64 }),
}, object);
export type DraftUpdate = Static<typeof DraftUpdate>;

export const PersistedDraft = Type.Object({
	version: Type.Literal(1),
	taskId: sourceIdentity.attachmentId,
	revision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 }),
	title: nonBlank(120),
	model: Type.Optional(Type.Object({
		...sourceIdentity, origin: Type.Optional(Type.Literal("gui")), name: nonBlank(1024), projectFile: nonBlank(2048), sha256, bytes: Type.Integer({ minimum: 1 }),
	}, object)),
	fields: Type.Array(Type.Object({
		...field,
		status: Type.Union([Type.Literal("missing"), Type.Literal("draft"), Type.Literal("conflict")]),
		candidates: Type.Array(Type.Union([
			Type.Object({ ...candidate, kind: Type.Union([Type.Literal("measured"), Type.Literal("rated")]), source: verifiedCitation }, object),
			Type.Object({ ...candidate, kind: Type.Literal("assumed"), note: nonBlank(500), source: Type.Optional(verifiedCitation) }, object),
			Type.Object({ ...candidate, kind: Type.Literal("user"), userMessage: Type.Object({ id: nonBlank(128), quote }, object) }, object),
		]), { maxItems: 6 }),
	}, object), { maxItems: 64 }),
	updatedAt: Type.String({ minLength: 24, maxLength: 24 }),
}, object);
