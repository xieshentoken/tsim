/** Native geometry checks on an isolated CAD remesh coupon. Never runs a thermal solver. */
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homeLayout } from "../../src/platform/home.ts";
import { findRuntime } from "../../src/engine/runtime.ts";
import { parseStrictMeshQuality, STRICT_CHECK_MESH } from "../../src/engine/foam/mesh-quality.ts";
import type { CadMaterialMesh } from "../../src/engine/cad/material-mesh-acceptance.ts";

const input = process.argv[2];
if (!input) throw new Error("Pass a private directory containing mesh.msh and cad-material-mesh.json.");
const inputDirectory = resolve(input), directory = join(inputDirectory, "native-check-" + randomUUID()), root = resolve(import.meta.dirname, "../..");
const evidence = JSON.parse(await readFile(join(inputDirectory, "cad-material-mesh.json"), "utf8")) as CadMaterialMesh;
const mshHash = createHash("sha256").update(await readFile(join(inputDirectory, "mesh.msh"))).digest("hex");
if (evidence.mshSha256 !== mshHash) throw new Error("The measured original-CAD coupon mesh changed.");
await mkdir(directory);
await copyFile(join(inputDirectory, "mesh.msh"), join(directory, "mesh.msh"));
const home = homeLayout(join(directory, "private-home"));
// Keep OpenFOAM's HOME outside the source tree, whose path may contain spaces.
const runtime = findRuntime(homeLayout(process.env.THERMAL_HOME ?? join(root, ".thermal-home")));
if (!runtime) throw new Error("Native OpenFOAM is unavailable.");
const header = (cls: string, object: string) => `FoamFile {version 2.0; format ascii; class ${cls}; object ${object};}\n`;
await mkdir(join(directory, "system"), { recursive: true });
await writeFile(join(directory, "system/controlDict"), header("dictionary", "controlDict") + "application checkMesh; startFrom startTime; startTime 0; stopAt endTime; endTime 1; deltaT 1; writeControl timeStep; writeInterval 1; writeFormat ascii;\n", { flag: "wx" });
await writeFile(join(directory, "system/fvSchemes"), header("dictionary", "fvSchemes") + "ddtSchemes {default steadyState;} gradSchemes {default Gauss linear;} divSchemes {default none;} laplacianSchemes {default Gauss linear corrected;} interpolationSchemes {default linear;} snGradSchemes {default corrected;}\n");
await writeFile(join(directory, "system/fvSolution"), header("dictionary", "fvSolution") + "solvers {}\n");
await mkdir(join(directory, "constant"));
await writeFile(join(directory, "constant/regionProperties"), header("dictionary", "regionProperties") + `regions (solid (${evidence.regions.map(row => row.region).join(" ")}));\n`);
// findRuntime's child HOME normally follows THERMAL_HOME. The coupon may be
// generated on a workspace with spaces; explicitly select its private home.
const { LauncherRuntime, EnvScriptRuntime } = await import("../../src/engine/runtime.ts");
const { childEnv, ensureHome } = await import("../../src/platform/home.ts");
ensureHome(home);
const nativeHome = homeLayout(process.env.THERMAL_HOME ?? join(root, ".thermal-home"));
const native = process.env.THERMAL_OPENFOAM_ENV
	? new EnvScriptRuntime(process.env.THERMAL_OPENFOAM_ENV, childEnv(home))
	: new LauncherRuntime(join(nativeHome.runtime, "OpenFOAM-v2512.app/Contents/Resources/etc/openfoam"), childEnv(home));
for (const [command, log] of [["gmshToFoam mesh.msh", "log.gmshToFoam"], ["splitMeshRegions -cellZonesOnly -overwrite", "log.splitMeshRegions"]]) {
	const result = await native.run(command, { cwd: directory, logFile: join(directory, log) });
	if (result.code !== 0) throw new Error(`${command} failed: ${result.output.slice(-1200)}`);
}
const result = await native.run(STRICT_CHECK_MESH, { cwd: directory, logFile: join(directory, "log.checkMesh") });
const quality = parseStrictMeshQuality(result, evidence.regions.map(row => row.region));
await writeFile(join(directory, "native-strict.json"), JSON.stringify({ sourceSha256: evidence.sourceSha256, mshSha256: mshHash, scope: "Original-CAD local coupon only", quality }, null, 2) + "\n");
console.log(JSON.stringify({ caseDir: directory, sourceSha256: evidence.sourceSha256, passed: quality.passed, regions: quality.regions.map(row => ({ region: row.name, status: row.status, cells: row.cells, failedChecks: row.failedChecks, findings: row.findings })) }));
if (!quality.passed) process.exitCode = 1;
