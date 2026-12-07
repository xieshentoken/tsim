import { useMemo, useRef, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import type { InterfacePreview } from "../../shared/interface-repair.ts";
import type { WorkflowReviewController } from "../workflow/SimulationWorkflowCard.tsx";
import { cadComparisonClip, cadComparisonPatches, type CadComparisonMode } from "./cadPreprocessingDisplay.ts";

/** A preview request never changes which viewport the user selected. */
export function useCadPreprocessingView(controller: WorkflowReviewController | undefined, active: boolean) {
	const review = controller?.view.cadPreprocessing, candidate = review?.candidate;
	const model = controller?.view.modelReview, repair = controller?.view.cad;
	const keys = {
		local: JSON.stringify([controller?.project, controller?.taskId, review?.identity, review?.sourceSha256, review?.settingsSha256, candidate?.id, candidate?.runId]),
		healing: JSON.stringify([controller?.project, controller?.taskId, model?.identity, repair?.plan.id, repair?.candidate?.outputSha256]),
	};
	const current = useRef(keys); current.current = keys;
	const intent = useRef(0);
	const [state, setState] = useState<{ key: string; geometry?: InterfacePreview; pending?: boolean; error?: string }>();
	const [selection, setSelection] = useState<{ key: string; mode: CadComparisonMode; kind: "local" | "healing" }>();
	const [clipAxis, setClipAxis] = useState<"none" | "x" | "y" | "z">("none");
	const [coordinateMm, setCoordinateMm] = useState("0");
	const kind = selection?.kind ?? "local", key = keys[kind];
	const currentState = state?.key === key ? state : undefined;
	const mode = selection?.key === key ? selection.mode : undefined;
	const validReview = review?.identity === controller?.view.modelReview?.identity && review?.sourceSha256 === controller?.view.modelReview?.sourceSha256 && review?.taskId === controller?.taskId;
	const validHealing = !!model && (repair?.plan.strategy === "pcurve-reprojection" || repair?.plan.strategy === "protected-healing") &&
		repair.plan.sourceSha256 === model.sourceSha256 && repair.stage === "candidate" && !repair.stale &&
		(repair.candidate?.schemaVersion === 3 || repair.candidate?.schemaVersion === 5);
	const [highlightedRegion, setHighlightedRegion] = useState("");
	const validSource = (kind === "healing" ? validHealing : validReview) && !!currentState?.geometry?.sourceRegions?.some(region => region.positions.length && region.indices.length);
	const shown = active && validSource && !!mode && !!currentState?.geometry;
	const payload = useMemo<ViewPayload | undefined>(() => {
		if (!shown || !currentState?.geometry || !mode) return;
		const patches = cadComparisonPatches(currentState.geometry, mode, highlightedRegion);
		return { request: { runId: `cad-comparison:${kind === "healing" ? repair?.plan.id : candidate?.id}`, field: "T", display: "surface", markHotspot: false }, bundle: {
			time: "", twoD: false, rangeC: [0, 1], preview: "geometry", patches,
			previewNote: kind === "healing" || candidate?.kind === "paired-ownership" ? "Original STEP and reimported replacement surfaces · world coordinates in mm" : "Local original STEP crop / receipt candidate surface (mesh) · world coordinates in mm",
			previewWarnings: currentState.geometry.sourceWarnings,
		}, regionKinds: Object.fromEntries(patches.map(p => [p.region, p.regionKind])) };
	}, [shown, currentState?.geometry, mode, kind, repair?.plan.id, candidate?.id, candidate?.kind, highlightedRegion]);
	async function show(nextMode: CadComparisonMode, requestedKind: "local" | "healing" = "local") {
		const target = requestedKind === "healing" ? validHealing && { id: repair.plan.id, identity: model.identity }
			: validReview && candidate?.canPreview && review && { id: candidate.runId, identity: review.identity };
		if (!controller || !target || !active) return;
		const key = keys[requestedKind];
		setSelection({ key, mode: nextMode, kind: requestedKind });
		if (state?.key === key && state.geometry) return;
		const request = ++intent.current;
		setState({ key, pending: true });
		try {
			const geometry = await window.thermal.previewInterfaceSurface({ project: controller.project, taskId: controller.taskId }, target.identity, target.id, true);
			if (current.current[requestedKind] !== key || request !== intent.current) return;
			const displayedRegions = [...(geometry.sourceRegions ?? []), ...geometry.regions];
			if (!geometry.sourceRegions?.some(region => region.positions.length && region.indices.length)) throw new Error("Native source crop is unavailable for this candidate; comparison is blocked.");
			if (!displayedRegions.every(r => r.positions.length % 3 === 0 && r.indices.length % 3 === 0 && r.positions.every(Number.isFinite) && r.indices.every(i => Number.isSafeInteger(i) && i >= 0 && i < r.positions.length / 3))) throw new Error("The receipt candidate surface has invalid geometry coordinates or indices.");
			if (!geometry.regions.some(r => r.positions.length && r.indices.length)) throw new Error("This candidate has no displayable receipt geometry.");
			setState({ key, geometry });
		} catch (error) {
			if (current.current[requestedKind] === key && request === intent.current) setState({ key, error: error instanceof Error ? error.message : String(error) });
		}
	}
	const hide = () => { ++intent.current; setSelection(undefined); setState(previous => previous?.pending ? undefined : previous); };
	const clip = useMemo(() => shown && coordinateMm.trim() ? cadComparisonClip(clipAxis, Number(coordinateMm)) : undefined, [shown, clipAxis, coordinateMm]);
	return { payload, shown, mode, kind, issueId: kind === "local" && mode && validReview ? candidate?.issueId : undefined, pending: currentState?.pending, error: currentState?.error, show, hide, validHealing,
		cameraKey: shown ? `cad-comparison:${key}` : undefined, clipAxis, setClipAxis, coordinateMm, setCoordinateMm, clip,
		sourceReady: validSource, sourceReason: validSource || currentState?.pending ? undefined : "Comparison requires the native original STEP crop and the receipt candidate surface.",
		regions: [...new Set([...(currentState?.geometry?.sourceRegions ?? []), ...(currentState?.geometry?.regions ?? [])].map(region => region.region))],
		highlightedRegion, setHighlightedRegion, sourceDeflectionMm: currentState?.geometry?.sourceDeflectionMm,
		sourceWarnings: currentState?.geometry?.sourceWarnings ?? [] };
}
