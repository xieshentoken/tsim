/** Conversation adapters for the separately approved CNC candidate study. */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { listTopologyCases, prepareTopologyInput } from "../engine/topology/case-input.ts";
import { cancelTopologyStudy, getTopologyStudy, listTopologyStudies, startTopologyStudy, resumeTopologyStudy, topologyStudyInputDigest, validateTopologyStudySettings, TOPOLOGY_SETTINGS_BOUNDS, type TopologyStudyInput } from "../engine/topology/study-runner.ts";
import { topologyCalibrationFromValidation } from "../engine/topology/validation-runner.ts";
import type { AppUi } from "../engine/types.ts";
import type { ProjectState } from "./project-state.ts";
import type { TaskWorkflowLink } from "./workflow-tools.ts";

export interface TopologyRuntime { homeRoot?: string; sourceRoot?: string }

export const TOPOLOGY_RUN_PARAMETERS = Type.Object({
	selection: Type.String({ minLength: 1, maxLength: 200, description: "list_topology_cases 返回的 selection，如 case:…" }),
	toolMm: Type.Number({ minimum: TOPOLOGY_SETTINGS_BOUNDS.toolMm[0], maximum: TOPOLOGY_SETTINGS_BOUNDS.toolMm[1], description: "用户指定的铣刀直径，mm" }),
	ribMm: Type.Number({ minimum: TOPOLOGY_SETTINGS_BOUNDS.ribMm[0], maximum: TOPOLOGY_SETTINGS_BOUNDS.ribMm[1], description: "用户指定的最小肋厚，mm" }),
	pressureDropLimitPa: Type.Number({ minimum: TOPOLOGY_SETTINGS_BOUNDS.pressureDropLimitPa[0], maximum: TOPOLOGY_SETTINGS_BOUNDS.pressureDropLimitPa[1], description: "用户指定的压降上限，Pa" }),
	exportCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 5, description: "独立制造筛选并导出的候选数量，默认1" })),
	sampleEvery: Type.Optional(Type.Integer({ minimum: 0, maximum: 100, description: "全二维数值场每N轮采样，默认10；0关闭采样" })),
	checkpointEvery: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "每N轮保存可恢复检查点，默认10" })),
	calibrationValidationId: Type.Optional(Type.String({ pattern: "^[a-f0-9]{32}$", description: "同一源板和工况已通过三维验证的记录ID，用于物理校准" })),
}, { additionalProperties: false });

const reply = (text: string, details?: unknown) => ({ content: [{ type: "text" as const, text }], details });

export function topologyTools({ state, ui, workflow, topologyRuntime, onTopologyStudyStarted }: { state: ProjectState; ui: AppUi; workflow?: TaskWorkflowLink; topologyRuntime?: TopologyRuntime; onTopologyStudyStarted?: (runId: string) => void }) {
	const projectRoot = state.projectDir;
	const resources = topologyRuntime?.sourceRoot ? { resourceRoot: topologyRuntime.sourceRoot } : undefined;
	const taskId = workflow?.taskId ?? "standalone";
	const ownedStudy = async (runId: string) => {
		const study = await getTopologyStudy(projectRoot, runId);
		if (study.taskId !== taskId) throw new Error("This CNC study belongs to another task. Open the original conversation to inspect it.");
		return study;
	};
	return [
		defineTool({
			name: "list_topology_cases", label: "Select a CNC cold plate",
			description: "只读列出本项目可用于 CNC 针肋拓扑候选研究的 Case 和内置 35 针肋示例。返回 selection、工况摘要及不支持原因。用户选择后收集刀径 mm、最小肋厚 mm、压降上限 Pa；不要让用户编辑 JSON 或运行脚本。",
			parameters: Type.Object({}, { additionalProperties: false }),
			async execute() {
				const cases = await listTopologyCases(projectRoot, resources);
				return reply(JSON.stringify(cases, null, 2), { cases });
			},
		}),
		defineTool({
			name: "run_topology_study", label: "Review CNC candidate study",
			description: "选择板和三个 CNC 参数后调用。应用从真实源 STEP 与工况构造并冻结输入，在现有确认卡展示源板、热流条件、参数和输出位置。必须由用户点击确认才启动本地后台二维热流、铣削后筛选及 STEP 回读。取消不启动；新参数需重新确认。结果是研究候选，三维严格网格和热性能另行验证，不自动采用或运行原有 optimize。",
			parameters: TOPOLOGY_RUN_PARAMETERS,
			async execute(requestId, params, signal) {
				if (!Value.Check(TOPOLOGY_RUN_PARAMETERS, params)) throw new Error("Provide a valid cold-plate selection, tool diameter and minimum rib thickness (0.25–20 mm), and pressure-drop limit (0.001–10⁷ Pa).");
				const calibration = params.calibrationValidationId ? topologyCalibrationFromValidation(projectRoot, params.calibrationValidationId) : undefined;
				const settings = validateTopologyStudySettings({ toolMm: params.toolMm, ribMm: params.ribMm, pressureDropLimitPa: params.pressureDropLimitPa,
					exportCount: params.exportCount, sampleEvery: params.sampleEvery, checkpointEvery: params.checkpointEvery, calibration });
				if (signal?.aborted) return reply("This study was cancelled. Computation did not start.", { cancelled: true });
				if (!ui.reviewGeometry) throw new Error("Open the CNC study review in the original ThermalSim desktop conversation.");
				const prepared = await prepareTopologyInput(projectRoot, params.selection, resources);
				const input: TopologyStudyInput = {
					taskId, ...(prepared.caseId ? { sourceCaseId: prepared.caseId } : {}), sourceStepPath: prepared.sourceStepPath,
					sourceStepSha256: prepared.sourceStepSha256, sourceBindingSha256: prepared.bindingSha256,
					domainJob: structuredClone({ ...prepared.job }), settings,
				};
				const digest = topologyStudyInputDigest(input);
				const summary = [
					`Cold plate: ${prepared.title}${prepared.synthetic ? " (built-in synthetic example)" : ""}`,
					...prepared.summary,
					`Tool diameter: ${params.toolMm} mm; minimum rib thickness: ${params.ribMm} mm; pressure-drop limit: ${params.pressureDropLimitPa} Pa.`,
					"Computation: local 2D thermal-flow study, performance screening after milling, candidate STEP export, and independent reread.",
					"Strict 3D mesh checks and thermal performance: not yet verified. Candidate adoption and 3D solving require separate approval.",
					`Computation settings: 2D cells ${settings.cellMm} mm; up to ${settings.maxIterations} iterations; edge clearance ${settings.edgeClearanceMm} mm; geometry reread mesh ${settings.meshSizeMm} mm.`,
					`Export up to ${settings.exportCount} candidates; save a checkpoint every ${settings.checkpointEvery} iterations; ${settings.sampleEvery ? `sample 2D fields every ${settings.sampleEvery} iterations` : "2D field sampling disabled"}.`,
					...(calibration ? [`2D calibration reference: 3D verification ${calibration.validationId}, maximum temperature ${calibration.maxSurfaceC} °C, pressure drop ${calibration.pressureDropPa} Pa.`] : []),
					`Output: ${projectRoot}/.thermal/topology-studies/<study-id>/ (inputs, progress, comparisons, and candidate STEP files).`,
					...prepared.warnings.map(warning => `Note: ${warning}`),
					`Source STEP SHA-256: ${prepared.sourceStepSha256}`,
					`Input SHA-256: ${digest}`,
				].join("\n");
				const decision = await ui.reviewGeometry("Confirm and start CNC cold-plate candidate study", summary);
				if (!decision.confirmed || signal?.aborted) return reply(`This study was cancelled. Computation did not start.${!decision.confirmed && decision.feedback ? `Requested changes: ${decision.feedback}` : ""} Update the parameters and confirm again.`, { cancelled: true });
				const current = await prepareTopologyInput(projectRoot, params.selection, resources);
				if (signal?.aborted) return reply("This study was cancelled. Computation did not start.", { cancelled: true });
				if (current.bindingSha256 !== prepared.bindingSha256 || current.sourceStepSha256 !== prepared.sourceStepSha256) throw new Error("The source plate or setup changed during review. Review and confirm the study again.");
				const study = await startTopologyStudy({ projectRoot, requestId, confirmationDigest: digest, input, ...topologyRuntime });
				onTopologyStudyStarted?.(study.runId);
				workflow?.decisions.note({ stage: "geometry", kind: "user-confirmation", by: "user", summary: `The user confirmed CNC cold-plate candidate study: ${prepared.title}; tool diameter ${params.toolMm} mm, minimum rib thickness ${params.ribMm} mm, pressure-drop limit ${params.pressureDropLimitPa} Pa.`, evidence: [digest, prepared.sourceStepSha256] });
				return reply(`Confirmed and started the background CNC candidate study. Continue the conversation or use topology_study_status to inspect progress. Results will appear in this conversation when complete.\n${JSON.stringify(study, null, 2)}`, { study });
			},
		}),
		defineTool({
			name: "topology_study_status", label: "CNC study status",
			description: "读取当前任务的持久化 CNC 研究状态、原板对比、失败或无解原因和候选 STEP 路径。重开会话也可查询。省略 runId 列出本任务研究；不启动计算。",
			parameters: Type.Object({ runId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) }, { additionalProperties: false }),
			async execute(_id, { runId }) {
				const studies = runId ? [await ownedStudy(runId)] : (await listTopologyStudies(projectRoot, taskId)).slice(0, 20);
				return reply(studies.length ? JSON.stringify(studies, null, 2) : "This task has no CNC candidate study yet. Select a cold plate and the three machining parameters first.", { studies });
			},
		}),
		defineTool({
			name: "show_topology_candidate", label: "Open CNC candidate",
			description: "在应用的普通模型窗口打开本任务已完成且通过 STEP 与约束回读核验的 CNC 研究候选。只读查看，不采用、不划网、不求解。",
			parameters: Type.Object({ runId: Type.String({ minLength: 1, maxLength: 200 }), geometryId: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })) }, { additionalProperties: false }),
			async execute(_id, { runId, geometryId }) {
				const study = await ownedStudy(runId);
				if (study.status !== "completed" || !study.candidate) throw new Error("This study has no candidate STEP that passed reread checks. Review its status and findings first.");
				const candidate = geometryId ? (study.candidates ?? [study.candidate]).find(c => c.geometryId === geometryId) : study.candidate;
				if (!candidate) throw new Error("The requested candidate identity was not found in this study.");
				if (!ui.showGeometry) throw new Error(`Open the candidate STEP in the desktop app: ${projectRoot}/${candidate.relativePath}`);
				await ui.showGeometry(candidate.relativePath);
				return reply(`Opened candidate STEP: ${candidate.relativePath}. Review the matching 3D verification record for thermal performance.`, { study });
			},
		}),
		defineTool({
			name: "resume_topology_study", label: "Resume CNC study",
			description: "按用户要求从本任务已停止或失败研究的有效检查点恢复。仅限原源板、工况和算法设置完全不变；旧进程必须已经退出。原生确认后继续，保留先前历史和候选。改参数需新建研究。",
			parameters: Type.Object({ runId: Type.String({ pattern: "^[a-f0-9]{32}$" }) }, { additionalProperties: false }),
			async execute(_id, { runId }, signal) {
				const previous = await ownedStudy(runId);
				if (!["failed", "cancelled"].includes(previous.status)) throw new Error("Only stopped or failed studies with a valid checkpoint can resume.");
				if (!ui.reviewGeometry) throw new Error("Confirm study resumption in the desktop app.");
				const decision = await ui.reviewGeometry("Resume the original CNC candidate study", `Study ${runId}\nOriginal input SHA-256: ${previous.inputDigest}\nContinue from the latest checkpoint. The source plate, setup, and algorithm parameters remain frozen.`);
				if (!decision.confirmed || signal?.aborted) return reply("The study was not resumed.", { cancelled: true });
				const study = resumeTopologyStudy(projectRoot, runId, topologyRuntime);
				onTopologyStudyStarted?.(runId);
				return reply(JSON.stringify(study, null, 2), { study });
			},
		}),
		defineTool({
			name: "cancel_topology_study", label: "Stop CNC study",
			description: "按用户要求停止本任务指定 CNC 后台研究。已生成的证据保留；不影响仿真求解及其他任务。",
			parameters: Type.Object({ runId: Type.String({ minLength: 1, maxLength: 200 }) }, { additionalProperties: false }),
			async execute(_id, { runId }) {
				await ownedStudy(runId);
				const study = await cancelTopologyStudy(projectRoot, runId);
				return reply(JSON.stringify(study, null, 2), { study });
			},
		}),
	];
}
