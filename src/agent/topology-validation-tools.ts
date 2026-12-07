/** Native confirmation and task ownership for the topology -> full-order CHT loop. */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getTopologyStudy } from "../engine/topology/study-runner.ts";
import { prepareTopologyValidation, TopologyValidationRunner, topologyCalibrationFromValidation } from "../engine/topology/validation-runner.ts";
import type { AppUi, SimulationEngine } from "../engine/types.ts";
import type { ProjectState } from "./project-state.ts";
import type { TopologyRuntime } from "./topology-tools.ts";
import type { TaskWorkflowLink } from "./workflow-tools.ts";

const runners = new WeakMap<SimulationEngine, Map<string, TopologyValidationRunner>>();
export function topologyValidationRunner(engine: SimulationEngine, project: string): TopologyValidationRunner {
	let projects = runners.get(engine);
	if (!projects) { projects = new Map(); runners.set(engine, projects); }
	let runner = projects.get(project);
	if (!runner) { runner = new TopologyValidationRunner(engine, project); projects.set(project, runner); }
	return runner;
}
const reply = (text: string, details?: unknown) => ({ content: [{ type: "text" as const, text }], details });
const id = () => Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" });
const RUN_PARAMETERS = Type.Object({
	topologyRunId: id(),
	candidateIds: Type.Optional(Type.Array(id(), { minItems: 1, maxItems: 5 })),
	minimumImprovementK: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
	comparisonUncertaintyK: Type.Optional(Type.Number({ minimum: 0, maximum: 100, description: "网格独立性/比较误差给出的不确定度，K。没有证据时不要填0。" })),
}, { additionalProperties: false });

export function topologyValidationTools(deps: { engine: SimulationEngine; state: ProjectState; ui: AppUi; workflow?: TaskWorkflowLink;
	topologyRuntime?: TopologyRuntime; onTopologyValidationStarted?: (id: string) => void }) {
	const { engine, state, ui, workflow, topologyRuntime } = deps;
	const taskId = workflow?.taskId ?? "standalone";
	// Tool registration is pure; SDK consumers can register tools before creating a project.
	const runner = () => topologyValidationRunner(engine, state.projectDir);
	const owned = async (validationId: string) => {
		const record = await runner().get(validationId);
		if (record.taskId !== taskId) throw new Error("This 3D verification belongs to another conversation. Open the original conversation to inspect it.");
		return record;
	};
	return [
		defineTool({ name: "validate_topology_candidates", label: "Verify CNC candidate 3D performance",
			description: "对本任务已导出的 CNC 候选准备原板与候选三维 Case，核对保护区和边界映射，展示原生确认卡。确认后逐个严格划网并运行 OpenFOAM CHT，检查守恒/残差/温度/压降和相对基线改善。结果保留独立身份，不自动采用模型。没有网格比较不确定度时，改善结论为待定。",
			parameters: RUN_PARAMETERS,
			async execute(_request, params, signal) {
				if (!Value.Check(RUN_PARAMETERS, params)) throw new Error("Invalid 3D candidate verification parameters.");
				const study = await getTopologyStudy(state.projectDir, params.topologyRunId);
				if (study.taskId !== taskId) throw new Error("Start verification in the original conversation that generated this CNC candidate.");
				if (!ui.reviewGeometry) throw new Error("Open the 3D candidate verification review in the desktop app.");
				signal?.throwIfAborted();
				const prepared = await prepareTopologyValidation(engine, state.projectDir, {
					topologyRunId: params.topologyRunId, taskId, candidateIds: params.candidateIds,
					acceptance: { ...(params.minimumImprovementK !== undefined ? { minimumImprovementK: params.minimumImprovementK } : {}),
						...(params.comparisonUncertaintyK !== undefined ? { comparisonUncertaintyK: params.comparisonUncertaintyK } : {}) },
					...(!study.sourceCaseId && state.spec() ? { sourceSpec: state.spec()! } : {}),
				}, { ...topologyRuntime, signal });
				const estimates = await Promise.all(prepared.cases.map(item => engine.estimateResources(item.spec)));
				if (estimates.some(item => !item.fitsBudget)) throw new Error("At least one verification mesh exceeds the current resource budget. Adjust the source Case mesh and regenerate the candidates.");
				const minutes = [0, 1].map(i => Math.ceil(estimates.reduce((sum, item) => sum + item.runtimeMinutes[i], 0)));
				const summary = [
					`Source plate and candidates: ${prepared.cases.length} independent 3D Cases; estimated solve time ${minutes.join("–")} minutes.`,
					...prepared.cases.map(item => `${item.kind === "baseline" ? "Source plate" : "Candidate"} ${item.id}: STEP ${item.stepSha256}`),
					`Pressure-drop limit ${prepared.acceptance.maxPressureDropPa} Pa; temperature-improvement threshold ${prepared.acceptance.minimumImprovementK} K.`,
					`Mass imbalance ≤ ${prepared.acceptance.maxMassImbalancePercent}%; energy imbalance ≤ ${prepared.acceptance.maxEnergyImbalancePercent}%.`,
					prepared.acceptance.comparisonUncertaintyK === null ? "Comparison uncertainty is unspecified. 3D performance can be checked, but engineering improvement remains inconclusive." : `Comparison uncertainty ${prepared.acceptance.comparisonUncertaintyK} K.`,
					...prepared.notes, `Review summary SHA-256: ${prepared.digest}`,
				].join("\n");
				const decision = await ui.reviewGeometry("Confirm source plate and candidate 3D heat-transfer verification", summary);
				if (!decision.confirmed || signal?.aborted) return reply("3D verification did not start.", { cancelled: true });
				const record = await runner().start(prepared, prepared.digest);
				deps.onTopologyValidationStarted?.(record.id);
				workflow?.decisions.note({ stage: "solve", kind: "user-confirmation", by: "user", summary: `The user confirmed ${prepared.cases.length} 3D verification Cases for topology candidate study ${params.topologyRunId}.`, evidence: [record.id, prepared.digest] });
				return reply(`3D verification started. Use topology_validation_status to inspect progress.\n${JSON.stringify(record, null, 2)}`, { validation: record });
			},
		}),
		defineTool({ name: "topology_validation_status", label: "3D candidate verification status",
			description: "读取本会话拓扑候选三维验证的逐项证据、失败原因、相对基线改善或待定状态。省略validationId列出本会话记录。",
			parameters: Type.Object({ validationId: Type.Optional(id()) }, { additionalProperties: false }),
			async execute(_id, { validationId }) {
				const records = validationId ? [await owned(validationId)] : await runner().list(taskId);
				return reply(records.length ? JSON.stringify(records, null, 2) : "This conversation has no 3D candidate verification yet.", { validations: records });
			},
		}),
		defineTool({ name: "cancel_topology_validation", label: "Stop 3D candidate verification",
			description: "按用户要求停止本会话指定的三维候选验证。保留已完成的 Case 与证据。",
			parameters: Type.Object({ validationId: id() }, { additionalProperties: false }),
			async execute(_id, { validationId }) { await owned(validationId); return reply(JSON.stringify(await runner().cancel(validationId), null, 2)); },
		}),
		defineTool({ name: "topology_calibration_reference", label: "Extract 2D calibration reference",
			description: "从本会话已通过质量检查的三维原板结果生成二维校准依据。返回证据路径/哈希；用于下一次同源板拓扑研究，不改变当前物理设置。",
			parameters: Type.Object({ validationId: id() }, { additionalProperties: false }),
			async execute(_id, { validationId }) {
				await owned(validationId);
				const reference = await topologyCalibrationFromValidation(state.projectDir, validationId);
				return reply(JSON.stringify(reference, null, 2), { calibration: reference });
			},
		}),
	];
}
