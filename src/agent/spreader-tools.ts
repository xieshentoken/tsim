/**
 * Graded heat-spreader designer (docs/graded-spreader.md): where to put the filler (e.g. diamond in
 * copper) so that the dies on a spreader run coolest, for a filler budget and a process.
 *
 * - spreader_material_law: k(φ), CTE(φ) and ρc(φ) of the composite (Hasselman–Johnson with an
 *   interface conductance fitted to rve_study results or measured points), saved in the project.
 * - design_graded_spreader: the optimisation (adjoint + MMA on a 3D conduction model), baselines,
 *   manufacturing data and figures, in spreader/runs/<id>/.
 * - verify_graded_spreader: the design re-solved on a refined grid and checked with CalculiX.
 *
 * Standalone: the project's simulation setup is not read or changed.
 */
import { defineTool, type AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildLaw, lawText, PHASES, type Law, type LawPoint, type Phase } from "../engine/spreader/law.ts";
import { prepareProblem, SpreaderInput } from "../engine/spreader/problem.ts";
import { checkVerificationCapacity, runCalculixCheck, runSpreaderPython, type SpreaderRuntime, type SpreaderEvent } from "../engine/spreader/run.ts";
import { fillerFigure, historyFigure, insertsDxf, recipeCsv, summaryText, temperatureFigure, type FigureMaps, type InsertDesign, type SpreaderResult } from "../engine/spreader/outputs.ts";
import { readSpreaderExample, SPREADER_EXAMPLES, SpreaderStore, spreaderHash, type SpreaderRun } from "../engine/spreader/store.ts";
import { rveScatter } from "../engine/rve.ts";
import type { StudyRunner } from "../engine/study.ts";
import type { AppUi } from "../engine/types.ts";
import type { ProjectState } from "./project-state.ts";

const reply = <T>(text: string, details: T) => ({ content: [{ type: "text" as const, text }], details });

const PhaseInput = Type.Object({
	preset: Type.Optional(Type.Union([Type.Literal("copper"), Type.Literal("diamond")], { description: "Start from typical values, then override what you know" })),
	name: Type.Optional(Type.String()),
	conductivityWPerMK: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	ctePpmK: Type.Optional(Type.Number()),
	bulkModulusGPa: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	densityKgM3: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	specificHeatJPerKgK: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
});

function phaseFrom(p: { preset?: "copper" | "diamond"; name?: string; conductivityWPerMK?: number; ctePpmK?: number; bulkModulusGPa?: number; densityKgM3?: number; specificHeatJPerKgK?: number }, role: string): Phase {
	const base = p.preset ? PHASES[p.preset] : undefined;
	const v = { ...(base ?? {}), ...Object.fromEntries(Object.entries(p).filter(([k, x]) => k !== "preset" && x !== undefined)) } as Partial<Phase>;
	const missing = (["conductivityWPerMK", "ctePpmK", "bulkModulusGPa", "densityKgM3", "specificHeatJPerKgK"] as const).filter((k) => v[k] === undefined);
	if (missing.length) throw new Error(`The ${role} needs ${missing.join(", ")} (or a preset).`);
	return { name: v.name ?? role, ...v } as Phase;
}

export function spreaderTools(deps: {
	state: ProjectState; runtime?: SpreaderRuntime; studies?: StudyRunner; ui?: Pick<AppUi, "reviewGeometry">; examplesDir?: string;
}) {
	const { state, runtime, studies, ui, examplesDir } = deps;
	const store = new SpreaderStore(state.projectDir);
	const needRuntime = () => {
		if (!runtime) throw new Error("The graded-spreader designer is not available in this app session.");
		if (runtime.problem) throw new Error(runtime.problem);
		return runtime;
	};
	const progress = (onUpdate: AgentToolUpdateCallback | undefined) => {
		let last = 0;
		return (e: SpreaderEvent) => {
			if (!onUpdate) return;
			const now = Date.now();
			let text: string | undefined;
			if (e.event === "grid") text = `Grid: ${Number(e.cells).toLocaleString("en")} cells.`;
			else if (e.event === "stage") text = `Optimising: ${String(e.stage)}.`;
			else if (e.event === "iteration" && now - last > 4000) text = `${String(e.label)} iteration ${String(e.iteration)}: ${Number(e.objective).toFixed(2)} °C${e.feasible ? "" : " (not yet within the limits)"}.`;
			if (!text) return;
			last = now;
			onUpdate({ content: [{ type: "text", text }], details: { spreaderProgress: e } });
		};
	};

	const review = async (title: string, summary: string, signal?: AbortSignal) => {
		if (!ui?.reviewGeometry) throw new Error("Open the native ThermalSim conversation to confirm this computation.");
		if (signal?.aborted) return false;
		return (await ui.reviewGeometry(title, summary)).confirmed && !signal?.aborted;
	};

	const design = async (input: SpreaderInput, law: Law, signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback,
		example?: { id: NonNullable<SpreaderRun["example"]>; title: string }) => {
		const rt = needRuntime();
		const { problem, assumptions } = prepareProblem(input, law, path => store.read(path, 2 * 1024 * 1024));
		const title = example?.title ?? input.name;
		const description = [
			title, `Plate ${input.plate.lengthMm} × ${input.plate.widthMm} × ${input.plate.thicknessMm} mm; process: ${input.process}.`,
			"Hot-side sources and power maps (z = thickness; distances in mm):", ...input.dies.map(d => JSON.stringify(d)),
			`Cooling: ${JSON.stringify(input.cooling)}. Filler budget: ${JSON.stringify(input.budget)}. Grades: ${input.grades?.join(", ") || "continuous reference"}.`,
			...law.notes, ...assumptions,
			"Results are saved as a new graded-spreader study in the open project.",
		].join("\n");
		if (!await review("Confirm graded heat-spreader design", description, signal)) return reply("The graded-spreader computation was cancelled.", { cancelled: true });
		const { run, dir, relativeDir: runRelative } = store.create(input, law, problem, title, example?.id);
		try {
			await runSpreaderPython(rt, ["design", join(dir, "problem.json"), dir], { outDir: dir, signal, onEvent: progress(onUpdate) });
			const resultText = store.read(`${runRelative}/result.json`);
			const result = JSON.parse(resultText) as SpreaderResult;
			const maps = JSON.parse(store.read(`${runRelative}/maps.json`)) as FigureMaps;
			const resultEntry = result.results.design;
			if (!resultEntry || !("metrics" in resultEntry) || !resultEntry.acceptance) throw new Error("The worker did not report a final design check.");
			const files = ["summary.md", "result.json", "figure-temperature.png", "figure-filler.png", "figure-history.png"];
			const hottest = Object.fromEntries(Object.entries(result.results).flatMap(([k, e]) => ("metrics" in e ? [[k, e.metrics.maxDieSurfaceC]] : [])));
			writeFileSync(join(dir, "figure-temperature.png"), temperatureFigure(maps, undefined, hottest));
			writeFileSync(join(dir, "figure-filler.png"), fillerFigure(maps, "design", (problem.phiMax as number) ?? law.input.phiMax));
			writeFileSync(join(dir, "figure-history.png"), historyFigure(result));
			if (resultEntry.acceptance.status === "passed" && !signal?.aborted) {
				const csv = recipeCsv(resultEntry, law);
				if (csv) { writeFileSync(join(dir, "recipe.csv"), csv); files.push("recipe.csv"); }
				if (resultEntry.design?.kind === "inserts") {
					writeFileSync(join(dir, "inserts.dxf"), insertsDxf(resultEntry.design as InsertDesign, input.plate, maps.dies));
					files.push("inserts.dxf");
				}
			}
			const summary = summaryText(result, law, assumptions);
			writeFileSync(join(dir, "summary.md"), `# ${title}\n\n${summary.join("\n\n")}\n\n![Temperature](figure-temperature.png)\n\n![Filler](figure-filler.png)\n`);
			const status = signal?.aborted || resultEntry.stopped ? "stopped" : resultEntry.acceptance.status;
			const finished: SpreaderRun = { ...run, status, files, resultSha256: spreaderHash(resultText), fieldsSha256: store.fieldsHash(run.id), maxC: hottest.design, uniformC: hottest.uniform, cells: result.grid.cells };
			store.save(finished);
			return reply(`${summary.join("\n")}\nOpen Project & results → Results → Graded heat spreaders. Run ID: ${run.id}.`, { run: finished, outDir: runRelative, files });
		} catch (cause) {
			store.save({ ...run, status: signal?.aborted ? "stopped" : "failed", message: cause instanceof Error ? cause.message.slice(0, 2000) : "Design failed." });
			throw cause;
		}
	};

	return [
		defineTool({
			name: "list_spreader_examples",
			label: "Graded spreader examples",
			description: "Lists the bundled GaN, single-die and compact graded heat-spreader examples. Reading examples starts no computation.",
			parameters: Type.Object({}, { additionalProperties: false }),
			async execute() {
				if (!examplesDir) throw new Error("The bundled graded-spreader examples are unavailable.");
				const items = SPREADER_EXAMPLES.map(id => {
					const entry = readSpreaderExample(examplesDir, id);
					return { id, title: entry.title, process: entry.design.process, dimensionsMm: entry.design.plate, powerW: entry.design.dies.reduce((sum, d) => sum + d.powerW, 0) };
				});
				return reply(items.map(e => `${e.id}: ${e.title} · ${e.powerW} W`).join("\n"), items);
			},
		}),
		defineTool({
			name: "design_spreader_example",
			label: "Run a graded spreader example",
			description: "Opens native confirmation for a bundled example, including its exact material inputs, power distribution and manufacturing conditions.",
			parameters: Type.Object({ example: Type.Enum(SPREADER_EXAMPLES) }, { additionalProperties: false }),
			async execute(_id, { example }, signal, onUpdate) {
				if (!examplesDir) throw new Error("The bundled graded-spreader examples are unavailable.");
				const entry = readSpreaderExample(examplesDir, example);
				return design(entry.design, buildLaw(entry.material), signal, onUpdate, { id: example, title: entry.title });
			},
		}),
		defineTool({
			name: "spreader_material_law",
			label: "Composite law k(φ)",
			description: [
				"Builds and saves the material law of a particle composite for design_graded_spreader: thermal conductivity, CTE and heat capacity as functions of the filler volume fraction φ (e.g. diamond in copper).",
				"Conductivity: Hasselman–Johnson (spheres with an interface conductance h_c). With points (rve_study results at the same h_c, or measured values) the effective h_c is fitted and the fit error and covered φ range are reported; without points the law rests on the input h_c alone and says so. CTE: Turner's estimate. Presets 'copper' and 'diamond' are typical values (assumptions): override with the user's data.",
				"Typical diamond–copper: particles 50–300 µm; h_c ~1e7 W/(m²·K) for bare copper on diamond, up to ~1e8 with a carbide-forming interlayer (Cr, Ti, B, Zr). Ask the user; do not invent values silently.",
			].join(" "),
			parameters: Type.Object({
				name: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$", description: "Unique law name, e.g. 'diacu-100um-Cr'" }),
				matrix: PhaseInput,
				filler: PhaseInput,
				particleDiameterUm: Type.Number({ exclusiveMinimum: 0 }),
				interfaceConductanceWPerM2K: Type.Number({ exclusiveMinimum: 0, description: "Starting (or only) h_c" }),
				phiMax: Type.Number({ exclusiveMinimum: 0, maximum: 0.95, description: "Highest filler fraction the process can make" }),
				phiMin: Type.Optional(Type.Number({ minimum: 0, description: "Lowest designable composite fraction (0 = the matrix)" })),
				points: Type.Optional(Type.Array(Type.Object({
					phi: Type.Number({ minimum: 0, maximum: 0.95 }), kWPerMK: Type.Number({ exclusiveMinimum: 0 }),
					source: Type.String({ description: "Where the value comes from, e.g. 'laser flash, sample B3'" }),
					relUncertainty: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Relative standard uncertainty; default 0.05" })),
				}), { maxItems: 40 })),
				rveStudies: Type.Optional(Type.Array(Type.String(), { maxItems: 20, description: "Finished rve_study ids: each adds a point (mean k of its directions at its volume fraction)" })),
			}),
			async execute(_id, input) {
				const matrix = phaseFrom(input.matrix, "matrix");
				const filler = phaseFrom(input.filler, "filler");
				const points: LawPoint[] = [...(input.points ?? [])];
				const matches = (a: number, b: number) => Math.abs(a - b) <= Math.abs(b) * 1e-6;
				if (new Set(input.rveStudies).size !== (input.rveStudies?.length ?? 0))
					throw new Error("Use each RVE study at most once in the material fit.");
				for (const id of input.rveStudies ?? []) {
					if (!studies) throw new Error("Studies are not available in this session.");
					if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw new Error("The RVE study ID is invalid.");
					const s = studies.get(id);
					if (s.state !== "finished" || !s.rve || s.rve.results.length !== 3 || new Set(s.rve.results.map(r => r.axis)).size !== 3
						|| s.rve.results.some(r => !s.variants.some(v => v.runId === r.runId && v.verified) || !(r.kWPerMK > 0 && Number.isFinite(r.kWPerMK))))
						throw new Error(`The material fit needs a finished RVE study with three verified directions: ${id}.`);
					const h = s.rve.interfaceConductanceWPerM2K;
					if (!matches(s.rve.kMatrix, matrix.conductivityWPerMK) || !matches(s.rve.kFiller, filler.conductivityWPerMK)
						|| !matches(s.rve.diameterMm * 1000, input.particleDiameterUm) || h === undefined || !matches(h, input.interfaceConductanceWPerM2K))
						throw new Error(`RVE study ${id} uses different phase conductivity, particle diameter or interface conductance. Choose a matching study.`);
					const k = s.rve.results.reduce((a, r) => a + r.kWPerMK, 0) / s.rve.results.length;
					points.push({ phi: s.rve.volumeFraction, kWPerMK: k, source: `rve_study ${id} (${s.rve.results.length} directions)`, relUncertainty: Math.max(0.02, rveScatter(s.rve)) });
				}
				const law = buildLaw({ name: input.name, matrix, filler, particleDiameterUm: input.particleDiameterUm, interfaceConductanceWPerM2K: input.interfaceConductanceWPerM2K, phiMax: input.phiMax, phiMin: input.phiMin, points });
				const file = store.saveLaw(law);
				return reply(`${lawText(law).join("\n")}\nSaved as ${file}.`, { law: law.name, file });
			},
		}),

		defineTool({
			name: "design_graded_spreader",
			label: "Design graded spreader",
			description: [
				"Designs where the filler goes in a heat-spreading plate under dies, for a filler budget and a process, and writes the manufacturing data. Standalone: it does not use or change the simulation setup.",
				"Processes: 'layers' (powder layering: one φ per layer through the thickness), 'inserts' (a composite insert per die laser-welded into a copper plate; outline, depth and grade designed; the seam is modelled), 'layeredInserts' (the insert itself powder-layered), 'free' (ideal cell-by-cell grading: a bound, not a part).",
				"Every run also reports the base plate, the same filler spread evenly, φmax everywhere and (unless compareFree is false) the free bound, so the gain and the cost of the process limits are visible. Coordinates in mm with the plate corner at (0, 0); dies on the top face; give the cooling (a cold plate as bottom h, with the TIM folded in).",
				"Takes seconds to a few minutes. Results in spreader/runs/<id>/: summary.md, result.json, recipe.csv, inserts.dxf (inserts), figures. Then offer verify_graded_spreader.",
			].join(" "),
			parameters: SpreaderInput,
			async execute(_id, input, signal, onUpdate) {
				return design(input, store.loadLaw(input.law), signal, onUpdate);
			},
		}),

		defineTool({
			name: "verify_graded_spreader",
			label: "Verify graded spreader (CalculiX)",
			description: "Checks a design from design_graded_spreader: rebuilds it on a grid refined 'refine' times in each direction (sharp insert outlines), solves it again with the finite volumes and with CalculiX (finite elements, one material per conductivity level), and compares the hottest die-surface temperatures. Reports the design grid's discretisation error and whether the two solvers agree.",
			parameters: Type.Object({
				runId: Type.String({ pattern: "^[a-f0-9]{32}$", description: "The exact run ID returned by the design tool." }),
				refine: Type.Optional(Type.Integer({ minimum: 1, maximum: 3, description: "Default 2 (8× the cells)" })),
				label: Type.Optional(Type.Enum(["design", "freeBound"])),
			}, { additionalProperties: false }),
			async execute(_id, input, signal, onUpdate) {
				const rt = needRuntime();
				if (!rt.calculix) throw new Error("Set up CalculiX in ThermalSim before requesting a verification run.");
				const { run, dir, result: savedResult } = store.verifiedInput(input.runId);
				const result = JSON.parse(savedResult) as SpreaderResult;
				const label = input.label ?? "design";
				const entry = result.results[label];
				if (!entry || !("metrics" in entry) || !entry.acceptance || !["passed", "reference"].includes(entry.acceptance.status) || !["passed", "reference"].includes(run.status))
					throw new Error("Select a finished graded-spreader run with accepted design checks or a completed free-grading reference.");
				const refine = input.refine ?? 2;
				const cells = result.grid.cells * refine ** 3;
				checkVerificationCapacity(cells);
				if (!await review("Confirm graded-spreader verification", `${run.title} · ${run.id}\n${label}; refinement ×${refine}; ${cells.toLocaleString("en")} cells. Runs finite volumes and CalculiX locally.`, signal))
					return reply("The graded-spreader verification was cancelled.", { cancelled: true });
				store.verifiedInput(run.id);
				const check = store.newCheck(run.id);
				await runSpreaderPython(rt, ["verify", join(dir, "problem.json"), dir, "--refine", String(refine), "--label", label, "--verify-dir", check.dir], { outDir: check.dir, signal });
				signal?.throwIfAborted();
				onUpdate?.({ content: [{ type: "text", text: "Running CalculiX." }], details: undefined });
				const cmp = await runCalculixCheck(rt, check.dir, signal);
				if (label === "design") {
					const latest = store.verifiedInput(run.id).run;
					if (!latest.verification || refine >= latest.verification.refine)
						store.save({ ...latest, verification: { checkId: check.checkId, verdict: cmp.verdict, refine: cmp.refine, worstK: cmp.worstK, gridErrorK: cmp.gridErrorK, meshConverged: cmp.meshConverged } });
				}
				const lines = [cmp.note, ...cmp.dies.map(d => `${d.id}: CalculiX ${d.calculixMaxC.toFixed(2)} °C; finite volumes ${d.fvFineMaxC.toFixed(2)} °C (verification grid) / ${d.fvDesignMaxC.toFixed(2)} °C (design grid).`),
					`${cmp.cells.toLocaleString("en")} cells; grid sensitivity ${cmp.meshConverged ? "within tolerance" : "requires a finer comparison"}.`];
				return reply(lines.join("\n"), { ...cmp, runId: run.id, checkId: check.checkId });
			},
		}),
	];
}
