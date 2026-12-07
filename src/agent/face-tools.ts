/**
 * Face tools for STEP models. find_faces lists the model's faces that meet geometric criteria
 * (body, facing direction, position, type, area); save_face_group stores the chosen faces as
 * evidence and names them in the spec (geometry.faceGroups), so a boundary can select them with
 * { kind: 'faceGroup', id }. Faces the user picks in the viewer arrive the same way (picks).
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { criteriaText, faceLine, selectFaces, type CadFace, type FaceCriteria } from "../engine/cad/face-groups.ts";
import type { SimulationEngine } from "../engine/types.ts";
import type { ProjectState } from "./project-state.ts";
import type { TaskWorkflowLink } from "./workflow-tools.ts";

const vec = (description: string) => Type.Object({ x: Type.Number(), y: Type.Number(), z: Type.Number() }, { description });

const criteriaParams = {
	bodies: Type.Optional(Type.Array(Type.Union([Type.Integer({ minimum: 0 }), Type.String()]), { description: "CAD body indices or names from inspect_geometry ('*' wildcards)" })),
	surfaceType: Type.Optional(Type.String({ description: "Plane, Cylinder, Cone, Sphere, Torus, BSplineSurface, …" })),
	facing: Type.Optional(vec("Outward direction the faces face, e.g. {x:0,y:0,z:-1} for bottoms; a sloped face: its normal")),
	maxAngleDeg: Type.Optional(Type.Number({ minimum: 0, maximum: 90, description: "Allowed angle from 'facing', default 5°" })),
	withinMm: Type.Optional(Type.Object({ min: vec("Box corner, mm"), max: vec("Box corner, mm") }, { description: "Face centroids inside this box" })),
	minAreaMm2: Type.Optional(Type.Number({ minimum: 0 })),
	maxAreaMm2: Type.Optional(Type.Number({ minimum: 0 })),
	largest: Type.Optional(Type.Integer({ minimum: 1, description: "Keep only the n largest faces" })),
	picks: Type.Optional(Type.Array(Type.Object({ bodyIndex: Type.Integer({ minimum: 0 }), faceIndex: Type.Integer({ minimum: 0 }) }), { description: "Exact faces, e.g. those the user picked in the viewer" })),
};

type CriteriaInput = {
	bodies?: Array<number | string>;
	surfaceType?: string;
	facing?: { x: number; y: number; z: number };
	maxAngleDeg?: number;
	withinMm?: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } };
	minAreaMm2?: number;
	maxAreaMm2?: number;
	largest?: number;
	picks?: Array<{ bodyIndex: number; faceIndex: number }>;
};

const xyz = (v: { x: number; y: number; z: number }): [number, number, number] => [v.x, v.y, v.z];

export function toCriteria(i: CriteriaInput): FaceCriteria {
	return {
		...(i.bodies ? { bodies: i.bodies } : {}),
		...(i.surfaceType ? { surfaceType: i.surfaceType } : {}),
		...(i.facing ? { normal: xyz(i.facing), maxAngleDeg: i.maxAngleDeg ?? 5 } : {}),
		...(i.withinMm ? { withinMm: { min: xyz(i.withinMm.min), max: xyz(i.withinMm.max) } } : {}),
		...(i.minAreaMm2 !== undefined ? { minAreaMm2: i.minAreaMm2 } : {}),
		...(i.maxAreaMm2 !== undefined ? { maxAreaMm2: i.maxAreaMm2 } : {}),
		...(i.largest ? { largest: i.largest } : {}),
		...(i.picks?.length ? { picks: i.picks.map((p) => [p.bodyIndex, p.faceIndex] as [number, number]) } : {}),
	};
}

export function faceTools(deps: { engine: SimulationEngine; state: ProjectState; workflow?: TaskWorkflowLink }) {
	const { engine, state, workflow } = deps;
	const cadFile = () => {
		const g = state.draft.geometry as { kind?: string; file?: string } | undefined;
		if (g?.kind !== "cad" || !g.file) throw new Error("Face groups belong to a STEP model; set geometry.kind 'cad' with its file first (inspect_geometry).");
		return g.file;
	};
	const list = async (signal?: AbortSignal) => {
		if (!engine.listFaces) throw new Error("This engine cannot list CAD faces (the geometry runtime is missing).");
		return engine.listFaces(cadFile(), { signal });
	};
	const summary = (faces: CadFace[], limit = 40) => [
		...faces.slice(0, limit).map((f) => `- ${faceLine(f)}`),
		...(faces.length > limit ? [`- … ${faces.length - limit} more; narrow the criteria`] : []),
		`Total ${faces.length} face(s), ${Number(faces.reduce((s, f) => s + f.areaMm2, 0).toPrecision(5))} mm².`,
	];
	return [
		defineTool({
			name: "find_channel_ports",
			label: "Find channel ports",
			description: [
				"List the round openings of a part's internal channels (a drilled or brazed cold plate): full circles on its flat outer faces that open into a cavity, with centre, outward normal and diameter in the CAD frame.",
				"Use them as fluidDomain { kind: 'internalChannels', material, hostBody, description, ports: [{ id, centerMm, normal, diameterMm }] }; ask the user which port is the inlet and which the outlet (and whether any opening is plugged in reality, e.g. a drilling closed by a set screw). Nothing changes.",
			].join(" "),
			parameters: Type.Object({ hostBody: Type.String({ description: "The body id (geometry.bodies) of the part with the channels" }) }),
			async execute(_id, { hostBody }, signal) {
				if (!engine.channelPorts) throw new Error("This engine cannot look for channel openings.");
				const g = state.draft.geometry as { kind?: string } | undefined;
				if (g?.kind !== "cad") throw new Error("Channels belong to a STEP model; set the geometry first (inspect_geometry).");
				const ports = await engine.channelPorts(g as never, hostBody, { signal });
				const r = (x: number) => Number(x.toFixed(4));
				const text = ports.length
					? [`${ports.length} opening(s) into ${hostBody}'s channels:`, ...ports.map((p, i) => `- p${i + 1}: centre (${p.centerMm.map(r).join(", ")}) mm, normal (${p.normal.map(r).join(", ")}), Ø ${r(p.diameterMm)} mm`), "Openings that are not round, or lie on curved faces, are not listed; ask the user for those."].join("\n")
					: `No round opening into a cavity was found on ${hostBody}'s flat outer faces. Its channels may open through non-round or curved openings, or the part has none; ask the user where the coolant enters and leaves.`;
				return { content: [{ type: "text" as const, text }], details: { ports } };
			},
		}),

		defineTool({
			name: "find_faces",
			label: "Find faces",
			description: [
				"List faces of the STEP model that meet every given criterion: bodies, the direction they face (outward normal, with maxAngleDeg), a box their centroids lie in, surface type, area, or the n largest.",
				"Each line is bodyIndex:faceIndex, body, type, area, centroid and normal. Use it to find a face the user describes ('the sloped top of the heater block', 'the four mounting-hole walls') when bodyFace (a body's extreme flat side) cannot select it; then save_face_group. Nothing changes.",
			].join(" "),
			parameters: Type.Object(criteriaParams),
			async execute(_id, input, signal) {
				const all = await list(signal);
				const faces = selectFaces(all.faces, toCriteria(input as CriteriaInput));
				const text = [`Faces ${criteriaText(toCriteria(input as CriteriaInput))} (of ${all.faces.length} in the model):`, ...summary(faces)].join("\n");
				return { content: [{ type: "text" as const, text }], details: { count: faces.length, faces: faces.map(({ trianglesMm: _t, ...f }) => f) } };
			},
		}),

		defineTool({
			name: "save_face_group",
			label: "Save face group",
			description: [
				"Name a set of the STEP model's faces (the same criteria as find_faces, or picks the user made in the viewer) and add it to the spec as /geometry/faceGroups/<id>; a boundary then selects it with { kind: 'faceGroup', id }.",
				"The faces are kept by their geometry, so they survive the mesher's splitting and a repaired model where they did not change; a face that moved is refused at meshing. Check the list with the user when you chose the faces yourself. Saving again under the same id replaces the group.",
			].join(" "),
			parameters: Type.Object({
				id: Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$", description: "Name used by boundaries, e.g. heaterSlope" }),
				description: Type.Optional(Type.String({ maxLength: 400, description: "In the user's words" })),
				...criteriaParams,
				expectCount: Type.Optional(Type.Integer({ minimum: 1, description: "Refuse unless exactly this many faces match" })),
				file: Type.Optional(Type.String({ description: "The STEP file the faces were picked on (from the viewer's message); must be the setup's file" })),
			}),
			async execute(_id, input, signal) {
				const store = engine.faceGroups?.();
				if (!store) throw new Error("This engine cannot store face groups.");
				if (input.file && input.file.replace(/^\.\//, "") !== cadFile().replace(/^\.\//, "")) throw new Error(`The faces were picked on ${input.file}, but the setup uses ${cadFile()}; preview the setup's file and pick them there.`);
				const criteria = toCriteria(input as CriteriaInput);
				const all = await list(signal);
				const faces = selectFaces(all.faces, criteria);
				if (!faces.length) throw new Error(`No face matches ${criteriaText(criteria)}; use find_faces to see the candidates.`);
				if (input.expectCount !== undefined && faces.length !== input.expectCount) throw new Error(`${faces.length} faces match ${criteriaText(criteria)}, not ${input.expectCount}:\n${summary(faces).join("\n")}`);
				const picked = !!criteria.picks?.length && Object.keys(criteria).length === 1;
				const how = picked ? "picked in the viewer" : criteriaText(criteria);
				const { evidence, evidenceSha256 } = store.save({ name: input.id, by: picked ? "user" : "agent", how, file: cadFile(), fileSha256: all.fileSha256, faces });
				const existing = ((state.draft.geometry as { faceGroups?: Array<{ id: string }> }).faceGroups ?? []).filter((g) => g.id !== input.id);
				state.applyChanges([
					{
						path: "/geometry/faceGroups",
						value: [...existing, { id: input.id, evidenceId: evidence.evidenceId, evidenceSha256, ...(input.description ? { description: input.description } : {}) }],
						source: picked ? "user" : "inferred",
						rationale: `Face group '${input.id}': ${faces.length} face(s), ${Number(evidence.areaMm2.toPrecision(5))} mm², ${how}.`,
					},
				]);
				workflow?.decisions.note({ stage: "mapping", kind: picked ? "user-confirmation" : "decision", by: picked ? "user" : "agent", summary: `Face group '${input.id}': ${faces.length} face(s), ${Number(evidence.areaMm2.toPrecision(5))} mm² (${how}).`, evidence: [evidence.evidenceId] });
				const text = [`Saved face group '${input.id}' (${how}):`, ...summary(faces), `Select it in a boundary with where { kind: 'faceGroup', id: '${input.id}' }.`].join("\n");
				return { content: [{ type: "text" as const, text }], details: { id: input.id, evidenceId: evidence.evidenceId, evidenceSha256, areaMm2: evidence.areaMm2, faces: faces.length } };
			},
		}),
	];
}
