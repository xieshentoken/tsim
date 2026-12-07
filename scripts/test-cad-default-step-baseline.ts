import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync,
	readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseCadValidity, validateCadValidityJob, type CadValidityResult } from "../src/engine/cad/cad-validity.ts";
import { ProjectGeometryDiagnostics } from "../src/engine/cad/project-diagnostics.ts";
import { GeometryWorker, GeometryWorkerError } from "../src/engine/cad/worker.ts";
import { runGeometryWorker } from "../src/engine/cad/worker-process.ts";

const [proofFile, realSource, realIndex, expectedRealSha] = process.argv.slice(2);
const app = resolve(import.meta.dirname, "..");
const gmshEnv = process.env.THERMAL_GMSH_ENV;
assert.ok(gmshEnv && process.env.THERMAL_OCP_PYTHON_DIR);
const root = mkdtempSync(join(tmpdir(), "cad-default-step-test-"));
const work = join(root, "checks");
const cadWorker = join(app, "src/engine/cad/worker.py");
const worker = new GeometryWorker(gmshEnv, { script: cadWorker });
const diagnostics = new ProjectGeometryDiagnostics({ projectDir: root, workDir: work, worker });
const sha = async (file: string) => {
	const digest = createHash("sha256");
	for await (const chunk of createReadStream(file)) digest.update(chunk);
	return digest.digest("hex");
};

function assertTemporaryFilesGone(at: string) {
	for (const folder of readdirSync(at).filter(name => name.startsWith("diagnoseCadValidity-"))) {
		const saved = join(at, folder, "diagnoseCadValidity.job.json");
		const directory = JSON.parse(readFileSync(saved, "utf8")).comparisonDirectory;
		if (directory) assert.equal(existsSync(directory), false, "The private comparison directory must be removed.");
	}
}

try {
	const source = join(root, "fixture.step");
	execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", gmshEnv,
		'import os,runpy,sys; sys.path.extend([os.environ["THERMAL_OCP_PYTHON_DIR"], sys.argv.pop(1)]); runpy.run_path(sys.argv.pop(1),run_name="__main__")',
		join(app, "src/engine/cad"), join(app, "scripts/dev/reconstruction-step-fixture.py"), source],
		{ stdio: "pipe" });
	const probe = await diagnostics.probe({ file: "fixture.step" });
	const defective = probe.bodies.find(row => row.cadName === "Off-support edge")?.index;
	const healthy = probe.bodies.find(row => row.cadName === "Protected polymer")?.index;
	assert.ok(defective !== undefined && healthy !== undefined);
	const sourceSha256 = await sha(source);
	const request = { file: "fixture.step", bodyIndices: [defective, healthy], sourceSha256 };
	const prior = await diagnostics.diagnoseCadValidity(request);
	assert.equal(prior.defaultStepComparison, undefined);
	assert.throws(() => validateCadValidityJob({ ...request, compareDefaultStep: "true" } as unknown as typeof request));
	const measured = await diagnostics.diagnoseCadValidity({ ...request, compareDefaultStep: true });
	const compared = measured.defaultStepComparison;
	assert.ok(compared);
	assert.deepEqual(measured.bodies, prior.bodies, "The optional comparison must preserve the original native evidence.");
	assert.equal(compared.bodies[0]?.status, "compared");
	assert.equal(compared.bodies[1]?.status, "compared");
	const [knownBefore, good] = compared.bodies;
	assert.ok(knownBefore?.status === "compared" && good?.status === "compared");
	assert.equal(knownBefore.original.exact, false, "Source failure predates its independent no-edit round trip.");
	assert.ok(knownBefore.worstOriginalEdges.length > 0);
	assert.equal(good.original.exact, true);
	assert.equal(good.readback.exact, true);
	assert.notEqual(knownBefore.stepSha256, sourceSha256, "The standalone donor has its own physical byte identity.");
	assert.ok(!knownBefore.worstReadbackEdges.some(row => "sourceEdgeIndex" in row),
		"Receiver-local numbering must never be represented as proven source correspondence.");
	const altered = structuredClone(measured);
	altered.defaultStepComparison!.bodies[0]!.original.exact = true;
	assert.throws(() => parseCadValidity(altered));
	const mislabeled = structuredClone(measured);
	const bad = mislabeled.defaultStepComparison!.bodies[0]!;
	assert.ok(bad.status === "compared");
	const unrelated = { readbackFaceIndex: 1, readbackEdgeIndex: 1, sourceEdgeIndex: 1,
		pointMm: [0, 0, 0] as [number, number, number], maxDeviationMm: 0, toleranceMm: 0, parameter: 0 };
	bad.worstReadbackEdges = [unrelated];
	assert.throws(() => parseCadValidity(mislabeled));

	const impossible = parseCadValidity(await runGeometryWorker<CadValidityResult>({
		envScript: gmshEnv, script: cadWorker, env: process.env, command: "diagnoseCadValidity",
		job: { ...request, file: source, compareDefaultStep: true }, workDir: work,
		phase: "checking an unavailable comparison directory", budget: 30_000, options: {},
	}));
	assert.deepEqual(impossible.bodies, prior.bodies);
	assert.ok(impossible.defaultStepComparison?.bodies.every(row => row.status === "not-verified" &&
		row.reason.includes("private temporary STEP")));
	assertTemporaryFilesGone(work);

	const controller = new AbortController();
	await assert.rejects(diagnostics.diagnoseCadValidity({ ...request, compareDefaultStep: true }, {
		signal: controller.signal,
		onProgress: event => { if (event.phase === "cad-validity-default-step-write") controller.abort(); },
	}), error => error instanceof GeometryWorkerError && error.code === "aborted");
	assertTemporaryFilesGone(work);
	assert.equal(await sha(source), sourceSha256);

	let real;
	if (realSource) {
		assert.ok(expectedRealSha && realIndex !== undefined);
		const file = join(root, "real.step");
		copyFileSync(realSource, file, constants.COPYFILE_FICLONE);
		assert.equal(await sha(file), expectedRealSha);
		const bodyIndex = Number(realIndex);
		assert.ok(Number.isSafeInteger(bodyIndex) && bodyIndex >= 0);
		const phases: string[] = [];
		real = await diagnostics.diagnoseCadValidity({ file: "real.step", bodyIndices: [bodyIndex],
			sourceSha256: expectedRealSha, compareDefaultStep: true }, {
			timeoutMs: 600_000, onProgress: event => phases.push(event.phase),
		});
		assert.equal(real.defaultStepComparison?.bodies[0]?.status, "compared",
			JSON.stringify(real.defaultStepComparison?.bodies[0]));
		assert.ok(phases.includes("cad-validity-default-step-readback"));
		assertTemporaryFilesGone(work);
		assert.equal(await sha(file), expectedRealSha);
		assert.equal(await sha(realSource), expectedRealSha);
	}
	const stepFiles = readdirSync(root, { recursive: true }).map(String).filter(path => /\.step$/i.test(path));
	assert.deepEqual(stepFiles.sort(), (real ? ["fixture.step", "real.step"] : ["fixture.step"]).sort());
	if (proofFile) writeFileSync(proofFile, JSON.stringify({
		synthetic: compared, unavailable: impossible.defaultStepComparison, cancellationClean: true,
		...(real && { real: { source: real.source, bodies: real.bodies.map(body => ({
			bodyIndex: body.bodyIndex, instancePath: body.instancePath, name: body.name,
		})), defaultStepComparison: real.defaultStepComparison } }),
	}, null, 2) + "\n", { flag: "wx" });
	console.log("PASS optional default STEP comparison preserves native evidence, bounds receiver numbering, and releases its temporary data.");
	if (real) console.log(`PASS real frozen assembly body ${realIndex} compared through the isolated project diagnostics entry.`);
} finally {
	rmSync(root, { recursive: true, force: true });
}
