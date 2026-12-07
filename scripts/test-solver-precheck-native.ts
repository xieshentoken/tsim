/** Opt-in saved pin-fin acceptance. Copies first; never runs a thermal solver or edits the source. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseStrictMeshQuality, STRICT_CHECK_MESH } from "../src/engine/foam/mesh-quality.ts";
import { LauncherRuntime } from "../src/engine/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import { nativePrecheckGates } from "./lib/native-precheck-gates.ts";
import { nativePrecheckDictionaries } from "./lib/native-precheck-dictionaries.ts";

const source = realpathSync(required("THERMAL_PRECHECK_CASE"));
const root = realpathSync(mkdtempSync("/private/tmp/thermal-solver-precheck-native-"));
const evidence = join(root, "evidence");
mkdirSync(evidence);
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
function snapshot(folder: string) {
	const files: Record<string, { sha256: string; bytes: number; mode: number }> = {};
	function walk(relative = "") {
		for (const name of readdirSync(join(folder, relative)).sort()) {
			const file = join(relative, name), path = join(folder, file), stat = lstatSync(path);
			assert.ok(!stat.isSymbolicLink(), `Fixture source must not contain symbolic links: ${file}`);
			if (stat.isDirectory()) walk(file);
			else {
				assert.ok(stat.isFile(), `Unexpected file type: ${file}`);
				files[file] = { sha256: sha256(readFileSync(path)), bytes: stat.size, mode: stat.mode & 0o777 };
			}
		}
	}
	walk();
	return files;
}
function required(name: string) {
	const value = process.env[name];
	if (!value) throw new Error(`Set ${name}; the saved Case will only be read and copied.`);
	return value;
}
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const save = (name: string, value: unknown) => writeFileSync(join(evidence, name), JSON.stringify(value, null, 2));
const before = snapshot(source);
let geometryIdentity: { source: string; sha256: string; copy: string } | undefined;
save("source-before.json", { source, digest: sha256(JSON.stringify(before)), files: before });
try {
	const meta = json(join(source, ".thermal/case.json"));
	assert.match(meta.spec.title, /^(Synthetic pin-fin cold plate|61-pin liquid-domain mesh acceptance)$/);
	const solid = meta.plan.regions.find((region: {kind: string}) => region.kind === "solid").name as string;
	const regions = meta.plan.regions.map((region: {name: string}) => region.name) as string[];
	assert.equal(meta.spec.runtime.version, "v2512");

	const project = join(root, "projects/precheck-acceptance");
	const pristine = join(project, "cases/pristine");
	const cadSource = join(dirname(dirname(source)), meta.spec.geometry.file);
	const cadTarget = join(project, meta.spec.geometry.file);
	assert.ok(cadTarget.startsWith(project + "/cad/"), "Only project CAD relative paths are accepted");
	assert.ok(lstatSync(cadSource).isFile() && !lstatSync(cadSource).isSymbolicLink());
	mkdirSync(dirname(cadTarget), { recursive: true });
	cpSync(cadSource, cadTarget, { errorOnExist: true, force: false });
	geometryIdentity = { source: cadSource, sha256: sha256(readFileSync(cadSource)), copy: cadTarget };
	save("geometry-source.json", geometryIdentity);
	cpSync(source, pristine, { recursive: true, errorOnExist: true, force: false });
	assert.deepEqual(snapshot(pristine), before, "Pristine clone must initially preserve every source file");

	const home = homeLayout(join(root, "home"));
	ensureHome(home);
	const launcher = resolve(process.env.THERMAL_PRECHECK_LAUNCHER ?? join(import.meta.dirname, "../.thermal-home/runtime/OpenFOAM-v2512.app/Contents/Resources/etc/openfoam"));
	assert.ok(existsSync(launcher), "Pinned OpenCFD v2512 native launcher is required");
	const runtime = new LauncherRuntime(launcher, childEnv(home));
	// Deliberately do not dispose: the shared read-only volume may serve the user's existing app.
	const commands: { command: string; cwd: string; code: number }[] = [];
	async function native(command: string, cwd: string, name: string) {
		assert.ok(command === STRICT_CHECK_MESH || command === "decomposePar -allRegions -force -time 0", "Only mesh checks and decomposition are permitted");
		const result = await runtime.run(command, { cwd, signal: AbortSignal.timeout(120_000) });
		commands.push({ command, cwd, code: result.code });
		writeFileSync(join(evidence, name), result.output);
		assert.match(result.output, /(?:Version:\s+2512|OPENFOAM=2512)/, "Require the pinned OpenCFD runtime");
		return result;
	}

	const strictResult = await native(STRICT_CHECK_MESH, pristine, "pristine-checkMesh.log");
	const quality = parseStrictMeshQuality(strictResult, regions);
	save("pristine-strict-mesh.json", quality);
	assert.equal(quality.passed, true, quality.problems.join("\n"));
	const mesh = json(join(pristine, ".thermal/mesh.json"));
	writeFileSync(join(pristine, ".thermal/mesh.json"), JSON.stringify({ ...mesh, checkMeshPassed: true, quality }, null, 2));

	const fixtures: Record<string, string> = { pristine };
	for (const name of ["missing-temperature", "wrong-coupled-neighbour", "wrong-temperature-patch", "mpi-decomposition-mismatch"]) {
		const destination = join(root, "projects/precheck-acceptance/cases", name);
		cpSync(pristine, destination, { recursive: true, errorOnExist: true, force: false });
		fixtures[name] = destination;
	}
	// Fresh native runs discard later time directories, so corrupt only the real startup field.
	rmSync(join(fixtures["missing-temperature"], `0/${solid}/T`));
	const wrongBoundary = join(fixtures["wrong-coupled-neighbour"], `constant/${solid}/polyMesh/boundary`);
	const boundary = readFileSync(wrongBoundary, "utf8");
	const reciprocal = new RegExp(`samplePatch\\s+coolant_to_${solid};`, "g");
	assert.equal((boundary.match(reciprocal) ?? []).length, 1);
	writeFileSync(wrongBoundary, boundary.replace(reciprocal, `samplePatch     coolant_to_${solid}_typo;`));

	const wrongField = join(fixtures["wrong-temperature-patch"], `0/${solid}/T`);
	const fieldText = readFileSync(wrongField, "utf8");
	assert.ok(fieldText.includes(`${solid}_to_coolant`));
	writeFileSync(wrongField, fieldText.replace(`${solid}_to_coolant`, `${solid}_to_coolant_typo`));

	// Make genuine two-process decomposition, then request four processes without changing its files.
	const mpi = fixtures["mpi-decomposition-mismatch"];
	for (const region of ["", ...regions]) {
		writeFileSync(join(mpi, "system", region, "decomposeParDict"), `FoamFile\n{ version 2.0; format ascii; class dictionary; object decomposeParDict; }\nnumberOfSubdomains 2;\nmethod scotch;\n`);
	}
	const decomposed = await native("decomposePar -allRegions -force -time 0", mpi, "mpi-two-process-decomposePar.log");
	assert.equal(decomposed.code, 0, decomposed.output.slice(-3000));
	assert.ok(existsSync(join(mpi, `processor0/constant/${solid}/polyMesh/boundary`)));
	assert.ok(existsSync(join(mpi, "processor1/constant/coolant/polyMesh/boundary")));
	writeFileSync(join(mpi, ".thermal/case.json"), JSON.stringify({ ...meta, cores: 4 }, null, 2));

	const changes: Record<string, unknown> = {};
	const pristineFiles = snapshot(pristine);
	for (const [name, folder] of Object.entries(fixtures)) {
		const current = snapshot(folder);
		changes[name] = {
			removed: Object.keys(pristineFiles).filter(file => !current[file]),
			changed: Object.keys(current).filter(file => pristineFiles[file] && current[file].sha256 !== pristineFiles[file].sha256),
			added: Object.keys(current).filter(file => !pristineFiles[file]),
		};
	}
	const manifest = { schemaVersion: 1, source, sourceDigest: sha256(JSON.stringify(before)), root, project, solidRegion: solid, regions, evidence, fixtures, runtime: runtime.description, strictMesh: quality, commands, changes, thermalSolverStarts: 0 };
	save("fixtures.json", manifest);
	if (!process.argv.includes("--prepare-only")) {
		const { solverPrecheck } = await import("../src/engine/solver-precheck.ts");
		const reports: Record<string, unknown> = {};
		for (const [name, caseDir] of Object.entries(fixtures)) {
			const current = snapshot(caseDir);
			const report = await solverPrecheck({ caseDir });
			reports[name] = report;
			assert.deepEqual(snapshot(caseDir), current, `${name}: precheck must be read-only`);
			assert.equal(report.applicable, true, `${name}: expected supported OpenCFD CHT case`);
			assert.equal(report.passed, name === "pristine", `${name}: ${JSON.stringify(report.issues)}`);
			if (name === "missing-temperature") assert.ok(report.issues.some(issue => issue.file?.endsWith(`0/${solid}/T`) && issue.region === solid));
			if (name === "wrong-coupled-neighbour") assert.ok(report.issues.some(issue => issue.patch === `${solid}_to_coolant` && issue.region === solid));
			if (name === "wrong-temperature-patch") assert.ok(report.issues.some(issue => issue.file === `0/${solid}/T` && issue.region === solid));
			if (name === "mpi-decomposition-mismatch") assert.equal(report.effectiveCores, 4);
		}
		save("precheck-reports.json", reports);
		// Repair separate copies so the original corrupt fixtures remain available for GUI acceptance.
		const repairs: Record<string, unknown> = {};
		for (const name of Object.keys(fixtures).filter(name => name !== "pristine")) {
			const repairedDir = join(project, "cases", `repaired-${name}`);
			cpSync(fixtures[name], repairedDir, { recursive: true, errorOnExist: true, force: false });
			if (name === "missing-temperature" || name === "wrong-temperature-patch") cpSync(join(pristine, `0/${solid}/T`), join(repairedDir, `0/${solid}/T`));
			if (name === "wrong-coupled-neighbour") cpSync(join(pristine, `constant/${solid}/polyMesh/boundary`), join(repairedDir, `constant/${solid}/polyMesh/boundary`));
			if (name === "mpi-decomposition-mismatch") writeFileSync(join(repairedDir, ".thermal/case.json"), JSON.stringify({ ...meta, cores: 2 }, null, 2));
			const current = snapshot(repairedDir);
			const repaired = await solverPrecheck({ caseDir: repairedDir });
			assert.equal(repaired.passed, true, `${name}: ${JSON.stringify(repaired.issues)}`);
			assert.deepEqual(snapshot(repairedDir), current, "Recheck must preserve the manually repaired copy");
			repairs[name] = repaired;
		}
		save("repaired-prechecks.json", repairs);
		save("native-dictionary-probes.json", await nativePrecheckDictionaries({ runtime, fixtures, solid, snapshot }));
		save("native-workflow-gates.json", await nativePrecheckGates({ project, pristine, fixtures, cadSha256: sha256(readFileSync(cadSource)), snapshot }));
	}
} finally {
	const after = snapshot(source);
	assert.deepEqual(after, before, "Original saved benchmark files, permissions and hashes must be unchanged");
	if (geometryIdentity) {
		assert.equal(sha256(readFileSync(geometryIdentity.source)), geometryIdentity.sha256, "Original STEP must remain unchanged");
		assert.equal(sha256(readFileSync(geometryIdentity.copy)), geometryIdentity.sha256, "Fixture STEP must match the frozen source");
	}
	save("source-after.json", { source, digest: sha256(JSON.stringify(after)), unchanged: true, files: after });
}
console.log(`ok native strict pin-fin mesh, real MPI decomposition, source unchanged; zero thermal solver starts. Evidence: ${evidence}`);
