import { useEffect, useMemo, useRef, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import type { CandidateSurfacePreview, CandidateSurfaceSelection } from "../../../engine/foam/candidate-mesh-preview.ts";
import type { WorkflowReviewController } from "../workflow/SimulationWorkflowCard.tsx";

export function useCandidateMeshView(controller?: WorkflowReviewController) {
	const review = controller?.view.candidateMesh;
	const key = review && JSON.stringify([controller?.project, controller?.taskId, review.identity, review.id, review.meshSha256]);
	const currentKey = useRef(key);
	currentKey.current = key;
	const request = useRef(0);
	useEffect(() => () => {
		request.current++;
		if (controller) void window.thermal.cancelCandidateMeshPreview({ project: controller.project, taskId: controller.taskId }).catch(() => undefined);
	}, [key]);
	const [state, setState] = useState<{ key: string; data?: CandidateSurfacePreview; pending?: boolean; error?: string }>();
	const [visible, setVisible] = useState(false);
	const active = state?.key === key ? state : undefined;
	const shown = visible && !!active?.data && !["generating", "checking"].includes(review?.status ?? "");
	const data = shown ? active?.data : undefined;
	const payload = useMemo<ViewPayload | undefined>(() => data && {
		request: { runId: `candidate:${review!.id}:${data.identity}`, field: "T", display: "surface", markHotspot: false },
		bundle: data.bundle,
		regionKinds: Object.fromEntries(data.bundle.patches.map(patch => [patch.region, patch.regionKind])),
	}, [data, review?.id]);
	const show = async (selection?: CandidateSurfaceSelection) => {
		if (!controller || !review || !key) return;
		const attempt = ++request.current;
		setState({ key, pending: true });
		try {
			const data = await window.thermal.previewCandidateMesh({ project: controller.project, taskId: controller.taskId }, review.identity, review.id, selection);
			if (currentKey.current !== key || attempt !== request.current) return;
			setState({ key, data });
			setVisible(true);
		} catch (error) {
			if (currentKey.current === key && attempt === request.current)
				setState({ key, error: error instanceof Error ? error.message : String(error) });
		}
	};
	return { payload, shown, pending: active?.pending, error: active?.error, show,
		hide: () => {
			request.current++;
			setVisible(false);
			if (active?.pending) {
				setState(undefined);
				if (controller) void window.thermal.cancelCandidateMeshPreview({ project: controller.project, taskId: controller.taskId }).catch(() => undefined);
			}
		} };
}
