import { useEffect, useLayoutEffect, useRef } from "react";
import type { ContourCamera } from "../../shared/contours.ts";

interface ViewCamera {
	pan: boolean;
	camera(): ContourCamera | undefined;
	restoreCamera(value?: ContourCamera): void;
	setPan(value: boolean): void;
}

/** Remember one camera per source. A different STEP, run or focused face starts with its own view. */
export function useViewportCamera(source: "step" | "selected", identity: string | undefined, scene: ViewCamera) {
	const previous = useRef<{ source: typeof source; identity?: string } | undefined>(undefined);
	const saved = useRef<Partial<Record<typeof source, { identity: string; camera: ContourCamera; pan: boolean }>>>({});
	const restore = useRef<string | undefined>(undefined);
	useLayoutEffect(() => {
		const prior = previous.current;
		if (prior && prior.source !== source) {
			const camera = scene.camera();
			if (camera && prior.identity) saved.current[prior.source] = { identity: prior.identity, camera, pan: scene.pan };
			restore.current = saved.current[source]?.identity;
		}
		previous.current = { source, identity };
	}, [source, identity]);
	useEffect(() => {
		const bookmark = saved.current[source];
		if (identity && restore.current === identity && bookmark?.identity === identity) {
			scene.restoreCamera(bookmark.camera);
			scene.setPan(bookmark.pan);
			restore.current = undefined;
		}
	}, [source, identity]);
}
