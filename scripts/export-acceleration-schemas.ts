/** Public exchange schemas; numerical cross-field/hash checks remain in contracts.ts and the worker. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIELD_DIMENSIONS } from "../src/engine/acceleration/contracts.ts";
const root = join(import.meta.dirname, "..", "schemas");
type Schema = Record<string, unknown>;
const string = { type: "string" }, number = { type: "number" }, boolean = { type: "boolean" };
const identifier = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" };
const hash = { type: "string", pattern: "^[a-f0-9]{64}$" };
const array = (items: Schema, extra: Schema = {}): Schema => ({ type: "array", items, ...extra });
const object = (properties: Record<string, Schema>, required = Object.keys(properties), extra: Schema = {}): Schema => ({ type: "object", properties, required, additionalProperties: false, ...extra });
const fields: Record<string, Schema> = Object.fromEntries(Object.entries(FIELD_DIMENSIONS).map(([name, dimensions]) => [name,
	object({ components: { const: name === "U" ? 3 : 1 }, dimensions: { const: dimensions }, values: array({ type: "number",
		...(["T", "p", "rho", "omega"].includes(name) ? { exclusiveMinimum: 0 } : ["k", "nut", "alphat"].includes(name) ? { minimum: 0 } : {}) }, { minItems: 1 }) })]));
const geometry = { name: identifier, kind: { enum: ["solid", "fluid"] }, cellCount: { type: "integer", minimum: 1, maximum: 10_000_000 },
	centersM: array(number, { minItems: 3 }), volumesM3: array({ type: "number", exclusiveMinimum: 0 }, { minItems: 1 }) };
const parameters = { type: "object", maxProperties: 2000, additionalProperties: number };
const check = object({ name: string, status: { enum: ["pass", "fail", "warning", "notApplicable"] }, detail: string, value: number, limit: number, unit: string }, ["name", "status", "detail"], { additionalProperties: true });
const plan = { oneOf: [
	object({ kind: { const: "fresh" } }),
	object({ kind: { const: "history" }, snapshotId: identifier, allowMapping: boolean }, ["kind"]),
	object({ kind: { const: "model" }, modelId: identifier, familyId: identifier }, ["kind", "modelId"]),
	object({ kind: { const: "resume" }, snapshotId: identifier }),
] };
const region = object({ ...geometry, fields: object(fields, ["T"]) });
const provenance = object({ truth: { const: "full-order-openfoam" }, caseId: string, runId: string,
	specHash: hash, meshHash: hash, physicsSignature: hash, geometrySignature: hash,
	familyId: identifier, trajectoryId: identifier, solverVersion: string, sourceSha256: hash,
	timeKind: { const: "steady" }, iteration: { type: "number", minimum: 0 }, coordinateSystem: { const: "CAD-world-SI" }, exchangeVersion: { const: "thermalsim-fields-v1" }, caseInputsHash: hash,
	physicalTime: { type: "number", minimum: 0, description: "Legacy field: steady iteration/directory index; not seconds." },
}, ["truth", "caseId", "runId", "specHash", "meshHash", "physicsSignature", "geometrySignature", "familyId", "trajectoryId", "solverVersion", "timeKind", "iteration", "coordinateSystem", "exchangeVersion", "caseInputsHash", "physicalTime"]);
const costs = object(Object.fromEntries(["generateMs", "meshMs", "initializationMs", "solverMs", "archiveMs", "inferenceMs", "mappingMs", "iterations"].map(k => [k, { type: "number", minimum: 0 }])), []);
const snapshot = object({ schemaVersion: { const: 1 }, id: identifier, createdAt: { type: "string", format: "date-time" }, provenance,
	quality: object({ state: string, eligibleForTraining: boolean, grade: { enum: ["reference", "warning", "rejected"] }, checks: array(check), reasons: array(string) }),
	parameters, regions: array(region, { minItems: 1 }), costs });
const target = object({ schemaVersion: { const: 1 }, meshHash: hash, physicsSignature: hash, geometrySignature: hash, familyId: identifier,
	parameters, regions: array(object(geometry), { minItems: 1 }) });
const prediction = object({ schemaVersion: { const: 1 }, modelId: identifier, modelVersion: identifier, meshHash: hash, physicsSignature: hash,
	provenance: object({ modelSha256: hash, trainingDatasetHash: hash, validationId: string }),
	applicability: object({ accepted: boolean, reasons: array(string) }),
	quality: object({ validated: boolean }, ["validated"], { additionalProperties: true }),
	regions: array(object({ name: identifier, fields: object(fields, ["T"]) }), { minItems: 1 }) });
const training = object({ schemaVersion: { const: 1 }, modelId: identifier, version: identifier, kind: { enum: ["pod", "neural-field"] },
	groupBy: { enum: ["trajectoryId", "familyId"] }, fieldNames: array({ enum: ["T", "U", "p", "p_rgh"] }, { minItems: 1, uniqueItems: true }),
	parameterNames: array(string, { minItems: 1, uniqueItems: true }),
	samples: array(object({ path: string, nativePath: { type: "string", description: "Portable sealed native Case evidence; required by training. Re-export legacy snapshots to supply it." }, sha256: hash, split: { enum: ["train", "validation"] }, id: identifier, familyId: identifier, trajectoryId: identifier }, ["path", "sha256", "split"], { additionalProperties: true }), { minItems: 3 }),
	options: { type: "object" }, reference: { type: "object" }, validationThresholds: { type: "object" }, datasetHash: hash,
}, ["schemaVersion", "modelId", "kind", "groupBy", "fieldNames", "parameterNames", "samples"]);
const schemas: Record<string, Schema> = { "numerical-snapshot-v1": snapshot, "inference-target-v1": target,
	"field-prediction-v1": prediction, "initialization-plan-v1": plan, "training-manifest-v1": training };
mkdirSync(root, { recursive: true });
for (const [name, schema] of Object.entries(schemas)) {
	const text = JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", $id: `urn:thermalsim:${name}`,
		title: `ThermalSim ${name}`, ...schema }, null, 2) + "\n";
	const file = join(root, name + ".schema.json");
	if (process.argv.includes("--check")) { if (readFileSync(file, "utf8") !== text) throw new Error(`Stale exchange schema: ${name}`); }
	else writeFileSync(file, text);
}
console.log(`${Object.keys(schemas).length} ThermalSim exchange schemas ${process.argv.includes("--check") ? "verified" : "written"}.`);
