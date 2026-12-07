import type { GeometryReport } from "../../engine/types.ts";
import type { SolidMaterial } from "../../spec/schema.ts";
import type { RegistryMaterialSource } from "./registry-materials.ts";

export type EngineerSide = "xMin" | "xMax" | "yMin" | "yMax" | "zMin" | "zMax";
export interface EngineerAssignment {
	cadName: string;
	id: string;
	status: "missing" | "assigned" | "ignored";
	material?: SolidMaterial;
	registry?: RegistryMaterialSource;
	/** An explicit physical role, separate from the temperature-only solver region. */
	stationaryAir?: boolean;
}
export interface EngineerSettings {
	mode: "conduction" | "stationaryAir";
	units: "m" | "mm" | "um" | "in";
	unitsConfirmed: boolean;
	gasConfirmed: boolean;
	heatBody: string;
	heatSide: EngineerSide;
	heatKind: "heatFlux" | "surfacePower";
	heatValue: number;
	sinkBody: string;
	sinkSide: EngineerSide;
	sinkTemperatureC: number;
	boundariesConfirmed: boolean;
}
export interface EngineerSetupInput {
	assignments: EngineerAssignment[];
	settings: EngineerSettings;
}
export interface EngineerSetupView {
	modelSha256: string;
	/** The independently adopted revision keeps reviewed assignments; baseline editor is read-only. */
	adoptedFile?: string;
	inspection?: GeometryReport;
	inspectedAt?: string;
	prefillProblem?: string;
	prefill?: { specHash: string; file: string; stepSha256: string };
	chatMaterialEvidence?: Array<{ id: string; command: string; taskId: string; modelSha256: string; components: string[] }>;
	inspectionError?: string;
	assignments: EngineerAssignment[];
	settings?: EngineerSettings;
	confirmedSpecHash?: string;
	problems: string[];
}
export type EngineerSetupAction =
	| { kind: "engineer-mode-intent"; mode: EngineerSettings["mode"] }
	| { kind: "engineer-bind-project"; revision: number; file: string }
	| { kind: "engineer-bind-attachment"; revision: number; attachmentId: string }
	| { kind: "engineer-inspect"; revision: number }
	| { kind: "engineer-save"; revision: number; modelSha256: string; input: EngineerSetupInput }
	| { kind: "engineer-confirm"; revision: number; modelSha256: string; input: EngineerSetupInput };

export type StepInspectionAction = Extract<EngineerSetupAction, {
	kind: "engineer-bind-project" | "engineer-bind-attachment" | "engineer-inspect";
}>;

export function isStepInspectionAction(action: { kind: string } | undefined): action is StepInspectionAction {
	return action?.kind === "engineer-bind-project" || action?.kind === "engineer-bind-attachment" || action?.kind === "engineer-inspect";
}

export function emptyEngineerSettings(lengthUnit = "mm", mode: EngineerSettings["mode"] = "conduction"): EngineerSettings {
	return { mode, units: ["m", "mm", "um", "in"].includes(lengthUnit) ? lengthUnit as EngineerSettings["units"] : "mm", unitsConfirmed: false, gasConfirmed: false, heatBody: "", heatSide: "zMin", heatKind: "heatFlux", heatValue: NaN, sinkBody: "", sinkSide: "zMax", sinkTemperatureC: NaN, boundariesConfirmed: false };
}
