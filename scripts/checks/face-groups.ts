/**
 * Offline checks for CAD face groups (phase 2, part 3): geometric selection, the evidence store
 * (tamper refusal), the mesher rule's tolerance, the area check that refuses moved faces, spec
 * validation and mesher choice, the tools (spec change, file guard, expectCount), and the viewer's
 * pick mapping. The bench case face-group-slope runs the worker and the solver.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { faceTools } from "../../src/agent/face-tools.ts";
import { ProjectState } from "../../src/agent/project-state.ts";
import { faceGroupRule, FaceGroupStore, meanNormal, selectFaces, type CadFace } from "../../src/engine/cad/face-groups.ts";
import { chooseMesher } from "../../src/engine/cad/plan.ts";
import { checkFaceGroupAreas } from "../../src/engine/local-engine.ts";
import type { SurfaceBundle } from "../../src/engine/surfaces.ts";
import { facePickMessage } from "../../src/app/renderer/viewer/facePicks.ts";
import { faceOfTriangle, facesSurface } from "../../src/app/renderer/viewer/geometryParts.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";
import { validateSpec } from "../../src/spec/validate.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;

/** A planar face as the worker lists it: two triangles of a rectangle. */
function face(bodyIndex: number, faceIndex: number, cadName: string, corners: number[][], normal: [number, number, number], type = "Plane"): CadFace {
	const [a, b, c, d] = corners;
	const area = Math.hypot(...cross(sub(b, a), sub(d, a)));
	const centroid = [0, 1, 2].map((k) => (a[k] + b[k] + c[k] + d[k]) / 4) as [number, number, number];
	return { bodyIndex, faceIndex, cadName, surfaceType: type, areaMm2: area, centroidMm: centroid, boundsMm: [0, 0, 0, 0, 0, 0], ...(type === "Plane" ? { normal } : {}), trianglesMm: [...a, ...b, ...c, ...a, ...c, ...d], chordMm: 0 };
}
const sub = (u: number[], v: number[]) => u.map((x, i) => x - v[i]);
const cross = (u: number[], v: number[]) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];

/** The wedge fixture's faces: bottom, x = 20 side, the slope, x = 0 side. */
const wedge = (): CadFace[] => {
	const n = Math.hypot(5, 20);
	return [
		face(0, 0, "WEDGE_CU", [[0, 0, 0], [20, 0, 0], [20, 20, 0], [0, 20, 0]], [0, 0, -1]),
		face(0, 1, "WEDGE_CU", [[20, 0, 0], [20, 20, 0], [20, 20, 5], [20, 0, 5]], [1, 0, 0]),
		face(0, 2, "WEDGE_CU", [[20, 0, 5], [20, 20, 5], [0, 20, 10], [0, 0, 10]], [5 / n, 0, 20 / n]),
		face(0, 3, "WEDGE_CU", [[0, 0, 0], [0, 20, 0], [0, 20, 10], [0, 0, 10]], [-1, 0, 0]),
		face(1, 0, "LID", [[0, 0, 30], [5, 0, 30], [5, 5, 30], [0, 5, 30]], [0, 0, 1]),
	];
};

const cadSpec = (tutorial: (n: string) => SimulationSpec, faceGroups?: unknown[]): SimulationSpec => ({
	...tutorial("01-tim-stack"),
	geometry: { kind: "cad", file: "cad/wedge-heater.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "block", cadName: "*", role: "solid", material: "copper" }], ...(faceGroups ? { faceGroups } : {}) },
	boundaries: [{ id: "heater", where: { kind: "faceGroup", id: "slope" }, condition: { kind: "heatFlux", wPerM2: 50_000 } }],
	interfaces: [],
	assumptions: [],
}) as unknown as SimulationSpec;

export function faceGroupChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("face groups: geometric selection by facing direction, body, box, type, area and picks", () => {
		const faces = wedge();
		assert.deepEqual(selectFaces(faces, { normal: [0.2425, 0, 0.9701], maxAngleDeg: 2 }).map((f) => f.faceIndex), [2]);
		assert.deepEqual(selectFaces(faces, { normal: [0, 0, 1], maxAngleDeg: 5 }).map((f) => `${f.bodyIndex}:${f.faceIndex}`), ["1:0"]); // the slope is 14° off vertical
		assert.deepEqual(selectFaces(faces, { normal: [0, 0, 1], maxAngleDeg: 15, bodies: ["WEDGE*"] }).map((f) => f.faceIndex), [2]);
		assert.deepEqual(selectFaces(faces, { withinMm: { min: [19, -1, -1], max: [21, 21, 21] } }).map((f) => f.faceIndex), [1]);
		assert.deepEqual(selectFaces(faces, { bodies: [0], largest: 1 }).map((f) => f.faceIndex), [2]);
		assert.deepEqual(selectFaces(faces, { picks: [[0, 3], [1, 0]] }).map((f) => `${f.bodyIndex}:${f.faceIndex}`), ["0:3", "1:0"]);
		assert.equal(selectFaces(faces, { surfaceType: "cylinder" }).length, 0);
		// A closed curved face faces no single direction: its triangles' normals cancel.
		const ring: number[] = [];
		for (let k = 0; k < 8; k++) {
			const [a0, a1] = [(2 * Math.PI * k) / 8, (2 * Math.PI * (k + 1)) / 8];
			const p = (a: number, z: number) => [2 * Math.cos(a), 2 * Math.sin(a), z];
			ring.push(...p(a0, 0), ...p(a1, 0), ...p(a1, 10), ...p(a0, 0), ...p(a1, 10), ...p(a0, 10));
		}
		assert.deepEqual(meanNormal({ ...faces[0], normal: undefined, surfaceType: "Cylinder", trianglesMm: ring }), [0, 0, 0]);
	});

	check("face groups: evidence written once, hash-bound; the rule's regions and tolerance; the area check refuses moved faces", () => {
		const dir = mkdtempSync(join(tmpdir(), "fg-"));
		try {
			const store = new FaceGroupStore(dir);
			const slope = wedge()[2];
			const { evidence, evidenceSha256 } = store.save({ name: "slope", by: "agent", how: "test", file: "cad/w.step", fileSha256: "a".repeat(64), faces: [slope] });
			assert.ok(Math.abs(evidence.areaMm2 - 20 * Math.hypot(20, 5)) < 1e-9);
			assert.equal(store.load(evidence.evidenceId, evidenceSha256).name, "slope");
			assert.equal(store.list().length, 1);
			const file = join(dir, ".thermal", "face-groups", `${evidence.evidenceId}.json`);
			writeFileSync(file, JSON.stringify({ ...evidence, areaMm2: 1 }) + "\n");
			assert.throws(() => store.load(evidence.evidenceId, evidenceSha256), /has changed/);
			assert.throws(() => store.save({ name: "x", by: "agent", how: "", file: "f", fileSha256: "a", faces: [] }), /at least one face/);
			assert.throws(() => store.save({ name: "x", by: "agent", how: "", file: "f", fileSha256: "a", faces: [{ ...slope, trianglesMm: [] }] }), /no display triangles/);
			assert.equal(readdirSync(join(dir, ".thermal", "face-groups")).filter((f) => f.endsWith(".tmp")).length, 0);
			const rule = faceGroupRule("heater", evidence, ["block"]);
			assert.deepEqual([rule.kind, rule.regions, rule.trianglesMm.length], ["faces", ["block"], 18]);
			assert.ok(rule.toleranceMm >= 0.01 && rule.toleranceMm < 0.1, String(rule.toleranceMm));
			const g = [{ boundary: "heater", group: "slope", evidence }];
			assert.match(checkFaceGroupAreas(g, { heater: evidence.areaMm2 })[0], /412\.31 mm² of outer surface/);
			assert.match(checkFaceGroupAreas(g, { heater: evidence.areaMm2 - 100 }, { heater: 100 })[0], /touches another part/);
			assert.throws(() => checkFaceGroupAreas(g, {}), /was not found on the model/);
			assert.throws(() => checkFaceGroupAreas(g, { heater: 0 }, { heater: evidence.areaMm2 }), /entirely against other parts/);
			assert.throws(() => checkFaceGroupAreas(g, { heater: 0.9 * evidence.areaMm2 }), /-10\.0 %/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	check("face groups: validation and mesher choice (tetrahedral; not box grid or cover plate)", () => {
		const ref = { id: "slope", evidenceId: "0".repeat(8) + "-0000-0000-0000-" + "0".repeat(12), evidenceSha256: "b".repeat(64) };
		assert.ok(validateSpec(cadSpec(tutorial)).some((i) => i.level === "error" && /Face group 'slope' is not defined/.test(i.message)));
		const ok = cadSpec(tutorial, [ref]);
		assert.deepEqual(validateSpec(ok).filter((i) => i.path.startsWith("/boundaries/0") && i.level === "error"), []);
		assert.ok(validateSpec(cadSpec(tutorial, [ref, ref])).some((i) => /defined twice/.test(i.message)));
		const grid = { ...ok, mesh: { ...ok.mesh, mesher: "rectilinear" } } as SimulationSpec;
		assert.ok(validateSpec(grid).some((i) => /box-grid mesher cannot follow picked faces/.test(i.message)));
		const box = [{ id: "block", indices: [0], role: "solid" as const, material: "copper", cad: { cadName: "W", minMm: [0, 0, 0], maxMm: [20, 20, 10], boxShaped: true } as never }];
		assert.equal(chooseMesher(ok, box), "gmsh"); // a box-shaped body would otherwise get the box grid
		assert.throws(() => chooseMesher(grid, box), /box-grid mesher cannot follow/);
	});

	check("face tools: save_face_group stores evidence and adds geometry.faceGroups; expectCount and the file guard refuse", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fgt-"));
		try {
			const state = new ProjectState(dir, "v2512");
			state.applyChanges([{ path: "/geometry", value: { kind: "cad", file: "cad/wedge-heater.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "block", cadName: "*", role: "solid", material: "copper" }] }, source: "user", rationale: "test" }]);
			const store = new FaceGroupStore(dir);
			const engine = { listFaces: async () => ({ faces: wedge(), bodies: 2, fileSha256: "c".repeat(64) }), faceGroups: () => store };
			const logged: Array<{ kind: string; by: string }> = [];
			const tools = faceTools({ engine: engine as never, state, workflow: { decisions: { note: (x: { kind: string; by: string }) => logged.push(x) } } as never });
			const find = tools.find((t) => t.name === "find_faces")!;
			const save = tools.find((t) => t.name === "save_face_group")!;
			const run = (tool: typeof find, input: object) => tool.execute("t", input as never, undefined as never, undefined as never, undefined as never);
			const found = await run(find, { facing: { x: 0, y: 0, z: 1 }, maxAngleDeg: 20, bodies: [0] });
			assert.match((found.content[0] as { text: string }).text, /0:2 WEDGE_CU Plane 412\.3 mm²/);
			await assert.rejects(run(save, { id: "slope", facing: { x: 0, y: 0, z: 1 }, maxAngleDeg: 20, expectCount: 1 }), /2 faces match .*, not 1/s);
			await assert.rejects(run(save, { id: "slope", picks: [{ bodyIndex: 0, faceIndex: 2 }], file: "cad/other.step" }), /picked on cad\/other\.step/);
			await run(save, { id: "slope", picks: [{ bodyIndex: 0, faceIndex: 2 }], file: "cad/wedge-heater.step", description: "the sloped top" });
			const groups = (state.draft.geometry as { faceGroups: Array<{ id: string; evidenceId: string; description: string }> }).faceGroups;
			assert.deepEqual(groups.map((g) => [g.id, g.description]), [["slope", "the sloped top"]]);
			assert.equal(store.load(groups[0].evidenceId).by, "user");
			assert.deepEqual(logged.map((x) => [x.kind, x.by]), [["user-confirmation", "user"]]);
			// Saving again under the same id replaces the group.
			await run(save, { id: "slope", facing: { x: 0.2425, y: 0, z: 0.9701 }, maxAngleDeg: 2 });
			const again = (state.draft.geometry as { faceGroups: Array<{ id: string; evidenceId: string }> }).faceGroups;
			assert.equal(again.length, 1);
			assert.notEqual(again[0].evidenceId, groups[0].evidenceId);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	check("viewer picking: a triangle maps to its body and face, picked faces become one highlight surface, and the chat message carries the picks", () => {
		const positionsMm = new Float32Array(3 * 8);
		const triangles = Uint32Array.from({ length: 3 * 6 }, (_, i) => i % 8);
		const bundle = {
			time: "", twoD: false, rangeC: [0, 1], preview: "geometry",
			patches: [{ region: "model", regionKind: "solid", patch: "model", role: "boundary", positionsMm, triangles, temperatureC: new Float32Array(8) }],
			geometryParts: [
				{ id: "body-0", bodyIndex: 0, name: "Block", cadName: "BLOCK", firstPoint: 0, pointCount: 4, firstTriangle: 0, triangleCount: 4, faceRanges: [[0, 0, 2], [1, 2, 2]] },
				{ id: "body-1", bodyIndex: 1, name: "Lid", cadName: "LID", firstPoint: 4, pointCount: 4, firstTriangle: 4, triangleCount: 2, faceRanges: [[0, 0, 2]] },
			],
		} as unknown as SurfaceBundle;
		const parts = bundle.geometryParts!;
		assert.deepEqual([3, 4, 5].map((t) => { const h = faceOfTriangle(parts, t)!; return `${h.part.bodyIndex}:${h.faceIndex}`; }), ["0:1", "1:0", "1:0"]);
		assert.equal(faceOfTriangle(parts, 9), undefined);
		const s = facesSurface(bundle, new Set(["0:1", "1:0"]))!;
		assert.deepEqual([...s.triangleIds!], [2, 3, 4, 5]);
		assert.deepEqual([...s.triangles], [...triangles.subarray(6, 18)]);
		assert.equal(facesSurface(bundle, new Set()), undefined);
		const msg = facePickMessage("cad/w.step", "heaterSlope", [{ bodyIndex: 0, faceIndex: 2, part: "Block" }], "the slope");
		assert.match(msg, /picked 1 face of cad\/w\.step for a face group named "heaterSlope" \(the slope\).*save_face_group using picks \{ bodyIndex: 0, faceIndex: 2 \}/);
	});
}
