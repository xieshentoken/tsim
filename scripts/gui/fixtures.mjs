import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));

export const markdownReply = String.raw`## Thermal resistance

**Checked formatting** and *inline units*: $R_\theta = \frac{\Delta T}{Q}$; bracket notation \(k_z = 178\,\mathrm{W/(m\cdot K)}\).

$$
R_\theta = \frac{T_{\max} - T_{\mathrm{inlet}}}{Q}
$$

\[
\begin{aligned}
q &= -k\nabla T \\
\Delta T &= QR_\theta
\end{aligned}
\]

| Quantity | Formula |
| --- | --- |
| Area | $A = \pi r^2$ |

> Review verification before interpreting a computed number.

1. Check the units.
2. Read the source.

Wide formula:

$$
R_{\mathrm{total}} = \frac{L_1}{k_1 A_1} + \frac{L_2}{k_2 A_2} + \frac{L_3}{k_3 A_3} + \frac{L_4}{k_4 A_4} + \frac{L_5}{k_5 A_5} + \frac{L_6}{k_6 A_6}
$$

Invalid formula keeps its source: $\frac{1}{$.

[Reference](https://example.com/reference) and [unsafe](javascript:alert(1)).

<img src="https://example.com/tracker.png" onerror="window.markdownExecuted=true">
<script>window.markdownExecuted=true</script>

Indented code:

    literal = "\(indented code\)"
` + '\n```python\n' + String.raw`literal = "\(not math\) and $not_math$"
print(literal)` + '\n```\n';

/** Synthetic UI records only. They never invoke providers, workers or solvers. */
export function fixtures() {
	const spec = read("tutorials/03-lid-warpage/spec.json");
	const history = read("scripts/fixtures/optimize-near-miss.json");
	const study = { id: "flow-study", title: "Flow and ports for pressure drop ≤ 200 Pa", createdAt: "2026-10-31T02:00:00Z", state: "finished", variants: history.variants, goals: history.goals };
	const runs = [
		{ runId: "cold-plate@fixture", caseName: "cold-plate", title: "Synthetic pin-fin cold plate", state: "converged", iterations: 589, cells: 120096, finishedAt: "2026-10-31T02:00:00Z", setup: "Water · 0.1 L/min · 2 W/cm²", headline: [{ label: "max", value: "35.96 °C" }, { label: "Δp", value: "256.8 Pa" }] },
		{ runId: "finned-base@fixture", caseName: "finned-base", title: "Finned base plate — z effective conductivity (solid conduction only)", state: "stopped", iterations: 2001, cells: 1084074, finishedAt: "2026-10-31T01:00:00Z", setup: "Solid conduction only", headline: [] },
	];
	return {
		status: { home: fileURLToPath(root), runtime: { openfoam: "/fixture/OpenFOAM", gmsh: "/fixture/gmsh", python: "/fixture/python", calculix: "/fixture/calculix", setupCommand: "fixture only" },
			project: "default", projects: ["default", "tutorials"], model: { provider: "fixture", id: "no-provider", name: "UI fixture · no model calls", reasoning:false, supportedEfforts:["off"], effort:"off", contextWindow:128000 },
			models: [{ provider: "fixture", id: "no-provider", name: "UI fixture · no model calls", reasoning:false, supportedEfforts:["off"], effort:"off", contextWindow:128000 }], contextUsage:{tokens:32000,contextWindow:128000,percent:25}, keys: [] },
		contents: { project: "default", models: [{ path: "cad/cold-plate.step", sizeMB: 1.5, modifiedAt: "2026-10-31T00:00:00Z" }], runs, studies: [{ ...study, variants: study.variants.length }] },
		spec, study,
		tutorials: ["01-tim-stack", "02-heated-plate", "03-lid-warpage"].map((id) => ({ id, title: readFileSync(new URL("tutorials/" + id + "/guide.md", root), "utf8").split("\n")[0].replace(/^#\s+/, ""), guide: readFileSync(new URL("tutorials/" + id + "/guide.md", root), "utf8") })),
		materials: { user: [{ id:"fixture_material", names:[], material:Object.values(spec.materials).find((material) => material.kind === "solid"), provenance:{method:"Synthetic UI test entry"}, createdAt:"2026-10-31", updatedAt:"2026-10-31" }], builtin: Object.entries(spec.materials).filter(([, material]) => material.kind === "solid").map(([id, material]) => ({ id, material, note: "Synthetic UI test entry." })), file: "/fixture/materials.json" },
		mesh: { summary: "Choose a mesh before generating the simulation.", report: { notes: [], memoryBudgetGB: 20,
			machine: { cpu: "UI fixture CPU", performanceCores: 4, memoryGB: 32 }, timing: { speedup: [1, 1.8, 2.5, 3], source: "UI fixture" },
			options: [{ id: "coarse", label: "Tetrahedra · coarse", scheme: "tetrahedra", available: true, recommended: true, detail: "Synthetic test choice", cells: 120096, memoryGB: 2.4, runtimeMinutes: [4, 8], cores: 4, fits: true }] } },
	};
}

export function syntheticSurface() {
	const points = [], triangles = [], values = [];
	const box = (x, y, z, width, depth, height) => {
		const offset = points.length / 3;
		const corners = [[x,y,z],[x+width,y,z],[x+width,y+depth,z],[x,y+depth,z],[x,y,z+height],[x+width,y,z+height],[x+width,y+depth,z+height],[x,y+depth,z+height]];
		for (const point of corners) { points.push(...point); values.push(25 + point[0] / 40 * 11); }
		for (const face of [[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]]) triangles.push(offset+face[0],offset+face[1],offset+face[2],offset+face[0],offset+face[2],offset+face[3]);
	};
	box(0,0,0,40,24,2);
	for (let x=0;x<10;x++) for (let y=0;y<6;y++) box(2+x*3.7,2+y*3.7,2,1.5,1.5,5);
	return { time: "589", twoD: false, rangeC: [25,36], patches: [{ region: "plate", regionKind: "solid", patch: "exterior", role: "boundary", positionsMm: points, triangles, temperatureC: values }] };
}

/** Distinct per-body triangle ranges for named-model UI checks; never real CAD. */
export function modelPreviewSurface(count = 5) {
	const positionsMm = [], triangles = [], geometryParts = [];
	const names = ["Base plate", "针翅", "针翅", '<img src=x onerror="window.modelNameExecuted=true">', "body5"];
	for (let bodyIndex = 0; bodyIndex < count; bodyIndex++) {
		const x = (bodyIndex % 40) * 2, y = Math.floor(bodyIndex / 40) * 2;
		const firstPoint = positionsMm.length / 3, firstTriangle = triangles.length / 3;
		positionsMm.push(x,y,0,x+1.6,y,0,x,y+1.6,0);
		triangles.push(firstPoint,firstPoint+1,firstPoint+2);
		const name = names[bodyIndex] ?? `Pin ${String(bodyIndex).padStart(4,"0")}`;
		geometryParts.push({ id:`body-${bodyIndex}`,bodyIndex,name,cadName:bodyIndex===2?"针翅_2":name,firstPoint,pointCount:3,firstTriangle,triangleCount:1,boundsMm:[x,y,0,x+1.6,y+1.6,0] });
	}
	return {time:"",twoD:false,rangeC:[0,1],preview:"geometry",previewNote:`${count} bodies, ${count} surface triangles`,geometryParts,
		patches:[{region:"model",regionKind:"solid",patch:"model",role:"boundary",positionsMm,triangles,temperatureC:new Array(positionsMm.length/3).fill(0)}]};
}
