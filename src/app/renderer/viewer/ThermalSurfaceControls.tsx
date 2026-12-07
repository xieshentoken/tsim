import type { ThermalSurfaceStyle } from "./useThermalSurfaceDisplay.ts";

export function ThermalSurfaceControls({ desired, displayed, checkpoint, phase, error, nodalFallback, onSelect }: {
	desired: ThermalSurfaceStyle; displayed: ThermalSurfaceStyle; checkpoint: boolean;
	phase: "idle" | "loading" | "ready" | "error"; error?: string; nodalFallback: boolean;
	onSelect(style: ThermalSurfaceStyle): void;
}) {
	return <div className="thermal-surface-controls">
		<div className="segmented" role="group" aria-label="Temperature surface style">
			<button type="button" aria-pressed={desired === "continuous"} disabled={desired === "continuous" && phase === "loading"}
				onClick={() => onSelect("continuous")}>Continuous contours</button>
			<button type="button" aria-pressed={desired === "mesh"} onClick={() => onSelect("mesh")}>Mesh temperatures</button>
		</div>
		{checkpoint && desired === "continuous" && phase === "loading" && <p role="status">Loading the full native boundary topology… Showing sampled mesh temperatures. Switch to Mesh temperatures to keep this view.</p>}
		{checkpoint && desired === "continuous" && phase === "error" && <p role="alert">Could not load continuous contours. {error} <button onClick={() => onSelect("continuous")}>Retry continuous contours</button></p>}
		{checkpoint && displayed === "mesh" && <p className="muted">Sampled native boundary face temperatures. Gaps mark omitted samples.</p>}
		{checkpoint && displayed === "continuous" && <p className="muted">Connected boundary surface · Interpolated temperatures</p>}
		{!checkpoint && displayed === "mesh" && nodalFallback && <p className="muted">Native face temperatures are unavailable for some surfaces. Those surfaces show nodal colours with mesh edges.</p>}
	</div>;
}
