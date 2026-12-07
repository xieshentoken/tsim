/**
 * Report tools. draft_report lists what a report would contain and the values the narrative may
 * cite; generate_report checks the narrative against them, renders the figures and writes the
 * report. Neither runs a solver or changes the setup.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ProjectState } from "./project-state.ts";
import { draftText, ReportNarrativeError, type ReportScope, type ReportService } from "../report/service.ts";
import { ReportBlocked } from "../report/collect.ts";

const scopeParams = {
	runId: Type.Optional(Type.String({ description: "The run to report; default: the latest run of this task" })),
	studyId: Type.Optional(Type.String({ description: "Report a study or optimisation instead of one run" })),
	language: Type.Optional(Type.Enum(["en", "zh"], { description: "Headings and tables: English or Chinese (default en). Write the narrative in the same language." })),
};

function scopeOf(input: { runId?: string; studyId?: string }, state: ProjectState): ReportScope {
	if (input.runId && input.studyId) throw new Error("Give runId or studyId, not both.");
	if (input.studyId) return { studyId: input.studyId };
	const runId = input.runId ?? state.lastRun?.runId;
	if (!runId) throw new Error("No run in this task yet; give the runId of a finished run (the project panel lists them).");
	return { runId };
}

export function reportTools(state: ProjectState, reports?: ReportService) {
	const service = () => {
		if (!reports) throw new Error("Reports need the simulation runtime of this project; it is not available in this session.");
		return reports;
	};
	const blocked = (e: unknown) => (e instanceof ReportBlocked ? new Error(`No report: ${e.message}`) : e);
	return [
		defineTool({
			name: "draft_report",
			label: "Draft report",
			description: [
				"Prepare a report of a finished, verified run (or a study): returns the check status, goals, and every value the narrative may cite with its {{key}}.",
				"Nothing is written. A run with a failed check gets no report. Call it before generate_report and write the narrative from these values.",
			].join(" "),
			parameters: Type.Object(scopeParams),
			async execute(_id, input) {
				try {
					const data = await service().draft(scopeOf(input, state), input.language ?? "en");
					return { content: [{ type: "text" as const, text: draftText(data) }], details: { scope: data.scope, status: data.status } };
				} catch (e) {
					throw blocked(e);
				}
			},
		}),

		defineTool({
			name: "generate_report",
			label: "Write report",
			description: [
				"Write the report: setup, mesh and solution, figures, results, checks, goals, the decision log and provenance, plus your narrative.",
				"summary is required (the answer to the user's question in a few sentences); discussion, recommendations and limitations are optional. Cite values as {{key}} from draft_report or write them correctly rounded; any other number with a unit makes the tool refuse and list it.",
				"Paragraphs are separated by blank lines; lines starting with '- ' form a list. The report opens from the project panel (Reports) as HTML, and can be saved as PDF there.",
			].join(" "),
			parameters: Type.Object({
				...scopeParams,
				title: Type.Optional(Type.String({ maxLength: 200, description: "Default: the setup's title" })),
				summary: Type.String({ minLength: 1, maxLength: 8000 }),
				discussion: Type.Optional(Type.String({ maxLength: 8000 })),
				recommendations: Type.Optional(Type.String({ maxLength: 8000 })),
				limitations: Type.Optional(Type.String({ maxLength: 8000 })),
			}),
			async execute(_id, input) {
				try {
					const { entry } = await service().generate(scopeOf(input, state), { summary: input.summary, discussion: input.discussion, recommendations: input.recommendations, limitations: input.limitations }, input.language ?? "en", input.title);
					return {
						content: [{ type: "text" as const, text: `Report ${entry.id} written (${entry.status === "verified" ? "every check passed" : "checks with notes"}). Tell the user it is in the project panel under Reports, where it opens as HTML and saves as PDF.` }],
						details: entry,
					};
				} catch (e) {
					if (e instanceof ReportNarrativeError) throw e;
					throw blocked(e);
				}
			},
		}),
	];
}
