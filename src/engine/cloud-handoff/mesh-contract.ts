import type { ResidentMeshPolicy } from "./resident-contract.ts";

export const MESH_INPUT_FORMAT = "thermal-cloud-mesh-input-v1";
export const MESH_RESULT_FORMAT = "thermal-cloud-mesh-result-v1";
export const CLOUD_MESH_INPUT_FILES = ["case/system/blockMeshDict", "case/system/controlDict", "run-remote.py"];

export interface CloudMeshFile { path: string; bytes: number; sha256: string }

export interface CloudMeshInput {
	format: typeof MESH_INPUT_FORMAT;
	handoffId: string;
	inputFingerprint: string;
	identity: { setupFingerprint: string; recipeHash: string };
	files: CloudMeshFile[];
	meshPolicy: { kind: "blockMesh-v2512"; regions: string[]; cells: number; resident?: ResidentMeshPolicy };
}

export interface CloudMeshResult {
	format: typeof MESH_RESULT_FORMAT;
	handoffId: string;
	inputFingerprint: string;
	state: "meshed";
	openfoam: "OpenCFD-v2512";
	files: CloudMeshFile[];
}
