import { useState } from "react";
import type { OcctPreprocessingAction, OcctPreprocessingView } from "../../shared/occt-preprocessing.ts";

function nativeIds(text: string): number[] {
	const parts = text.trim().split(/[ ,]+/);
	if (!parts.every(part => /^\d+$/.test(part))) return [];
	const ids = parts.map(Number);
	return ids.every(id => Number.isSafeInteger(id) && id > 0) && new Set(ids).size === ids.length ? ids : [];
}

export function ProtectedHealingEditor({ identity, inspection, disabled, onStage }: {
	identity: string; inspection: NonNullable<OcctPreprocessingView["inspection"]>; disabled: boolean;
	onStage(action: OcctPreprocessingAction): void;
}) {
	const [method, setMethod] = useState<"sew" | "unify-same-domain">("unify-same-domain");
	const [facesText, setFacesText] = useState("");
	const [pairsText, setPairsText] = useState("");
	const [tolerance, setTolerance] = useState("0.0000001");
	const faces = nativeIds(facesText);
	const pairs = pairsText.split(",").map(pair => nativeIds(pair.replace("-", " ")));
	const hasPairs = pairs.every(pair => pair.length === 2 && pair.every(edge => edge <= (inspection.edgeCount ?? 0))) &&
		new Set(pairs.flat()).size === pairs.length * 2;
	const toleranceMm = Number(tolerance);
	const ready = inspection.nativeIdentity === "geometry" && faces.length >= 2 &&
		faces.every(face => face <= (inspection.faceCount ?? 0)) &&
		Number.isFinite(toleranceMm) && toleranceMm > 0 && toleranceMm <= 1e-6 && (method !== "sew" || hasPairs);
	return <details>
		<summary>Protected sewing and same-domain merge</summary>
		<p>Use the original OCCT face and edge numbers. Local sewing requires confirmed coincident free edges on the selected instance.</p>
		<label>Healing operation <select value={method} onChange={event => setMethod(event.target.value as typeof method)}>
			<option value="unify-same-domain">Unify adjacent planar faces</option>
			<option value="sew">Sew approved free edges</option>
		</select></label>
		<label>Native face numbers <input value={facesText} onChange={event => setFacesText(event.target.value)} placeholder="1, 2" /></label>
		{method === "sew" && <label>Approved free-edge pairs <input value={pairsText} onChange={event => setPairsText(event.target.value)} placeholder="3-7, 9-11" /></label>}
		<label>Maximum tolerance (mm) <input type="number" min="0" max="0.000001" step="any" value={tolerance} onChange={event => setTolerance(event.target.value)} /></label>
		{inspection.nativeIdentity !== "geometry" && <p>Check the selected body again. Repair requires a geometrically verified source occurrence.</p>}
		<button type="button" disabled={disabled || !ready} onClick={() => onStage({
			kind: "cad-occt-stage-protected", identity, bodyIndex: inspection.bodyIndex, evidenceId: inspection.evidenceId,
			method, faceIndices: faces, toleranceMm, ...(method === "sew" && { edgePairs: pairs as Array<[number, number]> }),
		})}>Review protected healing plan</button>
	</details>;
}
