import { Type, type Static, type TProperties } from "typebox";
import { cadSubmission } from "./cad.ts";

export const schemaVersion = 1;
export const maxJsonBytes = 256 * 1024;
export const maxExplanationBytes = 64 * 1024;
export const maxExcerptCharacters = 20_000;
export const maxCandidates = 20;

export const strictObject = <P extends TProperties>(properties: P) => Type.Object(properties, { additionalProperties: false });
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: "\\S" });
const id = Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" });
export const digest = Type.String({ pattern: "^[0-9a-f]{64}$" });
export const recordIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const recordId = Type.String({ pattern: recordIdPattern.source });
const version = Type.Literal(schemaVersion);
const revision = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const timestamp = Type.String({ format: "date-time", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" });
const idempotencyKey = Type.String({ pattern: "^[A-Za-z0-9_-]{8,128}$" });
export const handoffKind = Type.Enum(["material", "setup", "note", "cad"]);

export const requestBinding = strictObject({
	schemaVersion: version,
	projectId: digest,
	taskId: digest,
	requestId: recordId,
	requestRevision: revision,
	baseFingerprint: digest,
});
export type RequestBinding = Static<typeof requestBinding>;

const excerpt = strictObject({
	page: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
	location: Type.Optional(text(240)),
	text: text(maxExcerptCharacters),
});
const reference = strictObject({
	referenceId: id,
	title: text(240),
	contentHash: digest,
	excerpts: Type.Array(excerpt, { minItems: 1, maxItems: 64 }),
});
export const solidConstants = {
	conductivityWPerMK: Type.Number(),
	densityKgPerM3: Type.Number(),
	specificHeatJPerKgK: Type.Number(),
};
const setting = Type.Union([
	strictObject({ kind: Type.Literal("heatSourcePower"), heatSourceId: id, powerW: Type.Number() }),
	strictObject({
		kind: Type.Literal("boundaryTemperature"),
		boundaryId: id,
		condition: Type.Enum(["inlet", "fixedTemperature"]),
		temperatureC: Type.Number(),
	}),
	strictObject({ kind: Type.Literal("materialSlot"), slotId: id, materialId: id }),
]);
const shared = strictObject({
	settings: Type.Array(setting, { maxItems: 128 }),
	materials: Type.Array(strictObject({ slotId: id, name: text(240), ...solidConstants }), { maxItems: 128 }),
	references: Type.Array(reference, { maxItems: 64 }),
	geometrySummary: Type.Optional(text(8_000)),
});
const draftFields = { kind: handoffKind, instructions: text(16_000), shared };

export const draftInput = strictObject({ schemaVersion: version, ...draftFields });
export type DraftInput = Static<typeof draftInput>;
export const requestSnapshot = strictObject({
	...requestBinding.properties,
	...draftFields,
	createdAt: timestamp,
	contentHash: digest,
});
export type RequestSnapshot = Static<typeof requestSnapshot>;

// Baseline content is supplied by a trusted local caller and is used only for the fingerprint.
// The simulation draft and model mapping may be partial. JSON shape/limits are checked separately.
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const jsonObject = Type.Unsafe<Record<string, JsonValue>>({ type: "object" });
export const fingerprintBasis = strictObject({
	draft: jsonObject,
	relatedMaterials: jsonObject,
	cadFiles: Type.Array(strictObject({ fileId: id, contentHash: digest }), { maxItems: 128 }),
	modelMapping: jsonObject,
	selectedReferences: Type.Array(strictObject({ referenceId: id, contentHash: digest }), { maxItems: 64 }),
});
export type FingerprintBasis = Static<typeof fingerprintBasis>;

const sourceLocator = Type.Union([
	strictObject({
		kind: Type.Literal("url"),
		url: Type.String({ format: "uri", maxLength: 2048, pattern: "^https?://[^\\s/?#][^\\s]*$" }),
	}),
	strictObject({
		kind: Type.Literal("reference"), referenceId: id,
		page: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
		location: Type.Optional(text(240)),
	}),
]);
const evidence = strictObject({
	evidenceId: id,
	source: Type.Enum(["user_data", "manufacturer", "literature", "typical", "inference"]),
	title: text(240),
	locator: sourceLocator,
});
const conditions = strictObject({
	temperatureC: Type.Optional(Type.Tuple([Type.Number(), Type.Number()])),
	pressurePa: Type.Optional(Type.Tuple([Type.Number(), Type.Number()])),
	composition: Type.Optional(text(1_000)),
});
const proposalFields = {
	markdown: text(maxExplanationBytes),
	evidence: Type.Array(evidence, { maxItems: 64 }),
	assumptions: Type.Array(text(1_000), { maxItems: 32 }),
	unresolvedIssues: Type.Array(text(1_000), { maxItems: 32 }),
};
export const proposal = Type.Union([
	strictObject({
		kind: Type.Literal("material"),
		...proposalFields,
		materials: Type.Array(strictObject({
			slotId: id,
			gradeOrSample: text(240),
			...solidConstants,
			conditions,
			evidenceIds: Type.Array(id, { maxItems: 64 }),
		}), { minItems: 1, maxItems: 32 }),
	}),
	strictObject({
		kind: Type.Literal("setup"),
		...proposalFields,
		changes: Type.Array(setting, { minItems: 1, maxItems: 64 }),
	}),
	strictObject({ kind: Type.Literal("note"), ...proposalFields }),
	strictObject({ kind: Type.Literal("cad"), ...proposalFields, cad: cadSubmission }),
]);

export const candidateSubmission = strictObject({
	...requestBinding.properties,
	idempotencyKey,
	proposal,
});
export type CandidateSubmission = Static<typeof candidateSubmission>;
export const receipt = strictObject({
	...requestBinding.properties,
	idempotencyKey,
	resultId: recordId,
	contentHash: digest,
	status: Type.Literal("received"),
	receivedAt: timestamp,
});
export type Receipt = Static<typeof receipt>;
export const candidateResult = strictObject({ ...receipt.properties, proposal });
export type CandidateResult = Static<typeof candidateResult>;

export function bindingOf({ schemaVersion, projectId, taskId, requestId, requestRevision, baseFingerprint }: RequestBinding): RequestBinding {
	return { schemaVersion, projectId, taskId, requestId, requestRevision, baseFingerprint };
}

export function receiptOf({ proposal: _proposal, ...saved }: CandidateResult): Receipt {
	return saved;
}

const errorDetails = {
	NOT_SHARED: "Choose an available shared request or reference in this task.",
	REVOKED: "Ask the user to publish a new handoff.",
	REVISION_CONFLICT: "Refresh the handoff and use its current revision and baseline.",
	VALIDATION_FAILED: "Correct the input fields and size before retrying.",
	HOST_BUSY: "Retry with the same input after the other write completes.",
	TARGET_INACTIVE: "Open the intended project and task in the isolated copy.",
	IDEMPOTENCY_CONFLICT: "Use the original content for this key or choose a new key.",
	UNAUTHORIZED: "Use a request bound to this project and task.",
	LIMIT_EXCEEDED: "Create a new handoff to submit another candidate.",
	STORAGE_CORRUPT: "Preserve the sidecar and inspect its records locally before retrying.",
	STORAGE_FAILED: "Check local storage and retry submissions with their original idempotency key.",
	STEP_LIMIT: "Automatic STEP transfer supports files up to 64 KiB and original compressed text up to 12 KiB. Use manual transfer for larger models.",
	STEP_FILE_HOST: "ChatGPT did not provide an approved HTTPS file link. Attach the generated file to the tool call, or use manual import.",
	STEP_DOWNLOAD_FAILED: "ThermalSim could not receive the generated STEP. Retry with the original key and a valid file reference.",
	STEP_MISMATCH: "The received file does not match its reported STEP size or SHA-256. Recompute them from the actual file.",
	STEP_FORMAT: "Use a self-contained ASCII STEP solid model with one declared SI length unit.",
} as const;
export const collaborationError = strictObject({
	code: Type.Enum(Object.keys(errorDetails) as (keyof typeof errorDetails)[]),
	detail: text(240),
});
export type ErrorCode = Static<typeof collaborationError>["code"];

export class CollaborationError extends Error {
	readonly code: ErrorCode;
	readonly detail: string;

	constructor(code: ErrorCode, options?: ErrorOptions) {
		super(errorDetails[code], options);
		this.name = "CollaborationError";
		this.code = code;
		this.detail = errorDetails[code];
	}

	toJSON(): Static<typeof collaborationError> {
		return { code: this.code, detail: this.detail };
	}
}
