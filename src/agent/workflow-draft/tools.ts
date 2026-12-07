import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DraftUpdate } from "./schema.ts";
import type { WorkflowDraftStore } from "./store.ts";

const reply = <T>(value: T) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value });

export function workflowDraftTools(store: WorkflowDraftStore) {
	return [defineTool({
		name: "read_workflow_draft",
		label: "Read simulation draft",
		description: "Read the staged operating conditions and STEP baseline for this chat task. Revision 0 means no draft yet. The baseline options come only from attachments the user sent. Paginate further model options with nextModelIndex. Staged conditions are kept separate from the project specification.",
		parameters: Type.Object({ modelStartIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })) }),
		async execute(_id, input, signal) {
			const start = input.modelStartIndex ?? 0;
			if (!Number.isSafeInteger(start) || start < 0) throw new Error("Invalid model list page.");
			const options = store.listModels(signal);
			const next = start + 25;
			return reply({
				draft: store.get(),
				modelOptions: options.slice(start, next),
				modelCount: options.length,
				...(next < options.length ? { nextModelIndex: next } : {}),
			});
		},
	}), defineTool({
		name: "draft_workflow_conditions",
		label: "Stage operating conditions",
		description: "When the user wants to prepare a simulation from chat, read_workflow_draft and the relevant sent document excerpts first. Stage the requested experiment, inputs and criteria here using stable field keys. Each entry replaces only the field with that key and must retain any relevant competing evidence. Use empty candidates for missing inputs. Distinguish measured observations, rated or reference data, explicit user statements and assumptions. Never infer heat dissipation from rated electrical power without documenting the assumption. Each measured/rated value needs a literal quote with unchanged source value and unit, plus an exact user-sent attachment/member, PDF page, Excel sheet and cell, text line, or excerpt. Give a note for assumptions; use userQuote only when the user explicitly supplied the value. Preserve uncertain source units and context in a note, and surface conflicts. With exactly one eligible STEP the first save proposes it as the baseline. When several are present, ask the user to select one in the workflow card. This tool only stages a reviewable draft. It does not change geometry or the simulation specification, approve a setup, or start a solver.",
		parameters: DraftUpdate,
		async execute(_id, input, signal, _onUpdate, ctx) {
			const messages = ctx.sessionManager.getBranch().flatMap(entry => {
				if (entry.type !== "message" || entry.message.role !== "user") return [];
				let text = typeof entry.message.content === "string"
					? entry.message.content
					: entry.message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
				// The attachment host prepends a manifest to the actual user text.
				if (text.startsWith("[App note: ")) {
					const end = text.indexOf("]\n\n");
					text = end < 0 ? "" : text.slice(end + 3);
				}
				return [{ id: entry.id, text }];
			}).reverse();
			return reply(await store.update(input, messages, signal));
		},
	})];
}
