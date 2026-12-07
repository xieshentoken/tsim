/** Repeatable release gates. Native tests are opt-in and never silently skipped. */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homeLayout, resolveHomeRoot, ensureHome, childEnv, openfoamPathProblem } from "../src/platform/home.ts";
import { appNumericEnvironment } from "../src/engine/topology/runtime.ts";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";
import { findRuntime } from "../src/engine/runtime.ts";

const root = resolve(import.meta.dirname, ".."), home = homeLayout(resolveHomeRoot({ repoRoot: root }));
ensureHome(home);
const native = process.argv.includes("--native");
const output = resolve(process.env.THERMAL_QA_OUTPUT ?? join(root, ".thermal", "qa", `${native ? "native" : "regression"}-${Date.now()}`));
mkdirSync(output, { recursive: true });
const env = appCadEnvironment(home, appNumericEnvironment(home, childEnv(home)));
if (!env.THERMAL_NUMERIC_PYTHON_DIR || env.THERMAL_NUMERIC_RUNTIME_ERROR)
	throw new Error(env.THERMAL_NUMERIC_RUNTIME_ERROR ?? "Install the pinned numerical runtime first: python3 scripts/setup/numeric-runtime.py <THERMAL_HOME>. Set THERMAL_HOME to that application home.");
const ownPython = join(home.runtime, "python", "bin", "python3");
const python = process.env.THERMAL_ACCELERATION_PYTHON ?? (existsSync(ownPython) ? ownPython : "python3");
env.THERMAL_ACCELERATION_PYTHON = python;
env.OMP_NUM_THREADS = "1"; env.OPENBLAS_NUM_THREADS = "1"; env.MKL_NUM_THREADS = "1";
if (native && (!env.THERMAL_OCP_PYTHON_DIR || !env.GMSH_PYTHON_DIR || !findRuntime(home)))
	throw new Error("Native acceptance requires the installed OCP, Gmsh and OpenCFD v2512 runtimes. Source the application's gmsh-env.sh and set THERMAL_HOME / THERMAL_OPENFOAM_ENV. No native test was run.");
if (native && (!env.THERMAL_SOURCE_PROJECT || !env.THERMAL_SOURCE_CASE || openfoamPathProblem(output) || openfoamPathProblem(home.childHome)))
	throw new Error("Set THERMAL_SOURCE_PROJECT and THERMAL_SOURCE_CASE to the saved pin-fin fixture and use whitespace-free THERMAL_QA_OUTPUT and runtime HOME paths for native acceptance.");

type Test = { name: string; executable: string; args: string[]; timeoutMs?: number; environment?: NodeJS.ProcessEnv };
const node = (name: string, file: string, ...args: string[]): Test => ({ name, executable: process.execPath, args: [file, ...args] });
const py = (name: string, file: string): Test => ({ name, executable: python, args: ["-I", "-B", file] });
const tests: Test[] = native ? [
	py("topology-native-geometry", "scripts/test-topology-validation-native.py"),
	py("topology-native-pipeline", "scripts/test-topology-pipeline-native.py"),
	{ ...node("acceleration-native", "scripts/test-acceleration-native.ts", join(output, "acceleration-project")), timeoutMs: 300_000 },
	{ ...node("acceleration-native-benchmark", "scripts/test-acceleration-benchmark-native.ts", join(output, "benchmark-project")), timeoutMs: 300_000 },
	{ ...node("topology-native-timeout", "scripts/test-topology-validation-e2e-native.ts", "--solve", "--expect-timeout"), timeoutMs: 660_000,
		environment: { THERMAL_TEST_OUTPUT: join(output, "topology-cancellation"), THERMAL_VALIDATION_BUDGET_MS: "5000", THERMAL_EXISTING_TOPOLOGY_RUN: "" } },
	{ ...node("topology-native-paired", "scripts/test-topology-comparison-native.ts"), timeoutMs: 2_460_000,
		environment: { THERMAL_TEST_OUTPUT: join(output, "topology-paired"), THERMAL_VALIDATION_BUDGET_MS: "1800000", THERMAL_EXISTING_TOPOLOGY_RUN: "" } },
] : [
	node("exchange-schemas", "scripts/export-acceleration-schemas.ts", "--check"),
	node("acceleration-data", "scripts/test-acceleration-data.ts"),
	node("acceleration-identity", "scripts/test-acceleration-identity.ts"),
	node("startup-lifecycle", "scripts/test-startup-lifecycle.ts"),
	node("run-convergence", "scripts/test-run-convergence.ts"),
	node("topology-validation", "scripts/test-topology-validation.ts"),
	node("topology-conversation", "scripts/test-topology-conversation.ts"),
	node("kpi-history", "scripts/test-kpi-history.ts"),
	node("acceleration-benchmark", "scripts/test-acceleration-benchmark.ts"),
	node("mesh-return", "scripts/test-mesh-return.ts"),
	py("msh-ascii", "scripts/test-msh-ascii.py"),
	py("boundary-tet-refinement", "scripts/test-boundary-tet-refinement.py"),
	py("topology-model", "scripts/test-topology-model.py"),
	py("topology-persistence", "scripts/test-topology-persistence.py"),
	py("acceleration-models-python", "scripts/test-acceleration-models.py"),
	node("acceleration-models-worker", "scripts/test-acceleration-models.ts"),
];
const report = { schemaVersion: 1, suite: native ? "p0-p3-native" : "p0-p3-regression", startedAt: new Date().toISOString(),
	platform: process.platform, arch: process.arch, node: process.version, numericalRuntime: env.THERMAL_NUMERIC_PYTHON_DIR,
	results: [] as Array<{ name: string; command: string[]; status: "passed" | "failed"; exitCode: number | null; elapsedMs: number; log: string }> };
for (const test of tests) {
	const started = performance.now(); let log = "";
	console.log(`RUN ${test.name}`);
	const exitCode = await new Promise<number | null>(done => {
		const child = spawn(test.executable, test.args, { cwd: root, env: { ...env, ...test.environment }, stdio: ["ignore", "pipe", "pipe"], timeout: test.timeoutMs ?? 240_000 });
		child.stdout.on("data", data => { log += data.toString(); });
		child.stderr.on("data", data => { log += data.toString(); });
		child.on("error", error => { log += `\n${error.stack ?? error.message}\n`; });
		child.on("close", code => done(code));
	});
	const logFile = `${test.name}.log`;
	writeFileSync(join(output, logFile), log);
	report.results.push({ name: test.name, command: [test.executable, ...test.args], status: exitCode === 0 ? "passed" : "failed", exitCode, elapsedMs: performance.now() - started, log: logFile });
	writeFileSync(join(output, "result.json"), JSON.stringify({ ...report, finishedAt: new Date().toISOString() }, null, 2) + "\n");
	console.log(`${exitCode === 0 ? "PASS" : "FAIL"} ${test.name} (${Math.round(performance.now() - started)} ms)`);
	if (exitCode !== 0) console.error(log.slice(-7000));
}
const failed = report.results.filter(test => test.status === "failed");
console.log(`${report.results.length - failed.length}/${report.results.length} groups passed. Evidence: ${output}`);
if (native) console.log("Read each native result: a successful rejection-path test does not certify candidate performance or engineering improvement.");
process.exitCode = failed.length ? 1 : 0;
