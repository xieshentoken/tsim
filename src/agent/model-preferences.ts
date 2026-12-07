/** Model capability discovery and durable per-provider/model effort preferences. */
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import type { Model, Api } from "@earendil-works/pi-ai";
import type { AgentSession, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { EffortLevel, ModelInfo } from "../app/shared/model-settings.ts";

export function modelInfo(model: Model<Api>, settings: SettingsManager): ModelInfo {
	const saved = settings.getModelThinkingLevel(model.provider, model.id);
	return {
		provider:model.provider, id:model.id, name:model.name ?? model.id,
		reasoning:model.reasoning, supportedEfforts:getSupportedThinkingLevels(model),
		effort:saved === undefined ? undefined : clampThinkingLevel(model, saved), contextWindow:model.contextWindow,
	};
}

export function sessionModelState(session: AgentSession) {
	const model = session.model?.provider !== "unknown" ? session.model : undefined;
	return {
		model:model ? {...modelInfo(model, session.settingsManager), effort:session.thinkingLevel} : undefined,
		contextUsage:model ? session.getContextUsage() : undefined,
	};
}

export async function selectModelConfiguration(agent: { session: AgentSession; modelRuntime: ModelRuntime }, provider: string, id: string, effort?: EffortLevel) {
	if (typeof provider !== "string" || typeof id !== "string") throw new Error("Invalid model selection.");
	const model = agent.modelRuntime.getModel(provider, id);
	if (!model) throw new Error(`Unknown model ${provider}/${id}.`);
	if (effort !== undefined && !getSupportedThinkingLevels(model).includes(effort)) throw new Error(`Thinking effort '${String(effort)}' is not supported by ${model.name}.`);
	const { session } = agent;
	// An explicit selection is also the default for new/empty conversations.
	await session.setModel(model, {persist:true});
	if (effort !== undefined) session.setThinkingLevel(effort);
	const settings = session.settingsManager;
	settings.setModelThinkingLevel(provider, id, session.thinkingLevel);
	await settings.flush();
	const errors = settings.drainErrors();
	if (errors.length) throw new Error(`The model is selected, but its preferences could not be saved: ${errors.map(e => e.error.message).join("; ")}`);
}
