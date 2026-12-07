/**
 * The user's materials through the agent tools and real runs, without an LLM:
 *
 *   A  save_material with a pasted k(T) table (kelvin, decimal commas), and a unit slip refused
 *      until confirmed; lookup_material lists the user's entry first
 *   B  compare_materials on tutorial 1's TIM (OpenFOAM): baseline, the user's TIM and typical
 *      grease on one mesh; each run verified, equal to the exact 1D answer, and the change against
 *      the baseline equal to the hand estimate's
 *   C  compare_materials on tutorial 3's cover (CalculiX, h = 10): copper, AlSiC, stainless steel;
 *      verified, the hand-estimate check passes, Tj ranks as the estimate says
 *
 * The library lives in a scratch folder, not the app's. Usage: node scripts/test-materials.ts [projectDir] [letter...]
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ProjectState } from "../src/agent/project-state.ts";
import { createThermalTools } from "../src/agent/tools.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { Engines } from "../src/engine/engines.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findCalculix, findRuntime } from "../src/engine/runtime.ts";
import { StudyRunner, type Study } from "../src/engine/study.ts";
import type { AppUi } from "../src/engine/types.ts";
import { UserLibrary } from "../src/spec/user-library.ts";
import { home } from "./lib/dev-home.ts";

const [projectArg, ...only] = process.argv.slice(2);
const projectDir = resolve(projectArg || join(home.projects, "test-materials"));
const runtime = findRuntime(home);
if (!runtime) {
	console.log("SKIP: no OpenFOAM installation found");
	process.exit(0);
}
const wanted = (l: string) => only.length === 0 || only.includes(l);
const ok = (msg: string) => console.log(`ok  ${msg}`);

mkdirSync(projectDir, { recursive: true });
const libraryFile = join(projectDir, "materials.json");
rmSync(libraryFile, { force: true });
const materials = new UserLibrary(libraryFile);
const openfoam = new LocalEngine({ projectDir, runtime, localModelBytes: async () => 0, calibrate: false });
const engine = new Engines(projectDir, openfoam, new CalculixEngine({ projectDir, runtime: findCalculix(home), timing: () => openfoam.timing(), machine: () => openfoam.machine() }));
const studies = new StudyRunner(engine, projectDir);
const state = new ProjectState(projectDir, "v2512");
const confirmations: string[] = [];
const ui: AppUi = {
	async reviewSpec(_spec, summary) {
		confirmations.push(summary);
		return { confirmed: true };
	},
	async showView() {},
	async chooseMesh() {
		return { cancelled: true };
	},
};
const tools = new Map(createThermalTools({ engine, ui, state, studies, materials }).map((t) => [t.name, t]));
async function call(name: string, params: Record<string, unknown>): Promise<{ text: string; details: unknown }> {
	const blocked = state.gate(name, params);
	if (blocked) throw new Error(`${name} blocked: ${blocked}`);
	const r = await tools.get(name)!.execute("t", params as never, undefined, undefined, undefined as never);
	return { text: (r.content[0] as { text: string }).text, details: r.details };
}
const tutorial = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "..", "tutorials", name, "spec.json"), "utf8"));
const value = (v: Study["variants"][number], metric: string, where?: RegExp) => v.metrics?.find((m) => m.metric === metric && (!where || where.test(m.where ?? "")))?.value;

async function compare(spec: unknown, slot: string, candidates: string[], title: string): Promise<Study> {
	state.draft = spec as never;
	state.markConfirmed();
	const r = await call("compare_materials", { slot, candidates, title });
	console.log(r.text.split("\n").map((l) => `    ${l}`).join("\n"));
	const study = (r.details as { study: Study }).study;
	assert.ok(study, "the comparison started a study");
	const done = await studies.wait(study.id);
	for (const v of done.variants) {
		const hand = v.warnings?.find((w) => w.startsWith("Hand estimate"));
		console.log(`    ${v.label} [${v.material}]: ${v.state}, verified ${v.verified}, estimate ${v.estimate?.value.toFixed(3)} ${v.estimate?.unit}; ${JSON.stringify(v.summary)}${v.failedChecks?.length ? ` FAILED ${v.failedChecks.join(" | ")}` : ""}${hand ? ` NOTE ${hand}` : ""}`);
		assert.ok(v.verified, `${v.label}: ${v.failedChecks?.join("; ") ?? v.message}`);
		assert.ok(!hand, `${v.label}: the run disagrees with the hand estimate: ${hand}`);
	}
	assert.deepEqual(done.compare, { slot, baseline: done.variants[0].label });
	return done;
}

if (wanted("A")) {
	const table = "T (K)\tk (W/mK)\n298,15\t11,5\n373,15\t12,5\n473,15\t13,0";
	const odd = await call("save_material", { name: "Gap pad X", densityKgPerM3: 3100, specificHeatJPerKgK: 1.0, conductivityWPerMK: 6, provenance: { method: "data sheet" } }).catch((e: Error) => ({ text: e.message, details: undefined }));
	assert.match(odd.text, /Not saved[\s\S]*J\/\(g·K\)/, odd.text);
	const saved = await call("save_material", { name: "Silver TIM S3", aliases: ["S3"], densityKgPerM3: 3800, specificHeatJPerKgK: 600, table, provenance: { method: "laser flash (LFA 467) + DSC", sample: "S3-1", measuredOn: "2026-10-01", temperatureRangeC: [25, 200] } });
	assert.match(saved.text, /Saved 'silverTimS3'/);
	assert.match(saved.text, /kelvin/);
	const entry = materials.get("silverTimS3")!;
	assert.equal(entry.material.kind, "solid");
	assert.ok(entry.material.kind === "solid");
	assert.deepEqual(entry.material.conductivity, { kind: "isotropicTable", wPerMK: [{ temperatureC: 25, value: 11.5 }, { temperatureC: 100, value: 12.5 }, { temperatureC: 200, value: 13 }] });
	const found = await call("lookup_material", { query: "tim" });
	assert.match(found.text, /^\[your library\] silverTimS3/);
	ok("save_material: k(T) table from kelvin with decimal commas; cp in J/(g·K) refused with the reason; the user's entry is listed first");
}

if (wanted("B")) {
	const spec = tutorial("01-tim-stack");
	const q = 250000;
	const done = await compare(spec, "bnTim", ["silverTimS3", "thermalGrease"], "TIM candidates, tutorial 1");
	assert.equal(done.variants.length, 3);
	const hot = done.variants.map((v) => value(v, "heatedSurfaceTemperature", /^average/) ?? value(v, "maxTemperature")!);
	// Every run equals the exact 1D answer (the hand estimate of a stack), so the changes do too.
	done.variants.forEach((v, i) => assert.ok(Math.abs(hot[i] - v.estimate!.value) < 0.01 * (v.estimate!.value - 40), `${v.label}: run ${hot[i]} vs 1D ${v.estimate!.value}`));
	const dRun = hot[2] - hot[0];
	const dEst = done.variants[2].estimate!.value - done.variants[0].estimate!.value;
	assert.ok(Math.abs(dRun - dEst) < 0.02 * Math.abs(dEst) + 0.01, `Δ grease: run ${dRun} vs estimate ${dEst}`);
	assert.ok(hot[1] < hot[0], "the user's k ≈ 12 TIM is cooler than the k 5 baseline");
	assert.ok(confirmations.at(-1)!.includes("Hand estimate"), "the user saw the ranking before confirming");
	ok(`TIM comparison at ${q / 1e4} W/cm²: ${done.variants.map((v, i) => `${v.material} ${hot[i].toFixed(2)} °C`).join(", ")}; each = 1D, Δ grease ${dRun.toFixed(3)} K (estimate ${dEst.toFixed(3)})`);
}

if (wanted("C")) {
	const spec = tutorial("03-lid-warpage");
	const done = await compare(spec, "copper", ["alSiC", "stainless304"], "Cover materials, tutorial 3");
	const tj = done.variants.map((v) => v.summary!.maxTemperatureC!);
	const est = done.variants.map((v) => v.estimate!.value);
	const order = (xs: number[]) => xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]).join();
	assert.equal(order(tj), order(est), `Tj ${tj} ranks like the estimate ${est}`);
	assert.ok(done.variants.every((v) => v.summary?.warpageUm !== undefined), "warpage for every cover");
	ok(`cover comparison: ${done.variants.map((v, i) => `${v.material} Tj ${tj[i].toFixed(2)} °C (estimate ${est[i].toFixed(2)}), warpage ${v.summary!.warpageUm!.toFixed(3)} µm`).join("; ")}`);
}
