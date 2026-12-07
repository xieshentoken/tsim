/** Paired full-order acceptance. Measures preparation and I/O as well as solver time. */
import { randomUUID } from "node:crypto";
import { cpus, platform, arch, totalmem } from "node:os";
import { join } from "node:path";
import type { SimulationSpec } from "../../spec/schema.ts";
import { summarize, METRICS, type StudySummary } from "../study.ts";
import type { SimulationEngine, VerificationCheck } from "../types.ts";
import type { InitializationPlan, InitializationReceipt } from "./contracts.ts";
import { accelerationRoot, valueHash, writeJsonAtomic } from "./dataset.ts";

export interface BenchmarkRun {
	pair: number; arm: "fresh" | "accelerated"; caseDir?: string; runId?: string; state: string;
	initialization?: InitializationReceipt; summary?: StudySummary; checks?: VerificationCheck[];
	costsMs: Record<string, number>; totalMs: number; iterations?: number; problems: string[];
}
export interface AccelerationBenchmark {
	schemaVersion: 1; id: string; taskId: string; specHash: string; createdAt: string;
	status: "running" | "completed" | "failed" | "cancelled"; initialization: InitializationPlan;
	hardware: { platform: string; arch: string; cpu: string; logicalCores: number; memoryBytes: number; node: string };
	requiredMetrics?: Array<keyof StudySummary>;
	tolerances: { temperatureK: number; pressurePercent: number }; repeats: number; runs: BenchmarkRun[];
	/** The first reference solve is already in runs; this records its one-time amortisation cost without double-counting elapsed time. */
	historyBootstrap?: { runId: string; snapshotId: string; totalMs: number; archiveMs: number };
	result?: { accepted: boolean; reasons: string[]; comparablePairs: number; medianFreshMs?: number; medianAcceleratedMs?: number;
		speedup?: number; savedMsPerSolve?: number; trainingMs: number; historyBootstrapMs: number; totalUpfrontMs: number; breakEvenSolves?: number; trainingBreakEvenSolves?: number;
		pairs: Array<{ pair: number; comparable: boolean; temperatureDifferenceK?: number; pressureDifferencePercent?: number; speedup?: number; reasons: string[] }> };
}
const median = (values: number[]) => { const x = [...values].sort((a, b) => a - b); return x.length % 2 ? x[(x.length - 1) / 2] : (x[x.length / 2 - 1] + x[x.length / 2]) / 2; };

/** Freeze the Case acceptance contract rather than inferring requirements from returned data. */
export function requiredBenchmarkMetrics(spec: SimulationSpec): Array<keyof StudySummary> {
	const outputMetrics: Record<string, Array<keyof StudySummary>> = {
		maxTemperature: ["maxTemperatureC"], heatedSurfaceTemperature: ["maxSurfaceC", "avgSurfaceC"],
		surfaceTemperatureSpread: ["spreadK"], coolantTemperatureRise: ["coolantRiseK"], pressureDrop: ["pressureDropPa"],
		thermalResistance: ["rJaKW"], junctionToCaseResistance: ["rJcKW"], timResistance: ["rTimKmm2W"],
		warpage: ["warpageUm"], vonMisesStress: ["maxVonMisesMPa"], residualWarpage: ["residualWarpageUm"], plasticStrain: ["plasticStrainPct"],
	};
	const required = new Set<keyof StudySummary>(spec.outputs.metrics.flatMap(metric => outputMetrics[metric] ?? []));
	if (spec.goals) for (const quantity of [spec.goals.objective.quantity, ...spec.goals.limits.map(limit => limit.quantity)]) required.add(quantity);
	if (spec.boundaries.some(boundary => boundary.condition.kind === "inlet")) required.add("pressureDropPa");
	if (!["maxSurfaceC", "avgSurfaceC", "maxTemperatureC"].some(key => required.has(key as keyof StudySummary))) required.add("maxTemperatureC");
	return [...required].sort();
}

export function compareAccelerationRuns(record: AccelerationBenchmark, trainingMs = 0): NonNullable<AccelerationBenchmark["result"]> {
	if (!Number.isFinite(trainingMs) || trainingMs < 0) throw new Error("Training cost must be finite and nonnegative.");
	const historyBootstrapMs = record.historyBootstrap?.totalMs ?? 0;
	if (!Number.isFinite(historyBootstrapMs) || historyBootstrapMs < 0) throw new Error("History bootstrap cost must be finite and nonnegative.");
	const totalUpfrontMs = trainingMs + historyBootstrapMs;
	const pairs: NonNullable<AccelerationBenchmark["result"]>["pairs"] = [];
	const freshTimes: number[] = [], acceleratedTimes: number[] = [];
	for (let pair = 0; pair < record.repeats; pair++) {
		const fresh = record.runs.find(r => r.pair === pair && r.arm === "fresh"), warm = record.runs.find(r => r.pair === pair && r.arm === "accelerated");
		const reasons: string[] = [];
		if (!record.requiredMetrics?.length) reasons.push("Required Case metrics are absent from this historical benchmark; rerun with an explicit metric contract.");
		if (!fresh || !warm) { pairs.push({ pair, comparable: false, reasons: ["Missing paired run."] }); continue; }
		for (const run of [fresh, warm]) {
			if (run.state !== "converged" || run.problems.length || !run.checks?.length || run.checks.some(c => ["fail", "warning"].includes(c.status))) reasons.push(`${run.arm} did not complete all numerical quality checks.`);
			if (!Number.isFinite(run.totalMs) || run.totalMs <= 0) reasons.push(`${run.arm} has no valid end-to-end timing.`);
		}
		if (!warm.initialization?.accepted || warm.initialization.applied === "fresh") reasons.push("Accelerated arm fell back to standard initialization.");
		for (const key of record.requiredMetrics ?? []) for (const run of [fresh, warm]) {
			if (!Number.isFinite(run.summary?.[key])) reasons.push(`${run.arm} required metric ${key} is missing or nonfinite.`);
		}
		const tempPairs = (["maxSurfaceC", "maxTemperatureC", "avgSurfaceC", "spreadK", "coolantRiseK"] as const).flatMap(key => {
			const a = fresh.summary?.[key], b = warm.summary?.[key];
			return a !== undefined && b !== undefined && Number.isFinite(a) && Number.isFinite(b) ? [Math.abs(a - b)] : [];
		});
		const temperatureDifferenceK = tempPairs.length ? Math.max(...tempPairs) : undefined;
		if (temperatureDifferenceK === undefined) reasons.push("Temperature comparison is missing.");
		else if (temperatureDifferenceK > record.tolerances.temperatureK) reasons.push("Temperature differs beyond the agreed tolerance.");
		const a = fresh.summary?.pressureDropPa, b = warm.summary?.pressureDropPa;
		let pressureDifferencePercent: number | undefined;
		if (record.requiredMetrics?.includes("pressureDropPa") || a !== undefined || b !== undefined) {
			if (a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b)) reasons.push("Pressure comparison is incomplete.");
			else {
				pressureDifferencePercent = 100 * Math.abs(a - b) / Math.max(Math.abs(a), 1e-6);
				if (pressureDifferencePercent > record.tolerances.pressurePercent) reasons.push("Pressure drop differs beyond the agreed tolerance.");
			}
		}
		const comparable = reasons.length === 0;
		pairs.push({ pair, comparable, temperatureDifferenceK, pressureDifferencePercent, ...(comparable ? { speedup: fresh.totalMs / warm.totalMs } : {}), reasons });
		if (comparable) { freshTimes.push(fresh.totalMs); acceleratedTimes.push(warm.totalMs); }
	}
	const reasons = pairs.flatMap(p => p.reasons.map(reason => `Pair ${p.pair + 1}: ${reason}`));
	if (pairs.some(p => !p.comparable)) reasons.push("Every planned pair must be comparable before claiming a speedup.");
	const medianFreshMs = freshTimes.length ? median(freshTimes) : undefined;
	const medianAcceleratedMs = acceleratedTimes.length ? median(acceleratedTimes) : undefined;
	const savedMsPerSolve = medianFreshMs !== undefined && medianAcceleratedMs !== undefined ? medianFreshMs - medianAcceleratedMs : undefined;
	if (savedMsPerSolve !== undefined && savedMsPerSolve <= 0) reasons.push("End-to-end time did not decrease.");
	if (record.repeats < 3) reasons.push("Fewer than three pairs: timing is exploratory, not an accepted performance result.");
	return { accepted: reasons.length === 0, reasons, comparablePairs: freshTimes.length, medianFreshMs, medianAcceleratedMs,
		...(medianFreshMs !== undefined && medianAcceleratedMs !== undefined ? { speedup: medianFreshMs / medianAcceleratedMs } : {}),
		savedMsPerSolve, trainingMs, historyBootstrapMs, totalUpfrontMs,
		...(savedMsPerSolve !== undefined && savedMsPerSolve > 0 ? { breakEvenSolves: Math.ceil(totalUpfrontMs / savedMsPerSolve), trainingBreakEvenSolves: Math.ceil(trainingMs / savedMsPerSolve) } : {}), pairs };
}

export async function runAccelerationBenchmark(engine: SimulationEngine, projectDir: string, request: {
	taskId: string; spec: SimulationSpec; initialization: Exclude<InitializationPlan, { kind: "fresh" } | { kind: "resume" }>;
	repeats?: number; temperatureK?: number; pressurePercent?: number; trainingMs?: number;
}, options: { signal?: AbortSignal; onProgress?: (record: AccelerationBenchmark) => void; pollMs?: number } = {}): Promise<AccelerationBenchmark> {
	if (request.spec.physics.time.kind !== "steady") throw new Error("Initialization benchmarks require a steady case.");
	if (!engine.prepareInitialization || !engine.captureSnapshot) throw new Error("This engine does not support numerical initialization and archival.");
	const repeats = request.repeats ?? 3, temperatureK = request.temperatureK ?? 0.1, pressurePercent = request.pressurePercent ?? 1;
	if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10 || !Number.isFinite(temperatureK) || temperatureK <= 0 || !Number.isFinite(pressurePercent) || pressurePercent <= 0) throw new Error("Invalid benchmark repetitions or tolerances.");
	const record: AccelerationBenchmark = { schemaVersion: 1, id: `benchmark-${randomUUID()}`, taskId: request.taskId,
		specHash: valueHash(request.spec), createdAt: new Date().toISOString(), status: "running", initialization: request.initialization,
		hardware: { platform: platform(), arch: arch(), cpu: cpus()[0]?.model ?? "unknown", logicalCores: cpus().length, memoryBytes: totalmem(), node: process.version },
		requiredMetrics: requiredBenchmarkMetrics(request.spec), tolerances: { temperatureK, pressurePercent }, repeats, runs: [] };
	const output = join(accelerationRoot(projectDir), "benchmarks", `${record.id}.json`);
	const save = () => { writeJsonAtomic(output, record); options.onProgress?.(structuredClone(record)); };
	save();
	let historyId = request.initialization.kind === "history" ? request.initialization.snapshotId : undefined;
	let currentRun: string | undefined;
	const abort = () => { if (currentRun) void engine.stopRun(currentRun).catch(() => {}); };
	options.signal?.addEventListener("abort", abort);
	try {
		for (let pair = 0; pair < repeats; pair++) {
			// First pair establishes a reference; later pairs alternate order to reduce cache/order bias.
			const arms = pair % 2 ? ["accelerated", "fresh"] as const : ["fresh", "accelerated"] as const;
			for (const arm of arms) {
				options.signal?.throwIfAborted();
				const start = performance.now();
				const row: BenchmarkRun = { pair, arm, state: "preparing", costsMs: {}, totalMs: 0, problems: [] };
				record.runs.push(row);
				const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => { const t = performance.now(); try { return await work(); } finally { row.costsMs[name] = performance.now() - t; save(); } };
				try {
					const generated = await timed("generate", () => engine.generateCase(structuredClone(request.spec), { caseKey: randomUUID(), strictMesh: true, signal: options.signal }));
					row.caseDir = generated.caseDir;
					const mesh = await timed("mesh", () => engine.mesh(generated.caseDir, options.signal, undefined, { strictMesh: true }));
					if (!mesh.checkMeshPassed) throw new Error(`Strict mesh check failed: ${mesh.problems.join("; ")}`);
					let plan: InitializationPlan = arm === "fresh" ? { kind: "fresh" } : request.initialization;
					if (arm === "accelerated" && plan.kind === "history" && historyId) plan = { ...plan, snapshotId: historyId };
					row.initialization = await timed("initialization", () => engine.prepareInitialization!(generated.caseDir, plan, options.signal));
					const status = await timed("solver", async () => {
						options.signal?.throwIfAborted();
						row.runId = await engine.startRun(generated.caseDir); currentRun = row.runId; row.state = "running"; save();
						for (;;) {
							options.signal?.throwIfAborted();
							const status = await engine.runStatus(row.runId);
							if (!["running", "queued"].includes(status.state)) return status;
							await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 1_000));
						}
					});
					currentRun = undefined; row.state = status.state; row.iterations = status.iteration;
					row.checks = await timed("verify", () => engine.verify(row.runId!));
					row.summary = summarize(await timed("metrics", () => engine.metrics(row.runId!, METRICS)));
					// Archive both arms, so snapshot I/O is counted under the same policy.
					const snapshot = await timed("archive", () => engine.captureSnapshot!(row.runId!, { trajectoryId: record.id }, options.signal));
					if (request.initialization.kind === "history" && arm === "fresh" && snapshot.eligibleForTraining && !historyId) {
						historyId = snapshot.id;
						record.historyBootstrap = { runId: row.runId!, snapshotId: snapshot.id, totalMs: 0, archiveMs: row.costsMs.archive };
					}
				} catch (error) {
					row.state = options.signal?.aborted ? "cancelled" : "failed"; row.problems.push(error instanceof Error ? error.message : String(error));
					if (currentRun) { await engine.stopRun(currentRun).catch(() => {}); currentRun = undefined; }
					if (options.signal?.aborted) throw error;
				} finally {
					row.totalMs = performance.now() - start;
					if (record.historyBootstrap && record.historyBootstrap.runId === row.runId) record.historyBootstrap.totalMs = row.totalMs;
					save();
				}
			}
		}
		record.result = compareAccelerationRuns(record, request.trainingMs ?? 0);
		record.status = record.runs.some(r => r.state === "failed") ? "failed" : "completed";
	} catch (error) { record.status = options.signal?.aborted ? "cancelled" : "failed"; record.result = compareAccelerationRuns(record, request.trainingMs ?? 0); }
	finally { options.signal?.removeEventListener("abort", abort); save(); }
	return record;
}
