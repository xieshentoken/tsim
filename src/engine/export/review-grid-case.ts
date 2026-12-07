/** Frozen review-grid → independent computational validation Case. Never formal adoption. */
import { constants } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SimulationSpec } from "../../spec/schema.ts";
import { validateSpec } from "../../spec/validate.ts";
import type { Home } from "../../platform/home.ts";
import { inspectedSource } from "../cad/inspection-cache.ts";
import { candidateFileInventoryMatches, candidateMeshSnapshot } from "../foam/candidate-mesh-identity.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import type { StrictMeshQuality } from "../foam/mesh-quality.ts";
import { resolveFaceContacts } from "../foam/face-contact.ts";
import { buildCase } from "../templates/case.ts";
import { flowRegime } from "../regime.ts";
import { digestFiles, sha, stable } from "./snapshot.ts";
import { reviewGridPlan, type ReviewGridRegion } from "./review-grid-plan.ts";

export const REVIEW_GRID_APPLICATION = "reviewGridChtMultiRegionSimpleFoam" as const;
const runtimeAssets = ["build-component-cht.py", "componentPressure.H"] as const;
const nativeFiles = ["points", "faces", "owner", "neighbour", "boundary"] as const;
const hashPattern = /^[a-f0-9]{64}$/;

export interface ReviewGridCaseSource {
	caseDir: string;
	meshSha256: string;
	sourceSha256: string;
	settingsSha256: string;
	strictReceiptFile: string;
	regions: string[];
	cells: number;
}
export interface ReviewGridCaseOptions {
	home: Home;
	projectDir: string;
	source: ReviewGridCaseSource;
	/** Complete confirmed thermal settings; never the geometry-preview placeholder spec. */
	spec: SimulationSpec;
	outputParent: string;
	/** Explicit numerical experiment: missing solid-pair laws mean ideal contact on mesh topology. */
	interfaceModel: "declared-or-zero-resistance-validation";
	runtimeAssetDir?: string;
	signal?: AbortSignal;
	onProgress?(text: string): void;
}
export interface ReviewGridCaseBuild {
	caseDir: string;
	sourceMeshSha256: string;
	specSha256: string;
	regions: Array<{ name: string; kind: "solid" | "fluid"; cells: number }>;
	cells: number;
	application: typeof REVIEW_GRID_APPLICATION;
	serialOnly: true;
	validationReceiptFile: string;
	inputManifestFile: string;
	inputFingerprint: string;
	/** Only these case-relative inputs belong in the validation ZIP. Excludes 0.orig and local caches/logs. */
	packageFiles: string[];
	summary: { regions: number; solids: number; fluids: number; exteriorBoundaries: number; interfacePairs: number; directedInterfaces: number; assumedIdealSolidPairs: number; totalPowerW: number };
}

async function jsonFile(path: string, limit: number, signal?: AbortSignal): Promise<any> {
	return JSON.parse((await readNativeMeshFile(path, limit, signal)).toString("utf8"));
}

export async function buildReviewGridCase(options: ReviewGridCaseOptions): Promise<ReviewGridCaseBuild> {
	const { source, signal, onProgress } = options;
	const spec = structuredClone(options.spec);
	if (options.interfaceModel !== "declared-or-zero-resistance-validation") throw new Error("Choose an explicit review-grid interface validation model.");
	const errors = validateSpec(spec).filter(issue => issue.level === "error");
	if (errors.length) throw new Error("Complete thermal settings are required: " + errors.map(issue => `${issue.path}: ${issue.message}`).join("; "));
	if (spec.geometry.kind !== "cad" || spec.geometry.format !== "step" || spec.runtime.distribution !== "esi" || spec.runtime.version !== "v2512" || spec.physics.time.kind !== "steady" || spec.mechanics) {
		throw new Error("Review-grid validation supports steady STEP thermal Cases on ESI/OpenCFD v2512, without mechanics.");
	}
	if (![source.meshSha256, source.sourceSha256, source.settingsSha256].every(value => hashPattern.test(value)) || !Number.isSafeInteger(source.cells) || source.cells < 1) throw new Error("Invalid selected native mesh identity.");
	const project = await realpath(options.projectDir);
	if (isAbsolute(spec.geometry.file)) throw new Error("The original STEP must be project-relative.");
	const step = resolve(project, spec.geometry.file);
	const sourceLocation = relative(project, step);
	if (sourceLocation === ".." || sourceLocation.startsWith(".." + sep) || isAbsolute(sourceLocation)) throw new Error("The original STEP is outside the project.");
	const inspected = await inspectedSource(step, signal);
	if (inspected.path !== step || inspected.sha256 !== source.sourceSha256) throw new Error("The selected native grid belongs to a different current STEP or a linked source.");
	const sourceDir = await realpath(source.caseDir);
	if (sourceDir !== resolve(source.caseDir)) throw new Error("The selected native Case cannot be linked.");
	onProgress?.("Verifying the selected strict receipt and every native mesh byte…");
	const receipt = await jsonFile(source.strictReceiptFile, 8 * 1024 * 1024, signal);
	const manifest = await jsonFile(join(sourceDir, "candidate-mesh.json"), 2 * 1024 * 1024, signal);
	const quality = receipt.quality as StrictMeshQuality | undefined;
	if (receipt.status !== "passed" || quality?.mode !== "strict" || quality.passed !== true || quality.exitCode !== 0 || quality.regions.length !== source.regions.length ||
		new Set(quality.regions.map(region => region.name)).size !== source.regions.length || quality.regions.some(region => region.status !== "passed" || !source.regions.includes(region.name)) ||
		receipt.caseDir !== sourceDir || receipt.meshSha256 !== source.meshSha256 || receipt.sourceSha256 !== source.sourceSha256 || receipt.settingsSha256 !== source.settingsSha256 ||
		receipt.cells !== source.cells || stable(receipt.regions) !== stable(source.regions) || manifest.sourceHash !== source.sourceSha256 || manifest.settingsSha256 !== source.settingsSha256) {
		throw new Error("The selected grid lacks a matching complete strict native receipt and generation provenance.");
	}
	const before = await candidateMeshSnapshot(sourceDir, source.regions, signal ?? new AbortController().signal);
	if (before.hash !== source.meshSha256 || !candidateFileInventoryMatches(before.files.map(row => row.file), receipt.checkedFiles)) throw new Error("Selected native bytes or strict file inventory changed.");
	const retained = new Map<string, string>(receipt.checkedFiles.map((row: { file: string; signature: string }) => [row.file, row.signature]));
	if (before.files.some(row => retained.get(row.file) !== row.signature)) throw new Error("Selected native metadata changed after strict checking; recheck and select it again.");
	if (!Array.isArray(manifest.regions) || stable(manifest.regions.map((row: ReviewGridRegion) => row.name)) !== stable(source.regions)) throw new Error("Native manifest region order differs from the strict selection.");
	const mapped = await reviewGridPlan(sourceDir, manifest.regions, quality, spec, signal);
	if (mapped.plan.cells !== source.cells || mapped.plan.cells > spec.mesh.maxCells) throw new Error("Native cells differ from the selected receipt or exceed the current cell budget.");
	const regime = flowRegime(spec);
	const built = buildCase(spec, mapped.plan, { strictMesh: true, turbulence: regime.turbulenceModel ? { inlet: regime.inlet } : undefined });
	const originalControl = built.files["system/controlDict"];
	const application = /^([ \t]*application\s+)chtMultiRegionSimpleFoam\s*;/m;
	if (!application.test(originalControl)) throw new Error("The core Case writer did not emit the expected steady CHT application.");
	built.files["system/controlDict"] = originalControl.replace(application, `$1${REVIEW_GRID_APPLICATION};`);
	const parent = await realpath(options.outputParent);
	if (parent === sourceDir || parent.startsWith(sourceDir + sep)) throw new Error("Validation output must be outside the selected native Case.");
	const runtimeRoot = resolve(options.home.runtime);
	if (parent === runtimeRoot || parent.startsWith(runtimeRoot + sep)) throw new Error("Validation output must not be written inside the installed runtime.");
	const work = await mkdtemp(join(parent, "review-grid-validation-"));
	const caseDir = join(work, "case");
	await mkdir(caseDir);
	const write = async (path: string, value: string) => {
		signal?.throwIfAborted();
		await mkdir(dirname(join(caseDir, path)), { recursive: true });
		await writeFile(join(caseDir, path), value, { flag: "wx", signal });
	};
	const packageFiles: string[] = [];
	for (const [path, value] of Object.entries(built.files)) {
		await write(path, value);
		if (!path.startsWith("0.orig/")) packageFiles.push(path);
	}
	await cp(join(caseDir, "0.orig"), join(caseDir, "0"), { recursive: true });
	packageFiles.push(...Object.keys(built.files).filter(path => path.startsWith("0.orig/")).map(path => path.replace(/^0\.orig\//, "0/")));
	for (const region of mapped.plan.regions) {
		onProgress?.(`Copying frozen native topology for ${region.name}…`);
		const folder = join(caseDir, "constant", region.name, "polyMesh");
		await mkdir(folder);
		for (const file of nativeFiles) {
			signal?.throwIfAborted();
			if (file === "boundary") await writeFile(join(folder, file), mapped.boundaryFiles.get(region.name)!, { flag: "wx", signal });
			else await copyFile(join(sourceDir, "constant", region.name, "polyMesh", file), join(folder, file), constants.COPYFILE_FICLONE);
			packageFiles.push(`constant/${region.name}/polyMesh/${file}`);
		}
	}
	const assetDir = options.runtimeAssetDir ?? join(import.meta.dirname, "review-grid-runtime");
	for (const asset of runtimeAssets) {
		const bytes = await readNativeMeshFile(join(await realpath(assetDir), asset), 2 * 1024 * 1024, signal);
		await write(`runtime/${asset}`, bytes.toString("utf8"));
		packageFiles.push(`runtime/${asset}`);
	}
	const specSha256 = sha(JSON.stringify(spec));
	const summary = { regions: mapped.plan.regions.length, solids: mapped.plan.regions.filter(region => region.kind === "solid").length,
		fluids: mapped.plan.regions.filter(region => region.kind === "fluid").length, exteriorBoundaries: mapped.exterior.length,
		interfacePairs: mapped.plan.interfaces.length, directedInterfaces: 2 * mapped.plan.interfaces.length, assumedIdealSolidPairs: mapped.assumedIdeal.length,
		totalPowerW: spec.heatSources.reduce((sum, heat) => sum + heat.powerW, 0) };
	const provenance = { schemaVersion: 1, purpose: "independent-review-grid-computational-validation", formalResultAdoption: false, contactAccepted: false, geometryAccepted: false,
		sourceSha256: source.sourceSha256, sourceMeshSha256: before.hash, meshGenerationSettingsSha256: source.settingsSha256, thermalSpecSha256: specSha256,
		strictReceiptSha256: sha(await readFile(source.strictReceiptFile)), cells: source.cells, regions: mapped.plan.regions.map(({ name, kind, cells, material }) => ({ name, kind, cells, material })),
		exteriorBoundaries: mapped.exterior, patchTypeChanges: mapped.patchTypeChanges, interfacePairs: mapped.plan.interfaces, directedInterfaceCount: 2 * mapped.plan.interfaces.length, assumedIdealSolidPairs: mapped.assumedIdeal,
		heatSources: spec.heatSources, totalPowerW: summary.totalPowerW, physics: spec.physics, regime, summary,
		nativeRegionEvidence: manifest.regions.map((region: Record<string, unknown>) => ({ name: region.name, nativeComponents: region.nativeComponents, nativeMm3: region.nativeMm3, cadMm3: region.cadMm3, relative: region.relative })),
		childCentroidOwnershipAudit: manifest.childCentroidOwnershipAudit,
		application: REVIEW_GRID_APPLICATION, serialOnly: true, fluidPressurePolicy: "independent native connected-component pressure reference and initial-mass constraint",
		limits: ["Zero-resistance solid-solid coupling follows native mesh adjacency where no law was declared. It is a computational assumption, not verified physical contact.",
			"Predicted interface heat flux belongs to that assumed mesh/model. CAD gap ownership, thermal resistance, local volume and surface fidelity remain independent limits.",
			"Native pressure components receive separate gauges and closed-component initial masses; that does not certify that the air cavities match the physical assembly.",
			"fvDOM angular resolution, iterative convergence, heat balance, grid convergence and natural-convection model adequacy still require measured validation.",
			"This package never updates a formal ThermalSim execution, solver/export acceptance, accepted mesh or production result."] };
	await write(".thermal/case.json", JSON.stringify({ spec, plan: built.plan, monitors: built.monitors, maxIterations: built.maxIterations, cores: 1, turbulent: regime.turbulenceModel, validationOnly: true }, null, 2));
	await write(".thermal/mesh.json", JSON.stringify({ cells: source.cells, regions: provenance.regions, checkMeshPassed: true, quality, problems: [], validationOnly: true }, null, 2));
	await write(".thermal/cad-source.json", JSON.stringify({ schemaVersion: 1, projectFile: spec.geometry.file, sha256: source.sourceSha256 }));
	await write(".thermal/review-grid-validation.json", JSON.stringify(provenance, null, 2));
	packageFiles.push(".thermal/case.json", ".thermal/mesh.json", ".thermal/cad-source.json", ".thermal/review-grid-validation.json");
	if (spec.interfaces.some(entry => entry.resistance.kind === "faceContactResistance")) {
		await resolveFaceContacts(caseDir, spec, mapped.plan, signal);
	}
	onProgress?.("Hashing the complete independent validation inputs…");
	const digests = await digestFiles(packageFiles.map(path => ({ path, source: join(caseDir, path) })), [caseDir], signal);
	const sourceTopology = await digestFiles(mapped.plan.regions.flatMap(region => nativeFiles.map(file => ({ path: `constant/${region.name}/polyMesh/${file}`, source: join(sourceDir, "constant", region.name, "polyMesh", file) }))), [sourceDir], signal);
	const packagedByPath = new Map(digests.map(file => [file.path, file]));
	if (sourceTopology.some(file => {
		const match = /^constant\/([^/]+)\/polyMesh\/boundary$/.exec(file.path);
		const expected = match ? Buffer.from(mapped.boundaryFiles.get(match[1])!) : undefined;
		return packagedByPath.get(file.path)?.sha256 !== (expected ? sha(expected) : file.sha256) || packagedByPath.get(file.path)?.bytes !== (expected?.length ?? file.bytes);
	})) {
		throw new Error(`Native topology copy differs from the selected grid. Discard ${caseDir}.`);
	}
	const inputFingerprint = sha(stable({ sourceMeshSha256: before.hash, specSha256, purpose: provenance.purpose, files: digests }));
	const inputManifest = { schemaVersion: 1, format: "thermal-review-grid-validation-v1", application: REVIEW_GRID_APPLICATION, serialOnly: true,
		sourceMeshSha256: before.hash, specSha256, inputFingerprint, files: digests, formalResultAdoption: false };
	await write("validation-input-manifest.json", JSON.stringify(inputManifest, null, 2));
	packageFiles.push("validation-input-manifest.json");
	const after = await candidateMeshSnapshot(sourceDir, source.regions, signal ?? new AbortController().signal);
	if (after.hash !== before.hash || (await inspectedSource(step, signal)).sha256 !== source.sourceSha256) throw new Error(`The source changed during validation export. Discard ${caseDir}.`);
	return { caseDir, sourceMeshSha256: before.hash, specSha256, regions: provenance.regions.map(({ name, kind, cells }) => ({ name, kind, cells })), cells: source.cells,
		application: REVIEW_GRID_APPLICATION, serialOnly: true, validationReceiptFile: join(caseDir, ".thermal/review-grid-validation.json"), inputManifestFile: join(caseDir, "validation-input-manifest.json"), inputFingerprint, packageFiles, summary };
}
