import type { CadValidityResult } from "../../../engine/cad/cad-validity.ts";
import type { GeometryReport } from "../../../engine/types.ts";
import type { CadProblem } from "../../shared/model-window.ts";

const LIMIT = 24;

export function overlapBodies(overlap: GeometryReport["overlaps"][number], report: GeometryReport): number[] | undefined {
	if (Number.isSafeInteger(overlap.aIndex) && Number.isSafeInteger(overlap.bIndex) &&
		overlap.aIndex! >= 0 && overlap.aIndex! < overlap.bIndex! && overlap.bIndex! < report.bodyCount) return [overlap.aIndex!, overlap.bIndex!];
	// Before native overlap receipts carried indices, a complete inventory can still uniquely identify a pair.
	if (report.bodies.length !== report.bodyCount || overlap.a === overlap.b) return;
	const matches = (name: string) => report.bodies.flatMap((body, i) => body.cadName === name ? [i] : []);
	const a = matches(overlap.a), b = matches(overlap.b);
	if (a.length === 1 && b.length === 1) return [a[0], b[0]];
}

export function cadInspectionProblems(report: GeometryReport): CadProblem[] {
	const issues: CadProblem[] = (report.geometryIssues ?? []).slice(0, LIMIT).map(issue => ({
		id: `signed-volume-${issue.bodyIndex}`, bodyIndices: [issue.bodyIndex],
		message: `${issue.cadName} · Non-positive signed volume`, detail: `Native body · ${issue.volumeMm3.toPrecision(6)} mm³`,
	}));
	if (report.overlapCheck?.complete !== true) {
		const pair = report.overlapCheck?.failedPair;
		issues.push({ id: "overlap-check-incomplete", bodyIndices: pair ? [pair.aIndex, pair.bIndex] : undefined,
			message: pair ? `${pair.aName} ↔ ${pair.bName} · Overlap check incomplete` : "Overlap check incomplete",
			detail: (report.overlapCheck?.reason ?? "No native pair identity was saved.").slice(0, 600) });
	}
	for (const [index, overlap] of report.overlaps.slice(0, LIMIT).entries()) {
		const bodyIndices = overlapBodies(overlap, report);
		issues.push({ id: `overlap-${index}`, bodyIndices,
			message: `${overlap.a} ↔ ${overlap.b} · ${overlap.volumeMm3.toPrecision(6)} mm³ overlap`,
			detail: bodyIndices ? "Native body pair" : "The saved names do not uniquely identify a native body pair." });
	}
	if (issues.length > LIMIT || (report.geometryIssues?.length ?? 0) > LIMIT || report.overlaps.length > LIMIT)
		return [...issues.slice(0, LIMIT - 1), { id: "more-cad-problems", message: "Additional CAD issues in the inspection",
			detail: "The model window reached its finding limit. Review the saved CAD evidence for the full list." }];
	return issues;
}

export function cadValidityProblems(result: CadValidityResult, sha256: string, allowNativeBounds = false): CadProblem[] {
	if (result.source.sha256 !== sha256) return [];
	const rows: CadProblem[] = [];
	for (const body of result.bodies) {
		if (body.standard && body.exact) continue;
		const bodyIndices = body.identity === "geometry" ? [body.bodyIndex] : undefined;
		if (!body.faces.length) rows.push({ id: `invalid-body-${body.bodyIndex}`, bodyIndices,
			message: `${body.name} · Native CAD validity issue`, detail: body.policy.reason });
		for (const face of body.faces.slice(0, LIMIT)) {
			const display = bodyIndices && face.displayTrianglesMm ? { bodyIndex: body.bodyIndex, faceIndex: face.faceIndex, trianglesMm: face.displayTrianglesMm } : undefined;
			const box = allowNativeBounds && !display ? face.boundsMm : undefined;
			rows.push({ id: `invalid-face-${body.bodyIndex}-${face.faceIndex}`, bodyIndices,
				message: `${body.name} · CAD face ${face.faceIndex} failed validity`, face: display,
				boundsMm: box ? [box[0], box[3], box[1], box[4], box[2], box[5]] : undefined,
				detail: display ? "Source-bound OCCT face" : box ? "Native STEP face bounds. Surface correspondence requires separate verification."
					: bodyIndices ? "Body location only. A display surface for this native face is unavailable."
						: "Display location unavailable because the native occurrence has only a label match." });
		}
	}
	if (!result.coverage.complete) rows.unshift({ id: "validity-incomplete", message: "CAD validity coverage incomplete",
		detail: result.coverage.reasons.join(", ") || "No localized native evidence was saved." });
	return rows.slice(0, LIMIT);
}
