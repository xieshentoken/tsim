/**
 * Creates the agent for one project. Runs in Electron's main process
 * (Electron 44 ships Node 24; Pi needs Node >= 22.19).
 *
 * Isolation from any Pi installed on the user's machine:
 *   - agentDir is <home>/data/agent (see src/platform/home.ts), not ~/.pi/agent
 *   - no discovered extensions, context files (AGENTS.md), prompt templates or themes
 *   - built-in tools (read, bash, edit, write) are off; the host registers its explicit tools
 */
import { join } from "node:path";
import {
	createAgentSession,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { StudyRunner } from "../engine/study.ts";
import type { UserLibrary } from "../spec/user-library.ts";
import type { AppUi, SimulationEngine } from "../engine/types.ts";
import { thermalExtension } from "./extension.ts";
import { ProjectState } from "./project-state.ts";
import type { SimulationContinuation } from "./simulation-continuation.ts";
import type { TaskWorkflowLink } from "./workflow-tools.ts";
import type { ReportService } from "../report/service.ts";
import { SYSTEM_PROMPT } from "./system-prompt.ts";
import type { CheckCaseExport } from "./case-export-tools.ts";
import { WebResearch } from "./research/service.ts";
import { ResearchSettingsStore } from "./research/settings.ts";
import { createAppResourceLoader } from "./skill-resources.ts";
import { createComputerUseTools, type ComputerUseOptions } from "./computer-use/tools.ts";
import { attachmentTools } from "./attachments/tools.ts";
import { browserStepProposalTool } from "./browser-step-tool.ts";
import type { AttachmentStore } from "./attachments/store.ts";
import type { CadPreparationControl } from "../app/shared/cad-workflow.ts";
import type { CasePreparationControl } from "../app/shared/case-preparation.ts";
import type { WorkflowDraftStore } from "./workflow-draft/store.ts";
import { chatGPTConnectionTool } from "./chatgpt-connection-tool.ts";
import type { ChatGPTConnectionControl } from "../app/shared/chatgpt-connection-actions.ts";
import { CAD_PREPARATION_TOOL, cadPreparationInterface } from "./cad-tool-interface.ts";
import { FEATURE_ENVELOPE_TOOL, FEATURE_TOOL_VERSION, SURFACE_PATCH_TOOL } from "./feature-tools.ts";
import { Value } from "typebox/value";
import type { TopologyRuntime } from "./topology-tools.ts";
import type { SpreaderRuntime } from "../engine/spreader/run.ts";
import { watchTopologyStudies } from "./topology-feedback.ts";
import { watchTopologyValidations } from "./topology-validation-feedback.ts";
import { topologyValidationRunner } from "./topology-validation-tools.ts";

function verifyCadRegistration(session: Awaited<ReturnType<typeof createAgentSession>>["session"]) {
	const registered = session.getToolDefinition(CAD_PREPARATION_TOOL);
	if (!registered || !session.getActiveToolNames().includes(CAD_PREPARATION_TOOL)) {
		throw new Error(`The current task did not activate its ${CAD_PREPARATION_TOOL} tool.`);
	}
	return cadPreparationInterface(registered.parameters);
}

function verifyFeatureRegistration(session: Awaited<ReturnType<typeof createAgentSession>>["session"]) {
	const example = { file: "cad/plate.step", marginMm: 2 };
	const preview = { envelopeEvidenceId: "11111111-1111-4111-8111-111111111111" };
	const features = [[FEATURE_ENVELOPE_TOOL, example, { ...example, marginMm: -1 }],
		[SURFACE_PATCH_TOOL, preview, { ...preview, boundsMm: {} }]] as const;
	for (const [name, input, invalid] of features) {
		const tool = session.getToolDefinition(name);
		if (!tool || !session.getActiveToolNames().includes(name) || !Value.Check(tool.parameters, input) || Value.Check(tool.parameters, invalid)) {
			throw new Error(`The current task registered an incompatible ${name} interface for CAD feature tools v${FEATURE_TOOL_VERSION}.`);
		}
	}
	return { version: FEATURE_TOOL_VERSION, tools: features.map(([name]) => name) };
}

export interface ThermalAgentOptions {
	projectDir: string;
	sessionManager?: SessionManager;
	state?: ProjectState;
	/** Pi's config folder: models.json, auth.json, settings. */
	agentDir: string;
	/** Bundled application skills; the loader also permits agentDir/skills. */
	skillsDir: string;
	/** Pinned ESI release, e.g. "v2512". */
	runtimeVersion: string;
	engine: SimulationEngine;
	ui: AppUi;
	/** Runs variants of a confirmed spec; without it the study tools explain they are unavailable. */
	studies?: StudyRunner;
	/** The user's material library, shared by all projects. */
	materials?: UserLibrary;
	checkCaseExport?: CheckCaseExport;
	simulationContinuation?: () => SimulationContinuation | undefined;
	attachments?: AttachmentStore;
	workflowDraft?: WorkflowDraftStore;
	cadWorkflow?: CadPreparationControl;
	casePreparation?: CasePreparationControl;
	/** The task's decision log and workflow state (workflow_status, record_decision). */
	workflow?: TaskWorkflowLink;
	diagnoseCurrentCase?: () => import("../engine/foam/failure-diagnosis.ts").OpenFoamDiagnosis | undefined;
	/** Reports of this project's runs and studies (draft_report, generate_report). */
	reports?: ReportService;
	proposeBrowserStep?: Parameters<typeof browserStepProposalTool>[0];
	chatGPTConnection?: ChatGPTConnectionControl;
	/** App-owned computer-use worker and helper. Omitted in thermal-only SDK consumers. */
	computerUse?: Omit<ComputerUseOptions, "projectDir" | "agentDir">;
	topologyRuntime?: TopologyRuntime;
	spreader?: { runtime: SpreaderRuntime; examplesDir: string };
	onTopologyNotice?: (text: string) => void;
}

export async function createThermalAgent(opts: ThermalAgentOptions) {
	const { agentDir } = opts;
	const cwd = opts.projectDir;

	// models.json and auth.json here are what the app's "Models" settings page edits.
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		modelsStorePath: join(agentDir, "models-store.json"),
	});
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const state = opts.state ?? new ProjectState(cwd, opts.runtimeVersion);
	let topologyWatch: ReturnType<typeof watchTopologyStudies> | undefined;
	let validationWatch: ReturnType<typeof watchTopologyValidations> | undefined;

	const computerUse = opts.computerUse ? await createComputerUseTools({ ...opts.computerUse, projectDir: cwd, agentDir }) : undefined;
	const resourceLoader = createAppResourceLoader({
		cwd,
		agentDir,
		skillsDir: opts.skillsDir,
		extensionFactories: [thermalExtension({
			engine: opts.engine, ui: opts.ui, state, studies: opts.studies, materials: opts.materials,
			checkCaseExport: opts.checkCaseExport, simulationContinuation: opts.simulationContinuation, workflowDraft: opts.workflowDraft, cadWorkflow: opts.cadWorkflow,
			casePreparation: opts.casePreparation, workflow: opts.workflow, reports: opts.reports, diagnoseCurrentCase: opts.diagnoseCurrentCase,
			topologyRuntime: opts.topologyRuntime,
			spreader: opts.spreader,
			onTopologyStudyStarted: runId => topologyWatch?.track(runId),
			onTopologyValidationStarted: () => { void validationWatch?.check(); },
			...(opts.attachments ? { sentText: (id: string, path?: string) => opts.attachments!.readSentSource(id, path) } : {}),
			research: new WebResearch(new ResearchSettingsStore(join(agentDir, "web-research.json"))),
			additionalTools: () => [...resourceLoader.skillTools(), ...(opts.attachments ? attachmentTools(opts.attachments) : []),
				...(opts.chatGPTConnection ? [chatGPTConnectionTool(opts.chatGPTConnection)] : []),
				...(opts.proposeBrowserStep ? [browserStepProposalTool(opts.proposeBrowserStep)] : []), ...(computerUse?.tools ?? [])],
		})],
		systemPrompt: SYSTEM_PROMPT,
	});
	try {
		await resourceLoader.reload();
		const extensionErrors = resourceLoader.getExtensions().errors;
		if (extensionErrors.length) throw new Error(`Application tool registration failed: ${extensionErrors.map(item => item.error).join("; ")}`);

		const { session, modelFallbackMessage } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			settingsManager,
			resourceLoader,
			noTools: "builtin",
			sessionManager: opts.sessionManager ?? SessionManager.continueRecent(cwd, join(cwd, ".thermal", "sessions")),
		});
		let cadInterface: ReturnType<typeof verifyCadRegistration>;
		let featureInterface: ReturnType<typeof verifyFeatureRegistration>;
		try {
			cadInterface = verifyCadRegistration(session);
			featureInterface = verifyFeatureRegistration(session);
		}
		catch (error) { session.dispose(); throw error; }
		const cadSkill = resourceLoader.checkCadPreparationSkill(cadInterface);
		topologyWatch = watchTopologyStudies(session, cwd, opts.workflow?.taskId ?? "standalone", opts.onTopologyNotice);
		validationWatch = watchTopologyValidations(session, topologyValidationRunner(opts.engine, cwd), opts.workflow?.taskId ?? "standalone", opts.onTopologyNotice);
		opts.cadWorkflow?.bindConversation?.(session.sessionManager);
		// A saved per-model preference takes precedence over an older conversation entry.
		if (session.model) {
			const effort = settingsManager.getModelThinkingLevel(session.model.provider, session.model.id);
			if (effort !== undefined) session.setThinkingLevel(effort);
		}

		return {
			session, state, modelRuntime, modelFallbackMessage, computerUse: !!computerUse, cadInterface, cadSkill, featureInterface,
			async dispose() {
				topologyWatch?.dispose();
				validationWatch?.dispose();
				try { await session.abort(); }
				finally {
					try { await computerUse?.dispose(); }
					finally { session.dispose(); }
				}
			},
		};
	} catch (error) {
		topologyWatch?.dispose();
		validationWatch?.dispose();
		await computerUse?.dispose();
		throw error;
	}
}
