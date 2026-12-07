import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { isDeepStrictEqual } from "node:util";
import type { CadValidityResult } from "./cad-validity.ts";
import { ExteriorGuideTrims } from "./reconstruction-exterior-types.ts";
import { PcurveTrial, permitsPcurve, validPcurveException, validPcurveTrial, type PcurveExceptionGuard } from "./pcurve-exception.ts";
import { PcurveFitPlan, PcurveFitQuery, PcurveFitReport, fitPlanMatches, fitReportMatches, sortedSides } from "./pcurve-fit.ts";
import { validateReconstructionJob, type ReconstructionJob } from "./reconstruction.ts";

const strict = { additionalProperties: false };
const digest = Type.String({ pattern: "^[0-9a-f]{64}$" });
const subshape = Type.Integer({ minimum: 1 });
const index = Type.Integer({ minimum: 0 });
const coedge = { edgeIndex: subshape, faceIndex: subshape };
const Locks = Type.Array(Type.Object({
	bodyIndex: index, faceIndices: Type.Array(subshape), edgeIndices: Type.Array(subshape),
}, strict));
const MeasuredBody = Type.Object({
	bodyIndex: index, failedFacesBefore: index, failedFacesAfter: index,
	fits: Type.Array(Type.Object({
		...coedge, toleranceMm: Type.Number({ exclusiveMinimum: 0 }), beforeMm: Type.Number(),
		fittedMm: Type.Number({ minimum: 0 }),
	}, strict), { maxItems: 64 }),
	deferred: Type.Array(Type.Object({ ...coedge, reason: Type.String({ minLength: 1, maxLength: 320 }) }, strict)),
}, strict);
const Measurement = Type.Object({
	sourceSha256: digest,
	rows: Type.Array(ExteriorGuideTrims.properties.rows.items),
	bodies: Type.Array(MeasuredBody, { minItems: 1, maxItems: 8 }),
	trial: Type.Optional(PcurveTrial),
	fitDiagnostic: Type.Optional(PcurveFitReport),
}, strict);
const GeneratedProtection = Type.Object({
	sha256: digest,
	bodies: Measurement.properties.bodies,
	policy: Type.Optional(Type.Object({
		messageId: Type.String({ minLength: 1, maxLength: 128 }),
		quote: Type.String({ minLength: 1, maxLength: 1000 }),
	}, strict)),
}, strict);

export type ExteriorProtectionJob = Omit<ReconstructionJob, "protection"> & {
	locks: Static<typeof Locks>;
	pairedEdgeIndex?: number;
	pcurveException?: PcurveExceptionGuard;
	fitDiagnostic?: PcurveFitQuery;
};
export type ExteriorProtectionMeasurement = Static<typeof Measurement>;
export type GeneratedCadProtection = Static<typeof GeneratedProtection>;

export function validateExteriorProtectionJob(job: ExteriorProtectionJob): void {
	const { pcurveException, pcurveFit, fitDiagnostic, ...scope } = job;
	validateReconstructionJob(scope);
	if (!Value.Check(Locks, job.locks) || !isDeepStrictEqual(job.locks.map(row => row.bodyIndex), job.bodyIndices)) {
		throw new Error("Measured protection requires the preserved native entities for each selected body.");
	}
	if (job.pairedEdgeIndex !== undefined && (job.bodyIndices.length !== 1 || !Value.Check(subshape, job.pairedEdgeIndex))) {
		throw new Error("Select one occurrence and one native edge for the two-sided trim measurement.");
	}
	if (pcurveException && (job.pairedEdgeIndex === undefined || !validPcurveException(pcurveException, job.sourceSha256, job.bodyIndices, job.pairedEdgeIndex))) {
		throw new Error("The parameter-curve exception differs from the selected original edge or occurrence.");
	}
	if (fitDiagnostic && (pcurveException || pcurveFit || job.pairedEdgeIndex !== undefined || job.bodyIndices.length !== 1 ||
		!Value.Check(PcurveFitQuery, fitDiagnostic) || !sortedSides(fitDiagnostic.faceIndices))) {
		throw new Error("A fit diagnostic needs one original guide and a distinct face selection.");
	}
	if (pcurveFit && (job.bodyIndices.length !== 1 || !Value.Check(PcurveFitPlan, pcurveFit) ||
		!sortedSides(pcurveFit.targets.map(target => target.faceIndex)) ||
		job.pairedEdgeIndex !== (pcurveFit.targets.length === 2 ? pcurveFit.edgeIndex : undefined))) {
		throw new Error("The resolved numerical goals do not match the selected original guide.");
	}
}

export function validGeneratedCadProtection(value: unknown): value is GeneratedCadProtection {
	return Value.Check(GeneratedProtection, value);
}

export function parseExteriorProtectionMeasurement(value: unknown, job: ExteriorProtectionJob,
	diagnosis: CadValidityResult): ExteriorProtectionMeasurement {
	if (!Value.Check(Measurement, value) || value.sourceSha256 !== job.sourceSha256 ||
		!isDeepStrictEqual(value.bodies.map(body => body.bodyIndex), job.bodyIndices)) {
		throw new Error("The measured trim proposal identifies a different STEP or body selection.");
	}
	const exception = job.pcurveException;
	if (job.fitDiagnostic ? !fitReportMatches(value.fitDiagnostic, job.bodyIndices[0]!, job.fitDiagnostic) || value.rows.length !== 0
		: value.fitDiagnostic !== undefined) {
		throw new Error("The native fit diagnostic does not match the selected guide or face sides.");
	}
	if (job.pcurveFit && value.rows.length && !fitPlanMatches(job.pcurveFit, {
		schemaVersion: job.pairedEdgeIndex === undefined ? 1 : 2, sourceSha256: job.sourceSha256, rows: value.rows,
	}, job.bodyIndices)) throw new Error("The measured trim proposal targets a different edge or face.");
	if (exception ? !validPcurveTrial(value.trial, exception) || (value.trial.phase === "review_ready") !== (value.rows.length === 2) : value.trial !== undefined) {
		throw new Error("The native parameter-curve trial differs from its authorized scope.");
	}
	const key = (edge: number, face: number) => `${edge}:${face}`;
	let fitCount = 0;
	for (const body of value.bodies) {
		const original = diagnosis.bodies.find(row => row.bodyIndex === body.bodyIndex);
		const locks = job.locks.find(row => row.bodyIndex === body.bodyIndex)!;
		const rows = value.rows.filter(row => row.bodyIndex === body.bodyIndex);
		if (!original?.coverage.complete || body.failedFacesBefore !== original.failedFacesObserved ||
			body.failedFacesAfter > body.failedFacesBefore || rows.length !== body.fits.length ||
			(!rows.length && body.failedFacesBefore !== body.failedFacesAfter)) {
			throw new Error("The measured trim proposal has different diagnosis coverage.");
		}
		if (job.pairedEdgeIndex !== undefined && rows.length &&
			(rows.length !== 2 || body.failedFacesAfter !== 0 || rows.some(row => row.edgeIndex !== job.pairedEdgeIndex) ||
			 rows[0]!.targetFaceIndex === rows[1]!.targetFaceIndex || rows[0]!.sourceStepEdgeEntity !== rows[1]!.sourceStepEdgeEntity)) {
			throw new Error("The measured repair did not verify both sides of the selected original guide.");
		}
		const observed = new Map(original.faces.flatMap(face =>
			face.edges.map(edge => [key(edge.edgeIndex, face.faceIndex), edge] as const)));
		if (value.fitDiagnostic && value.fitDiagnostic.sides.some(side => {
			const defect = observed.get(key(value.fitDiagnostic!.edgeIndex, side.faceIndex));
			const saved = defect?.deviation;
			return side.toleranceMm !== defect?.toleranceMm || side.original?.maxDeviationMm !== saved?.maxDeviationMm ||
				side.original?.parameter !== saved?.parameter || !isDeepStrictEqual(side.original?.pointMm, saved?.pointMm);
		})) throw new Error("The full-edge fit report does not match its saved native source diagnosis.");
		if (exception && value.trial!.sides.some(side => {
			const defect = observed.get(key(exception.edgeIndex, side.faceIndex));
			return side.toleranceMm !== defect?.toleranceMm || side.beforeMm !== defect?.deviation?.maxDeviationMm ||
				!isDeepStrictEqual(side.witnessMm, defect?.deviation?.pointMm);
		})) throw new Error("The reported scoped trial does not match its saved curve-on-surface diagnosis.");
		const reported = new Set([...body.fits, ...body.deferred].map(row => key(row.edgeIndex, row.faceIndex)));
		if (reported.size !== observed.size || reported.size !== rows.length + body.deferred.length ||
			[...reported].some(id => !observed.has(id))) {
			throw new Error("The measured trim report does not account for each diagnosed relationship.");
		}
		for (const [i, fit] of body.fits.entries()) {
			const row = rows[i]!;
			const defect = observed.get(key(fit.edgeIndex, fit.faceIndex));
			const target = job.pcurveFit?.targets.find(side => side.faceIndex === fit.faceIndex);
			if (!defect?.deviation || defect.seam || row.edgeIndex !== fit.edgeIndex ||
				row.targetFaceIndex !== fit.faceIndex || row.sourceName !== original.name ||
				!isDeepStrictEqual(row.instancePath, original.instancePath) ||
				((locks.edgeIndices.includes(fit.edgeIndex) || locks.faceIndices.includes(fit.faceIndex)) &&
				 !permitsPcurve(exception, body.bodyIndex, fit.edgeIndex, fit.faceIndex)) ||
				(exception && (!permitsPcurve(exception, body.bodyIndex, fit.edgeIndex, fit.faceIndex) || row.sourceStepEdgeEntity !== value.trial?.sourceStepEdgeEntity ||
				 value.trial.sides.find(side => side.faceIndex === fit.faceIndex)?.fittedMm !== fit.fittedMm)) ||
				![fit.beforeMm, fit.toleranceMm, fit.fittedMm].every(Number.isFinite) ||
				fit.toleranceMm !== defect.toleranceMm || !(fit.fittedMm <= fit.toleranceMm && fit.toleranceMm < fit.beforeMm) ||
				(job.pcurveFit && (!target || !(fit.fittedMm < target.targetMm && target.targetMm < fit.toleranceMm))) ||
				Math.abs(fit.beforeMm - defect.deviation.maxDeviationMm) > Math.max(1e-12, fit.beforeMm * 1e-6)) {
				throw new Error("The proposed trim does not match the measured source defect or its preserved geometry.");
			}
		}
		fitCount += body.fits.length;
	}
	if (fitCount !== value.rows.length) throw new Error("The measured trim proposal includes an unselected body.");
	return value;
}
