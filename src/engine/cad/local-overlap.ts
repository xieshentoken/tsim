import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { cadDigest, cadNumber } from "./cad-validity.ts";
import { cleanSource, validSource } from "./diagnostics.ts";
import { parseProtectionManifest, type ReconstructionProtection } from "./reconstruction.ts";

const strict = { additionalProperties: false };
const digest = Type.String({ pattern: "^[0-9a-f]{64}$" });
const index = Type.Integer({ minimum: 0 });
const entity = Type.Integer({ minimum: 1 });
const point = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
export const LocalOverlapBounds = Type.Object({ min: point, max: point }, strict);
const pair = Type.Tuple([index, index]);
const controlLabel=Type.String({minLength:1,maxLength:120});
const overlapWitness=Type.Object({label:controlLabel,pointMm:point},strict);
const scopeControl=Type.Object({label:controlLabel,pointMm:point,expectedInsideBodyIndices:Type.Array(index,{maxItems:2,uniqueItems:true})},strict);
export const LocalOverlapSelection = Type.Object({ sourceSha256: digest, bodyIndices: pair, boundsMm: LocalOverlapBounds,
	coverage: Type.Optional(Type.Enum(["whole-pair", "location-window"])),
	overlapWitnesses:Type.Optional(Type.Array(overlapWitness,{maxItems:256})),scopeControls:Type.Optional(Type.Array(scopeControl,{maxItems:256})) }, strict);
const component = Type.Object({ boundsMm: LocalOverlapBounds, volumeMm3: Type.Number({ exclusiveMinimum: 0 }) }, strict);
const sourceFeature = { index: entity, distanceMm: Type.Number({ minimum: 0 }), pointMm: point };
const sourceNeighbor = Type.Object({ bodyIndex: index, partial: Type.Boolean(),
	faces: Type.Array(Type.Object(sourceFeature, strict), { maxItems: 8 }),
	sharedEdges: Type.Array(Type.Object({ ...sourceFeature, faceIndices: Type.Tuple([entity, entity]),
		matchingSplineRail: Type.Optional(Type.Enum(["same", "reversed"])),
		joinedSupportDeviationMm: Type.Optional(Type.Tuple([Type.Number({ minimum: 0 }), Type.Number({ minimum: 0 })])),
		joinedSupportScope: Type.Optional(Type.Enum(["complete-source-support", "first-source-span"])),
	}, strict), { maxItems: 8 }),
}, strict);
const sourceNeighborhood = Type.Object({ centreMm: point, searchRadiusMm: Type.Number({ exclusiveMinimum: 0 }),
	sources: Type.Tuple([sourceNeighbor, sourceNeighbor]) }, strict);
export type OverlapSourceNeighborhood = Static<typeof sourceNeighborhood>;
const nativeEntities = Type.Object({
	faceIndices: Type.Array(entity, { uniqueItems: true }), edgeIndices: Type.Array(entity, { uniqueItems: true }),
}, strict);
const blocker = Type.Object({
		phase: Type.Enum(["local-overlap-source-validity", "local-overlap-pair-common", "local-overlap-window-common", "local-overlap-clip-body", "partition-overlap-clip", "partition-overlap-common", "partition-overlap-source-validity", "partition-overlap-source-identity", "partition-overlap-coverage", "partition-overlap-deadline", "partition-overlap-source-control", "partition-overlap-control", "partition-overlap-zero-volume", "partition-overlap-independent-coverage", "partition-overlap-analytic-volume"]),
		controlLabel:Type.Optional(controlLabel),pointMm:Type.Optional(point),
		unresolvedCellIds: Type.Optional(Type.Array(Type.String({minLength:1,maxLength:80}), {maxItems:1024})),
		bodyIndex: Type.Optional(index), reason: Type.String({ minLength: 1, maxLength: 2400 }),
		alerts: Type.Optional(Type.Array(Type.Object({
			code: Type.String({ minLength: 1, maxLength: 160 }),
			entities: Type.Array(Type.Object({ kind: Type.Enum(["face", "edge", "vertex", "solid"]),
				boundsMm: Type.Optional(LocalOverlapBounds),
				sourceEntities: Type.Array(Type.Object({ bodyIndex: index, index: entity }, strict)),
			}, strict), { maxItems: 16 }),
		}, strict), { maxItems: 16 })),
	}, strict);
const measuredCell = Type.Object({ id: Type.String({minLength:1,maxLength:80}), boundsMm: LocalOverlapBounds,
	depth: Type.Integer({minimum:0,maximum:8}), status: Type.Literal("measured"), volumeMm3: Type.Number({minimum:0}), components: Type.Array(component) }, strict);
const blockedCell = Type.Object({ id: Type.String({minLength:1,maxLength:80}), boundsMm: LocalOverlapBounds,
	depth: Type.Integer({minimum:0,maximum:8}), status: Type.Literal("blocked"), blockers: Type.Array(blocker, {minItems:1,maxItems:268}) }, strict);
const nativeState=Type.Enum(["TopAbs_IN","TopAbs_OUT","TopAbs_ON","TopAbs_UNKNOWN"]);
const witnessCheck=Type.Object({...scopeControl.properties,sourceStates:Type.Record(Type.String(),nativeState),sourceVerified:Type.Boolean(),
	cellChecks:Type.Array(Type.Object({boundsMm:LocalOverlapBounds,commonSolidStates:Type.Array(nativeState),passed:Type.Boolean()},strict),{maxItems:1024})},strict);
const coverage = Type.Object({ method: Type.Literal("exact-native-box-partition"), complete: Type.Boolean(),
	scopeBoundsMm: LocalOverlapBounds, sourceBoundsMm: Type.Tuple([LocalOverlapBounds,LocalOverlapBounds]), boundsPaddingMm:Type.Number({exclusiveMinimum:0}),
	disjointSourceBounds:Type.Boolean(), attemptedCellCount:Type.Integer({minimum:0,maximum:1024}), measuredCellCount:Type.Integer({minimum:0,maximum:1024}),
	unresolvedCellCount:Type.Integer({minimum:0,maximum:1024}), cells:Type.Array(Type.Union([measuredCell,blockedCell]),{maxItems:1024}),
	unresolvedCells:Type.Array(blockedCell,{maxItems:1024}), booleanWarnings:Type.Array(Type.String({maxLength:2400}),{maxItems:1024}),
	independentCoverage:Type.Object({method:Type.Enum(["exact-axis-aligned-boxes","unproved-native-occupancy"]),passed:Type.Boolean(),expectedVolumeMm3:Type.Optional(Type.Number({minimum:0}))},strict),
	witnessChecks:Type.Array(witnessCheck,{maxItems:256}),
	budget:Type.Object({splitCounts:Type.Tuple([Type.Integer({minimum:1,maximum:16}),Type.Integer({minimum:1,maximum:16}),Type.Integer({minimum:1,maximum:16})]),
		deadlineSeconds:Type.Number({exclusiveMinimum:0}),maxDepth:Type.Integer({minimum:0,maximum:8}),maxCells:Type.Integer({minimum:1,maximum:1024})},strict),
	scope:Type.Literal("full-pair-volume"),componentConnectivityProved:Type.Literal(false),sourceUnchanged:Type.Literal(true) },strict);
const result = Type.Object({
	schemaVersion: Type.Literal(1), source: Type.Unknown(), bodyIndices: pair, boundsMm: LocalOverlapBounds,
	status: Type.Enum(["measured", "blocked"]), repairEligible: Type.Boolean(),
	occurrences: Type.Tuple([occurrence(), occurrence()]),
	measurement: Type.Optional(Type.Object({
		volumeMm3: Type.Number({ minimum: 0 }), wholePairCovered: Type.Boolean(), components: Type.Array(component),
	}, strict)),
	nearbyEntities: Type.Optional(Type.Array(Type.Object({ bodyIndex: index, ...nativeEntities.properties }, strict))),
	blockers: Type.Array(blocker, {maxItems:268}),
	coverage: Type.Optional(coverage),
	sourceNeighborhood: Type.Optional(sourceNeighborhood),
	sourceNeighborhoodError: Type.Optional(Type.String({ minLength: 1, maxLength: 280 })),
}, strict);

function occurrence() {
	return Type.Object({
		bodyIndex: index, cadName: Type.String({ minLength: 1, maxLength: 512 }),
		instancePath: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 1, maxItems: 64 }),
		identity: Type.Enum(["geometry", "label-only"]), standard: Type.Boolean(), exact: Type.Boolean(),
	}, strict);
}

export type LocalOverlapJob = Static<typeof LocalOverlapSelection> & { file: string };
export type LocalOverlapResult = Omit<Static<typeof result>, "source"> & { source: ReturnType<typeof cleanSource> };
export type LocalOverlapEvidence = LocalOverlapResult & { file: string; evidenceId: string; evidenceFile: string };
export type OverlapBounds = Static<typeof LocalOverlapBounds>;
const volumeToleranceMm3 = 1e-6;
const lengthToleranceMm = 2e-6;

export function validOverlapBounds(box: OverlapBounds, allowFlat = false) {
	return box.min.every((min, i) => cadNumber(min) && cadNumber(box.max[i]) && (allowFlat ? min <= box.max[i]! : min < box.max[i]!));
}

export function validateLocalOverlapJob(job: LocalOverlapJob): void {
	const { file, ...selection } = job;
	if (typeof file !== "string" || !/\.(step|stp)$/i.test(file) || !Value.Check(LocalOverlapSelection, selection) ||
		job.bodyIndices[0] === job.bodyIndices[1] || !validOverlapBounds(job.boundsMm)) {
		throw new Error("Select two distinct STEP instances, their source hash, and finite, ordered XYZ bounds in millimetres.");
	}
	const controls=[...(job.scopeControls??[]),...(job.overlapWitnesses??[])];
	if(controls.length>256||new Set(controls.map(c=>c.label)).size!==controls.length||
		controls.some(c=>!c.pointMm.every(cadNumber))||job.scopeControls?.some(c=>c.expectedInsideBodyIndices.some(i=>!job.bodyIndices.includes(i)))||
		(controls.length&&job.coverage!=="whole-pair"))throw new Error("Native controls require unique labels, finite world-mm points and the selected whole-pair instances.");
}

const contains = (outer: OverlapBounds, inner: OverlapBounds, margin: number) =>
	inner.min.every((min, i) => min >= outer.min[i]! + margin && inner.max[i]! <= outer.max[i]! - margin);

export function parseLocalOverlapResult(value: unknown, job: LocalOverlapJob): LocalOverlapResult {
	if (!Value.Check(result, value) || !validSource(value.source) || value.source.lengthUnit !== "mm" || value.source.sha256 !== job.sourceSha256 ||
		!isDeepStrictEqual(value.bodyIndices, job.bodyIndices) || !isDeepStrictEqual(value.boundsMm, job.boundsMm) ||
		!isDeepStrictEqual(value.occurrences.map(row => row.bodyIndex), job.bodyIndices)) {
		throw new Error("Malformed local Boolean evidence or different STEP, instance selection, or window.");
	}
	const { measurement } = value;
	if(value.coverage) validatePartitionCoverage(value,job);
	else if(job.coverage === "whole-pair") throw new Error("The worker did not return full-pair coverage evidence.");
	if (job.coverage === "location-window" && measurement?.wholePairCovered)
		throw new Error("A native alert window cannot establish whole-pair coverage.");
	if (value.sourceNeighborhood || value.sourceNeighborhoodError) {
		if (job.coverage !== "location-window" || value.sourceNeighborhood && value.sourceNeighborhoodError)
			throw new Error("Native source faces belong to one bounded alert window.");
		if (value.sourceNeighborhood) validateSourceNeighborhood(value.sourceNeighborhood, job);
	}
	if ([...value.blockers,...(value.coverage?.unresolvedCells.flatMap(c=>c.blockers)??[])].some(row => (row.bodyIndex !== undefined && !job.bodyIndices.includes(row.bodyIndex)) ||
		row.alerts?.some(alert => alert.entities.some(entity => (entity.boundsMm && !validOverlapBounds(entity.boundsMm, true)) ||
			entity.sourceEntities.some(source => !job.bodyIndices.includes(source.bodyIndex)))))) {
		throw new Error("A native Boolean alert has invalid bounds or refers to a different occurrence.");
	}
	if ((!value.coverage && (value.status === "measured") !== !!measurement) ||
		(!measurement && !value.blockers.length) ||
		measurement && (!cadNumber(measurement.volumeMm3) || measurement.components.some(row =>
			!cadNumber(row.volumeMm3) || !validOverlapBounds(row.boundsMm) ||
			!contains(value.coverage?.scopeBoundsMm ?? job.boundsMm, row.boundsMm, measurement.wholePairCovered && !value.coverage ? lengthToleranceMm : -lengthToleranceMm)) ||
			Math.abs(measurement.components.reduce((sum, row) => sum + row.volumeMm3, 0) - measurement.volumeMm3) >
				Math.max(1e-15, Math.abs(measurement.volumeMm3) * 1e-12))) {
		throw new Error("The local Boolean volumes or component bounds are inconsistent.");
	}
	const eligible = !value.coverage && !!measurement?.wholePairCovered && measurement.volumeMm3 > volumeToleranceMm3 &&
		value.blockers.length === 0 && value.occurrences.every(row => row.standard && row.exact && row.identity === "geometry");
	if (eligible !== value.repairEligible || (eligible !== !!value.nearbyEntities) ||
		(value.nearbyEntities && !isDeepStrictEqual(value.nearbyEntities.map(row => row.bodyIndex), job.bodyIndices))) {
		throw new Error("The local Boolean evidence has inconsistent repair eligibility.");
	}
	return { ...value, source: cleanSource(value.source) };
}

function validateSourceNeighborhood(value: OverlapSourceNeighborhood, job: LocalOverlapJob) {
	const centre = job.boundsMm.min.map((a, i) => (a + job.boundsMm.max[i]) / 2);
	const radius = Math.hypot(...job.boundsMm.max.map((v, i) => v - centre[i]));
	const valid = (row: (typeof value.sources)[0]["faces"][number]) =>
		row.pointMm.every(cadNumber) && cadNumber(row.distanceMm) && row.distanceMm <= radius + lengthToleranceMm &&
		Math.abs(Math.hypot(...row.pointMm.map((v, i) => v - centre[i])) - row.distanceMm) <= lengthToleranceMm;
	if (!value.centreMm.every((v, i) => cadNumber(v) && Math.abs(v - centre[i]) <= lengthToleranceMm) ||
		!cadNumber(value.searchRadiusMm) || Math.abs(value.searchRadiusMm - radius) > lengthToleranceMm ||
		value.sources.some((source, i) => {
			const faces = new Set(source.faces.map(row => row.index));
			const edges = new Set(source.sharedEdges.map(row => row.index));
			return source.bodyIndex !== job.bodyIndices[i] || faces.size !== source.faces.length || edges.size !== source.sharedEdges.length ||
				!source.faces.every(valid) || source.sharedEdges.some(row => !valid(row) || row.faceIndices[0] >= row.faceIndices[1] ||
					row.faceIndices.some(index => !faces.has(index)) ||
					row.joinedSupportScope && !row.joinedSupportDeviationMm ||
					row.joinedSupportDeviationMm && (!row.matchingSplineRail || !row.joinedSupportDeviationMm.every(cadNumber)));
		})) throw new Error("Native source faces or shared edges do not match the selected alert window.");
}

/** Full-pair volume coverage is diagnostic only; cell seams do not prove connected repair components. */
function validatePartitionCoverage(value: Static<typeof result>, job: LocalOverlapJob) {
	const c=value.coverage!,m=value.measurement;
	const fail=()=>{throw new Error("The native full-pair coverage is inconsistent or truncated.");};
	if(job.coverage!=="whole-pair"||!m||!cadNumber(c.boundsPaddingMm)||!validOverlapBounds(c.scopeBoundsMm)||!c.sourceBoundsMm.every(b=>validOverlapBounds(b,true)))return fail();
	const expectedControls=[...(job.scopeControls??[]),...(job.overlapWitnesses??[]).map(r=>({...r,expectedInsideBodyIndices:job.bodyIndices}))];
	if(!isDeepStrictEqual(c.witnessChecks.map(({label,pointMm,expectedInsideBodyIndices})=>({label,pointMm,expectedInsideBodyIndices})),expectedControls)||
		c.witnessChecks.some(r=>!isDeepStrictEqual(Object.keys(r.sourceStates).sort(),job.bodyIndices.map(String).sort())||
			r.sourceVerified!==job.bodyIndices.every(i=>r.sourceStates[String(i)]===(r.expectedInsideBodyIndices.includes(i)?"TopAbs_IN":"TopAbs_OUT"))||
			r.cellChecks.some(check=>!validOverlapBounds(check.boundsMm)||r.pointMm.some((p,i)=>p<check.boundsMm.min[i]||p>check.boundsMm.max[i])||!contains(c.scopeBoundsMm,check.boundsMm,-lengthToleranceMm)||
				check.passed!==(r.sourceVerified&&(r.expectedInsideBodyIndices.length===2?
					check.commonSolidStates.includes("TopAbs_IN")||(check.commonSolidStates.includes("TopAbs_ON")&&r.pointMm.some((p,i)=>p===check.boundsMm.min[i]||p===check.boundsMm.max[i])):
					check.commonSolidStates.every(state=>state==="TopAbs_OUT"))))))return fail();
	if(c.complete&&c.witnessChecks.some(r=>!r.sourceVerified||(!c.disjointSourceBounds&&contains(c.scopeBoundsMm,{min:r.pointMm,max:r.pointMm},0)&&!r.cellChecks.length)))return fail();
	const independent=c.independentCoverage;
	if(independent.method==="unproved-native-occupancy"?(independent.passed||c.complete||independent.expectedVolumeMm3!==undefined):
		(independent.expectedVolumeMm3===undefined||!cadNumber(independent.expectedVolumeMm3)||independent.passed!==c.complete||
			(c.complete&&Math.abs(m.volumeMm3-independent.expectedVolumeMm3)>Math.max(1e-12,independent.expectedVolumeMm3*2e-10))))return fail();
	const lower=c.sourceBoundsMm[0].min.map((v,i)=>Math.max(v,c.sourceBoundsMm[1].min[i]));
	const upper=c.sourceBoundsMm[0].max.map((v,i)=>Math.min(v,c.sourceBoundsMm[1].max[i]));
	const disjoint=lower.some((v,i)=>v>upper[i]);
	if(c.disjointSourceBounds!==disjoint||lower.some((v,i)=>Math.abs(c.scopeBoundsMm.min[i]-(Math.min(v,upper[i])-c.boundsPaddingMm))>lengthToleranceMm)||
		upper.some((v,i)=>Math.abs(c.scopeBoundsMm.max[i]-(Math.max(v,lower[i])+c.boundsPaddingMm))>lengthToleranceMm))return fail();
	const measured=c.cells.filter(r=>r.status==="measured"), unresolved=c.cells.filter(r=>r.status==="blocked");
	if(c.measuredCellCount!==measured.length||c.unresolvedCellCount!==unresolved.length||!isDeepStrictEqual(c.unresolvedCells,unresolved)||
		new Set(c.cells.map(r=>r.id)).size!==c.cells.length||c.attemptedCellCount>c.budget.maxCells||
		c.cells.some(r=>r.depth>c.budget.maxDepth||!validOverlapBounds(r.boundsMm)||!contains(c.scopeBoundsMm,r.boundsMm,-lengthToleranceMm))||
		!isDeepStrictEqual(m.components,measured.flatMap(r=>r.components))||
		measured.some(r=>r.components.some(p=>!contains(r.boundsMm,p.boundsMm,-lengthToleranceMm))||Math.abs(r.volumeMm3-r.components.reduce((s,p)=>s+p.volumeMm3,0))>Math.max(1e-12,r.volumeMm3*1e-12))||
		c.complete!==(value.blockers.length===0&&unresolved.length===0)||m.wholePairCovered!==c.complete||
		(value.status==="measured")!==c.complete||value.repairEligible||value.nearbyEntities||
		(c.complete&&!value.occurrences.every(r=>r.standard&&r.exact&&r.identity==="geometry")))return fail();
	if(disjoint){if(c.cells.length||c.attemptedCellCount||m.volumeMm3)return fail();return;}
	if(!validOverlapBounds(c.scopeBoundsMm)||!c.cells.length)return fail();
	const volume=(b:OverlapBounds)=>b.min.reduce((n,v,i)=>n*(b.max[i]-v),1);
	const boxVolume=volume(c.scopeBoundsMm);
	if(Math.abs(c.cells.reduce((s,r)=>s+volume(r.boundsMm),0)-boxVolume)>Math.max(1e-9,boxVolume*1e-10))return fail();
	for(let i=0;i<c.cells.length;i++)for(let j=0;j<i;j++){
		const a=c.cells[i].boundsMm,b=c.cells[j].boundsMm;
		if(a.min.every((v,k)=>Math.min(a.max[k],b.max[k])-Math.max(v,b.min[k])>1e-9))return fail();
	}
}

const protection = Type.Object({
	schemaVersion: Type.Literal(1), sourceSha256: digest, retainBodyIndex: index, trimBodyIndex: index,
	boundsMm: LocalOverlapBounds, overlapEvidenceId: Type.String({ pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$" }),
	overlapEvidenceSha256: digest, volumeMm3: Type.Number({ exclusiveMinimum: volumeToleranceMm3 }),
	components: Type.Array(component, { minItems: 1 }), protectedTrim: nativeEntities, observations: Type.Unknown(),
}, strict);
type Observations = Pick<ReconstructionProtection, "contacts" | "gaps" | "referenceGaps" | "occupancy">;
export type OverlapProtectionManifest = Omit<Static<typeof protection>, "observations"> & { observations: Observations };
export interface MeasuredOverlapProtection { sha256: string; manifest: OverlapProtectionManifest }

export function parseOverlapProtection(value: unknown, job: {
	sourceSha256: string; retainBodyIndex: number; trimBodyIndex: number; boundsMm: OverlapBounds;
}): OverlapProtectionManifest {
	if (!Value.Check(protection, value) || value.sourceSha256 !== job.sourceSha256 ||
		value.retainBodyIndex !== job.retainBodyIndex || value.trimBodyIndex !== job.trimBodyIndex ||
		!isDeepStrictEqual(value.boundsMm, job.boundsMm) || !validOverlapBounds(value.boundsMm) ||
		!cadNumber(value.volumeMm3) || value.components.some(row => !cadNumber(row.volumeMm3) ||
			!validOverlapBounds(row.boundsMm) || !contains(job.boundsMm, row.boundsMm, lengthToleranceMm))) {
		throw new Error("The measured protection JSON does not identify this STEP, instances, and contained overlap.");
	}
	const bodyIndices = [job.retainBodyIndex, job.trimBodyIndex];
	const observations = parseProtectionManifest({ schemaVersion: 1, sourceSha256: job.sourceSha256, bodyIndices,
		protection: value.observations }, job.sourceSha256, bodyIndices);
	if (Object.keys(observations).some(key => !["contacts", "gaps", "referenceGaps", "occupancy"].includes(key)) ||
		observations.occupancy?.some(row => row.candidateStates !== undefined)) {
		throw new Error("Measured Boolean protection must preserve the original contact, gap, and material observations.");
	}
	return { ...value, observations };
}

export function validateMeasuredOverlapProtection(value: MeasuredOverlapProtection, job: Parameters<typeof parseOverlapProtection>[1]) {
	if (!value || !cadDigest(value.sha256)) throw new Error("The generated overlap protection digest is invalid.");
	parseOverlapProtection(value.manifest, job);
}

export function boundLocalOverlapEvidence(value: unknown, job: Parameters<typeof parseOverlapProtection>[1] & { file: string },
	evidenceId: string, evidenceFile: string): LocalOverlapEvidence {
	if (!value || typeof value !== "object") throw new Error("A saved local overlap measurement is required.");
	const { file, evidenceId: id, evidenceFile: path, ...report } = value as LocalOverlapEvidence;
	if (file !== job.file || id !== evidenceId || path !== evidenceFile) {
		throw new Error("The measured overlap evidence belongs to a different STEP or evidence ID.");
	}
	const bodyIndices: [number, number] = report.bodyIndices?.[0] === job.trimBodyIndex
		? [job.trimBodyIndex, job.retainBodyIndex] : [job.retainBodyIndex, job.trimBodyIndex];
	return { ...parseLocalOverlapResult(report, {
		file, bodyIndices, sourceSha256: job.sourceSha256, boundsMm: job.boundsMm,
	}), file, evidenceId: id, evidenceFile: path };
}

export function verifyOverlapProtectionEvidence(manifest: OverlapProtectionManifest, evidence: LocalOverlapEvidence, hash: string) {
	const measurement = evidence.measurement;
	if (!evidence.repairEligible || !measurement || evidence.evidenceId !== manifest.overlapEvidenceId ||
		hash !== manifest.overlapEvidenceSha256 || manifest.volumeMm3 !== measurement.volumeMm3 ||
		!isDeepStrictEqual(manifest.components, measurement.components)) {
		throw new Error("The overlap protection does not match verified closed common material within the reviewed window.");
	}
	const nearby = evidence.nearbyEntities?.find(row => row.bodyIndex === manifest.trimBodyIndex);
	if (!nearby || (["faceIndices", "edgeIndices"] as const).some(kind =>
		manifest.protectedTrim[kind].some(index => nearby[kind].includes(index)))) {
		throw new Error("The measured overlap reaches previously protected geometry on the trim body.");
	}
}
