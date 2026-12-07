/** Small, versioned app tools for numerical evidence, local training and safe initialisation. */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getAccelerationSettings, setAccelerationSettings, exportTrainingDataset, listSnapshots } from "../engine/acceleration/dataset.ts";
import type { InitializationPlan } from "../engine/acceleration/contracts.ts";
import { listAccelerationModels, validatedModel } from "../engine/acceleration/model-registry.ts";
import { trainAccelerationModel, validateAccelerationModel } from "../engine/acceleration/model-client.ts";
import { runAccelerationBenchmark } from "../engine/acceleration/benchmark.ts";
import type { AppUi, SimulationEngine } from "../engine/types.ts";
import type { ProjectState } from "./project-state.ts";
import type { TopologyRuntime } from "./topology-tools.ts";
import type { TaskWorkflowLink } from "./workflow-tools.ts";

const reply = (text: string, details?: unknown) => ({ content: [{ type: "text" as const, text }], details });
const id = () => Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" });
const path = () => Type.String({ minLength: 1, maxLength: 2048 });
const SETTINGS = Type.Object({
	archiveOnVerify: Type.Optional(Type.Boolean()), reuseMeshes: Type.Optional(Type.Boolean()),
	initialization: Type.Optional(Type.Enum(["fresh", "history", "model"])),
	modelId: Type.Optional(id()), familyId: Type.Optional(id()), snapshotId: Type.Optional(id()), allowMapping: Type.Optional(Type.Boolean()),
	maxArchiveCells: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000_000 })),
}, { additionalProperties: false });

export function accelerationTools({ engine, state, ui, topologyRuntime, workflow }: { engine: SimulationEngine; state: ProjectState; ui: AppUi; topologyRuntime?: TopologyRuntime; workflow?: TaskWorkflowLink }) {
	const project = state.projectDir;
	return [
		defineTool({ name: "acceleration_status", label: "Inspect simulation acceleration",
			description: "读取本项目加速设置、不可变数值场样本和POD/DeepONet模型版本及验证状态。无预训练模型；validated只表示规定留出集通过，不表示任意冷板通用。这里只读，不运行求解、训练或推理。",
			parameters: Type.Object({}, { additionalProperties: false }),
			async execute() {
				const settings = getAccelerationSettings(project), snapshots = await listSnapshots(project), models = listAccelerationModels(project);
				const result = { schemaVersion: 1, settings, snapshotCount: snapshots.length, snapshots: snapshots.slice(0, 100), models,
					note: "Predicted initial fields still require conventional CFD convergence and verification. Net speedup must be measured with an end-to-end paired benchmark." };
				return reply(JSON.stringify(result, null, 2), result);
			},
		}),
		defineTool({ name: "configure_acceleration", label: "Configure simulation acceleration",
			description: "按用户要求配置后续准备的稳态Case：合格场归档、网格复用和fresh/history/model初始化。只更新项目策略；准备好的Case需重新准备才应用。history可选同源几何异网格映射；缺失/不兼容/越界自动fresh并留原因。model必须已有独立验证版本。瞬态不做AI热启动，resume不冒充warm。",
			parameters: SETTINGS,
			async execute(_id, params) {
				if (!Value.Check(SETTINGS, params)) throw new Error("Invalid acceleration settings.");
				if (params.modelId && params.initialization !== "model") throw new Error("modelId is accepted only with model initialization; other strategies cannot ignore it.");
				if ((params.snapshotId || params.allowMapping !== undefined) && params.initialization !== "history") throw new Error("snapshotId and allowMapping are accepted only with history initialization.");
				const current = getAccelerationSettings(project);
				let initialization: InitializationPlan = current.initialization;
				if (params.initialization === "fresh") initialization = { kind: "fresh" };
				if (params.initialization === "history") initialization = { kind: "history", ...(params.snapshotId ? { snapshotId: params.snapshotId } : {}), allowMapping: params.allowMapping ?? false };
				if (params.initialization === "model") {
					if (!params.modelId) throw new Error("Model initialization requires a validated modelId.");
					validatedModel(project, params.modelId);
					initialization = { kind: "model", modelId: params.modelId, ...(params.familyId ? { familyId: params.familyId } : {}) };
				}
				if (!params.initialization && (params.modelId || params.familyId || params.snapshotId || params.allowMapping !== undefined)) throw new Error("Specify an initialization strategy when providing a model, design family, historical snapshot, or mapping option.");
				if (params.familyId && params.initialization !== "model") throw new Error("familyId identifies the target design family and is accepted only with the model strategy.");
				const settings = setAccelerationSettings(project, { ...current, initialization,
					archiveOnVerify: params.archiveOnVerify ?? current.archiveOnVerify, reuseMeshes: params.reuseMeshes ?? current.reuseMeshes,
					maxArchiveCells: params.maxArchiveCells ?? current.maxArchiveCells });
				return reply(`Saved the policy for future Case preparation. Sealed inputs and running Cases are unchanged.\n${JSON.stringify(settings, null, 2)}`, { settings });
			},
		}),
		defineTool({ name: "capture_simulation_snapshot", label: "Save numerical fields",
			description: "从本项目已结束的OpenFOAM运行保存独立数值场副本、SI单位、网格顺序、物理设置、检查和计时。提供同一研究共享的trajectoryId；同一设计族可用familyId。只有converged且质量检查通过的真值能进入训练集，warning/failed会保留级别。不能把截图或AI预测当真值。parameters仅兼容旧调用且必须与封存工况完全相同，不能自定义标签；同一运行换轨迹或设计族会拒绝。",
			parameters: Type.Object({ runId: Type.String({ minLength: 1, maxLength: 240 }), familyId: Type.Optional(id()), trajectoryId: Type.Optional(id()),
				parameters: Type.Optional(Type.Record(Type.String(), Type.Number())) }, { additionalProperties: false }),
			async execute(_id, { runId, familyId, trajectoryId, parameters }, signal) {
				if (!engine.captureSnapshot) throw new Error("The current solver backend does not support OpenFOAM numerical-field archiving.");
				signal?.throwIfAborted();
				const snapshot = await engine.captureSnapshot(runId, { familyId, trajectoryId, parameters }, signal);
				return reply(JSON.stringify(snapshot, null, 2), { snapshot });
			},
		}),
		defineTool({ name: "export_acceleration_dataset", label: "Export training data",
			description: "将选定的合格数值场导出为不可变训练清单，明确整条trajectory的留出集合。先用acceleration_status获取样本与轨迹。POD要求同网格；DeepONet用几何/边界/参数到场的算子拟合。默认T，可按流体字段选择U/p等。返回manifestPath，可直接传给train_acceleration_model。",
			parameters: Type.Object({ snapshotIds: Type.Array(id(), { minItems: 3, maxItems: 500 }),
				validationTrajectoryIds: Type.Array(id(), { minItems: 1, maxItems: 100 }), modelId: id(), kind: Type.Enum(["pod", "neural-field"]),
				fieldNames: Type.Optional(Type.Array(Type.Enum(["T", "U", "p", "p_rgh"]), { minItems: 1, maxItems: 4, uniqueItems: true, description: "初场模型必须包含T；可增加流体U/p/p_rgh" })),
				parameterNames: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 1, maxItems: 100, uniqueItems: true })) }, { additionalProperties: false }),
			async execute(_id, params, signal) {
				signal?.throwIfAborted();
				if (params.fieldNames && !params.fieldNames.includes("T")) throw new Error("Steady initial-field models require T in every region. Include T in fieldNames.");
				const exported = await exportTrainingDataset(project, params);
				return reply(JSON.stringify(exported, null, 2), exported);
			},
		}),
		defineTool({ name: "train_acceleration_model", label: "Train field model",
			description: "按用户要求从本项目export_acceleration_dataset返回的manifestPath训练POD或几何条件DeepONet。训练在独立本地Python进程执行，可停止；自动执行独立轨迹留出验证并注册不可变版本。验证未通过不能启用。无外部上传，无默认预训练冷板模型。",
			parameters: Type.Object({ manifestPath: path(), modelId: Type.Optional(id()),
				temperatureMaxAbsK: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 100 })),
				velocityMaxAbsMS: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 100 })),
				pressureMaxAbsPa: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1e7 })) }, { additionalProperties: false }),
			async execute(_id, { manifestPath, modelId, temperatureMaxAbsK, velocityMaxAbsMS, pressureMaxAbsPa }, signal, onUpdate) {
				const validationThresholds = { ...(temperatureMaxAbsK !== undefined ? { T: { maxAbs: temperatureMaxAbsK } } : {}),
					...(velocityMaxAbsMS !== undefined ? { U: { maxAbs: velocityMaxAbsMS } } : {}),
					...(pressureMaxAbsPa !== undefined ? { p: { maxAbs: pressureMaxAbsPa }, p_rgh: { maxAbs: pressureMaxAbsPa } } : {}) };
				const result = await trainAccelerationModel(project, { manifestFile: manifestPath, modelId, signal, ...topologyRuntime,
					...(Object.keys(validationThresholds).length ? { settings: { validationThresholds } } : {}),
					onProgress: event => onUpdate?.(reply(`Model training: ${event.phase}\n${JSON.stringify(event.details)}`)) });
				return reply(`Training completed; held-out validation ${result.validation.passed ? "passed" : "failed; the model cannot be enabled yet"}.\n${JSON.stringify(result, null, 2)}`, result);
			},
		}),
		defineTool({ name: "validate_acceleration_model", label: "Validate field model",
			description: "使用明确留出的样本再次验证现有场模型，不重训权重。报告场误差、适用域及失败原因；失败会撤下对应活动版本。不同优化轨迹或几何族必须整体留出，不能随机拆相邻迭代冒充独立验证。",
			parameters: Type.Object({ manifestPath: path(), modelId: id(), version: Type.Optional(id()) }, { additionalProperties: false }),
			async execute(_id, { manifestPath, modelId, version }, signal, onUpdate) {
				const result = await validateAccelerationModel(project, { manifestFile: manifestPath, modelId, version, signal, ...topologyRuntime,
					onProgress: event => onUpdate?.(reply(`Model validation: ${event.phase}\n${JSON.stringify(event.details)}`)) });
				return reply(JSON.stringify(result, null, 2), result);
			},
		}),
		defineTool({ name: "run_acceleration_benchmark", label: "Compare full solve time",
			description: "在同一已确认稳态设置上配对运行fresh和history/model初始化；每对都独立严格划网、求解和归档。默认3对，检查温度/压降终态一致性及完整耗时，回退fresh不得算加速成功。先显示原生计算预算确认卡。训练成本及回本次数单独报告；结果只覆盖本工况。",
			parameters: Type.Object({ mode: Type.Enum(["history", "model"]), modelId: Type.Optional(id()), familyId: Type.Optional(id()),
				repeats: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })), temperatureK: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 10 })),
				pressurePercent: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 10 })) }, { additionalProperties: false }),
			async execute(_id, params, signal, onUpdate) {
				if (params.mode !== "model" && (params.modelId || params.familyId)) throw new Error("modelId and familyId are accepted only with paired model benchmarks.");
				const spec = state.spec();
				if (!spec || !state.isConfirmed()) throw new Error("Confirm the complete steady simulation setup before running a paired benchmark.");
				if (spec.physics.time.kind !== "steady") throw new Error("Paired warm-start benchmarks currently support steady simulations only.");
				const frozenHash = state.hash(), repeats = params.repeats ?? 3;
				let trainingMs = 0;
				if (params.mode === "model") {
					if (!params.modelId) throw new Error("Model benchmarks require modelId.");
					const active = validatedModel(project, params.modelId); trainingMs = (active.version.trainingSeconds ?? 0) * 1000;
				}
				const resources = await engine.estimateResources(spec);
				if (!resources.fitsBudget) throw new Error("The current mesh exceeds the local computation budget.");
				const decision = await ui.reviewSpec(spec, `Run ${repeats} pairs (${repeats * 2} 3D solves) with the same setup; estimated time ${resources.runtimeMinutes.map(v => Math.ceil(v * repeats * 2)).join("–")} minutes.\nFinal temperature-difference limit ${params.temperatureK ?? 0.1} K; pressure-drop difference limit ${params.pressurePercent ?? 1}%.\nTiming includes Case generation, meshing, initialization, solving, verification, and archiving. Fewer than 3 pairs support exploratory results only.`);
				if (!decision.confirmed || signal?.aborted) return reply("The paired benchmark did not start.", { cancelled: true });
				if (state.hash() !== frozenHash) throw new Error("The setup changed during review. Prepare the benchmark again.");
				const benchmark = await runAccelerationBenchmark(engine, project, { taskId: workflow?.taskId ?? "standalone", spec,
					initialization: params.mode === "model" ? { kind: "model", modelId: params.modelId!, ...(params.familyId ? { familyId: params.familyId } : {}) } : { kind: "history", allowMapping: true },
					repeats, temperatureK: params.temperatureK, pressurePercent: params.pressurePercent, trainingMs }, { signal,
					onProgress: record => { const latest = record.runs.at(-1); onUpdate?.(reply(`Paired benchmark ${record.id}: ${latest ? `pair ${latest.pair + 1}, ${latest.arm}, ${latest.state}` : "preparing"}`)); } });
				return reply(JSON.stringify(benchmark, null, 2), { benchmark });
			},
		}),
	];
}
