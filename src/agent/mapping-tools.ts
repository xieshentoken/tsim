/**
 * Mapping-table tools. export_mapping writes the STEP model's bodies with the setup's parts,
 * roles, materials and heat as a CSV in the project (exports/), for the user to edit in Excel;
 * import_mapping reads such a table back, previews the spec changes and applies them on request.
 * Nothing runs: the imported setup goes through review like any other change.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { SimulationEngine } from "../engine/types.ts";
import { FLUID_LIBRARY } from "../spec/fluid-library.ts";
import { LIBRARY } from "../spec/library.ts";
import { mappingChanges, mappingCsv, MappingTableError, parseMappingTable, type MappingBody, type MaterialResolver } from "../spec/mapping-table.ts";
import type { SimulationSpec } from "../spec/schema.ts";
import type { UserLibrary } from "../spec/user-library.ts";
import type { ProjectState } from "./project-state.ts";
import type { SentText } from "./sensor-tools.ts";
import type { TaskWorkflowLink } from "./workflow-tools.ts";

/** Exact ids or names only: a spec key, the user's library, then the built-in values. */
export function materialResolver(spec: { materials?: Record<string, unknown> }, user?: UserLibrary): MaterialResolver {
	return {
		resolve(q) {
			const t = q.trim();
			const low = t.toLowerCase();
			if (spec.materials?.[t]) return { key: t, material: spec.materials[t] as never };
			const hits: Array<{ key: string; material: never }> = [];
			for (const m of user?.list() ?? []) if (m.id.toLowerCase() === low || m.material.name.toLowerCase() === low || m.names.some((x) => x.toLowerCase() === low)) hits.push({ key: m.id, material: m.material as never });
			if (!hits.length) for (const e of LIBRARY) if (e.id.toLowerCase() === low || e.material.name.toLowerCase() === low || e.names.includes(low)) hits.push({ key: e.id, material: structuredClone(e.material) as never });
			if (!hits.length) for (const e of FLUID_LIBRARY) if (e.id.toLowerCase() === low || e.material.name.toLowerCase() === low) hits.push({ key: e.id, material: structuredClone(e.material) as never });
			const keys = [...new Set(hits.map((h) => h.key))];
			if (keys.length > 1) return { ambiguous: keys };
			return hits[0];
		},
	};
}

export function mappingTools(deps: { engine: SimulationEngine; state: ProjectState; materials?: UserLibrary; sentText?: SentText; workflow?: TaskWorkflowLink }) {
	const { engine, state, materials, sentText, workflow } = deps;
	const cad = () => {
		const g = state.draft.geometry as { kind?: string; file?: string } | undefined;
		if (g?.kind !== "cad" || !g.file) throw new Error("Mapping tables are for STEP models; set the geometry first (inspect_geometry).");
		return g.file;
	};
	const bodiesOf = async (file: string, signal?: AbortSignal): Promise<MappingBody[]> => (await engine.inspectGeometry(file, { signal })).bodies.map((b, index) => ({ index, cadName: b.cadName, minMm: b.minMm, maxMm: b.maxMm, volumeMm3: b.volumeMm3 }));
	return [
		defineTool({
			name: "export_mapping",
			label: "Export mapping table",
			description: "Write the STEP model's bodies with the setup's parts, roles, materials (k, density, cp) and heat loads as a CSV in the project's exports folder, one row per CAD body, for the user to check or edit in Excel and send back (import_mapping). Bodies the setup does not cover are marked. Nothing else changes.",
			parameters: Type.Object({}),
			async execute(_id, _input, signal) {
				const file = cad();
				const csv = mappingCsv(state.draft as unknown as SimulationSpec, await bodiesOf(file, signal));
				const dir = join(state.projectDir, "exports");
				mkdirSync(dir, { recursive: true });
				const out = join(dir, `mapping-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`);
				writeFileSync(out, `﻿${csv}`); // BOM: Excel then reads µ, ², · as UTF-8
				const rows = csv.trim().split("\n").length - 1;
				const shown = csv.split("\n").slice(0, 13).join("\n");
				return { content: [{ type: "text" as const, text: `Wrote ${rows} rows to ${relative(state.projectDir, out)} (project folder). First rows:\n${shown}${rows > 12 ? "\n…" : ""}\nThe user can edit part, role, material, k, density, cp and power and send the file back for import_mapping.` }], details: { file: out, rows } };
			},
		}),

		defineTool({
			name: "import_mapping",
			label: "Import mapping table",
			description: [
				"Read a mapping table (an attachment the user sent, or pasted CSV/TSV) with a CAD-name column and any of part, role, material, k, density, cp, power (units in the headers, as export_mapping writes them) and turn it into spec changes: body entries, materials, body heat loads.",
				"Materials resolve by exact id or name (the setup's keys, the user's library, the built-in values); a row with k, density and cp makes its own material. With apply false (default) it only previews the changes and the problems; apply true writes them when there are no problems. Show the preview to the user before applying.",
			].join(" "),
			parameters: Type.Object({
				attachmentId: Type.Optional(Type.String()),
				path: Type.Optional(Type.String({ description: "The table's path inside a sent package" })),
				table: Type.Optional(Type.String({ maxLength: 500_000 })),
				apply: Type.Optional(Type.Boolean({ description: "Write the changes into the setup (default false: preview)" })),
			}),
			async execute(_id, input, signal) {
				if ((input.attachmentId === undefined) === (input.table === undefined)) throw new Error("Give exactly one of attachmentId or table.");
				const file = cad();
				let text = input.table ?? "";
				let source = "a pasted table";
				if (input.attachmentId !== undefined) {
					if (!sentText) throw new Error("Attachments are not available in this session; ask the user to paste the table.");
					const doc = await sentText(input.attachmentId, input.path);
					if (doc.text === undefined) throw new Error(`${doc.name} has no readable text.`);
					text = doc.text;
					source = doc.name;
				}
				let parsed;
				try {
					parsed = parseMappingTable(text);
				} catch (e) {
					if (e instanceof MappingTableError) throw new Error(`The mapping table could not be read: ${e.message}`);
					throw e;
				}
				const spec = state.draft as unknown as SimulationSpec;
				const result = mappingChanges(spec, await bodiesOf(file, signal), parsed.rows, materialResolver(spec, materials), source);
				const lines = [
					`Mapping table ${source}: ${parsed.rows.length} rows (${parsed.columns.join("; ")}).`,
					"Parts:",
					...result.summary.map((s) => `- ${s}`),
					...(parsed.warnings.length ? ["Warnings:", ...parsed.warnings.map((w) => `- ${w}`)] : []),
					...(result.problems.length ? ["Problems (nothing applied until they are resolved):", ...result.problems.map((p) => `- ${p}`)] : []),
				];
				if (input.apply && !result.problems.length) {
					state.applyChanges(result.changes.map((c) => ({ path: c.path, value: c.value, source: "user" as const, rationale: c.rationale })));
					workflow?.decisions.note({ stage: "mapping", kind: "decision", by: "agent", summary: `Applied the mapping table ${source}: ${result.summary.length} parts.`, evidence: [source] });
					lines.push("Applied to the setup. Review it with the user (review_spec) before meshing.");
				} else if (input.apply) lines.push("Not applied: resolve the problems first.");
				else lines.push("Preview only. Show it to the user; call again with apply true to write it.");
				return { content: [{ type: "text" as const, text: lines.join("\n") }], details: { problems: result.problems, changes: result.changes.map((c) => c.path), applied: !!input.apply && !result.problems.length } };
			},
		}),
	];
}
