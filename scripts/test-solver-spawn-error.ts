import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalEngine } from "../src/engine/local-engine.ts";
import type { CaseMeta } from "../src/engine/analysis.ts";
import type { RuntimeAdapter } from "../src/engine/runtime.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { writeSolverPrecheckFixture } from "./lib/solver-precheck-fixture.ts";

const repo = join(import.meta.dirname, "..");
const root = collaborationTestHome();
const projectDir = join(root, "projects", "spawn-error");
mkdirSync(projectDir, { recursive: true });
const spec = JSON.parse(readFileSync(join(repo, "tutorials/01-tim-stack/spec.json"), "utf8")) as SimulationSpec;
spec.execution = { cores: 1 };
let synchronousFailure = true;
const runtime: RuntimeAdapter = {
	description: "Unspawnable solver fixture",
	async run() { throw new Error("No runtime command may run in the launch-error test."); },
	start() {
		if (synchronousFailure) throw new Error("Fixture runtime refused launch.");
		return spawn(join(root, "missing-solver-executable"), []);
	},
};
const engine = new LocalEngine({ projectDir, runtime, calibrate: false });
const { caseDir } = await engine.generateCase(spec);
writeSolverPrecheckFixture(caseDir);
await assert.rejects(engine.startRun(caseDir), /refused launch/);
assert.equal(engine.hasActiveRuns(), false);
synchronousFailure = false;
const runId = await engine.startRun(caseDir);
const final = await engine.waitForRun(runId);
assert.equal(final.state, "failed");
assert.match(final.logTail.join("\n"), /solver process could not start:.*ENOENT/);
assert.equal(engine.hasActiveRuns(), false);
assert.equal(JSON.parse(readFileSync(join(caseDir, ".thermal", "run.json"), "utf8")).runId, runId);
console.log("ok synchronous launch rejection leaves no phantom run; spawn error saves a failed run and releases engine ownership");

async function settledMonitors(exitCode: number) {
	const runtime: RuntimeAdapter = {
		description: "Solver exit-code fixture",
		async run() { throw new Error("No external runtime command may run in this fixture."); },
		start(_command, { cwd, logFile }) {
			const { monitors } = JSON.parse(readFileSync(join(cwd, ".thermal", "case.json"), "utf8")) as CaseMeta;
			function writeMonitor(region: string, name: string, text: string) {
				const dir = join(cwd, "postProcessing", region, name, "0");
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "fixture.dat"), text);
			}
			assert.ok(monitors.residuals.length > 0 && monitors.patchAverage.some(m => m.field === "T"));
			for (const monitor of monitors.residuals) writeMonitor(monitor.region, monitor.name, "# Time\th_initial\n100\t1e-6\n200\t1e-6\n");
			for (const monitor of monitors.patchAverage) writeMonitor(monitor.region, monitor.name, "# Time\tT\n100\t313.15\n200\t313.15\n");
			writeFileSync(logFile, exitCode === 0 ? "End\n" : "Fixture: native solver was asked to exit.\n");
			return spawn(process.execPath, ["-e", `process.exit(${exitCode})`], { stdio: "ignore" });
		},
	};
	const engine = new LocalEngine({ projectDir, runtime, calibrate: false });
	const { caseDir } = await engine.generateCase(spec);
	writeSolverPrecheckFixture(caseDir);
	const runId = await engine.startRun(caseDir);
	const status = await engine.waitForRun(runId);
	assert.ok(existsSync(join(caseDir, "STOP")), "The convergence monitor requested an early stop.");
	assert.equal(status.iteration, 200);
	assert.equal(engine.hasActiveRuns(), false);
	return { status, saved: JSON.parse(readFileSync(join(caseDir, ".thermal", "run.json"), "utf8")) };
}

assert.equal((await settledMonitors(0)).status.state, "converged");
assert.equal((await settledMonitors(42)).status.state, "converged");
console.log("ok original native exit handling preserves the convergence monitor's early-stop result");
