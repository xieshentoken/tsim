/**
 * The CalculiX side of the engine: solid parts with temperature, deformation and stress.
 * Same steps as the OpenFOAM engine (generate, mesh, run, verify, metrics), so the agent tools,
 * studies and the project panel work unchanged. The mesh is part of the case: a structured
 * hexahedral mesh rebuilt from the spec whenever results are read.
 */
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { openfoamPathProblem } from "../../platform/home.ts";
import { caseDirectory, initializeCaseDirectory } from "../case-directory.ts";
import type { Probe, SimulationSpec } from "../../spec/schema.ts";
import { memoryGB, type Timing } from "../estimate.ts";
import { defaultTiming, type MachineProfile } from "../machine.ts";
import type { RuntimeAdapter } from "../runtime.ts";
import { RESOLUTION, UnsupportedError, type MeshPlan } from "../templates/blockmesh.ts";
import { calculixSurfacePower } from "./surface-power.ts";
import type { CaseGenerationOptions, EstimateOptions, MeshOption, MeshOptionsReport, MeshReport, MetricValue, ResourceEstimate, RunState, RunStatus, VerificationCheck } from "../types.ts";
import { type CcxRun, ccxMetrics, ccxProbeReadings, ccxVerify, type ThermalSource } from "./analysis.ts";
import { probeMetrics, readSavedSensors, saveSensors, sensorCheck, type ProbeReading } from "../probes.ts";
import { HAND_CHECK_METRICS, handCheck, quickEstimate } from "../quick.ts";
import { buildFeDeck, ITERATIVE_ABOVE_NODES, type FeRun, feMetrics, feSurfaces, feVerify } from "./cad.ts";
import { decodeFeMesh, encodeFeMesh, type FoamSolids } from "./femesh.ts";
import { ccxSurfaces } from "./surfaces.ts";
import type { SurfaceBundle } from "../surfaces.ts";
import { buildDeck, type DeckBuild, temperaturesInp } from "./deck.ts";
import { hexMeshFor, type HexMesh } from "./mesh.ts";
import { ccxFailed, datAtStep, readDat, readFrd, readFrdSteps } from "./results.ts";
import { isNonlinear, loadSteps, stepEnds } from "./history.ts";

export interface CcxMeta {
	solver: "calculix";
	spec: SimulationSpec;
	plan: Omit<MeshPlan, "blockMeshDict">;
	deck: Omit<DeckBuild, "inp">;
	cores: number;
	notes: Record<string, string[]>;
	/** Coupled case: the temperatures came from this OpenFOAM run. */
	thermal?: ThermalSource;
	/** CAD parts: the mesh is OpenFOAM's solid mesh made quadratic (femesh.bin), with OpenFOAM's per-part temperatures. */
	unstructured?: { foam: FoamSolids["foam"] };
	/** Unused for CalculiX; kept so OpenFOAM-side readers of case.json find the fields. */
	monitors: { residuals: []; patchAverage: []; bulk: []; wallHeatFlux: []; minMax: []; volumeAverage: [] };
	maxIterations: number;
}

interface CcxRecord {
	runId: string;
	caseDir: string;
	state: RunState;
	iterations: number;
	maxResidual: number;
	converged: boolean;
	cores: number;
	startedAt: number;
	seconds?: number;
	message?: string;
	child?: ChildProcess;
	done?: Promise<void>;
}

/**
 * Solve time on the 2-core development VM: 113 s for 49,617 nodes (C3D20R, coupled, SPOOLES);
 * direct solvers grow about as DOF^1.5. Scaled by this computer's measured OpenFOAM speed.
 */
const REFERENCE = { nodes: 49_617, seconds: 113, fluidSpeed: 5e-6 };
// Peak memory of that run: 2.85 GB (Linux, /usr/bin/time).

const readJson = <T>(file: string): T | undefined => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined);

/** Engines supplies its cached timing; standalone diagnostic callers fall back to typical values. */
export interface CalculixEstimateOptions extends EstimateOptions { timing?: Timing }

export class CalculixEngine {
	private readonly projectDir: string;
	private readonly runtime?: RuntimeAdapter;
	private readonly timing: () => Promise<Timing>;
	private readonly machine: () => MachineProfile;
	private readonly runs = new Map<string, CcxRecord>();
	private readonly liveRuns = new Set<string>();
	hasActiveRuns(): boolean { return this.liveRuns.size > 0 || [...this.runs.values()].some(r => ["queued", "meshing", "running"].includes(r.state)); }
	private readonly loaded = new Map<string, { at: number; run: CcxRun | FeRun }>();

	constructor(opts: { projectDir: string; runtime?: RuntimeAdapter; timing: () => Promise<Timing>; machine: () => MachineProfile }) {
		this.projectDir = opts.projectDir;
		this.runtime = opts.runtime;
		this.timing = opts.timing;
		this.machine = opts.machine;
	}

	private ccx(): RuntimeAdapter {
		if (!this.runtime) throw new UnsupportedError("CalculiX (warpage and stress) is not installed in this app's runtime folder; run scripts/setup/setup-runtime.sh.");
		return this.runtime;
	}

	private cores(nodes: number): number {
		return Math.max(1, Math.min(this.machine().performanceCores, Math.ceil(nodes / 20_000)));
	}

	private async estimateTiming(opts: CalculixEstimateOptions): Promise<Timing> {
		opts.signal?.throwIfAborted();
		// Legacy timing callbacks may run a benchmark; never invoke them for a diagnostic.
		const timing = opts.timing ?? (opts.diagnosticOnly ? defaultTiming(this.machine()) : await this.timing());
		opts.signal?.throwIfAborted();
		return timing;
	}

	private estimateFor(mesh: HexMesh, cores: number, spec: SimulationSpec | undefined, timing: Timing) {
		const e = this.estimateNodes(mesh.nodes.length / 3, cores, timing);
		const k = spec ? solves(spec) : 1;
		return { ...e, minutes: e.minutes.map((m) => Number((m * k).toPrecision(2))) as [number, number] };
	}

	/**
	 * The stress step of CAD parts, from OpenFOAM's solid cell count: quadratic tetrahedra have about
	 * 1.6 nodes per cell (52,487 → 83,143), prisms more. Large meshes use the iterative solver:
	 * 107 s and 0.30 GB peak for those 83,143 nodes on the 2-core VM (one thread).
	 */
	async estimateCad(solidCells: number, spec?: SimulationSpec, opts: CalculixEstimateOptions = {}): Promise<{ elements: number; nodes: number; memory: number; minutes: [number, number]; cores: number }> {
		const timing = await this.estimateTiming(opts);
		// Nodes per cell once quadratic: tetrahedra 1.6, the extruded prism/tetrahedron mix 2.0, box-grid hexahedra about 4.
		const perCell = spec?.mesh.mesher === "rectilinear" ? 4 : spec?.mesh.mesher === "gmsh" ? 1.6 : 2;
		const nodes = Math.round(perCell * solidCells);
		const cores = this.cores(nodes);
		const k = spec ? solves(spec) : 1;
		const e = this.estimateNodes(nodes, cores, timing);
		if (nodes <= ITERATIVE_ABOVE_NODES) return { elements: solidCells, nodes, memory: e.memory, minutes: e.minutes.map((m) => Number((m * k).toPrecision(2))) as [number, number], cores };
		const speed = timing.fluid / REFERENCE.fluidSpeed;
		// Conjugate gradients: work per iteration linear in the nodes, iterations growing slowly.
		const seconds = 107 * (nodes / 83_143) ** 1.2 * speed * Math.sqrt(2 / cores) * k;
		return {
			elements: solidCells,
			nodes,
			memory: Number((0.15 + 2e-6 * nodes).toFixed(2)),
			minutes: [Number(Math.max(0.1, (0.5 * seconds) / 60).toPrecision(2)), Number(Math.max(0.2, (2 * seconds) / 60).toPrecision(2))],
			cores,
		};
	}

	private estimateNodes(nodes: number, cores: number, timing: Timing) {
		const speed = timing.fluid / REFERENCE.fluidSpeed;
		// Two reference cores; the direct solver uses up to the performance cores, with diminishing returns.
		const coreFactor = Math.sqrt(2 / cores);
		const seconds = REFERENCE.seconds * (nodes / REFERENCE.nodes) ** 1.5 * speed * coreFactor;
		// Measured: 2.85 GB peak for 49,617 nodes (SPOOLES); direct-solver fill-in grows faster than linearly.
		const mem = Number((0.3 + 2.85 * (nodes / REFERENCE.nodes) ** 1.3).toFixed(2));
		return { nodes, minutes: [Number(Math.max(0.1, (0.5 * seconds) / 60).toPrecision(2)), Number(Math.max(0.2, (2 * seconds) / 60).toPrecision(2))] as [number, number], memory: Math.max(mem, memoryGB(0, 1)) };
	}

	async estimateResources(spec: SimulationSpec, opts: CalculixEstimateOptions = {}): Promise<ResourceEstimate> {
		const timing = await this.estimateTiming(opts);
		const mesh = hexMeshFor(spec);
		const cores = spec.execution?.cores ?? this.cores(mesh.nodes.length / 3);
		const e = this.estimateFor(mesh, cores, spec, timing);
		opts.signal?.throwIfAborted();
		const notes = [
			`CalculiX: ${mesh.elementPart.length.toLocaleString("en")} quadratic hexahedra, ${e.nodes.toLocaleString("en")} nodes; ${spec.mechanics ? "temperature, deformation and stress in one coupled step" : "temperature only"}.`,
			...(spec.mechanics ? [`Stress-free at ${spec.mechanics.referenceTemperatureC} °C; the assembly is held only against rigid-body motion.`] : []),
		];
		return {
			cells: mesh.elementPart.length,
			memoryGB: e.memory,
			runtimeMinutes: e.minutes,
			cores,
			timingSource: timing.source,
			fitsBudget: mesh.elementPart.length <= spec.mesh.maxCells,
			conflicts: this.runtime ? [] : ["CalculiX is not installed in this app's runtime folder."],
			notes,
		};
	}

	async meshOptions(spec: SimulationSpec, budgetGB: number, opts: CalculixEstimateOptions = {}): Promise<MeshOptionsReport> {
		const timing = await this.estimateTiming(opts);
		const options: MeshOption[] = [];
		for (const level of ["coarse", "medium", "fine"] as const) {
			opts.signal?.throwIfAborted();
			const s = { ...spec, mesh: { ...spec.mesh, resolution: level, cellSizeMm: undefined } };
			const mesh = hexMeshFor(s);
			const cores = this.cores(mesh.nodes.length / 3);
			const e = this.estimateFor(mesh, cores, spec, timing);
			const thinnest = mesh.layers.reduce((a, l) => (l.z1 - l.z0 < a.z1 - a.z0 ? l : a));
			const h = s.geometry.kind === "lidStack" ? Math.min(s.geometry.die.xMm, s.geometry.die.yMm) / (16 * RESOLUTION[level]) : undefined;
			options.push({
				id: `calculix-${level}`,
				scheme: "rectilinear",
				level,
				label: `Hexahedra (CalculiX) · ${level}`,
				detail: `Quadratic bricks${h ? `, about ${Number(h.toPrecision(2))} mm in plane` : ""}; ${thinnest.n} through the thinnest layer (${Number((thinnest.z1 - thinnest.z0).toPrecision(3))} mm); ${e.nodes.toLocaleString("en")} nodes.`,
				cellSizeMm: h ? Number(h.toPrecision(3)) : undefined,
				cells: mesh.elementPart.length,
				fluidCells: 0,
				memoryGB: e.memory,
				runtimeMinutes: e.minutes,
				cores,
				available: true,
				fits: e.memory <= budgetGB,
				recommended: level === "medium",
			});
		}
		return { machine: this.machine(), timing, memoryBudgetGB: budgetGB, options, notes: ["CalculiX solves the solid parts; the mesh follows every layer and edge exactly."] };
	}

	async generateCase(spec: SimulationSpec, opts: CaseGenerationOptions = {}): Promise<{ caseDir: string; files: string[] }> {
		return this.writeCase(caseDirectory(this.projectDir, spec, opts.caseKey), spec, undefined, opts.caseKey);
	}

	/**
	 * The stress step of a coupled case, in `caseDir` (inside the OpenFOAM case): the spec's parts at
	 * the nodal temperatures mapped from the OpenFOAM run.
	 */
	generateMappedCase(caseDir: string, spec: SimulationSpec, temperatures: Float64Array, thermal: ThermalSource): Promise<{ caseDir: string; files: string[] }> {
		return this.writeCase(caseDir, spec, { temperatures, thermal });
	}

	/** The stress step of a coupled CAD case: OpenFOAM's solid mesh made quadratic, at its temperatures. */
	async generateFeCase(caseDir: string, spec: SimulationSpec, solids: FoamSolids, thermal: ThermalSource): Promise<{ caseDir: string; files: string[] }> {
		const problem = openfoamPathProblem(caseDir);
		if (problem) throw new UnsupportedError(problem);
		const deck = buildFeDeck(spec, solids.mesh, solids.temperatures);
		rmSync(caseDir, { recursive: true, force: true });
		mkdirSync(join(caseDir, ".thermal"), { recursive: true });
		writeFileSync(join(caseDir, "job.inp"), deck.inp);
		writeFileSync(join(caseDir, "temperatures.inp"), deck.temperaturesInp);
		writeFileSync(join(caseDir, ".thermal", "femesh.bin"), encodeFeMesh(solids.mesh));
		const m = solids.mesh;
		const nodes = m.nodes.length / 3;
		const regions = m.parts.map((p, i) => ({ name: p, kind: "solid" as const, material: p, cells: m.elementPart.filter((x) => x === i).length, patches: [] }));
		const meta: CcxMeta = {
			solver: "calculix",
			spec,
			plan: { mesher: "calculix", regions, interfaces: [], patchTypes: {}, cells: m.types.length },
			deck: { stressSets: deck.stressSets, interfaces: {}, fixedTemperatureSets: [], mechanics: true, mapped: true },
			cores: spec.execution?.cores ?? this.cores(nodes),
			notes: {
				"job.inp": [
					"CalculiX input deck (Abaqus format), SI units, temperatures in °C.",
					`OpenFOAM's solid mesh made quadratic: ${m.types.length} elements, ${nodes} nodes; parts share nodes where they touch (bonded).`,
					`One static step at OpenFOAM's temperatures (temperatures.inp); thermal strain is CTE × (T − ${spec.mechanics!.referenceTemperatureC} °C). Held at three points of the bottom face against rigid-body motion only.`,
					deck.iterative ? "Solved with CalculiX's iterative solver (conjugate gradients with an incomplete Cholesky preconditioner): the direct solver would need too much memory." : "Solved with the direct solver (SPOOLES).",
				],
				"temperatures.inp": ["Temperature of every node (°C): OpenFOAM's point values at the corners, the mean of the two ends at mid-edge nodes."],
			},
			monitors: { residuals: [], patchAverage: [], bulk: [], wallHeatFlux: [], minMax: [], volumeAverage: [] },
			maxIterations: 1,
			thermal,
			unstructured: { foam: solids.foam },
		};
		writeFileSync(join(caseDir, ".thermal", "case.json"), JSON.stringify(meta, null, 2));
		return { caseDir, files: ["job.inp", "temperatures.inp"] };
	}

	/** Checks a coupled spec's stress step can be built (parts, materials, mesh) before OpenFOAM runs. */
	checkMappedCase(spec: SimulationSpec): void {
		const mesh = hexMeshFor(spec);
		buildDeck(spec, mesh, new Float64Array(mesh.nodes.length / 3).fill(spec.mechanics?.referenceTemperatureC ?? 25));
	}

	private async writeCase(caseDir: string, spec: SimulationSpec, mapped?: { temperatures: Float64Array; thermal: ThermalSource }, caseKey?: string): Promise<{ caseDir: string; files: string[] }> {
		const problem = openfoamPathProblem(caseDir);
		if (problem) throw new UnsupportedError(problem);
		const mesh = hexMeshFor(spec);
		const deck = buildDeck(spec, mesh, mapped?.temperatures);
		initializeCaseDirectory(caseDir, caseKey);
		mkdirSync(join(caseDir, ".thermal"), { recursive: true });
		writeFileSync(join(caseDir, "job.inp"), deck.inp);
		if (deck.temperaturesInp) writeFileSync(join(caseDir, "temperatures.inp"), deck.temperaturesInp);
		if (deck.thermalInp) writeFileSync(join(caseDir, "thermal.inp"), deck.thermalInp);
		const { inp: _inp, temperaturesInp: _t, thermalInp: _th, ...deckInfo } = deck;
		const regions = mesh.parts.map((p, i) => ({ name: p, kind: "solid" as const, material: p, cells: mesh.elementPart.filter((x) => x === i).length, patches: [] }));
		const notes: Record<string, string[]> = {
			"job.inp": [
				"CalculiX input deck (Abaqus format), SI units, temperatures in °C.",
				`${mesh.elementPart.length} quadratic 20-node bricks (C3D20R), ${mesh.nodes.length / 3} nodes; parts share nodes where they touch (bonded).`,
				mapped
					? `One static step at the temperatures OpenFOAM computed (temperatures.inp, mapped onto these nodes); thermal strain is CTE × (T − ${spec.mechanics!.referenceTemperatureC} °C). Held at three bottom points against rigid-body motion only.`
					: spec.mechanics
						? `One steady coupled temperature-displacement step; thermal strain is CTE × (T − ${spec.mechanics.referenceTemperatureC} °C). Held at three bottom points against rigid-body motion only.`
						: "One steady heat-transfer step.",
				mapped ? "No thermal boundary conditions here: the air and the heat sources were solved by OpenFOAM." : "*FILM: still-air cooling h·(T − T_ambient) on the outer faces; *DFLUX BF: the die's power per volume.",
			],
			...(mapped ? { "temperatures.inp": ["Temperature of every node (°C), interpolated from the OpenFOAM solid regions."] } : {}),
		};
		const meta: CcxMeta = {
			solver: "calculix",
			spec,
			plan: { mesher: "calculix", regions, interfaces: [], patchTypes: {}, cells: mesh.elementPart.length },
			deck: deckInfo,
			cores: spec.execution?.cores ?? this.cores(mesh.nodes.length / 3),
			notes,
			monitors: { residuals: [], patchAverage: [], bulk: [], wallHeatFlux: [], minMax: [], volumeAverage: [] },
			maxIterations: 1,
			thermal: mapped?.thermal,
		};
		writeFileSync(join(caseDir, ".thermal", "case.json"), JSON.stringify(meta, null, 2));
		return { caseDir, files: ["job.inp", ...(mapped ? ["temperatures.inp"] : [])] };
	}

	/** The mesh is written with the case; this reports its quality. */
	async mesh(caseDir: string): Promise<MeshReport> {
		const meta = this.meta(caseDir);
		if (meta.unstructured) {
			// OpenFOAM's checked mesh, made quadratic.
			const report: MeshReport = { cells: meta.plan.cells, regions: meta.plan.regions.map((r) => ({ name: r.name, kind: r.kind, cells: r.cells })), checkMeshPassed: true, problems: [] };
			writeFileSync(join(caseDir, ".thermal", "mesh.json"), JSON.stringify(report, null, 2));
			return report;
		}
		const mesh = hexMeshFor(meta.spec);
		const problems: string[] = [];
		for (const l of mesh.layers) if (l.n < 2) problems.push(`Only ${l.n} element through ${l.parts.join("+")}.`);
		// Thin TIMs (10–25 µm) make flat bricks unavoidable unless the whole plane is refined; quadratic
		// elements stay accurate there (the TIM's 1D check holds at aspect ratio 100). Verification warns above 30.
		for (const [p, ar] of Object.entries(mesh.maxAspectRatio)) if (ar > 500) problems.push(`${p}: aspect ratio ${ar.toFixed(0)} (over 500).`);
		const report: MeshReport = {
			cells: mesh.elementPart.length,
			regions: meta.plan.regions.map((r) => ({ name: r.name, kind: r.kind, cells: r.cells })),
			checkMeshPassed: problems.length === 0,
			problems,
		};
		if (report.checkMeshPassed && meta.spec.boundaries.some(b => b.condition.kind === "surfacePower")) {
			report.surfacePowerEvidence = calculixSurfacePower(meta.spec, mesh).evidence;
			writeFileSync(join(caseDir, "surface-power.json"), JSON.stringify(report.surfacePowerEvidence, null, 2) + "\n");
		}
		writeFileSync(join(caseDir, ".thermal", "mesh.json"), JSON.stringify(report, null, 2));
		return report;
	}

	async startRun(caseDir: string): Promise<string> {
		const meta = this.meta(caseDir);
		for (const job of ["job", "thermal"]) for (const ext of ["frd", "dat", "sta", "cvg"]) rmSync(join(caseDir, `${job}.${ext}`), { force: true });
		// Relative to the project's cases folder: a coupled case's stress step sits inside its OpenFOAM case.
		const runId = `${relative(join(this.projectDir, "cases"), caseDir).split(sep).join("/")}@${Date.now()}`;
		const rec: CcxRecord = { runId, caseDir, state: "running", iterations: 0, maxResidual: 0, converged: false, cores: meta.cores, startedAt: Date.now() };
		this.runs.set(runId, rec);
		const threads = `OMP_NUM_THREADS=${meta.cores} CCX_NPROC_EQUATION_SOLVER=${meta.cores}`;
		/** Runs one CalculiX job; resolves with its error message, or undefined when it finished cleanly. */
		const job = (name: string, log: string) =>
			new Promise<string | undefined>((resolveJob) => {
				rec.child = this.ccx().start(`${threads} exec "$CCX" -i ${name}`, { cwd: caseDir, logFile: join(caseDir, log) });
				rec.child.on("close", (code) => {
					const text = existsSync(join(caseDir, log)) ? readFileSync(join(caseDir, log), "utf8") : "";
					if (code === 0 && !ccxFailed(text) && existsSync(join(caseDir, `${name}.frd`))) resolveJob(undefined);
					else resolveJob(text.split("\n").filter((l) => /ERROR/.test(l)).slice(0, 4).join(" ").trim() || `CalculiX exited with code ${code}.`);
				});
			});
		this.liveRuns.add(runId);
		rec.done = (async () => {
			let error: string | undefined;
			if (meta.deck.twoRun) {
				// Heat transfer first; its temperatures drive the stress steps.
				error = await job("thermal", "log.ccx-thermal");
				if (!error && rec.state !== "stopped") {
					const T = readFrd(join(caseDir, "thermal.frd"));
					if (!T.temperature) error = "The heat-transfer job wrote no temperatures.";
					else {
						const byNode = new Float64Array(T.index.size);
						for (const [node, k] of T.index) byNode[node - 1] = T.temperature[k];
						writeFileSync(join(caseDir, "temperatures.inp"), temperaturesInp(byNode));
					}
				}
			}
			if (!error && rec.state !== "stopped") error = await job("job", "log.ccx");
			rec.iterations = staIterations(caseDir);
			rec.seconds = (Date.now() - rec.startedAt) / 1000;
			if (rec.state === "stopped") rec.message = "Stopped by request.";
			else if (!error) {
				rec.state = "converged";
				rec.converged = true;
			} else {
				rec.state = "failed";
				rec.message = error;
			}
			rec.child = undefined;
			writeFileSync(join(caseDir, ".thermal", "run.json"), JSON.stringify({ ...rec, child: undefined, done: undefined }, null, 2));
		})().finally(() => { this.liveRuns.delete(runId); });
		return runId;
	}

	async runStatus(runId: string): Promise<RunStatus> {
		const rec = this.record(runId);
		const log = existsSync(join(rec.caseDir, "log.ccx")) ? readFileSync(join(rec.caseDir, "log.ccx"), "utf8").split("\n") : [];
		return {
			runId,
			state: rec.state,
			iteration: rec.state === "running" ? staIterations(rec.caseDir) : rec.iterations,
			residuals: {},
			cores: rec.cores,
			elapsedMinutes: Number((((rec.seconds ?? (Date.now() - rec.startedAt) / 1000) || 0) / 60).toPrecision(3)),
			logTail: [...(rec.message ? [rec.message] : []), ...log.filter((l) => l.trim()).slice(-12)],
		};
	}

	async stopRun(runId: string): Promise<void> {
		const rec = this.record(runId);
		if (!rec.child) return;
		rec.state = "stopped";
		rec.child.kill("SIGTERM");
	}

	async waitForRun(runId: string): Promise<RunStatus> {
		const rec = this.record(runId);
		if (rec.done) await rec.done;
		return this.runStatus(runId);
	}

	/** Results of a finished run, parsed once per file version. */
	load(runId: string): CcxRun | FeRun {
		const rec = this.record(runId);
		const frdFile = join(rec.caseDir, "job.frd");
		const stamp = existsSync(frdFile) ? statSync(frdFile).mtimeMs : 0;
		const cached = this.loaded.get(runId);
		if (cached && cached.at === stamp) return cached.run;
		const meta = this.meta(rec.caseDir);
		const log = existsSync(join(rec.caseDir, "log.ccx")) ? readFileSync(join(rec.caseDir, "log.ccx"), "utf8") : "";
		const steps = loadedSteps(rec.caseDir, meta, stamp > 0);
		if (meta.unstructured) {
			const run: FeRun = {
				spec: meta.spec,
				mesh: decodeFeMesh(readFileSync(join(rec.caseDir, ".thermal", "femesh.bin"))),
				...steps,
				solved: rec.state === "converged",
				iterations: rec.iterations,
				log,
				thermal: meta.thermal,
				foam: meta.unstructured.foam,
			};
			this.loaded.set(runId, { at: stamp, run });
			return run;
		}
		const run: CcxRun = {
			spec: meta.spec,
			mesh: hexMeshFor(meta.spec),
			...steps,
			interfaces: meta.deck.interfaces,
			fixedTemperatureSets: meta.deck.fixedTemperatureSets,
			solved: rec.state === "converged",
			iterations: rec.iterations,
			log,
			thermal: meta.thermal,
		};
		this.loaded.set(runId, { at: stamp, run });
		return run;
	}

	async verify(runId: string): Promise<VerificationCheck[]> {
		const run = this.load(runId);
		if (isFe(run)) return feVerify(run);
		const checks = ccxVerify(run);
		// CalculiX alone (film coefficients); a coupled run's heat step is compared on the OpenFOAM side.
		const hand = run.thermal ? undefined : handCheck(quickEstimate(run.spec), ccxMetrics(run, HAND_CHECK_METRICS));
		if (hand) checks.push(hand);
		// Sensors of a coupled run are read on the OpenFOAM side, where the temperatures come from.
		const sensors = run.thermal || !run.frd.temperature ? undefined : sensorCheck(this.ccxSensors(runId, run));
		if (sensors) checks.push(sensors);
		return checks;
	}

	async metrics(runId: string, wanted: string[]): Promise<MetricValue[]> {
		const run = this.load(runId);
		if (isFe(run)) return feMetrics(run, wanted);
		const out = ccxMetrics(run, wanted);
		if (wanted.includes("probeTemperature") && !run.thermal && run.frd.temperature) out.push(...probeMetrics(this.ccxSensors(runId, run)));
		return out;
	}

	async sensors(runId: string): Promise<ProbeReading[]> {
		const run = this.load(runId);
		return isFe(run) || run.thermal || !run.frd.temperature ? [] : this.ccxSensors(runId, run);
	}

	async readSensors(runId: string, probes: Probe[]): Promise<ProbeReading[]> {
		const run = this.load(runId);
		if (isFe(run) || run.thermal) throw new Error("This stress step takes its temperatures from OpenFOAM; read sensors on the coupled run.");
		if (!run.frd.temperature) throw new Error("The run has no temperatures (it did not finish).");
		const readings = ccxProbeReadings(run, probes, "after");
		saveSensors(this.caseDirOf(runId), readings);
		return readings;
	}

	private ccxSensors(runId: string, run: CcxRun): ProbeReading[] {
		const after = readSavedSensors(this.caseDirOf(runId));
		const fromRun = ccxProbeReadings(run, run.spec.outputs.probes ?? [], "run").filter((r) => !after.some((a) => a.name === r.name));
		return [...fromRun, ...after];
	}

	/** The run's outer surfaces with temperature, displacement and von Mises, for the viewer. */
	surfaces(runId: string): SurfaceBundle {
		const run = this.load(runId);
		return isFe(run) ? feSurfaces(run) : ccxSurfaces(run);
	}

	async annotateCaseFile(caseDir: string, relativePath: string): Promise<string> {
		const file = resolve(caseDir, relativePath);
		if (!file.startsWith(resolve(caseDir) + sep)) throw new Error("Only files inside the case folder can be opened.");
		const notes = this.meta(caseDir).notes[relative(caseDir, file)] ?? ["No notes for this file."];
		const text = readFileSync(file, "utf8");
		// The node and element lists run to megabytes; show the settings around them.
		const shown = text.length > 200_000 ? `${text.slice(0, 4000)}\n...\n${text.slice(text.indexOf("*MATERIAL"))}` : text;
		return `${notes.map((l) => `** ${l}`).join("\n")}\n\n${shown}`;
	}

	caseDirOf(runId: string): string {
		return this.record(runId).caseDir;
	}

	meta(caseDir: string): CcxMeta {
		const meta = readJson<CcxMeta>(join(caseDir, ".thermal", "case.json"));
		if (!meta || meta.solver !== "calculix") throw new Error(`No CalculiX case in ${caseDir}.`);
		return meta;
	}

	private record(runId: string): CcxRecord {
		const rec = this.runs.get(runId);
		if (rec) return rec;
		const caseDir = join(this.projectDir, "cases", runId.split("@")[0]);
		const saved = readJson<CcxRecord>(join(caseDir, ".thermal", "run.json"));
		if (saved?.runId === runId) {
			const r = { ...saved, caseDir };
			this.runs.set(runId, r);
			return r;
		}
		throw new Error(`Unknown run '${runId}'.`);
	}
}

const isFe = (r: CcxRun | FeRun): r is FeRun => "corners" in r.mesh;

/**
 * Solves of a run relative to one elastic step: every load step, and with plasticity about four
 * increments of two or three iterations each (the 3-cycle plastic lid stack took 295 s where one
 * elastic solve takes about 10 s).
 */
const solves = (spec: SimulationSpec) => (isNonlinear(spec) ? loadSteps(spec).length * (spec.mechanics?.plasticity ? 5 : 1) : 1);

/**
 * Results per load step. `frd`/`dat` are the operating state (the last operating step), which the
 * single-step metrics read; `history` has every step. A two-run case's heat flows (fixed
 * temperatures, for the energy balance) are in thermal.dat.
 */
function loadedSteps(caseDir: string, meta: CcxMeta, haveFrd: boolean): Pick<CcxRun, "frd" | "dat" | "history"> {
	const nonlinear = !!meta.spec.mechanics && isNonlinear(meta.spec);
	const plan = nonlinear ? loadSteps(meta.spec) : [];
	const ends = nonlinear ? stepEnds(plan) : undefined;
	const frdSteps = haveFrd ? readFrdSteps(join(caseDir, "job.frd"), ends) : [];
	const dat = readDat(join(caseDir, "job.dat"), ends);
	if (meta.deck.twoRun) dat.heatFlow = readDat(join(caseDir, "thermal.dat")).heatFlow;
	// A single coupled or static step: what the file has.
	if (!nonlinear) return { frd: frdSteps.at(-1)?.results ?? { index: new Map() }, dat };
	const history = plan.map((step, i) => ({ step, frd: frdSteps.find((x) => x.step === i + 1)?.results ?? { index: new Map() }, dat: datAtStep(dat, i + 1) }));
	// The operating state: the end of the last hot dwell (the last operating step).
	const operating = [...history].reverse().find((h) => h.step.kind === "operating" && h.step.phase !== "ramp") ?? history.at(-1)!;
	return { frd: operating.frd, dat: operating.dat, history };
}

/** Iterations of the coupled step so far, from job.sta. */
function staIterations(caseDir: string): number {
	const file = join(caseDir, "job.sta");
	if (!existsSync(file)) return 0;
	const rows = readFileSync(file, "utf8").split("\n").filter((l) => /^\s+\d+\s+\d+\s+\d+\s+\d+/.test(l));
	return rows.length ? Number(rows.at(-1)!.trim().split(/\s+/)[3]) : 0;
}

/** True when a case folder holds a CalculiX case. */
export const isCalculixCase = (caseDir: string) => readJson<{ solver?: string }>(join(caseDir, ".thermal", "case.json"))?.solver === "calculix";
