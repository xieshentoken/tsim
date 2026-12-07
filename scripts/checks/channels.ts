/**
 * Offline checks for internal-channel coolant (phase 2, part 4): the port caps, the mesher job and
 * port rules, validation and mesher choice, the pipe-flow regime, the limited non-orthogonal
 * correction applied per region after checkMesh, and the port tool. The bench case channel-plate
 * extracts, meshes and solves a real one.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { faceTools } from "../../src/agent/face-tools.ts";
import { ProjectState } from "../../src/agent/project-state.ts";
import { channelCap, channelsFor, chooseMesher, tetJob, type CadBody } from "../../src/engine/cad/plan.ts";
import { limitNonOrthogonalCorrection, nonOrthogonalityByRegion } from "../../src/engine/local-engine.ts";
import { quickEstimate } from "../../src/engine/quick.ts";
import { flowRegime } from "../../src/engine/regime.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";
import { validateSpec } from "../../src/spec/validate.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;

function channelSpec(tutorial: (n: string) => SimulationSpec): SimulationSpec {
	const t = tutorial("01-tim-stack");
	return {
		...t,
		title: "channel plate",
		geometry: { kind: "cad", file: "cad/channel-plate.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "*", role: "solid", material: "copper" }] },
		fluidDomain: { kind: "internalChannels", material: "water", description: "U channel", hostBody: "plate", ports: [{ id: "in", centerMm: [0, 12, 5], normal: [-2, 0, 0], diameterMm: 6 }, { id: "out", centerMm: [0, 28, 5], normal: [-1, 0, 0], diameterMm: 6 }] },
		materials: { copper: t.materials.copper, water: { kind: "fluid", name: "Water", preset: "water" } },
		boundaries: [
			{ id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 20000 } },
			{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: 0.5 } } },
			{ id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
		],
		interfaces: [],
		mesh: { mesher: "auto", resolution: "coarse", maxCells: 1_000_000, boundaryLayers: false },
		assumptions: [],
	} as unknown as SimulationSpec;
}

const plateBody: CadBody[] = [{ id: "plate", indices: [0], role: "solid", material: "copper", cad: { cadName: "PLATE", minMm: [0, 0, 0], maxMm: [60, 40, 10], volumeMm3: 20854, thinnestMm: 10, boxShaped: false } as never }];

const CHECKMESH = `Using all regions: (water plate)
Create mesh water for time = 0
Create mesh plate for time = 0
    Mesh non-orthogonality Max: 59.2 average: 21.7
    Mesh non-orthogonality Max: 68.37784557 average: 24.4
`;

export function channelChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("channels: each port capped a quarter diameter inside its opening, 25 % wider, with a unit normal; the job and the port rule agree", () => {
		const cap = channelCap({ centerMm: [0, 12, 5], normal: [-2, 0, 0], diameterMm: 6 });
		assert.deepEqual(cap.normal, [-1, 0, 0]);
		assert.deepEqual(cap.center.map((v) => Number((v * 1000).toFixed(9))), [1.5, 12, 5]); // inside: against the outward normal
		assert.equal(cap.radius, 0.00375);
		assert.equal(cap.inset, 0.0015);
		const spec = channelSpec(tutorial);
		const c = channelsFor(spec, plateBody)!;
		assert.deepEqual([c.region, c.hostIds, c.minDiameterMm, c.job.hostIndices], ["water", ["plate"], 6, [0]]);
		const job = tetJob(spec, plateBody, undefined, "x.step", "m.msh");
		assert.equal(job.fluidRegion, "water");
		assert.deepEqual(job.channels!.ports.map((p) => p.name), ["in", "out"]);
		const rule = job.patches.find((p) => p.name === "inlet") as { kind: string; center: number[]; radius: number };
		assert.deepEqual([rule.kind, rule.radius], ["channelPort", 0.00375]);
		assert.deepEqual(rule.center, job.channels!.ports[0].center);
		assert.ok(job.sizes.water <= 0.006 / (8 * 0.5) + 1e-12 && job.sizes.plate <= 2 * job.sizes.water + 1e-12, JSON.stringify(job.sizes));
	});

	check("channels: validation (host, port conditions, mesher), tetrahedral mesher, pipe-flow regime, no hand-estimate network", () => {
		const ok = channelSpec(tutorial);
		assert.deepEqual(validateSpec(ok).filter((i) => i.level === "error"), []);
		const noHost = { ...ok, fluidDomain: { ...(ok.fluidDomain as object), hostBody: "lid" } } as SimulationSpec;
		assert.ok(validateSpec(noHost).some((i) => i.path === "/fluidDomain/hostBody"));
		const unselected = { ...ok, boundaries: ok.boundaries.filter((b) => b.id !== "outlet") } as SimulationSpec;
		assert.ok(validateSpec(unselected).some((i) => /Port 'out' has no condition/.test(i.message)));
		const grid = { ...ok, mesh: { ...ok.mesh, mesher: "rectilinear" } } as SimulationSpec;
		assert.ok(validateSpec(grid).some((i) => /meshed with tetrahedra/.test(i.message)));
		assert.equal(chooseMesher(ok, plateBody), "gmsh");
		assert.throws(() => chooseMesher(grid, plateBody), /box-grid mesher cannot fill them/);
		const regime = flowRegime(ok);
		assert.equal(regime.regime, "laminar");
		const re = regime.reynolds.find((r) => /port 'in'/.test(r.where))!.value;
		assert.ok(re > 1900 && re < 2100, String(re)); // 0.5 L/min of water at 25 °C through Ø6 mm: 4ρQ/(πDμ) ≈ 1980
		const fast = { ...ok, boundaries: ok.boundaries.map((b) => (b.id === "inlet" ? { ...b, condition: { ...b.condition, flow: { kind: "volumetric", litersPerMin: 2 } } } : b)) } as SimulationSpec;
		assert.equal(flowRegime(fast).regime, "turbulent");
		const q = quickEstimate(ok);
		assert.ok(!q.applicable && /internal channels have no network/.test(q.reason));
	});

	check("tetrahedral regions above 60° non-orthogonality get the limited correction; others keep the full one", () => {
		assert.deepEqual([...nonOrthogonalityByRegion(CHECKMESH)], [["water", 59.2], ["plate", 68.37784557]]);
		const dir = mkdtempSync(join(tmpdir(), "nonortho-"));
		try {
			const schemes = "laplacianSchemes\n{\n    default         Gauss linear corrected;\n}\nsnGradSchemes\n{\n    default         corrected;\n}\n";
			for (const r of ["water", "plate"]) {
				mkdirSync(join(dir, "system", r), { recursive: true });
				writeFileSync(join(dir, "system", r, "fvSchemes"), schemes);
			}
			const notes = limitNonOrthogonalCorrection(dir, CHECKMESH);
			assert.equal(notes.length, 1);
			assert.match(notes[0], /'plate' has faces up to 68\.4°/);
			const plate = readFileSync(join(dir, "system", "plate", "fvSchemes"), "utf8");
			assert.match(plate, /default\s+Gauss linear limited corrected 0\.5;/);
			assert.match(plate, /snGradSchemes\s*\{\s*default\s+limited corrected 0\.5;/);
			assert.equal(readFileSync(join(dir, "system", "water", "fvSchemes"), "utf8"), schemes);
			assert.deepEqual(limitNonOrthogonalCorrection(dir, "no regions here"), []);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	check("find_channel_ports: lists the openings for the setup's STEP model, or says none was found", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ports-"));
		try {
			const state = new ProjectState(dir, "v2512");
			const tools = (ports: unknown[]) => faceTools({ engine: { channelPorts: async () => ports } as never, state }).find((t) => t.name === "find_channel_ports")!;
			const run = (ports: unknown[]) => tools(ports).execute("t", { hostBody: "plate" } as never, undefined as never, undefined as never, undefined as never);
			await assert.rejects(run([]), /STEP model/);
			state.applyChanges([{ path: "/geometry", value: (channelSpec(tutorial).geometry as object), source: "user", rationale: "test" }]);
			const out = await run([{ centerMm: [0, 12.000000004, 5], normal: [-1, 0, 0], diameterMm: 6.000000001, body: "PLATE" }]);
			assert.match((out.content[0] as { text: string }).text, /p1: centre \(0, 12, 5\) mm, normal \(-1, 0, 0\), Ø 6 mm/);
			const none = await run([]);
			assert.match((none.content[0] as { text: string }).text, /No round opening/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
