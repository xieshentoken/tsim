/** Native dictionary fixtures for lifecycle tests; these do not certify a physical mesh. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CaseMeta } from "../../src/engine/analysis.ts";
import { FIELD_DIMENSIONS } from "../../src/engine/acceleration/contracts.ts";
import { dictionary, foamFile } from "../../src/engine/foam/dict.ts";
import type { MeshReport } from "../../src/engine/types.ts";

export function writeSolverPrecheckFixture(caseDir: string, report?: Pick<MeshReport, "regions">): void {
	const put = (file: string, content: string) => { const path = join(caseDir, file); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
	const meta = JSON.parse(readFileSync(join(caseDir, ".thermal/case.json"), "utf8")) as CaseMeta;
	meta.plan ??= { mesher: "blockMesh", regions: [], interfaces: [], patchTypes: {}, cells: 0 };
	if (!meta.plan.regions.length && report) meta.plan.regions = report.regions.map(region => ({ ...region, material: region.name, patches: ["exterior"] }));
	const regions = report?.regions ?? meta.plan.regions.map(region => ({ name: region.name, kind: region.kind, cells: region.cells || 1 }));
	put(".thermal/case.json", JSON.stringify(meta));
	put(".thermal/mesh.json", JSON.stringify({ checkMeshPassed: true, problems: [], cells: regions.reduce((sum, row) => sum + row.cells, 0), regions }));
	put("system/controlDict", dictionary("system", "controlDict", { application: "chtMultiRegionSimpleFoam", startFrom: "startTime", startTime: 0 }));
	put("constant/regionProperties", dictionary("constant", "regionProperties", { regions: `(fluid (${regions.filter(region => region.kind === "fluid").map(region => region.name).join(" ")} ) solid (${regions.filter(region => region.kind === "solid").map(region => region.name).join(" ")} ))` }));
	const cores = meta.cores ?? 1;
	if (cores > 1) for (const region of ["", ...regions.map(row => row.name)]) put(`system/${region ? `${region}/` : ""}decomposeParDict`, dictionary("system", "decomposeParDict", { numberOfSubdomains: cores, method: "scotch" }));
	for (const region of regions) {
		const neighbours = (meta.plan.interfaces ?? []).flatMap(([a, b]) => a === region.name ? [b] : b === region.name ? [a] : []);
		const patches = [{ name: "exterior", body: "type wall; nFaces 1; startFace 0;" }, ...neighbours.map((neighbour, index) => ({ name: `${region.name}_to_${neighbour}`, body: `type mappedWall; sampleRegion ${neighbour}; samplePatch ${neighbour}_to_${region.name}; sampleMode nearestPatchFace; nFaces 1; startFace ${index + 1};` }))];
		put(`constant/${region.name}/polyMesh/boundary`, `FoamFile { version 2.0; format ascii; class polyBoundaryMesh; object boundary; }\n${patches.length}\n(\n${patches.map(patch => `${patch.name}\n{ ${patch.body} }`).join("\n")}\n)\n`);
		for (const name of region.kind === "fluid" ? ["T", "U", "p", "p_rgh", "alphat", "nut", ...(meta.turbulent ? ["k", "omega"] : [])] : ["T", "p"]) {
			const field = foamFile({ cls: `vol${name === "U" ? "Vector" : "Scalar"}Field`, location: `0/${region.name}`, object: name }, {
				dimensions: FIELD_DIMENSIONS[name as keyof typeof FIELD_DIMENSIONS], internalField: name === "U" ? "uniform (0 0 0)" : name === "T" ? "uniform 300" : "uniform 1",
				boundaryField: Object.fromEntries(patches.map(patch => [patch.name, { type: name === "T" && patch.name !== "exterior" ? "compressible::turbulentTemperatureRadCoupledMixed" : "zeroGradient", ...(name === "T" && patch.name !== "exterior" ? { Tnbr: "T", kappaMethod: region.kind === "solid" ? "solidThermo" : "fluidThermo", value: "uniform 300" } : {}) }])),
			});
			put(`0/${region.name}/${name}`, field);
			put(`0.orig/${region.name}/${name}`, field);
		}
	}
}
