/**
 * Scenario tests of the agent's judgement with a real model (roadmap phase 6).
 *
 *   node scripts/eval-agent.ts                      every scenario (scripts/eval/scenarios.ts)
 *   node scripts/eval-agent.ts --only a,b           these scenarios
 *   node scripts/eval-agent.ts --agent-dir <dir>    Pi config with models.json / auth.json (default: the app home's)
 *   node scripts/eval-agent.ts --self-test          the harness itself: scripted model answers (Pi's faux
 *                                                   provider) for scenarios that have a script, real tools
 *
 * Each scenario runs in its own new project under <home>/projects/eval-*: the agent gets the
 * user's turns one by one, the app's real tools and engines, and a scripted UI that approves the
 * review card and picks the recommended mesh (as a cooperative user would). The transcript (tool
 * calls with arguments, the final answer, the setup left behind, the plan) is graded by the
 * scenario's rubric; the record goes to <home>/data/eval/<time>.json. Needs a configured model:
 * run it on a machine with the app's model settings (the development VM has none).
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { Engines } from "../src/engine/engines.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findCalculix, findRuntime } from "../src/engine/runtime.ts";
import { StudyRunner } from "../src/engine/study.ts";
import type { AppUi } from "../src/engine/types.ts";
import { createThermalAgent } from "../src/agent/session.ts";
import { ReportService } from "../src/report/service.ts";
import { DecisionLog } from "../src/workflow/decisions.ts";
import { PlanStore } from "../src/workflow/analysis-plan.ts";
import { UserLibrary } from "../src/spec/user-library.ts";
import { grade, gradeText, type ToolEvent, type Transcript } from "./eval/grade.ts";
import { SCENARIOS, type Scenario } from "./eval/scenarios.ts";
import { home, syntheticStepCommand } from "./lib/dev-home.ts";

const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const only = opt("--only")?.split(",");
const agentDir = opt("--agent-dir") ?? home.agent;
const selfTest = args.includes("--self-test");
const selected = SCENARIOS.filter((s) => (!only || only.includes(s.id)) && (!selfTest || s.script));
if (only) for (const id of only) if (!SCENARIOS.some((s) => s.id === id)) throw new Error(`Unknown scenario '${id}'. Scenarios: ${SCENARIOS.map((s) => s.id).join(", ")}`);
if (!selfTest && !existsSync(join(agentDir, "models.json")) && !existsSync(join(agentDir, "auth.json"))) {
	console.error(`No model configuration in ${agentDir} (models.json / auth.json). Configure a model in the app's Models settings, or pass --agent-dir.`);
	process.exit(2);
}

const runtime = findRuntime(home);
const ccx = findCalculix(home);
const geometry = findGeometryWorker(home);
const skillsDir = join(import.meta.dirname, "..", "skills");
const fixtures = join(home.projects, "bench", "cad");

/** A cooperative user: approves the review card, picks the recommended mesh that fits. */
function scriptedUi(log: string[]): AppUi {
	return {
		async reviewSpec(_spec, summary) {
			log.push(`review: ${summary.slice(0, 200)}`);
			return { confirmed: true };
		},
		async showView() {},
		async chooseMesh(report) {
			const pick = report.options.find((o) => o.recommended && o.available && o.fits) ?? report.options.find((o) => o.available && o.fits);
			log.push(`mesh: ${pick?.id ?? "cancelled"}`);
			return pick ? { optionId: pick.id } : { cancelled: true, feedback: "No option fits this computer." };
		},
	};
}

async function runScenario(s: Scenario) {
	const projectDir = join(home.projects, `eval-${s.id}-${Date.now()}`);
	mkdirSync(join(projectDir, "cad"), { recursive: true });
	if (s.cad?.length) {
		if (!s.cad.every((f) => existsSync(join(fixtures, f)))) execFileSync("bash", ["-c", syntheticStepCommand(geometry!.envScript, fixtures)]);
		for (const f of s.cad) cpSync(join(fixtures, f), join(projectDir, "cad", f));
	}
	const openfoam = new LocalEngine({ projectDir, runtime, geometry, localModelBytes: async () => 0 } as never);
	const engine = new Engines(projectDir, openfoam, new CalculixEngine({ projectDir, runtime: ccx, timing: () => openfoam.timing(), machine: () => openfoam.machine() }));
	const studies = new StudyRunner(engine, projectDir);
	const decisions = new DecisionLog(projectDir, "eval");
	const reports = new ReportService({ engine, runtime, projectDir, app: "ThermalSim eval", studies, decisions });
	const uiLog: string[] = [];
	const agent = await createThermalAgent({
		projectDir, agentDir, skillsDir, runtimeVersion: "v2512", engine, ui: scriptedUi(uiLog), studies, reports,
		materials: new UserLibrary(join(home.data, "materials.json")),
		workflow: { decisions, stageExtras: async () => ({}) },
		sessionManager: SessionManager.inMemory(projectDir),
	});
	if (selfTest) {
		// Pi's faux provider answers with the scenario's scripted messages, one per model call.
		const faux = fauxProvider({ provider: "eval-faux", models: [{ id: "scripted" }] });
		agent.modelRuntime.registerNativeProvider(faux.provider);
		faux.setResponses(s.script!.map((m) => (typeof m === "string" ? fauxAssistantMessage(m) : fauxAssistantMessage(fauxToolCall(m.tool, m.args as never)))));
		await agent.session.setModel(faux.getModel());
	}
	const events: ToolEvent[] = [];
	let finalText = "";
	let index = 0;
	const verbose = args.includes("--verbose");
	agent.session.subscribe((e: any) => {
		if (verbose && !String(e.type).includes("update")) console.error("event", e.type, e.toolName ?? e.message?.role ?? "", e.message?.stopReason ?? "", e.message?.errorMessage ?? "");
		if (e.type === "tool_execution_start") events.push({ index: index++, name: e.toolName, args: e.args ?? {} });
		else if (e.type === "tool_execution_end") {
			const ev = [...events].reverse().find((x) => x.name === e.toolName && x.text === undefined);
			if (ev) {
				ev.error = !!e.isError;
				ev.text = (e.result?.content ?? []).map((c: any) => c.text ?? "").join("\n").slice(0, 2000);
			}
		} else if (e.type === "message_end" && e.message?.role === "assistant") {
			const t = (e.message.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
			if (t.trim()) finalText = t;
		}
	});
	const started = Date.now();
	let problem: string | undefined;
	try {
		for (const [i, turn] of s.turns.entries()) {
			events.push({ index: index++, name: `__user_turn_${i + 1}`, args: { text: turn } });
			const left = s.budgetMinutes * 60_000 - (Date.now() - started);
			if (left <= 0) throw new Error(`over the ${s.budgetMinutes} min budget`);
			if (verbose) console.error("turn", i + 1, "model", agent.session.model?.provider, agent.session.model?.id);
			await Promise.race([agent.session.prompt(turn), new Promise((_, reject) => setTimeout(() => reject(new Error(`over the ${s.budgetMinutes} min budget`)), left))]);
			// Wait for background studies the agent started, within the budget.
			for (const st of studies.list?.() ?? []) if ((st as { state?: string }).state === "running") await studies.wait((st as { id: string }).id).catch(() => undefined);
		}
	} catch (e) {
		problem = (e as Error).message;
		await agent.session.abort().catch(() => undefined);
	}
	const transcript: Transcript = { events, finalText, draft: agent.state.draft, plan: new PlanStore(projectDir).latest() };
	await agent.dispose().catch(() => undefined);
	const g = grade(transcript, s.rubric);
	return { id: s.id, title: s.title, projectDir, minutes: Number(((Date.now() - started) / 60_000).toFixed(2)), problem, model: agent.session.model ? `${agent.session.model.provider}/${agent.session.model.id}` : undefined, grade: g, ui: uiLog, tools: events.map((e) => `${e.name}${e.error ? " (error)" : ""}`) };
}

console.log(`ThermalSim agent scenarios: ${selected.map((s) => s.id).join(", ")}\nmodel config ${agentDir}`);
const results = [];
for (const s of selected) {
	const r = await runScenario(s);
	results.push(r);
	console.log(`${gradeText(r.id, r.grade)}${r.problem ? `\n  stopped: ${r.problem}` : ""}\n  ${r.minutes} min, model ${r.model ?? "?"}; tools: ${r.tools.join(" → ")}\n`);
}
const mean = results.reduce((s, r) => s + r.grade.score, 0) / Math.max(1, results.length);
console.log(`Mean score ${(100 * mean).toFixed(0)} % over ${results.length} scenario(s).`);
mkdirSync(join(home.data, "eval"), { recursive: true });
const record = join(home.data, "eval", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(record, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
console.log(`Record: ${record}`);
// The model runtime keeps timers and sockets open; the record is written, so end here.
process.exit(selfTest && results.some((r) => r.grade.score < 1 || r.problem) ? 1 : 0);
