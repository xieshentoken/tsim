import { projectGeometryDirectory, projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { GeometryWorker } from "../../../engine/cad/worker.ts";
import type { InterfacePreview } from "../../shared/interface-repair.ts";
import type { TaskCadWorkflow } from "./cad-workflow.ts";
import type { TaskModelReview } from "./model-operation-review.ts";

export async function previewCadHealing(project: string, cad: TaskCadWorkflow, model: TaskModelReview, worker: GeometryWorker,
	identity: string, planId: string, signal: AbortSignal): Promise<InterfacePreview | undefined> {
	const review = cad.view();
	if (review?.plan.id !== planId || (review.plan.strategy !== "pcurve-reprojection" && review.plan.strategy !== "protected-healing")) return;
	const { plan, candidate } = review;
	if (review.stale || review.stage !== "candidate" || (candidate?.schemaVersion !== 3 && candidate?.schemaVersion !== 5)) throw new Error("The verified healing candidate is unavailable.");
	const basis = await model.cadInspectionBasis(identity, signal);
	if (basis.sha256 !== plan.sourceSha256) throw new Error("The active source no longer matches the healing candidate.");
	const row = candidate.bodyMapping.find(item => item.sourceIndex === plan.body.index);
	if (!row) throw new Error("The healed occurrence has no verified source mapping.");
	const boundsMm = [...plan.boundsMm.min, ...plan.boundsMm.max];
	const area = projectGeometryDirectory(project, ".thermal/geometry");
	const read = async (useCandidate: boolean) => {
		const selected = await cad.verifyPreview(planId, useCandidate, signal);
		const file = projectStepFile(project, selected);
		const sourceSha256 = useCandidate ? candidate.outputSha256 : plan.sourceSha256;
		const result = await worker.previewSourceWindow({ file, sourceSha256, boundsMm, regions: ["healed solid"],
			bodyIndex: useCandidate ? row.candidateIndex : row.sourceIndex }, area, { signal });
		if (result.sourceSha256 !== sourceSha256 || JSON.stringify(result.boundsMm) !== JSON.stringify(boundsMm) ||
			result.sourceRegions?.length !== 1 || result.sourceRegions[0].region !== "healed solid") {
			throw new Error("The preview is unavailable for the verified occurrence.");
		}
		return result;
	};
	const original = await read(false);
	const healed = await read(true);
	await model.cadInspectionBasis(identity, signal);
	const latest = cad.view();
	if (latest?.stage !== "candidate" || latest.plan.id !== planId || latest.candidate?.outputSha256 !== candidate.outputSha256) {
		throw new Error("The healing candidate changed during comparison.");
	}
	return { sourceRegions: original.sourceRegions, regions: healed.sourceRegions, sourceDeflectionMm: original.sourceDeflectionMm,
		sourceWarnings: [...original.sourceWarnings, ...healed.sourceWarnings] };
}
