/**
 * Model simplification tools (roadmap phase 5): defeaturing by class and size, small-body removal,
 * closing measured contact gaps, STL import with confirmed units, and adopting a candidate.
 *
 * find_* tools measure and write nothing. simplify_geometry, close_gaps and import_stl write a NEW
 * STEP under cad/simplified/ with a lineage file; the setup is not touched. Only
 * adopt_geometry_candidate changes the setup, after the user approves it in the review card.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AppUi, SimulationEngine } from "../engine/types.ts";
import { adoptionChanges, featuresText, inspectGeometryLineage, verifyCandidate, type GeometryLineage, type StlInspection } from "../engine/cad/simplify.ts";
import { validateSpec } from "../spec/validate.ts";
import type { SimulationSpec } from "../spec/schema.ts";
import type { TaskWorkflowLink } from "./workflow-tools.ts";
import type { ProjectState } from "./project-state.ts";

const text = (t: string, details?: unknown) => ({ content: [{ type: "text" as const, text: t }], details });
const g = (x: number) => Number(x.toPrecision(4));

export function stlUnitsText(r: StlInspection): string {
	const sizes = Object.entries(r.asUnits).map(([u, s]) => `as ${u}: ${s.map(g).join(" × ")} mm`);
	const surface = r.closed && r.shells === 1 ? "a closed surface, one part" : `NOT importable: ${r.openEdges} open, ${r.nonManifoldEdges} non-manifold, ${r.inconsistentEdges} inconsistently oriented edges, ${r.shells} separate surface(s)`;
	return [`${r.format} STL, ${r.triangles} triangles (${r.degenerate} degenerate dropped): ${surface}.`, `STL files store no unit. Its size would be ${sizes.join("; ")}.`, "Ask the user which unit is right (the part's real size) before import_stl."].join("\n");
}

function lineageText({ chain, interruption }: GeometryLineage): string {
	const lines = chain.map((l, i) => {
		const date = l.createdAt ? `, ${l.createdAt.slice(0, 19).replace("T", " ")}` : "";
		return `${i + 1}. ${l.output.file} ← ${l.source.file} (${l.kind}${date}, source SHA-256 ${l.source.sha256.slice(0, 12)}…): ${l.summary}`;
	});
	if (interruption) lines.push(`History ends at ${interruption.file}. ${interruption.reason}`);
	if (!lines.length) lines.push("The project has no simplification record for this model.");
	return lines.join("\n");
}

export function simplifyTools(deps: { engine: SimulationEngine; state: ProjectState; ui: AppUi; workflow?: TaskWorkflowLink }) {
	const { engine, state, ui, workflow } = deps;
	const currentFile = (file?: string) => {
		const f = file ?? (state.draft.geometry as { kind?: string; file?: string } | undefined)?.file;
		if (!f) throw new Error("Give the STEP file (project-relative), or set the setup's CAD geometry first.");
		return f;
	};
	const need = <K extends keyof SimulationEngine>(k: K) => {
		if (!engine[k]) throw new Error("Model simplification needs the geometry runtime (gmsh and OCP) in this app's runtime folder.");
	};
	const limits = Type.Object({
		holeRadiusMm: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Holes up to this radius (through or blind, with bottoms and drill tips)" })),
		filletRadiusMm: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Fillets and rounded edges up to this radius" })),
		chamferWidthMm: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Chamfers up to this width" })),
		detailSizeMm: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Small details (logos, text, small pads and pockets) within this size" })),
		bodyVolumeMm3: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Whole bodies up to this volume (labels, screws)" })),
		bodySizeMm: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Whole bodies up to this size (bounding-box diagonal)" })),
	}, { description: "Which features count as small: give the classes to look for and their size limits" });
	return [
		defineTool({
			name: "find_features",
			label: "Find small features",
			description: [
				"List the small features of a STEP model that a thermal mesh does not need: holes, fillets, chamfers, small details (logos, text, pads) and small bodies, each with an id, its body, size and position. Writes nothing.",
				"Pick limits from the physics: features much smaller than the parts' thickness or the heat path rarely matter, but a hole in the heat path, a fillet on a contact face, or a small body that carries heat (a die, a thermal pad) does. Show the list to the user and agree which to remove before simplify_geometry.",
			].join(" "),
			parameters: Type.Object({ file: Type.Optional(Type.String({ description: "Project-relative STEP; default: the setup's" })), limits }),
			async execute(_id, p, signal) {
				need("findFeatures");
				const list = await engine.findFeatures!(currentFile(p.file), p.limits, { signal });
				return text(featuresText(list).join("\n"), list);
			},
		}),
		defineTool({
			name: "simplify_geometry",
			label: "Simplify the model",
			description: [
				"Write a simplified copy of the STEP without the chosen features (ids from find_features with the SAME limits): the neighbouring faces are extended over each feature; chosen small bodies are left out. A feature that cannot be removed cleanly, or whose filling would overlap another body, stays and is reported.",
				"The result is a NEW file under cad/simplified/ with a lineage file (source hash, limits, removed features, volumes before and after). The setup does not change: adopt it with adopt_geometry_candidate, which asks the user.",
			].join(" "),
			parameters: Type.Object({ file: Type.Optional(Type.String()), limits, featureIds: Type.Array(Type.String(), { minItems: 1, maxItems: 400 }) }),
			async execute(_id, p, signal) {
				need("simplifyGeometry");
				const { candidate, lineage } = await engine.simplifyGeometry!(currentFile(p.file), p.limits, p.featureIds, { signal });
				return text(`${lineage.summary}\nCandidate: ${candidate} (lineage ${candidate}.lineage.json). Show the user what changed; adopt_geometry_candidate puts it into the setup after their approval.`, { candidate, lineage });
			},
		}),
		defineTool({
			name: "find_gaps",
			label: "Find contact gaps",
			description: "Measure thin gaps between parts that face each other with parallel flat faces (a die and its lid, a module on a cold plate): bodies, gap, overlapping area and whether another body sits in the gap. Writes nothing. A modelled clearance is often where a TIM or contact belongs; an air gap may also be real (ask).",
			parameters: Type.Object({ file: Type.Optional(Type.String()), maxGapMm: Type.Number({ exclusiveMinimum: 0, maximum: 5, description: "Largest gap to report, mm" }) }),
			async execute(_id, p, signal) {
				need("findGaps");
				const r = await engine.findGaps!(currentFile(p.file), p.maxGapMm, { signal });
				const lines = r.gaps.map((x) => `${x.id}: ${x.bodyA} / ${x.bodyB}, ${g(x.gapMm)} mm over ${g(x.areaMm2)} mm² at (${x.centerMm.map(g).join(", ")}) mm${x.blockedBy ? `, blocked by ${x.blockedBy.join(", ")}` : ""}`);
				return text(lines.length ? lines.join("\n") : `No gaps up to ${p.maxGapMm} mm between facing flat faces.`, r);
			},
		}),
		defineTool({
			name: "close_gaps",
			label: "Close contact gaps",
			description: [
				"Write a copy of the STEP with chosen gaps (ids from find_gaps with the same maxGapMm) closed: 'fill' puts a new body exactly into the gap (name it, e.g. TIM; it needs a material when adopted), 'extendA'/'extendB' grows that body across the gap so the two touch.",
				"Only gaps the user agreed to close: closing a real air gap changes the heat path. Checked: no overlaps afterwards and the bodies touch. NEW file plus lineage; adopt with adopt_geometry_candidate.",
			].join(" "),
			parameters: Type.Object({
				file: Type.Optional(Type.String()),
				maxGapMm: Type.Number({ exclusiveMinimum: 0, maximum: 5 }),
				closures: Type.Array(Type.Object({ gapId: Type.String(), mode: Type.Enum(["fill", "extendA", "extendB"]), name: Type.Optional(Type.String({ description: "fill: the new body's name" })) }), { minItems: 1, maxItems: 50 }),
			}),
			async execute(_id, p, signal) {
				need("closeGaps");
				const { candidate, lineage } = await engine.closeGaps!(currentFile(p.file), p.maxGapMm, p.closures, { signal });
				return text(`${lineage.summary}\nCandidate: ${candidate}. Adopt with adopt_geometry_candidate (give each new body's material).`, { candidate, lineage });
			},
		}),
		defineTool({
			name: "inspect_stl",
			label: "Inspect an STL",
			description: "Read an STL (mesh export or 3D scan) in the project: closed or not, triangles, and its size in each unit it could be in (STL stores no unit). Writes nothing. Ask the user for the unit from the part's real size before import_stl.",
			parameters: Type.Object({ file: Type.String({ description: "Project-relative .stl" }) }),
			async execute(_id, p, signal) {
				need("inspectStl");
				const r = await engine.inspectStl!(p.file, { signal });
				return text(stlUnitsText(r), r);
			},
		}),
		defineTool({
			name: "import_stl",
			label: "Import an STL",
			description: [
				"Turn a closed STL into a STEP solid in the unit the user confirmed. Flat regions become single faces. remeshMm remeshes a fine (scanned) surface to triangles of about that size first, which a mesher needs for scans of many tiny triangles; the largest surface deviation and the volume change are measured and recorded.",
				"NEW file under cad/simplified/ plus lineage; adopt with adopt_geometry_candidate.",
			].join(" "),
			parameters: Type.Object({
				file: Type.String(),
				units: Type.Enum(["mm", "m", "cm", "um", "in"]),
				unitsConfirmedByUser: Type.Literal(true, { description: "The user confirmed the unit (inspect_stl shows the size in each)" }),
				name: Type.String({ description: "Body name in the STEP, e.g. HOUSING" }),
				remeshMm: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Remesh to about this triangle size, mm (scans)" })),
			}),
			async execute(_id, p, signal) {
				need("importStl");
				if (workflow?.taskId) {
					const inspected = await engine.inspectStl?.(p.file, { signal });
					if (!inspected || !ui.reviewGeometry) throw new Error("Inspect the STL and confirm its units in the desktop task.");
					const decision = await ui.reviewGeometry("Confirm STL units",
						`${p.file} · units ${p.units}${p.remeshMm ? ` · surface remesh ${p.remeshMm} mm` : ""}\n${stlUnitsText(inspected)}`);
					if (!decision.confirmed) return text(decision.feedback);
					const current = await engine.inspectStl!(p.file, { signal });
					if (current.fileSha256 !== inspected.fileSha256) throw new Error("The STL changed during unit review.");
				}
				const { candidate, lineage } = await engine.importStl!(p.file, p.units, p.name, p.remeshMm, { signal });
				return text(`${lineage.summary}\nCandidate: ${candidate}. Adopt with adopt_geometry_candidate.`, { candidate, lineage });
			},
		}),
		defineTool({
			name: "adopt_geometry_candidate",
			label: "Use the simplified model",
			description: [
				"Put a candidate from simplify_geometry, close_gaps or import_stl into the setup: its file (checked against its lineage hash), body entries for new bodies (gap fillers need a material) and without removed ones. Refused if a removed body is still used by a boundary, heat source or interface.",
				"The desktop user approves adoption in a native review. The setup is confirmed again before a run. Face selections belong to the source model and need review.",
			].join(" "),
			parameters: Type.Object({
				candidate: Type.String({ description: "cad/simplified/....step" }),
				materials: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "close_gaps fill: material id per new body, e.g. {\"TIM\": \"tim\"}" })),
				material: Type.Optional(Type.String({ description: "import_stl: material id of the imported body" })),
				bodyId: Type.Optional(Type.String({ description: "import_stl: id of the body entry" })),
			}),
			async execute(_id, p, signal) {
				if (workflow?.adoptSimplified) {
					const result = await workflow.adoptSimplified(p, ui, signal);
					return text(result.adopted ? `Adopted the reviewed STEP ${result.model}. Recheck the setup before meshing.` : `The candidate was not adopted: ${result.feedback}`, result);
				}
				const lineage = verifyCandidate(state.projectDir, p.candidate);
				const { changes, problems, notes } = adoptionChanges(state.draft, lineage, { materials: p.materials, material: p.material, bodyId: p.bodyId });
				if (problems.length) throw new Error(problems.join(" "));
				const next = structuredClone(state.draft);
				for (const c of changes) Value.Pointer.Set(next, c.path, c.value);
				const complete = !validateSpec(next).some((i) => i.level === "error");
				if (complete) {
					const decision = await ui.reviewSpec(next as unknown as SimulationSpec, `Use the ${lineage.kind === "stlImport" ? "imported" : "simplified"} model ${p.candidate}. ${lineage.summary}${notes.length ? ` ${notes.join(" ")}` : ""}`);
					if (!decision.confirmed) return text(`The user did not adopt the candidate: ${decision.feedback}`);
				}
				state.applyChanges(changes);
				return text([`The setup now uses ${p.candidate}.`, ...notes, complete ? "The user approved the change in the review card; the setup is confirmed again before a run as usual." : "Recorded as an assumption; the user approves it with the setup before any run."].join("\n"), { changes });
			},
		}),
		defineTool({
			name: "geometry_lineage",
			label: "Model history",
			description: "The chain of simplifications behind a STEP in the project, newest first, back to the original model: each step's operation, source hash and what changed. For reports and for questions like 'what did we remove?'.",
			parameters: Type.Object({ file: Type.Optional(Type.String()) }),
			async execute(_id, p) {
				const history = inspectGeometryLineage(state.projectDir, currentFile(p.file));
				return text(lineageText(history), history);
			},
		}),
	];
}
