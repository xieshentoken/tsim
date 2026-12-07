import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { CaseMeta } from "../analysis.ts";
import { buildSolverExport } from "../export/solver-case.ts";
import type { ExportFile } from "../export/files.ts";
import { checkedSource, digestFiles, inside, sha, stable } from "../export/snapshot.ts";
import { solverFor } from "../solver.ts";
import type { CloudIdentity, CloudInputManifest } from "./contract.ts";
import type { MeshReport } from "../types.ts";
import { CLOUD_INPUT_MANIFEST } from "./contract.ts";
import { remoteRunner } from "./remote-runner.ts";
import { existsSync, readFileSync } from "node:fs";

interface ExportOptions {
	projectDir: string;
	caseDir: string;
	identity: CloudIdentity;
	signal?: AbortSignal;
	resident?: { source: NonNullable<CloudInputManifest["residentSource"]>; mesh: MeshReport };
}
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
function portableMetadata(value: unknown): unknown {
	if (typeof value === "string" && (/^\//.test(value) || /^[A-Za-z]:[\\/]/.test(value))) return value.split(/[\\/]/).at(-1);
	if (Array.isArray(value)) return value.map(portableMetadata);
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, portableMetadata(item)]));
	return value;
}

export function requireCloudSolveCase(meta: CaseMeta): void {
	if (meta.spec.physics.time.kind !== "steady" || solverFor(meta.spec) !== "openfoam" || (meta as CaseMeta & { coupled?: boolean }).coupled)
		throw new Error("Cloud solve supports steady OpenFOAM thermal cases only. Transient, CalculiX and coupled cases are unsupported.");
}

/** Only solver inputs are transferred. Local task receipts, geometry and account settings stay local. */
export async function buildCloudExport(options: ExportOptions) {
	const { projectDir, caseDir, identity, signal, resident } = options;
	const initialization = join(caseDir, ".thermal", "initialization.json");
	if (existsSync(initialization) && JSON.parse(readFileSync(initialization, "utf8")).applied !== "fresh")
		throw new Error("Cloud fresh export uses 0.orig. Prepare a separate fresh Case for cloud execution; local warm initial fields cannot be silently discarded.");
	for (const key of ["project", "task", "attempt", "fingerprint", "specHash", "inputsHash", "caseHash", "meshHash"] as const) {
		if (typeof identity?.[key] !== "string" || !identity[key] || identity[key].length > 512 || /[\0\r\n]/.test(identity[key])) throw new Error(`Missing or invalid cloud identity: ${key}.`);
	}
	const result = await buildSolverExport({ projectDir, caseDir, start: "fresh", signal, residentMesh: resident?.mesh });
	const errors = result.findings.filter(f => f.level === "error");
	if (errors.length) throw new Error(errors.map(f => f.message).join("\n"));
	const caseRoot = await realpath(caseDir);
	const metaPath = checkedSource(join(caseRoot, ".thermal", "case.json"), [projectDir]);
	const meshPath = !resident ? checkedSource(join(caseRoot, ".thermal", "mesh.json"), [projectDir]) : undefined;
	const meta = JSON.parse(await readFile(metaPath, "utf8")) as CaseMeta;
	requireCloudSolveCase(meta);
	if (!Number.isSafeInteger(meta.maxIterations) || meta.maxIterations < 100 || meta.maxIterations > 10_000_000) throw new Error("A bounded steady iteration limit is required.");
	if (!meta.monitors?.residuals?.length || !meta.monitors.patchAverage?.some(m => m.field === "T")) throw new Error("Cloud P0 requires native residual and temperature monitors.");
	if (sha(await readFile(metaPath)) !== identity.caseHash ||
		(meshPath ? sha(await readFile(meshPath)) !== identity.meshHash : resident?.source.receiptSha256 !== identity.meshHash))
		throw new Error("The accepted case or mesh record changed before cloud export.");
	const files: ExportFile[] = result.files.filter(f => !["Allrun", "README.md"].includes(f.path) && !/^constant\/(?:polyMesh|triSurface)\//.test(f.path) && !/^system\/(?:blockMeshDict|snappyHexMeshDict|surfaceFeatureExtractDict)$/.test(f.path)).map(f => ({ ...f, path: "case/" + f.path }));
	// The original record is bound by identity.caseHash. Only solver/analysis metadata travels;
	// local absolute source paths are unnecessary on the target and can reveal account names.
	const portable = portableMetadata({ spec: meta.spec, plan: meta.plan, monitors: meta.monitors, maxIterations: meta.maxIterations, cores: meta.cores, turbulent: meta.turbulent, quick: meta.quick });
	files.push({ path: "case/.thermal/case.json", content: json(portable) },
		resident ? { path: "case/.thermal/mesh.json", content: json(resident.mesh) } : { path: "case/.thermal/mesh.json", source: meshPath });
	const sourceIdentityPath = join(caseRoot, ".thermal", "cad-source.json");
	if (existsSync(sourceIdentityPath)) files.push({ path: "case/.thermal/cad-source.json", content: json(portableMetadata(JSON.parse(await readFile(checkedSource(sourceIdentityPath, [projectDir]), "utf8")))) });
	files.push({ path: "run-remote.py", content: remoteRunner(), executable: true }, { path: "README.md", content: `# ThermalSim accepted-mesh cloud P0\n\nTransfer this entire directory to a trusted CPU Linux target (including a temporary Google Colab runtime) with Python 3.9+ and OpenCFD OpenFOAM v2512. Source the target installation's etc/bashrc, then run:\n\n    python3 run-remote.py --cores 1\n\nParallel example: python3 run-remote.py --cores 8. The command performs an input-hash check and strict checkMesh, then solves the existing mesh. It never runs a mesher or reads STEP files. It refuses reruns in the same directory; retain a fresh input package for a separately authorized run. Memory/disk capacity is the operator's responsibility. Parallel jobs need mpirun, decomposePar and reconstructPar.\n\nFor manual upload, compress the entire exported directory, upload the archive, and extract it with its relative paths intact. Run from the extracted directory. After completion, create one downloadable archive with: tar -czf thermal-cloud-return.tar.gz return. Download it, extract it locally, and select the extracted return directory in the original task. No remote account or automatic network connection is required. Colab runtimes are temporary: download the return package before ending the runtime.\n\nThe runner requires the strict native steady convergence branch: flow residual <= 1e-3 and every monitored temperature changes by less than 1e-4 K over 100 iterations. It does not enable the optional stalled-flow or iteration-noise fallback. Reaching the iteration limit alone is unsuccessful. A failed run retains work-case/log.* and failure.json; it does not publish return/result-manifest.json.\n\nReturn validation and native physical verification still run locally. Export, return and viewing never authorize a local solver or a report. The original case is preserved. No account configuration, STEP, Gmsh input, processor results, prior runs or local runtime is transferred. Metadata retains geometry reference names but removes absolute file paths; referenced CAD files are unnecessary. Treat material and boundary-condition inputs as engineering data.\n` });
	const stopPolicy = { kind: "thermal-steady-strict-v1" as const, windowIterations: 100, temperatureChangeK: 1e-4, maxResidual: 1e-3, maxIterations: meta.maxIterations };
	if (resident) files.find(file => file.path === "README.md")!.content =
		"# ThermalSim resident mesh solver configuration\n\nUse this package through the approved job on the original runtime that retains the checked mesh. ThermalSim verifies the exact mesh receipt and files before starting the solver.\n";
	const digests = await digestFiles(files, [projectDir], signal);
	const residentSource = resident?.source;
	const manifest: CloudInputManifest = { format: "thermal-cloud-input-v1", handoffId: randomUUID(),
		inputFingerprint: sha(stable({ identity, files: digests, stopPolicy, residentSource })), identity: { ...identity }, openfoam: "OpenCFD-v2512",
		solver: "chtMultiRegionSimpleFoam", regions: meta.plan.regions.map(r => ({ name: r.name, kind: r.kind })), stopPolicy, files: digests,
		...(residentSource && { residentSource }), createdAt: new Date().toISOString() };
	return { files, manifest, findings: result.findings };
}

/** New-directory export; no shell commands, remeshing, solver or source writes. */
export async function exportCheckedMeshPackage(options: ExportOptions & { destination: string }): Promise<CloudInputManifest> {
	if (options.resident) throw new Error("Retained mesh solver inputs are only available for a managed cloud job.");
	const requested = resolve(options.destination);
	const parent = await realpath(dirname(requested));
	const destination = join(parent, basename(requested));
	if (inside(await realpath(options.projectDir), destination)) throw new Error("Choose a cloud package directory outside the project.");
	return writeCheckedMeshPackage(options, destination);
}

/** Automated transport stages a private copy under its task-owned job directory. */
export async function stageCloudJobPackage(options: ExportOptions & { destination: string }): Promise<CloudInputManifest> {
	const project = await realpath(options.projectDir);
	const destination = resolve(options.destination);
	const parts = relative(project, destination).split(sep);
	const jobPart = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
	if (parts.length !== 7 || parts[0] !== ".thermal" || parts[1] !== "simulation-workflow" || parts[2] !== options.identity.task ||
		parts[3] !== "cloud" || parts[4] !== "jobs" || !jobPart.test(parts[5]) || parts[6] !== "package.staging" ||
		await realpath(dirname(destination)) !== dirname(destination)) throw new Error("The cloud staging directory is outside this task's managed storage.");
	return writeCheckedMeshPackage(options, destination);
}

async function writeCheckedMeshPackage(options: ExportOptions, destination: string): Promise<CloudInputManifest> {
	const result = await buildCloudExport(options);
	await mkdir(destination); // exclusive ownership; never overwrite another package
	try {
		for (const file of result.files) {
			options.signal?.throwIfAborted();
			const target = join(destination, file.path);
			await mkdir(dirname(target), { recursive: true });
			if (file.source) await pipeline(createReadStream(checkedSource(file.source, [options.projectDir])), createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal: options.signal });
			else await writeFile(target, file.content!, { flag: "wx", signal: options.signal });
			await chmod(target, file.executable ? 0o755 : 0o644);
		}
		const copied = await digestFiles(result.files.map(file => ({ path: file.path, source: join(destination, file.path), executable: file.executable })), [destination], options.signal);
		if (stable(copied) !== stable(result.manifest.files)) throw new Error("Cloud inputs changed during export. Export again from the current accepted mesh.");
		await writeFile(join(destination, CLOUD_INPUT_MANIFEST), json(result.manifest), { flag: "wx" });
		return result.manifest;
	} catch (error) { await rm(destination, { recursive: true, force: true }); throw error; }
}
