/** Masked native support error, then the ordinary repairable STEP worker/parser. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseCadValidity, type CadBodyValidity } from "../src/engine/cad/cad-validity.ts";
import { ProjectGeometryDiagnostics } from "../src/engine/cad/project-diagnostics.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";

const root = resolve(import.meta.dirname, ".."), work = mkdtempSync(join(tmpdir(), "thermal-analytic-support-"));
const project = join(work, "project");
mkdirSync(project);
const envFile = join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
assert.ok(process.env.THERMAL_OCP_PYTHON_DIR);
function fixture(script: string, ...outputs: string[]) {
	execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", envFile,
		'import runpy,sys,os;sys.path[:0]=[os.environ["THERMAL_OCP_PYTHON_DIR"],sys.argv.pop(1)];runpy.run_path(sys.argv.pop(1),run_name="__main__")',
		join(root, "src/engine/cad"), join(root, "scripts/dev", script), ...outputs], { env: process.env, stdio: "pipe" });
}

// A native BREP retains both deliberately inconsistent plane trims. Ordinary
// STEP exchange can rederive them, so this algorithm regression re-reads BREP.
fixture("analytic-support-fixture.py", join(project, "native.step"), join(project, "native.json"));
const native = JSON.parse(readFileSync(join(project, "native.json"), "utf8")) as CadBodyValidity;
assert.equal(native.exact, false);
assert.equal(native.standard, false);
assert.equal(native.policy.status, "requires_reconstruction");
const issues = native.faces.flatMap(face => face.edges.filter(edge => edge.analyticSupport?.status === "exceeds_saved_tolerance"));
assert.equal(issues.length, 2);
for (const edge of issues) {
	const support = edge.analyticSupport!;
	assert.equal(support.supportKind, "Plane");
	assert.equal(support.coverage, "finite-samples-not-absence-proof");
	assert.ok(support.lowerBoundMm > edge.toleranceMm && support.numericalMarginMm > 0);
	assert.ok(Math.abs(support.parameter - .5) < 1e-8);
	assert.ok(Math.abs(support.distanceMm - 2e-7) < 1e-12);
	assert.ok(edge.deviation!.maxDeviationMm > support.distanceMm * 10);
	assert.ok(edge.deviation!.supportDistanceAtWitnessMm! < edge.toleranceMm);
	assert.notEqual(support.parameter, edge.deviation!.parameter);
}

// A zero lower bound never means the source has become valid or repaired.
fixture("pcurve-repair-fixture.py", join(project, "fixture.step"));
const sourceSha256 = createHash("sha256").update(readFileSync(join(project, "fixture.step"))).digest("hex");
const diagnostics = new ProjectGeometryDiagnostics({
	projectDir: project, workDir: join(project, ".thermal/geometry"), worker: new GeometryWorker(envFile),
});
const result = await diagnostics.diagnoseCadValidity({ file: "fixture.step", sourceSha256, bodyIndices: [0] });
assert.ok(result.bodies[0]!.standard && !result.bodies[0]!.exact);
assert.equal(result.bodies[0]!.policy.status, "pcurve_reprojection_possible");
assert.ok(result.bodies[0]!.faces.some(face => face.edges.some(edge => edge.analyticSupport?.status === "not_detected_in_samples")));
assert.equal(parseCadValidity(JSON.parse(readFileSync(join(project, result.evidenceFile), "utf8"))).bodies[0]!.policy.status, "pcurve_reprojection_possible");
const withSupport = (value: typeof result) => value.bodies[0]!.faces.flatMap(face => face.edges).find(edge => edge.analyticSupport)!;
for (const mutate of [
	(value: typeof result) => { Object.assign(withSupport(value).analyticSupport!, { distanceMm: 1, lowerBoundMm: .1, status: "exceeds_saved_tolerance" }); },
	(value: typeof result) => { withSupport(value).analyticSupport!.lowerBoundMm = NaN; },
	(value: typeof result) => { withSupport(value).analyticSupport!.toleranceMm = 1; },
]) {
	const bad = structuredClone(result);
	mutate(bad);
	assert.throws(() => parseCadValidity(bad), /Malformed/);
}
assert.equal(createHash("sha256").update(readFileSync(join(project, "fixture.step"))).digest("hex"), sourceSha256);
console.log(JSON.stringify({ passed: true, work, sourceSha256, relations: issues.length }));
