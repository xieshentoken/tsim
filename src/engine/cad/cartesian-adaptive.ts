/** Run the native OpenFOAM refinement tools on a private source-bound candidate. */
import { constants } from "node:fs";
import { copyFile, cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Home } from "../../platform/home.ts";
import { openfoamPathProblem } from "../../platform/home.ts";
import { findRuntime, shellQuote } from "../runtime.ts";
import { alignAdaptiveSourceFeatures, refineMeasuredWorstRegion } from "./cartesian-adaptive-resolution.ts";

interface AdaptiveOptions {
	home: Home;
	work: string;
	asset: (name: string) => string;
	spacing: number;
	maxCells: number;
	regions: string[];
	signal?: AbortSignal;
	progress?: (text: string) => void;
	python: (args: string[]) => Promise<void>;
}

export async function writeAdaptiveCandidate(options: AdaptiveOptions) {
	const { work, asset, spacing, signal, progress, python } = options;
	const native = findRuntime(options.home);
	if (!native) throw new Error("Install OpenFOAM v2512 to generate a CAD-refined Cartesian candidate.");
	const caseDir = join(work, "case"), job = join(work, "job.json");
	const problem = openfoamPathProblem(caseDir);
	if (problem) throw new Error(problem);
	const run = async (command: string, name: string, cwd = caseDir) => {
		signal?.throwIfAborted();
		const logFile = join(work, name+".log");
		const { code, output } = await native.run(command, { cwd, logFile, signal });
		signal?.throwIfAborted();
		if (code !== 0) throw new Error(`${name} exited with code ${code}. ${output.slice(-900)} See ${logFile}.`);
	};
	const build = async (name: string, file: string) => {
		const dir = join(work, "tools", name);
		await mkdir(join(dir, "Make"), { recursive: true });
		await copyFile(asset(file), join(dir, name+".C"));
		await writeFile(join(dir, "Make/files"), `${name}.C\n\nEXE = ${name}\n`);
		await writeFile(join(dir, "Make/options"), "EXE_INC = -I$(LIB_SRC)/meshTools/lnInclude -I$(LIB_SRC)/finiteVolume/lnInclude -I$(LIB_SRC)/dynamicMesh/lnInclude\nEXE_LIBS = -lmeshTools -lfiniteVolume -ldynamicMesh\n");
		await run("wmake", name+"-build", dir);
		return shellQuote(join(dir, name));
	};
	progress?.("Preparing the native OpenFOAM mesh tools…");
	const geometry = await build("cartesianNativeGeometry", "cartesian_native_geometry.cpp");
	const cap = await build("cartesianConvexTransition", "cartesian_convex_transition.cpp");
	const stage = (name: string, args: string[]) => python([asset("cartesian_native_adapter.py"), name, "--job", job, "--case", caseDir, ...args]);
	const grid = ["--source-grid", join(work, "grid.npz"), "--source-report", join(work, "grid.json")];
	progress?.("Generating the graded air enclosure…");
	await stage("base", ["--spacing-mm", String(4 * spacing)]);
	for (const level of [1, 2]) {
		progress?.(`Refining CAD material boundaries (level ${level} of 2)…`);
		await run(geometry+" -output native-centres.bin", "export-centres-"+level);
		await stage("select-refine", ["--geometry", join(caseDir,"native-centres.bin"), ...grid,
			"--target-mm", String(spacing), "--band-mm", String(spacing)]);
		const selection = JSON.parse(await readFile(join(caseDir, "native-refinement-selection.json"), "utf8"));
		if (selection.selectedCells === 0) break;
		await run("refineHexMesh cadBoundaryRefine -minSet -overwrite", "refine-"+level);
	}
	const resolutionOptions = { work, caseDir, job, spacing, maxCells: options.maxCells, geometry, asset, build, run, python, progress };
	const unalignedPoints = join(work, "points-before-source-plane-alignment");
	await copyFile(join(caseDir, "constant/polyMesh/points"), unalignedPoints);
	const initialAlignment = await alignAdaptiveSourceFeatures(resolutionOptions);
	progress?.("Checking coarse-to-fine transitions and measuring actual control volumes…");
	const rectilinearPoints = join(work, "points-before-transitions");
	await copyFile(join(caseDir, "constant/polyMesh/points"), rectilinearPoints);
	await run(cap, "convex-transitions");
	const measureAndAssign = async (suffix: string) => {
		await run(geometry+" -output native-centres.bin -volumes native-volumes.bin", "export-native-volumes"+suffix);
		const labelFile = join(work, "native-cad-labels"+suffix+".bin"), labelReport = join(work, "native-cad-labels"+suffix+".json");
		progress?.("Classifying the native cell centres against each STEP solid…");
		await python([asset("cartesian_native_occupancy.py"), "--job", job, "--geometry", join(caseDir,"native-centres.bin"), "--output", labelFile, "--report", labelReport]);
		await run(geometry+" -cell-labels "+shellQuote(labelFile)+" -material-report native-material-quality.json", "measure-region-connectivity"+suffix);
		await stage("assign-zones", ["--material-report", join(caseDir,"native-material-quality.json"), "--geometry", join(caseDir, "native-centres.bin"), "--volumes", join(caseDir, "native-volumes.bin"),
			...grid, "--cad-labels", labelFile, "--cad-report", labelReport]);
		return { labelFile, labelReport };
	};
	let measured = await measureAndAssign("");
	const local = await refineMeasuredWorstRegion(resolutionOptions, measured.labelFile, unalignedPoints);
	if (local.refined) {
		await copyFile(join(caseDir, "constant/polyMesh/points"), rectilinearPoints);
		await run(cap, "convex-local-transitions");
		measured = await measureAndAssign("-local");
	}
	const labelFile = measured.labelFile;
	const resolution = { initialAlignment, finalAlignment: local.refined ? local.finalAlignment : initialAlignment,
		localRefinement: local.localRefinement, geometryAccepted: false, physicalContactAdopted: false };
	const parentQuality = JSON.parse(await readFile(join(caseDir, "native-material-quality.json"), "utf8"));
	if (parentQuality.regions.some((r: { underdeterminedCells: number }) => r.underdeterminedCells > 0)) {
		progress?.("Refining cells with insufficient same-material neighbours…");
		const balance = await build("cartesianBalanceRefinement", "cartesian_balance_refinement.cpp");
		await run(balance + " -set cadDeterminantRefine -max-cells " + options.maxCells, "balance-material-refinement");
		// Native refinement needs the original rectilinear points. Keep the
		// measured parent (with its CAD labels) intact for the comparison.
		const parent = join(work, "parent-case");
		await rename(caseDir, parent);
		await mkdir(caseDir);
		for (const dir of ["system", "constant"]) {
			await cp(join(parent, dir), join(caseDir, dir), { recursive: true, mode: constants.COPYFILE_FICLONE });
		}
		await copyFile(rectilinearPoints, join(caseDir, "constant/polyMesh/points"));
		await run("refineHexMesh cadBalancedRefine -minSet -overwrite", "refine-material-cells");
		await run(cap + " -use-cell-zones", "convex-material-transitions");
		await run(geometry + " -output native-centres.bin -volumes native-volumes.bin -export-zone-labels inherited-labels.bin", "measure-refined-cells");
		await run(geometry + " -cell-labels inherited-labels.bin -material-report native-material-quality.json", "measure-refined-connectivity");
		await stage("inherit-zones", [
			"--geometry", join(caseDir, "native-centres.bin"), "--volumes", join(caseDir, "native-volumes.bin"),
			"--inherited-labels", join(caseDir, "inherited-labels.bin"), "--material-report", join(caseDir, "native-material-quality.json"),
			"--parent-assignment", join(parent, "native-region-assignment.json"), "--parent-labels", labelFile,
			"--refinement-log", join(work, "refine-material-cells.log"),
		]);
		progress?.("Comparing refined material assignments with the original STEP…");
		const childLabels = join(caseDir, "child-cad-labels.bin"), childReport = join(caseDir, "child-cad-report.json");
		await python([asset("cartesian_native_occupancy.py"), "--job", job, "--geometry", join(caseDir, "native-centres.bin"), "--output", childLabels, "--report", childReport]);
		await python([asset("cartesian_child_ownership.py"), "--case", caseDir, "--cad-report", childReport, "--cad-labels", childLabels]);
	}
	progress?.("Separating native material regions and matching their interface faces…");
	await run("splitMeshRegions -cellZonesOnly -overwrite", "split-regions");
	for (const region of options.regions) {
		await run("mergeOrSplitBaffles -region "+shellQuote(region)+" -split -overwrite", "repair-shared-vertices-"+region);
	}
	await stage("finalize", []);
	for (const filename of ["native-region-assignment.json", "candidate-mesh.json"]) {
		const path = join(caseDir, filename);
		const result = JSON.parse(await readFile(path, "utf8"));
		result.nativeResolution = resolution;
		await writeFile(path, JSON.stringify(result, null, 2));
	}
}
