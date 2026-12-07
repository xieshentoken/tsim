/** Construct a new diagnostic OpenFOAM mesh from the current, named CAD solids. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { childEnv, type Home } from "../../platform/home.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import { appNumericEnvironment } from "../topology/runtime.ts";
import { inspectedSource, sameInspectedSource } from "./inspection-cache.ts";
import { enclosureFor, mapBodies, tetJob } from "./plan.ts";
import { projectGeometryDirectory, projectStepFile } from "./project-diagnostics.ts";
import { appCadEnvironment } from "./runtime.ts";
import { findGeometryWorker } from "./worker.ts";
import { writeAdaptiveCandidate } from "./cartesian-adaptive.ts";

export interface CartesianCandidateOptions {
	home: Home;
	projectDir: string;
	sourceFile: string;
	sourceSha256: string;
	spec: SimulationSpec;
	specSha256?: string;
	outputParent: string;
	spacingMm?: number;
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
	geometryWorkerPath?: string;
	method?: "structured" | "adaptive";
}

async function runPython(python: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal, progress?: (message: string) => void) {
	signal?.throwIfAborted();
	await new Promise<void>((accept, reject) => {
		const child = spawn(python, ["-I", "-u", ...args], { env, signal, stdio: ["ignore", "pipe", "pipe"] });
		const last: string[] = [];
		for (const stream of [child.stdout, child.stderr]) {
			createInterface({ input: stream }).on("line", (line: string) => {
				last.push(line.slice(-1200));
				if (last.length > 12) last.shift();
				if (!line.startsWith("THERMAL_GEOMETRY_PROGRESS ") && line.length < 250) progress?.(line);
			});
		}
		child.once("error", reject);
		child.once("close", (code, reason) => code === 0 ? accept() : reject(new Error(last.join("\n") || `Cartesian CAD process stopped (${reason ?? code}).`)));
	});
}

export async function generateCartesianCandidate(opts: CartesianCandidateOptions) {
	const { spec, signal, onProgress } = opts;
	const spacing = opts.spacingMm ?? (opts.method === "adaptive" ? 1 : 4);
	if (!Number.isFinite(spacing) || spacing <= 0 || !Number.isSafeInteger(spec.mesh.maxCells) || spec.mesh.maxCells < 1)
		throw new Error("Check the grid spacing and mesh cell budget.");
	if (spec.geometry.kind !== "cad" || spec.geometry.format !== "step" || spec.fluidDomain?.kind !== "enclosure" || spec.exteriorAir)
		throw new Error("Cartesian candidates currently support STEP solids inside a single air enclosure.");
	const file = projectStepFile(opts.projectDir, spec.geometry.file);
	const source = await inspectedSource(file, signal);
	if (source.path !== await realpath(opts.sourceFile) || source.sha256 !== opts.sourceSha256)
		throw new Error("The selected model does not match the reviewed STEP.");
	const geometryDir = projectGeometryDirectory(opts.projectDir, ".thermal/geometry");
	const root = projectGeometryDirectory(opts.projectDir, relative(resolve(opts.projectDir), resolve(opts.outputParent)));
	const pathOptions = [opts.geometryWorkerPath, join(import.meta.dirname, "worker.py"), join(import.meta.dirname, "../../src/engine/cad/worker.py")];
	const script = pathOptions.find((p): p is string => !!p && existsSync(p));
	const worker = script && findGeometryWorker(opts.home, script);
	if (!script || !worker) throw new Error("Install the application CAD worker before generating the mesh.");
	const asset = (name: string) => join(dirname(script), name);
	const python = join(opts.home.runtime, "python/bin/python3");
	const env = appNumericEnvironment(opts.home, appCadEnvironment(opts.home, childEnv(opts.home)));
	if (!env.THERMAL_NUMERIC_PYTHON_DIR || !env.THERMAL_OCP_PYTHON_DIR || !existsSync(python))
		throw new Error(env.THERMAL_NUMERIC_RUNTIME_ERROR ?? env.THERMAL_OCP_RUNTIME_ERROR ?? "Install the application CAD and numeric runtimes.");
	env.GMSH_PYTHON_DIR ??= join(opts.home.runtime, "gmsh/python");
	const inspected = await worker.inspect(file, geometryDir, { signal, onProgress: p => onProgress?.(p.phase) });
	if (inspected.overlapCheck?.complete !== true) throw new Error("Complete the source overlap inspection first.");
	const bodies = mapBodies(spec.geometry, inspected);
	if (bodies.some(b => b.role !== "solid") || bodies.reduce((n, b) => n + b.indices.length, 0) !== inspected.bodies.length)
		throw new Error("This candidate method requires all source bodies to be assigned solid regions.");
	const enclosure = enclosureFor(spec, bodies);
	if (!enclosure) throw new Error("The Cartesian candidate needs a closed, padded enclosure.");
	const plan = tetJob(spec, bodies, enclosure, file, "", undefined, true);
	if (plan.patches.some(p => p.kind !== "domainFace") || spec.boundaries.some(b => b.where.kind !== "domainFace"))
		throw new Error("This Cartesian candidate method supports named enclosure sides only.");
	const regions = [enclosure.region, ...bodies.map(b => b.id)];
	if (new Set(regions).size !== regions.length || regions.some(r => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(r)))
		throw new Error("OpenFOAM Cartesian regions require distinct valid region names.");
	const settingsSha256 = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
	if (opts.specSha256 && opts.specSha256 !== settingsSha256) throw new Error("The Cartesian candidate settings have changed.");
	const work = await mkdtemp(join(root, "cartesian-"));
	const caseDir = join(work, "case"), jobFile = join(work, "job.json");
	const job = { ...plan, regionNames: regions, work, cache: join(geometryDir, "cad-cache"), sourceHash: source.sha256, settingsSha256, maxCells: spec.mesh.maxCells,
		maxSamples: Math.min(350_000_000, spec.mesh.maxCells * 32), spacingMm: spacing, inventory: inspected.bodies };
	await writeFile(jobFile, JSON.stringify(job), { mode: 0o600 });
	onProgress?.("Reading the verified STEP and named solid inventory…");
	await runPython(python, [asset("cartesian_source.py"), jobFile], env, signal, onProgress);
	onProgress?.("Sampling the CAD solids and the air enclosure…");
	await runPython(python, [asset("cartesian_sample.py"), jobFile], env, signal, onProgress);
	onProgress?.("Writing region meshes and reciprocal interfaces…");
	if (opts.method === "adaptive") {
		await writeAdaptiveCandidate({home: opts.home, work, asset, spacing, maxCells: spec.mesh.maxCells, regions, signal, progress: onProgress,
			python: args => runPython(python, args, env, signal, onProgress)});
	} else await runPython(python, [asset("cartesian_region_writer.py"), "--grid", join(work, "grid.npz"), "--job", jobFile, "--case", caseDir], env, signal, onProgress);
	const evidence = JSON.parse(await readFile(join(caseDir, "candidate-mesh.json"), "utf8"));
	if (evidence.sourceHash !== source.sha256 || !Array.isArray(evidence.regions) || evidence.regions.length !== regions.length ||
		regions.some(name => !evidence.regions.some((r: { name: string; bodyId: string }) => r.name === name && r.bodyId === name)))
		throw new Error("The exported mesh does not cover the full named CAD model.");
	const grid = JSON.parse(await readFile(join(work, "grid.json"), "utf8"));
	if (grid.sourceSha256 !== source.sha256 || grid.regions.length !== bodies.length || !grid.regions.every((r: { region: string; relative: number; components: number }) =>
		regions.includes(r.region) && Number.isFinite(r.relative) && Number.isSafeInteger(r.components) && r.components > 0))
		throw new Error("Incomplete CAD fidelity measurements for the candidate.");
	evidence.geometryEvidence = { scope: opts.method === "adaptive" ? "CAD sampling grid used for refinement" : "Cartesian material cells", spacingMm: grid.spacingMm, samplingCells: grid.cellCount, fallbackRays: grid.fallbackRays, doubleOccupiedCells: grid.doubleOccupiedCells,
		maxBodyVolumeErrorPct: Math.max(...grid.regions.map((r: { relative: number }) => 100 * Math.abs(r.relative))),
		disconnectedRegions: grid.regions.filter((r: { components: number }) => r.components > 1).map((r: { region: string }) => r.region),
		regions: grid.regions };
	await writeFile(join(caseDir, "candidate-mesh.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 });
	const cells = evidence.cells ?? evidence.regions.reduce((n: number, r: { cells: number }) => n+r.cells, 0);
	if (!Number.isSafeInteger(cells) || cells < 1 || cells > spec.mesh.maxCells) throw new Error("The generated mesh is outside the selected cell budget.");
	if (!sameInspectedSource(source, await inspectedSource(file, signal))) throw new Error("The STEP changed while meshing.");
	return { caseDir, sourceSha256: source.sha256, regions, cells: cells as number };
}
