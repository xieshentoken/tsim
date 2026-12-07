import { useEffect, useMemo, useState } from "react";
import type { SurfaceBundle } from "../../../engine/surfaces.ts";
import { geometryPartView } from "./geometryParts.ts";

const EMPTY: ReadonlySet<string> = new Set();
export function useGeometryParts(bundle?: SurfaceBundle, focusBodyIndices?: number[]) {
	const [state, setState] = useState<{ owner?: SurfaceBundle; hidden: ReadonlySet<string>; selected?: string }>({ hidden: EMPTY });
	// Release the old CAD buffers when switching models or returning to results.
	const focusKey = focusBodyIndices?.join(",");
	useEffect(() => {
		const parts = bundle?.preview === "geometry" ? bundle.geometryParts : undefined;
		const focused = focusBodyIndices?.length ? parts?.filter(part => focusBodyIndices.includes(part.bodyIndex)) : undefined;
		setState({ owner: bundle, hidden: focused?.length ? new Set(parts?.filter(part => !focusBodyIndices!.includes(part.bodyIndex)).map(part => part.id)) : EMPTY,
			selected: focused?.[0]?.id });
	}, [bundle, focusKey]);
	const hidden = state.owner === bundle ? state.hidden : EMPTY;
	const selected = state.owner === bundle ? state.selected : undefined;
	const parts = bundle?.preview === "geometry" ? bundle.geometryParts : undefined;
	const view = useMemo(() => geometryPartView(bundle, hidden, selected), [bundle, hidden, selected]);
	return { ...view, parts, hidden, selected,
		select: (id: string) => setState({ owner: bundle, hidden, selected: selected === id ? undefined : id }),
		toggle: (id: string) => { const next = new Set(hidden); if (next.has(id)) next.delete(id); else next.add(id); setState({ owner: bundle, hidden: next, selected }); },
		reset: () => setState({ owner: bundle, hidden: EMPTY }),
		showAll: () => setState({ owner: bundle, hidden: EMPTY, selected }),
		hideAll: () => setState({ owner: bundle, hidden: new Set(parts?.map(p => p.id)), selected }),
		isolate: () => { if (selected) setState({ owner: bundle, hidden: new Set(parts?.filter(p => p.id !== selected).map(p => p.id)), selected }); },
	};
}
