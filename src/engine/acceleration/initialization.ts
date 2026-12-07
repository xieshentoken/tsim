/** Steady initial guesses. This module runs BEFORE the workflow seals caseInputsHash. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { FluidMaterial } from "../../spec/schema.ts";
import { fluidProps } from "../templates/materials.ts";
import { assertId, validateField, validatePrediction, validateRegion, validateSettings, type CellField, type DatasetSnapshot, type FieldName, type InferenceTarget, type InitializationPlan, type InitializationReceipt, type SnapshotRegion } from "./contracts.ts";
import { getAccelerationSettings, inferenceTarget, listSnapshots, loadSnapshot, readCaseMetadata, sha256, valueHash, writeJsonAtomic, writeStageCosts } from "./dataset.ts";
import { fieldWithValues, nativeText, parseCellField, replaceInternalField } from "./foam-fields.ts";

export function assertUnsealedCase(projectDir: string, caseDir: string): void {
	if (existsSync(join(caseDir, ".thermal", "run.json")) || existsSync(join(caseDir, ".thermal", "run-inputs.json")) || existsSync(join(caseDir, "log.solver"))) throw new Error("Initialisation requires a new, unstarted Case; preserve the previous result and its launch seal.");
	const workflows = join(projectDir, ".thermal", "simulation-workflow");
	if (!existsSync(workflows)) return;
	for (const task of readdirSync(workflows, { withFileTypes: true }).filter(e => e.isDirectory())) {
		const folder = join(workflows, task.name), paths = [join(folder, "execution.json")];
		const archived = join(folder, "attempts"); if (existsSync(archived)) for (const n of readdirSync(archived)) if (n.endsWith(".json")) paths.push(join(archived, n));
		for (const file of paths) if (existsSync(file)) {
			const rec = JSON.parse(readFileSync(file, "utf8")) as { caseName?: string; stage?: string };
			if (rec.caseName === basename(caseDir) && rec.stage !== "preparing") throw new Error("The Case has already been sealed. Create a new preparation attempt before changing initial fields.");
		}
	}
}
interface Tree { index: number; axis: number; left?: Tree; right?: Tree }
function buildTree(points: number[], indices: number[], depth = 0): Tree | undefined {
	if (!indices.length) return; const axis = depth % 3; indices.sort((a, b) => points[3 * a + axis] - points[3 * b + axis]); const middle = Math.floor(indices.length / 2);
	return { index: indices[middle], axis, left: buildTree(points, indices.slice(0, middle), depth + 1), right: buildTree(points, indices.slice(middle + 1), depth + 1) };
}
function nearest(tree: Tree | undefined, points: number[], q: number[]): Array<{ index: number; distance2: number }> {
	const best: Array<{ index: number; distance2: number }> = [];
	const visit = (node: Tree | undefined) => {
		if (!node) return; const i = node.index, delta = q[node.axis] - points[3 * i + node.axis];
		const distance2 = (q[0] - points[3 * i]) ** 2 + (q[1] - points[3 * i + 1]) ** 2 + (q[2] - points[3 * i + 2]) ** 2;
		best.push({ index: i, distance2 }); best.sort((a, b) => a.distance2 - b.distance2); if (best.length > 4) best.pop();
		visit(delta < 0 ? node.left : node.right); if (best.length < 4 || delta * delta <= best.at(-1)!.distance2) visit(delta < 0 ? node.right : node.left);
	}; visit(tree); return best;
}

/** Same physical geometry only: an interpolation of an initial guess, not a certified conservative solution. */
export function mapSnapshot(snapshot: DatasetSnapshot, target: InferenceTarget, allowMapping: boolean): { regions: Array<{ name: string; fields: SnapshotRegion["fields"] }>; mapping?: InitializationReceipt["mapping"] } {
	if (snapshot.provenance.physicsSignature !== target.physicsSignature || snapshot.provenance.geometrySignature !== target.geometrySignature) throw new Error("Historical initialisation requires the same physical model and geometry; different topology needs a validated model.");
	if (snapshot.regions.length !== target.regions.length || new Set(snapshot.regions.map(r => r.name)).size !== target.regions.length) throw new Error("Region correspondence differs.");
	const same = snapshot.provenance.meshHash === target.meshHash;
	if (!same && !allowMapping) throw new Error("The mesh differs and mapping is disabled.");
	const stats = { maxDistanceM: 0, maxDistanceInCellWidths: 0, maxVolumeChange: 0, maxTemperatureMeanCorrectionK: 0 };
	const regions = target.regions.map(t => {
		validateRegion(t); const s = snapshot.regions.find(r => r.name === t.name);
		if (!s || s.kind !== t.kind) throw new Error(`Region ${t.name} has no compatible source.`);
		if (same) {
			if (s.cellCount !== t.cellCount || s.centersM.some((v, i) => v !== t.centersM[i])) throw new Error("Mesh identity disagrees with cell ordering.");
			return { name: t.name, fields: structuredClone(s.fields) };
		}
		if (s.cellCount > 200_000 || t.cellCount > 200_000) throw new Error("Cross-mesh IDW is limited to 200,000 cells per region; use same-mesh reuse or a separate validated mapper for larger meshes.");
		const sourceVolume = s.volumesM3.reduce((a, b) => a + b, 0), targetVolume = t.volumesM3.reduce((a, b) => a + b, 0);
		const volumeChange = Math.abs(targetVolume / sourceVolume - 1); stats.maxVolumeChange = Math.max(stats.maxVolumeChange, volumeChange);
		if (volumeChange > 0.02) throw new Error(`Region ${t.name} volume changed by more than 2%; mapping is outside its geometry coverage.`);
		const tree = buildTree(s.centersM, Array.from({ length: s.cellCount }, (_, i) => i));
		const fields: SnapshotRegion["fields"] = {};
		for (const [name, f] of Object.entries(s.fields) as Array<[FieldName, CellField]>) fields[name] = { ...f, values: new Array(t.cellCount * f.components).fill(0) };
		for (let cell = 0; cell < t.cellCount; cell++) {
			const near = nearest(tree, s.centersM, t.centersM.slice(3 * cell, 3 * cell + 3)); if (!near.length) throw new Error("Empty source geometry.");
			const distance = Math.sqrt(near[0].distance2), width = Math.max(Math.cbrt(s.volumesM3[near[0].index]), Math.cbrt(t.volumesM3[cell]));
			stats.maxDistanceM = Math.max(stats.maxDistanceM, distance); stats.maxDistanceInCellWidths = Math.max(stats.maxDistanceInCellWidths, distance / width);
			if (distance > 3 * width) throw new Error(`Region ${t.name} contains target cells outside the source coverage (three local cell widths).`);
			const selected = near[0].distance2 < 1e-28 ? [near[0]] : near; const weights = selected.map(n => 1 / Math.max(n.distance2, 1e-28)); const sum = weights.reduce((a, b) => a + b, 0);
			for (const [name, f] of Object.entries(fields) as Array<[FieldName, CellField]>) for (let c = 0; c < f.components; c++) f.values[cell * f.components + c] = selected.reduce((v, n, j) => v + weights[j] / sum * s.fields[name]!.values[n.index * f.components + c], 0);
		}
		const sourceMean = s.fields.T!.values.reduce((a, v, i) => a + v * s.volumesM3[i], 0) / sourceVolume;
		const mappedMean = fields.T!.values.reduce((a, v, i) => a + v * t.volumesM3[i], 0) / targetVolume;
		const correction = sourceMean - mappedMean; stats.maxTemperatureMeanCorrectionK = Math.max(stats.maxTemperatureMeanCorrectionK, Math.abs(correction));
		if (Math.abs(correction) > 5) throw new Error("Mapping requires a temperature-mean correction larger than 5 K; use fresh initialisation.");
		fields.T!.values = fields.T!.values.map(v => v + correction);
		for (const [name, f] of Object.entries(fields)) validateField(name, f, t.cellCount);
		return { name: t.name, fields };
	});
	return { regions, ...(!same && { mapping: stats }) };
}

export async function prepareInitialization(projectDir: string, caseDir: string, plan: InitializationPlan = getAccelerationSettings(projectDir).initialization, signal?: AbortSignal): Promise<InitializationReceipt> {
	signal?.throwIfAborted();
	assertUnsealedCase(projectDir, caseDir);
	validateSettings({ ...getAccelerationSettings(projectDir), initialization: plan });
	const started = performance.now(), meta = readCaseMetadata(caseDir);
	const receipt: InitializationReceipt = { schemaVersion: 1, requested: structuredClone(plan), applied: "fresh", accepted: plan.kind === "fresh", reasons: [], createdAt: new Date().toISOString(), elapsedMs: 0, pdeCorrectionRequired: true, fluxPolicy: "regenerate-from-target-velocity-and-density" };
	const originals = new Map<string, string>();
	const baselineDir = join(caseDir, ".thermal", "initialization-baseline"), baselineManifest = join(baselineDir, "baseline.json");
	// Keep the mesh-produced standard fields, including its patch layout, so a second preparation
	// or an unavailable model always restores a true fresh start rather than a prior warm guess.
	if (plan.kind !== "fresh" || existsSync(baselineManifest)) {
		const metadataHash = valueHash({ meta, mesh: JSON.parse(await nativeText(join(caseDir, ".thermal", "mesh.json"), signal)) });
		if (!existsSync(baselineManifest)) {
			const stage = `${baselineDir}.tmp-${randomUUID()}`;
			try {
				const files: Array<{ region: string; name: string; sha256: string }> = [];
				for (const r of meta.plan.regions) {
					assertId(r.name, "baseline region"); mkdirSync(join(stage, r.name), { recursive: true });
					for (const e of readdirSync(join(caseDir, "0", r.name), { withFileTypes: true })) {
						if (!e.isFile()) throw new Error("Only regular standard initial fields can be backed up.");
						assertId(e.name, "initial field name"); const text = await nativeText(join(caseDir, "0", r.name, e.name), signal);
						writeFileSync(join(stage, r.name, e.name), text, { flag: "wx", mode: 0o400 }); files.push({ region: r.name, name: e.name, sha256: sha256(text) });
					}
				}
				writeJsonAtomic(join(stage, "baseline.json"), { schemaVersion: 1, metadataHash, files });
				signal?.throwIfAborted(); assertUnsealedCase(projectDir, caseDir); renameSync(stage, baselineDir);
			} catch (error) { rmSync(stage, { recursive: true, force: true }); throw error; }
		}
		const baseline = JSON.parse(await nativeText(baselineManifest, signal)) as { schemaVersion: number; metadataHash: string; files: Array<{ region: string; name: string; sha256: string }> };
		if (baseline.schemaVersion !== 1 || !baseline.files?.length || baseline.metadataHash !== metadataHash) throw new Error("Standard initial-field backup no longer matches the Case and checked mesh. Prepare a new Case.");
		for (const f of baseline.files) {
			assertId(f.region, "baseline region"); assertId(f.name, "baseline field");
			if (!meta.plan.regions.some(r => r.name === f.region)) throw new Error("Unknown baseline region.");
			const text = await nativeText(join(baselineDir, f.region, f.name), signal); if (sha256(text) !== f.sha256) throw new Error("Standard initial fields changed.");
			originals.set(join(caseDir, "0", f.region, f.name), text);
		}
		signal?.throwIfAborted(); assertUnsealedCase(projectDir, caseDir);
		for (const [path, text] of originals) writeFileSync(path, text);
	}
	try {
		if (plan.kind === "resume") throw new Error("Resume is not a warm start. Use the separate reviewed solver-export resume path; the local initialisation API never changes physical time.");
		if (plan.kind === "fresh") return save();
		if (meta.spec.physics.time.kind !== "steady") throw new Error("Warm initialisation is restricted to steady calculations; transient initial conditions are physical inputs.");
		if (existsSync(join(caseDir, "constant", "hRef"))) throw new Error("A custom hydrostatic hRef needs an explicitly validated pressure mapping; use standard initial fields.");
		const target = await inferenceTarget(projectDir, caseDir, signal); receipt.targetMeshHash = target.meshHash;
		let regions: Array<{ name: string; fields: SnapshotRegion["fields"] }>;
		let sourceParameters: Record<string, number> | undefined;
		if (plan.kind === "model") {
			assertId(plan.modelId, "model id");
			if (plan.familyId !== undefined) {
				assertId(plan.familyId, "family id"); target.familyId = plan.familyId;
				const contextFile = join(caseDir, ".thermal", "dataset-context.json");
				const context = existsSync(contextFile) ? JSON.parse(await nativeText(contextFile, signal)) as Record<string, unknown> : {};
				assertUnsealedCase(projectDir, caseDir);
				writeJsonAtomic(contextFile, { ...context, familyId: plan.familyId });
			}
			const { predictAccelerationModel } = await import("./model-client.ts");
			const inferenceStarted = performance.now();
			const prediction = await predictAccelerationModel(projectDir, plan.modelId, target, { signal }).finally(() => writeStageCosts(caseDir, { inferenceMs: performance.now() - inferenceStarted }));
			validatePrediction(prediction, target); regions = prediction.regions;
			receipt.applied = "model"; receipt.modelId = prediction.modelId; receipt.modelVersion = prediction.modelVersion; receipt.modelSha256 = prediction.provenance!.modelSha256;
		} else {
			const candidates = (await listSnapshots(projectDir)).filter(s => s.eligibleForTraining && s.physicsSignature === target.physicsSignature);
			candidates.sort((a, b) => Number(b.meshHash === target.meshHash) - Number(a.meshHash === target.meshHash));
			let chosen: DatasetSnapshot | undefined;
			if (plan.snapshotId) chosen = (await loadSnapshot(projectDir, plan.snapshotId, signal)).snapshot;
			else {
				let best = Infinity;
				for (const s of candidates.slice(0, 12)) {
					const sample = (await loadSnapshot(projectDir, s.id, signal)).snapshot;
					if (sample.provenance.geometrySignature !== target.geometrySignature || (!plan.allowMapping && sample.provenance.meshHash !== target.meshHash)) continue;
					const distance = Object.entries(target.parameters).reduce((v, [k, x]) => v + Math.abs(x - (sample.parameters[k] ?? x + 1e9)) / Math.max(Math.abs(x), Math.abs(sample.parameters[k] ?? 0), 1), 0);
					if (distance < best) { chosen = sample; best = distance; }
				}
			}
			if (!chosen?.quality.eligibleForTraining) throw new Error("No qualified compatible historical snapshot is available.");
			const mappingStarted = performance.now();
			const mapped = mapSnapshot(chosen, target, !!plan.allowMapping); writeStageCosts(caseDir, { mappingMs: performance.now() - mappingStarted }); regions = mapped.regions; sourceParameters = chosen.parameters;
			receipt.applied = mapped.mapping ? "mapped" : "same-mesh"; receipt.mapping = mapped.mapping; receipt.sourceSnapshotId = chosen.id;
		}
		const writes = new Map<string, string>(), deletes: string[] = [];
		for (const geometry of target.regions) {
			const fields = regions.find(r => r.name === geometry.name)?.fields; if (!fields?.T) throw new Error(`Missing temperature for ${geometry.name}.`);
			const folder = join(caseDir, "0", geometry.name), material = meta.spec.materials[meta.plan.regions.find(r => r.name === geometry.name)!.material];
			if (material.kind === "fluid" && material.temperatureDependent) {
				const [lo, hi] = material.temperatureDependent.temperatureRangeC;
				if (fields.T.values.some(t => t - 273.15 < lo || t - 273.15 > hi)) throw new Error("Initial temperatures are outside the target fluid's property range.");
			}
			const accepted: Partial<Record<FieldName, CellField>> = { T: fields.T };
			if (geometry.kind === "fluid") {
				for (const n of ["U", "p", "k", "omega"] as const) if (fields[n] && existsSync(join(folder, n))) accepted[n] = structuredClone(fields[n]);
				if (accepted.p && sourceParameters) {
					const index = meta.spec.boundaries.findIndex(b => b.condition.kind === "outlet"); const key = `/boundaries/${index}/condition/gaugePressurePa`;
					const shift = index >= 0 && sourceParameters[key] !== undefined ? (target.parameters[key] ?? 0) - sourceParameters[key] : 0;
					accepted.p.values = accepted.p.values.map(p => p + shift);
				}
				const pressure = accepted.p ?? parseCellField(await nativeText(join(folder, "p"), signal), "p", geometry.cellCount);
				const g = meta.spec.physics.gravity.kind === "off" ? [0, 0, 0] : meta.spec.physics.gravity.directionDown.map(x => 9.81 * x / Math.hypot(...(meta.spec.physics.gravity as { directionDown: number[] }).directionDown));
				accepted.p_rgh = fieldWithValues("p_rgh", pressure.values.map((p, i) => {
					const properties = fluidProps(material as FluidMaterial, fields.T!.values[i] - 273.15), rho = properties.idealGas ? p * properties.molWeight / (8314.462618 * fields.T!.values[i]) : properties.rho;
					return p - rho * (g[0] * geometry.centersM[3 * i] + g[1] * geometry.centersM[3 * i + 1] + g[2] * geometry.centersM[3 * i + 2]);
				}));
			}
			for (const [name, field] of Object.entries(accepted) as Array<[FieldName, CellField]>) {
				const path = join(folder, name), text = await nativeText(path, signal); originals.set(path, text); writes.set(path, replaceInternalField(text, name, field, geometry.cellCount));
			}
			for (const derived of ["phi", "h", "rho"]) { const path = join(folder, derived); if (existsSync(path)) { originals.set(path, await nativeText(path, signal)); deletes.push(path); } }
		}
		signal?.throwIfAborted(); assertUnsealedCase(projectDir, caseDir);
		for (const [path, text] of writes) writeFileSync(path, text); for (const path of deletes) rmSync(path);
		receipt.accepted = true; receipt.fields = [...writes.keys()].map(p => p.slice(join(caseDir, "0").length + 1));
		receipt.reasons.push("New boundary-condition definitions retained. p_rgh rebuilt from target p, density and gravity; h, rho and phi are regenerated by the normal solver. Full pressure/energy convergence and verification are required.");
		return save();
	} catch (error) {
		for (const [path, text] of originals) writeFileSync(path, text);
		if (signal?.aborted) throw error;
		receipt.applied = "fresh"; receipt.accepted = false; receipt.reasons.push(error instanceof Error ? error.message : String(error));
		return save();
	}
	function save() { signal?.throwIfAborted(); assertUnsealedCase(projectDir, caseDir); receipt.elapsedMs = performance.now() - started; writeJsonAtomic(join(caseDir, ".thermal", "initialization.json"), receipt); writeStageCosts(caseDir, { initializationMs: receipt.elapsedMs }); return receipt; }
}
