import { constants, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { copyFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { CadGeometry, SimulationSpec } from "../../spec/schema.ts";
import type { FrozenCadAssignment, RepairSettingsReview } from "./repair-assignments.ts";
import type { EstimateOptions, MeshReport, ResourceEstimate, SimulationEngine } from "../types.ts";
import { inspectedSource, sameInspectedSource } from "./inspection-cache.ts";
import { projectGeometryDirectory, projectStepFile } from "./project-diagnostics.ts";
import { readMeshPartitionEvidence, type MeshPartitionEvidence } from "./mesh-partition-evidence.ts";
import { GeometryWorkerError, type WorkerRunOptions } from "./worker-process.ts";

export interface MeshPreparationOptions extends WorkerRunOptions {
	/** Required when the input is tied to an earlier repair or inspection. */
	sourceSha256?: string;
	expectedInterfaces?: Array<[string, string]>;
	strictMesh?: boolean;
	diagnoseMesh?: boolean;
	/** Explicitly declare every region when no direct shared faces should exist, including a single-region mesh. */
	separatedRegions?: string[];
	cadAssignments?: FrozenCadAssignment[];
	affectedSettings?: RepairSettingsReview;
}

export interface ConformalMeshPreparation {
	status: "blocked" | "mesh_failed" | "mesh_verified";
	stage: string;
	sourceSha256?: string;
	evidenceFile?: string;
	failureCode?: GeometryWorkerError["code"];
	meshPartition?: MeshPartitionEvidence;
	caseDir?: string;
	problems: string[];
	resources?: Pick<ResourceEstimate, "cells" | "memoryGB" | "fitsBudget" | "conflicts">;
	mesh?: MeshReport;
	/** Verified absence of direct cross-region faces; does not measure physical clearance. */
	separationEvidence?: { regions: string[]; sharedFaces: 0 };
}

/** Prepare a mesh-only project snapshot with its own CAD caches, case and log files. */
export async function prepareConformalMesh(
	projectDir: string,
	spec: SimulationSpec & { geometry: CadGeometry },
	createEngine: (snapshotDir: string) => Pick<SimulationEngine, "estimateResources" | "generateCase" | "mesh">,
	opts: MeshPreparationOptions = {},
): Promise<ConformalMeshPreparation> {
	if (spec.geometry.format !== "step") throw new Error("Conformal mesh preparation requires a STEP model.");
	const project = realpathSync(projectDir);
	const { signal, onProgress } = opts;
	const expectedInterfaces = opts.expectedInterfaces ?? spec.interfaces.map(item => item.between);
	const separated = opts.separatedRegions === undefined ? undefined : new Set(opts.separatedRegions);
	if (separated && (!opts.strictMesh || separated.size === 0 || separated.size !== opts.separatedRegions!.length ||
		[...separated].some(name => typeof name !== "string" || !name.trim()) || expectedInterfaces.length || spec.interfaces.length))
		throw new Error("A mesh without direct contacts requires extended mesh checks, at least one distinct region name, and no expected contacts.");
	const result: ConformalMeshPreparation = { status: "blocked", stage: "geometry-verification", problems: [] };
	const started = Date.now();
	const stage = (phase: string) => {
		result.stage = phase;
		onProgress?.({ phase, elapsedMs: Date.now() - started, details: {} });
	};
	const workerOptions: EstimateOptions = { signal, timeoutMs: opts.timeoutMs, prepareTimeoutMs: opts.prepareTimeoutMs, skipCalibration: true,
		onProgress: (event) => { result.stage = event.phase; onProgress?.(event); } };
	stage("geometry-verification");
	const file = projectStepFile(project, spec.geometry.file);
	const source = await inspectedSource(file, signal);
	if (opts.cadAssignments && !opts.sourceSha256) throw new Error("Frozen CAD assignments require a verified candidate STEP hash.");
	if (opts.sourceSha256 && source.sha256 !== opts.sourceSha256) throw new Error("The STEP changed since inspection or repair. Inspect the current version again.");
	result.sourceSha256 = source.sha256;
	const root = projectGeometryDirectory(project, ".thermal/mesh-preparations");
	const work = mkdtempSync(join(root, "mesh-"));
	const snapshotFile = join(work, "source.step");
	const evidencePath = join(work, "preparation.json");
	const snapshot = structuredClone(spec);
	snapshot.geometry.file = "source.step";
	try {
		await copyFile(file, snapshotFile, constants.COPYFILE_EXCL);
		const copied = await inspectedSource(snapshotFile, signal);
		const current = await inspectedSource(file, signal);
		if (source.sha256 !== copied.sha256 || !sameInspectedSource(source, current)) throw new Error("The STEP changed while its mesh snapshot was copied.");
		const engine = createEngine(work);
		stage("mesh-resource-check");
		const estimate = await engine.estimateResources(snapshot, workerOptions);
		const { cells, memoryGB, fitsBudget, conflicts } = estimate;
		result.resources = { cells, memoryGB, fitsBudget, conflicts };
		if (conflicts.length || !fitsBudget || cells > snapshot.mesh.maxCells) {
			stage("mesh-resource-check");
			result.problems.push(...(conflicts.length ? conflicts : ["The estimated mesh exceeds the configured cell or solver-memory budget."]));
		} else {
			signal?.throwIfAborted();
			stage("mesh-case-preparation");
			const { caseDir } = await engine.generateCase(snapshot, { ...workerOptions, strictMesh: opts.strictMesh });
			result.caseDir = relative(project, caseDir);
			stage("mesh-conformity");
			const mesh = await engine.mesh(caseDir, signal, workerOptions.onProgress, { strictMesh: opts.strictMesh, diagnoseMesh: opts.diagnoseMesh });
			result.mesh = mesh;
			stage(mesh.failedPhase ?? "mesh-conformity");
			result.problems.push(...mesh.problems);
			if (opts.strictMesh && (mesh.quality?.mode !== "strict" || !mesh.quality.passed) && !mesh.problems.length)
				result.problems.push("Extended OpenFOAM topology and geometry checks did not pass.");
			if (!mesh.checkMeshPassed && !mesh.problems.length) result.problems.push("OpenFOAM mesh quality checks did not pass.");
			if (mesh.cells > snapshot.mesh.maxCells) result.problems.push(`Generated ${mesh.cells} cells, above the configured limit of ${snapshot.mesh.maxCells}.`);
			const interfaces = mesh.conformalInterfaces ?? [];
			if (separated) {
				const checked = mesh.quality?.regions.map(region => region.name) ?? [];
				if (checked.length !== separated.size || new Set(checked).size !== separated.size || checked.some(name => !separated.has(name)))
					result.problems.push("The all-separated declaration does not cover exactly the regions inspected by OpenFOAM.");
				else if (!mesh.conformalInterfaces || interfaces.length !== 0)
					result.problems.push("The split mesh did not verify the absence of direct shared faces between the declared regions.");
				else if (mesh.quality?.passed) result.separationEvidence = { regions: [...separated].sort(), sharedFaces: 0 };
			} else if (!interfaces.some(item => item.faces > 0)) result.problems.push("No verified shared faces between different regions were found.");
			for (const [a, b] of expectedInterfaces) {
				if (!interfaces.some(item => item.faces > 0 && item.regions.includes(a) && item.regions.includes(b))) {
					result.problems.push(`The required interface '${a}' / '${b}' has no verified shared faces.`);
				}
			}
			result.status = result.problems.length ? "mesh_failed" : "mesh_verified";
		}
		signal?.throwIfAborted();
		if (!sameInspectedSource(source, await inspectedSource(file, signal))) {
			result.status = "blocked";
			result.problems.push("The original STEP changed during preparation. This result belongs only to the saved snapshot.");
		}
	} catch (error) {
		if (signal?.aborted) {
			rmSync(work, { recursive: true, force: true });
			throw error;
		}
		result.status = result.caseDir ? "mesh_failed" : "blocked";
		if (error instanceof GeometryWorkerError) {
			result.stage = error.phase;
			result.failureCode = error.code;
			const partition = readMeshPartitionEvidence(error.details.meshPartition, { sha256: source.sha256, sizeBytes: source.size });
			if (partition) result.meshPartition = partition;
		}
		result.problems.push(error instanceof Error ? error.message : String(error));
	}
	result.evidenceFile = relative(project, evidencePath);
	await writeFile(evidencePath, JSON.stringify({ schemaVersion: 1, sourceFile: spec.geometry.file, ...result, ...(opts.strictMesh ? { strictMesh: true } : {}),
		...(separated ? { separatedRegions: [...separated] } : {}), ...(opts.cadAssignments && { cadAssignments: opts.cadAssignments, affectedSettings: opts.affectedSettings }) }, null, 2), { flag: "wx", mode: 0o600 });
	return result;
}
