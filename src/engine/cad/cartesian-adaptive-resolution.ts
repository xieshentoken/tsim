/** Verified source-plane alignment and measured worst-solid native refinement. */
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface NativeResolutionOptions {
	work: string;
	caseDir: string;
	job: string;
	spacing: number;
	maxCells: number;
	geometry: string;
	asset: (name: string) => string;
	build: (name: string, file: string) => Promise<string>;
	run: (command: string, name: string) => Promise<void>;
	python: (args: string[]) => Promise<void>;
	progress?: (text: string) => void;
}

interface AlignmentPlan {
	sourceHash: string;
	nativeCells: number;
	mapSha256: string;
	acceptedFeatures: Array<{ region: string; axis: number; planesMm: number[] }>;
	skippedFeatures: unknown[];
}

async function prepareMap(options: NativeResolutionOptions, tag: string) {
	const { work, caseDir, job, spacing, maxCells, geometry, asset, run, python } = options;
	const dir = join(work, "native-resolution", tag);
	await mkdir(dir, { recursive: true });
	const geometryFile = join(caseDir, "native-unaligned-centres.bin");
	const mapFile = join(caseDir, "native-axis-map.txt");
	await run(geometry + " -output native-unaligned-centres.bin", "resolution-centres-" + tag);
	const planFile = join(dir, "alignment.json");
	await python([asset("cartesian_native_features.py"), "alignment", "--job", job, "--geometry", geometryFile,
		"--spacing-mm", String(spacing), "--output", planFile, "--map-file", mapFile]);
	const plan: AlignmentPlan = JSON.parse(await readFile(planFile, "utf8"));
	if (!Number.isSafeInteger(plan.nativeCells) || plan.nativeCells < 1 || plan.nativeCells > maxCells)
		throw new Error("The native resolution stage exceeds the selected cell budget.");
	return { dir, geometryFile, mapFile, planFile, plan };
}

async function applyMap(options: NativeResolutionOptions, current: Awaited<ReturnType<typeof prepareMap>>, tag: string) {
	const { caseDir, spacing, build, run, progress } = options;
	let nativeAlignment: Record<string, unknown> = { status: "not-needed" };
	if (current.plan.acceptedFeatures.length) {
		progress?.(`Aligning ${current.plan.acceptedFeatures.length} source planar feature(s) in the native grid…`);
		const align = await build("cartesianAxisAlignment", "cartesian_axis_alignment.cpp");
		await run(align + " -map native-axis-map.txt -max-axis-shift-mm " + spacing / 2, "align-source-planes-" + tag);
		nativeAlignment = JSON.parse(await readFile(join(caseDir, "candidate-axis-alignment.json"), "utf8"));
		const bytes = await readFile(current.mapFile);
		if (createHash("sha256").update(bytes).digest("hex") !== current.plan.mapSha256 ||
			createHash("sha1").update(bytes).digest("hex") !== nativeAlignment.mapSha1 || nativeAlignment.enclosureBoundsPreserved !== true)
			throw new Error("The native source-plane operation does not match its verified map.");
	}
	return { sourceHash: current.plan.sourceHash, nativeCells: current.plan.nativeCells,
		sourcePlanarFeatures: current.plan.acceptedFeatures, skippedPlanarFeatures: current.plan.skippedFeatures, nativeAlignment };
}

export async function alignAdaptiveSourceFeatures(options: NativeResolutionOptions) {
	return applyMap(options, await prepareMap(options, "initial"), "initial");
}

export async function refineMeasuredWorstRegion(options: NativeResolutionOptions, measuredLabels: string, unalignedPoints: string) {
	const { work, caseDir, job, spacing, maxCells, asset, build, run, python, progress } = options;
	const folder = join(work, "native-resolution");
	const localFile = join(folder, "local-refinement-plan.json");
	await python([asset("cartesian_native_features.py"), "local-plan", "--job", job,
		"--geometry", join(caseDir, "native-centres.bin"), "--volumes", join(caseDir, "native-volumes.bin"),
		"--cad-labels", measuredLabels, "--assignment", join(caseDir, "native-region-assignment.json"),
		"--spacing-mm", String(spacing), "--output", localFile]);
	const local: { sourceHash: string; selectedRegion: string | null; targetWidthMm: number; selectionErrorThreshold: number } = JSON.parse(await readFile(localFile, "utf8"));
	const rounds: Array<{ requestedCells: number; balancedCells: number; nativeCellsBefore: number; nativeCellsAfter: number }> = [];
	if (!local.selectedRegion) return { refined: false as const, localRefinement: { ...local, rounds } };
	progress?.(`Refining source bounds around ${local.selectedRegion} to ${local.targetWidthMm} mm…`);
	// Preserve the measured CAD-labelled parent. The new private native grid
	// starts from the same topology before source-plane and cap point moves.
	const parent = join(work, "geometry-parent-case");
	await rename(caseDir, parent);
	await mkdir(caseDir);
	for (const dir of ["system", "constant"])
		await cp(join(parent, dir), join(caseDir, dir), { recursive: true, mode: constants.COPYFILE_FICLONE });
	await copyFile(unalignedPoints, join(caseDir, "constant/polyMesh/points"));
	await writeFile(join(caseDir, "constant/polyMesh/cellZones"), "FoamFile {version 2.0; format ascii; class regIOobject; object cellZones;}\n0\n(\n)\n");
	const balance = await build("cartesianBalanceRefinement", "cartesian_balance_refinement.cpp");
	let current = await prepareMap(options, "local-0");
	let complete = false;
	for (let step = 0; step <= 6; step++) {
		await python([asset("cartesian_native_features.py"), "select-local", "--job", job, "--case", caseDir,
			"--geometry", current.geometryFile, "--alignment-plan", current.planFile, "--local-plan", localFile]);
		const selection = JSON.parse(await readFile(join(caseDir, "native-local-selection.json"), "utf8"));
		await copyFile(join(caseDir, "native-local-selection.json"), join(current.dir, "selection.json"));
		if (selection.requestedCells === 0) { complete = true; break; }
		if (step === 6) break;
		await run(balance + " -set cadLocalRequested -output-set cadLocalBalanced -max-cells " + maxCells, "balance-local-" + step);
		const bounded = JSON.parse(await readFile(join(caseDir, "native-balanced-refinement.json"), "utf8"));
		await copyFile(join(caseDir, "native-balanced-refinement.json"), join(current.dir, "balance.json"));
		await run("refineHexMesh cadLocalBalanced -minSet -overwrite", "refine-local-" + step);
		const log = await readFile(join(work, "refine-local-" + step + ".log"), "utf8");
		const measured = /Refined from (\d+) to (\d+) cells\./.exec(log);
		if (!measured || Number(measured[1]) !== bounded.nativeCellsBefore || Number(measured[2]) !== bounded.expectedNativeCellsAfter || Number(measured[2]) > maxCells)
			throw new Error("Actual native local refinement disagrees with its bounded 2:1 preview.");
		rounds.push({ requestedCells: selection.requestedCells, balancedCells: bounded.balancedRefinementCells,
			nativeCellsBefore: Number(measured[1]), nativeCellsAfter: Number(measured[2]) });
		current = await prepareMap(options, "local-" + (step + 1));
	}
	if (!complete) throw new Error("The local source-box width target was not reached within six bounded refinement passes.");
	await copyFile(join(caseDir, "constant/polyMesh/points"), join(work, "points-before-final-source-plane-alignment"));
	return { refined: true as const, finalAlignment: await applyMap(options, current, "local-final"),
		localRefinement: { ...local, rounds, completedTarget: true,
			selectionScope: "measured original-CAD labels and actual native SI volumes", geometryAccepted: false } };
}
