/** Server-side entry for a finite, continuously proved two-solid ownership patch. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import type { Home } from "../../platform/home.ts";
import { childEnv } from "../../platform/home.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import type { JunctionRequest } from "../../app/shared/interface-repair.ts";
import { appCadEnvironment } from "./runtime.ts";
import { appNumericEnvironment } from "../topology/runtime.ts";
import { inspectedSource } from "./inspection-cache.ts";
import { projectGeometryDirectory } from "./project-diagnostics.ts";
import { cachedSourceInspection, findGeometryWorker } from "./worker.ts";
import { cadNameMatches } from "./plan.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";

export interface TwoSolidOwnershipAsset { path: string; sha256: string; units?: "mm" | "m" }
export interface TwoSolidOwnershipResult {
	schemaVersion: 1; contract: "two-solid-source-ownership"; status: "verified" | "blocked";
	engineeringAccepted: false; source: { sha256: string; preserved: boolean };
	scope: { bodyIndices: [number, number]; regionNames: [string, string]; boundsMm: number[]; overlapOwnerBodyIndex: number };
	candidate: {
		originMm: [number, number, number]; brep?: TwoSolidOwnershipAsset; normalizedKernel?: TwoSolidOwnershipAsset; regionMap?: TwoSolidOwnershipAsset; mesh?: TwoSolidOwnershipAsset;
		preview?: TwoSolidOwnershipAsset & { triangles: number; missingSurfaceTags: number[]; sampleStride: number };
		nativeSamples?: TwoSolidOwnershipAsset; nativeSampleMetadata?: TwoSolidOwnershipAsset; combinedStrictLog?: TwoSolidOwnershipAsset;
		sourceSnapshotBodies?: Array<{ bodyIndex: number; region: string; vertexSignature: unknown }>;
	};
	continuousProof?: TwoSolidOwnershipAsset & { componentEnclosed: boolean; overlapVolumeBoundsMm3: [number, number]; negativeGapBoundsMm?: [number, number]; method?:string; geometryVerification?:string; completeOriginalSolidsExact?:[boolean,boolean]; nativeDistanceGuardMm?:number; depth?:number };
	geometryChecks: {
		nativeBrep?: { status: "passed" | "blocked" | "not-run"; topologyValid?: boolean; exactGeometryValid?: boolean };
		idealContactRemovedFromNonOwnerMm3?: number;
		materialSamples?: { volumePoints: number; seamPoints: number; failedCount: number; failures: unknown[] };
		positiveGapWitnesses?: Array<{ pointMm: [number, number, number]; expectedRegion: string; sourceMatches: boolean; requiresWholeSourceGraftRecheck: boolean }>;
	};
	meshChecks: {
		cellConstruction?: { method: string; sourceTetrahedra: number; hexahedra: number; preservesPiecewisePlanarSkin: boolean };
		materialOwnership?: TwoSolidOwnershipAsset & { passed: boolean; complete: boolean; matched: number; mismatched: number; uncertain: number; referenceQueries?:{completeHalfPrismLaw:number;originalNativeOwnerClassifier:number}; coverage: { totalCells: number; checkedCellCentres: number; totalBoundaryFaces: number; checkedNearBoundaryPoints: number } };
		native?: { status: "passed" | "blocked" | "not-run"; exitCode?: number; combinedPassed?: boolean; regions?: Array<{ region: string; passed: boolean; failures: string[]; log: string }>; log?: string };
	};
	blockers: string[]; remainingOutsideScope: string;
	[key: string]: unknown;
}

/** Source identity and region membership come from the current server-owned task.
 * The request contains a bounded window, owner, size and preservation points;
 * no client-supplied proof, verified flag or native receipt is accepted.
 * `sourceProof: {method:"native-four-half-prism-enclosure",maxDepth:0..3}`
 * explicitly selects guarded native X/ YZ half-prism bounds. Complete source
 * validity, finite overlap coverage and whole-pair closure remain separate.
 */
export async function repairTwoSolidOwnershipPatch(input: {
	home: Home; project: string; sourceFile: string; sourceSha256: string; spec: SimulationSpec;
	geometryWorkerPath?: string; folder: string; request: JunctionRequest; signal: AbortSignal;
}): Promise<{ file: string; result: TwoSolidOwnershipResult }> {
	const { home, request, signal, folder } = input;
	const geometry = input.spec.geometry;
	if (geometry.kind !== "cad" || geometry.format !== "step") throw new Error("Select the current source STEP and two assigned solid regions.");
	const script = input.geometryWorkerPath ?? join(import.meta.dirname, "worker.py");
	const worker = findGeometryWorker(home, script);
	if (!worker) throw new Error("Install the application native CAD runtime.");
	const source = await inspectedSource(input.sourceFile, signal);
	if (source.sha256 !== input.sourceSha256) throw new Error("The current source STEP changed.");
	const geometryDirectory = projectGeometryDirectory(input.project, ".thermal/geometry");
	const inventory = cachedSourceInspection(source, geometryDirectory) ?? await worker.inspect(source.path, geometryDirectory, { signal });
	if (request.window.regions[0] === request.window.regions[1] || !request.window.regions.includes(request.owner)) throw new Error("Select two distinct solid regions and an owner within the pair.");
	const bodyIndices = request.window.regions.map(id => {
		const body = geometry.bodies.find(row => row.id === id && row.role === "solid");
		const matches = body && inventory.bodies.filter(row => cadNameMatches(body.cadName, row.cadName));
		if (matches?.length !== 1) throw new Error(`Region ${id} must uniquely identify one current source body.`);
		return matches[0].index;
	});
	const boundsMm = [...request.window.minMm, ...request.window.maxMm];
	if (boundsMm.some(value => !Number.isFinite(value)) || [0, 1, 2].some(k => boundsMm[k] >= boundsMm[k + 3]) || !(request.meshSizeMm > 0)) throw new Error("Use finite ordered ownership bounds and a positive cell size in millimetres.");
	const env = appNumericEnvironment(home, appCadEnvironment(home, childEnv(home)));
	env.GMSH_PYTHON_DIR ??= join(home.runtime, "gmsh/python");
	const foam = env.THERMAL_OPENFOAM_ENV ?? join(home.runtime, "openfoam/openfoam-env.sh");
	const launcher = join(home.runtime, "OpenFOAM-v2512.app/Contents/Resources/etc/openfoam");
	if (existsSync(foam)) env.THERMAL_OPENFOAM_BASHRC ??= foam;
	else if (existsSync(launcher)) env.THERMAL_OPENFOAM_LAUNCHER ??= launcher;
	const job = { file: source.path, sourceSha256: source.sha256, bodyIndices, regionNames: request.window.regions, boundsMm,
		...(request.sourceProof&&{sourceProof:request.sourceProof}),
		overlapOwnerBodyIndex: bodyIndices[request.window.regions.indexOf(request.owner)], meshSizeMm: request.meshSizeMm,
		positiveGapWitnesses: request.witnesses.filter(point => point.expectedRegion === "air"),
		cacheDir: join(geometryDirectory, "cad-cache"), candidateDir: join(folder, "candidate"), maxCells: Math.min(input.spec.mesh.maxCells, 500000) };
	const jobFile = join(folder, "ownership.job.json");
	await writeFile(jobFile, JSON.stringify(job), { flag: "wx", mode: 0o600 });
	const localWorker = [dirname(script), join(dirname(script), "cad-runtime")].map(dir => join(dir, "two_solid_ownership.py")).find(existsSync);
	if (!localWorker) throw new Error("The application two-solid ownership worker is missing.");
	await promisify(execFile)(join(home.runtime, "python/bin/python3"), ["-I", "-B", "-u", localWorker, jobFile], { env, signal, timeout: 1_800_000, maxBuffer: 4 * 1024 * 1024 });
	const file = join(job.candidateDir, "ownership-result.json");
	const result = JSON.parse((await readNativeMeshFile(file, 4 * 1024 * 1024, signal)).toString("utf8")) as TwoSolidOwnershipResult;
	if (result.schemaVersion !== 1 || result.contract !== "two-solid-source-ownership" || result.source?.sha256 !== source.sha256 || !["verified", "blocked"].includes(result.status) ||
		JSON.stringify(result.scope?.bodyIndices) !== JSON.stringify(bodyIndices) || JSON.stringify(result.scope?.regionNames) !== JSON.stringify(request.window.regions) || JSON.stringify(result.scope?.boundsMm) !== JSON.stringify(boundsMm) || !Array.isArray(result.blockers))
		throw new Error("The finite ownership receipt does not match the current source and requested materials/window.");
	return { file, result };
}
