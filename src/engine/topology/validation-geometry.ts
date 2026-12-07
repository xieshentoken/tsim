import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { childEnv, homeLayout, resolveHomeRoot } from "../../platform/home.ts";
import { parseSurfacePatch, type SurfacePatch, type SurfacePatchRecord } from "../cad/feature-envelope.ts";
import { appCadEnvironment } from "../cad/runtime.ts";
import type { Boundary, SimulationSpec } from "../../spec/schema.ts";

export interface NativeProtection {
	schemaVersion: 1; passed: true;
	source: { sha256: string; sizeBytes: number }; candidate: { sha256: string; sizeBytes: number };
	heat: Array<{ id: string; kind: "rectangle"; baseline: SurfacePatch; candidate: SurfacePatch } | { id: string; kind: "wholeBottom"; areaMm2: number }>;
	[key: string]: unknown;
}
export interface TopologyPreparationOptions { signal?: AbortSignal; homeRoot?: string; sourceRoot?: string }
export async function measureTopologyProtection(job: object, directory: string, options: TopologyPreparationOptions = {}): Promise<NativeProtection> {
	const sourceRoot = resolve(options.sourceRoot ?? join(import.meta.dirname, "../../.."));
	const home = homeLayout(options.homeRoot ?? resolveHomeRoot({ repoRoot: sourceRoot }));
	const env = appCadEnvironment(home, childEnv(home));
	const python = join(home.runtime, "python/bin/python3");
	if (!existsSync(python) || !env.THERMAL_OCP_PYTHON_DIR) throw new Error(env.THERMAL_OCP_RUNTIME_ERROR ?? "Install the application Python/OCP runtime before preparing 3D topology validation.");
	options.signal?.throwIfAborted();
	mkdirSync(directory, { recursive: true });
	const input = join(directory, "native-job.json"), output = join(directory, "native-protection.json");
	writeFileSync(input, JSON.stringify(job));
	await new Promise<void>((resolveRun, reject) => {
		const child = spawn(python, ["-I", "-B", join(sourceRoot, "src/engine/topology/py/validation_geometry.py"), input, output], { env, stdio: ["ignore", "pipe", "pipe"], signal: options.signal });
		let tail = "";
		const append = (data: Buffer) => { tail = (tail + data.toString()).slice(-12000); };
		child.stdout.on("data", append); child.stderr.on("data", append);
		const timer = setTimeout(() => child.kill("SIGTERM"), 120_000);
		child.on("error", error => { clearTimeout(timer); reject(error); });
		child.on("close", code => { clearTimeout(timer); writeFileSync(join(directory, "native.log"), tail); code === 0 ? resolveRun() : reject(new Error(`Native topology preservation check failed (${code}): ${tail.slice(-4000)}`)); });
	});
	const value = JSON.parse(readFileSync(output, "utf8"));
	if (value?.schemaVersion !== 1 || value.passed !== true || !Array.isArray(value.heat)) throw new Error("Incomplete native protection evidence.");
	for (const heat of value.heat) if (heat.kind === "rectangle") { parseSurfacePatch(heat.baseline); parseSurfacePatch(heat.candidate); }
	return value;
}

/** Save the independently measured rectangle with its original envelope lineage. */
export function saveValidationPatch(projectRoot: string, file: string, patch: SurfacePatch, envelopeEvidenceId: string): Boundary["where"] {
	parseSurfacePatch(patch);
	if (!patch.eligible) throw new Error("New heating rectangle is not fully covered.");
	const evidenceId = randomUUID(), evidenceFile = `.thermal/geometry/feature-evidence/${evidenceId}.json`;
	const record: SurfacePatchRecord = { ...patch, file, evidenceId, evidenceFile, envelopeEvidenceId };
	const text = JSON.stringify(record);
	mkdirSync(join(projectRoot, ".thermal/geometry/feature-evidence"), { recursive: true });
	writeFileSync(join(projectRoot, evidenceFile), text, { flag: "wx", mode: 0o600 });
	return { kind: "cadPatch", evidenceId, evidenceSha256: createHash("sha256").update(text).digest("hex") };
}

/** Pure remapping. All original physics and loads remain fixed; native measurements supply patch IDs. */
export function remapTopologyValidationSpec(source: SimulationSpec, args: { file: string; candidate: boolean; cavity: Record<string, number>; patchTargets: Record<string, Boundary["where"]> }): SimulationSpec {
	const spec = structuredClone(source);
	if (spec.geometry.kind !== "cad" || spec.geometry.format !== "step" || spec.fluidDomain?.kind !== "coverPlate") throw new Error("A STEP coverPlate source specification is required.");
	const solids = spec.geometry.bodies.filter(b => b.role === "solid");
	if (!solids.length || solids.length !== spec.geometry.bodies.length || solids.some(b => JSON.stringify(spec.materials[b.material]) !== JSON.stringify(spec.materials[solids[0].material]))) throw new Error("Fused candidate validation requires identical source solid material definitions.");
	spec.geometry.file = args.file;
	if (args.candidate) {
		spec.geometry.bodies = [{ id: "plate", cadName: "*", role: "solid", material: solids[0].material }];
		delete spec.geometry.faceGroups;
		spec.interfaces = [];
	}
	const c = args.cavity;
	if (![c.xMin, c.xMax, c.yMin, c.yMax].every(Number.isFinite) || c.xMin >= c.xMax || c.yMin >= c.yMax) throw new Error("Invalid original cavity outline.");
	spec.fluidDomain.outline = { kind: "rectangle", xMinMm: c.xMin, xMaxMm: c.xMax, yMinMm: c.yMin, yMaxMm: c.yMax };
	spec.boundaries = spec.boundaries.flatMap(b => {
		if (args.patchTargets[b.id]) return [{ ...b, where: args.patchTargets[b.id] }];
		if (!args.candidate || b.where.kind === "port") return [b];
		if (b.condition.kind === "adiabatic") return []; // The engine's unselected exterior default is adiabatic.
		if (b.where.kind === "bodyFace" && b.where.side === "zMin" && ["surfacePower", "heatFlux"].includes(b.condition.kind)) return [{ ...b, where: { kind: "bodyFace" as const, body: "plate", side: "zMin" as const } }];
		throw new Error(`Cannot preserve boundary '${b.id}' on the fused candidate.`);
	});
	spec.outputs.metrics = [...new Set([...spec.outputs.metrics, "heatedSurfaceTemperature" as const, "pressureDrop" as const])];
	// A validation is one frozen operating point, independent of any source sweep or mechanics.
	delete spec.sweep; delete spec.goals;
	return spec;
}
