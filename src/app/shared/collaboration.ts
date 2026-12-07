import type { TaskInfo } from "../../agent/task-store.ts";
import type { cadContacts, CadMapping } from "../../collaboration/cad-mapping.ts";
import type { CandidateResult, DraftInput, RequestBinding, RequestSnapshot } from "../../collaboration/contracts.ts";
import type { ValidationReport, ValidationResult } from "../../collaboration/validation/contracts.ts";
import type { ContinuationStage } from "../../collaboration/continuation.ts";
import type { RunState } from "../../engine/types.ts";
import type { ChatAttachment } from "./attachments.ts";
import type { ChatGPTConnectionAction, ChatGPTConnectionResult } from "./chatgpt-connection-actions.ts";

export interface CollaborationTarget { project: string; taskId: string }
export type CollaborationTargetState = "active" | "inactive" | "archived" | "deleted";
export type CollaborationSettingKind = DraftInput["shared"]["settings"][number]["kind"];
export interface CollaborationSettingChoice { kind: CollaborationSettingKind; id: string }
export interface CollaborationOptions {
	settings: Array<CollaborationSettingChoice & { label: string; value: string }>;
	materials: Array<{ id: string; name: string }>;
	references: ChatAttachment[];
}
export interface CollaborationSelection {
	target: CollaborationTarget;
	kind: DraftInput["kind"];
	instructions: string;
	settings: CollaborationSettingChoice[];
	materialIds: string[];
	references: Array<{ id: string; startCharacter: number; maxCharacters: number }>;
	revise?: RequestBinding;
}

export interface ChatGPTConnectionConfig {
	tunnelId: string;
	resourceUrl: string;
	issuer: string;
	ownerSubject: string;
	clientId: string;
	externalMcpUrl?: string;
	externalLoopbackPort?: number;
}
export type CollaborationConfig = ({ destination: "home" } | { destination: "conversation"; conversationUrl: string }) & {
	remote?: ChatGPTConnectionConfig;
};
export interface AutomaticStepStatus {
	state: "ready" | "downloading" | "received" | "failed";
	detail?: string;
	resultId?: string;
}
export interface BrowserStepState {
	nonce: string;
	status: "prepared" | "uploading" | "uncertain" | "awaitingReturn" | "receiving" | "received" | "failed" | "cancelled" | "expired";
	source: { sizeBytes: number; sha256: string };
	target?: { url: string; profile: string };
	expiresAt?: number;
	candidate?: { sizeBytes: number; sha256: string; resultId: string };
	detail?: string;
}
export interface CollaborationConnection {
	config?: CollaborationConfig;
	status: "unconfigured" | "disconnected" | "starting" | "awaitingAuthorization" | "connected" | "error";
	message?: string;
	shared?: {
		requestId: string;
		requestRevision: number;
		autoStep?: { sourceSha256: string; sourceSizeBytes: number };
		autoStepStatus?: AutomaticStepStatus;
	};
}
export interface CollaborationOverview {
	connection: CollaborationConnection;
	project: string;
	activeId: string;
	tasks: TaskInfo[];
	options: CollaborationOptions;
}
export interface CollaborationPreview {
	id: string;
	draft: DraftInput;
	baseFingerprint: string;
}
export interface CollaborationRequestItem {
	binding: RequestBinding;
	kind: DraftInput["kind"];
	createdAt: string;
	status: "draft" | "published" | "closed" | "cancelled";
	candidateCount: number;
}
export interface CollaborationRequestPage { requests: CollaborationRequestItem[]; nextOffset?: number }
export type CollaborationDecision = "none" | "applying" | "applied" | "uncertain" | "rejected";
export interface CollaborationCandidateItem {
	resultId: string;
	revision: number;
	kind: CandidateResult["proposal"]["kind"];
	receivedAt: string;
	validation?: ValidationReport["status"];
	decision: CollaborationDecision;
}
export interface CollaborationDetails {
	request: CollaborationRequestItem;
	snapshot: RequestSnapshot;
	revisions: Array<{ revision: number; createdAt: string; contentHash: string }>;
	targetState: CollaborationTargetState;
	candidates: CollaborationCandidateItem[];
	blockedReason?: string;
	cadSourceAvailable?: boolean;
	cadAutomaticStep?: { state: "available"; sizeBytes: number } | { state: "tooLarge"; sizeBytes: number; limit: "file" | "encoded" };
}
export interface CollaborationResult {
	candidate: CandidateResult;
	adoptionBlockedReason?: string;
	validation?: ValidationResult;
	cadMaterials?: Array<{ id: string; name: string }>;
	cadContacts?: ReturnType<typeof cadContacts>;
	decision: CollaborationDecision;
	continuationBlockedReason?: string;
	continuation?: {
		attemptId: string;
		status: "pending" | "started" | "completed" | "failed" | "uncertain";
		stage: ContinuationStage;
		active?: boolean;
		message?: string;
		runId?: string;
		runState?: RunState;
		runAvailable?: boolean;
		retryable?: boolean;
		canCorrect?: boolean;
	};
}
export interface BrowserCadModelImport {
	path: string;
	units: "m" | "mm" | "um";
	sha256: string;
	sizeBytes: number;
	reused: boolean;
}
export interface CollaborationApi {
	overview(): Promise<CollaborationOverview>;
	connectionState(): Promise<CollaborationConnection>;
	connectionCommand(action: ChatGPTConnectionAction): Promise<ChatGPTConnectionResult>;
	configure(config: CollaborationConfig): Promise<CollaborationConnection>;
	connect(runtimeKey: string): Promise<CollaborationConnection>;
	disconnect(): Promise<CollaborationConnection>;
	shareConnection(target: CollaborationTarget, binding: RequestBinding, allowAutomaticStep?: boolean): Promise<CollaborationConnection>;
	clearConnectionShare(): Promise<CollaborationConnection>;
	openChatGPT(): Promise<void>;
	preview(selection: CollaborationSelection): Promise<CollaborationPreview>;
	publish(previewId: string): Promise<RequestBinding>;
	publishSavedDraft(target: CollaborationTarget, binding: RequestBinding): Promise<RequestBinding>;
	list(target: CollaborationTarget, offset?: number): Promise<CollaborationRequestPage>;
	details(target: CollaborationTarget, requestId: string): Promise<CollaborationDetails>;
	result(target: CollaborationTarget, requestId: string, resultId: string): Promise<CollaborationResult>;
	validate(target: CollaborationTarget, binding: RequestBinding, resultId: string): Promise<ValidationResult>;
	importCad(target: CollaborationTarget, binding: RequestBinding, resultId: string): Promise<ValidationResult | undefined>;
	importBrowserCadModel(target: CollaborationTarget, binding: RequestBinding, resultId: string): Promise<BrowserCadModelImport>;
	saveCadSource(target: CollaborationTarget, binding: RequestBinding): Promise<boolean>;
	browserStepPreview(target: CollaborationTarget, binding: RequestBinding): Promise<{ fileName: string; sizeBytes: number; sha256: string }>;
	browserStepState(target: CollaborationTarget, binding: RequestBinding): Promise<BrowserStepState | undefined>;
	startBrowserStep(target: CollaborationTarget, binding: RequestBinding, input: { url: string; profile: string; confirmed: true }): Promise<BrowserStepState>;
	cancelBrowserStep(target: CollaborationTarget, binding: RequestBinding, nonce: string): Promise<BrowserStepState>;
	reject(target: CollaborationTarget, binding: RequestBinding, resultId: string): Promise<void>;
	adopt(target: CollaborationTarget, binding: RequestBinding, resultId: string, reviewedWarnings: boolean, mapping?: CadMapping): Promise<"applied" | "uncertain">;
	adoptAndContinue(target: CollaborationTarget, binding: RequestBinding, resultId: string, reviewedWarnings: boolean, instructions?: string, mapping?: CadMapping): Promise<void>;
	continueSimulation(target: CollaborationTarget, binding: RequestBinding, resultId: string, instructions?: string, previousAttemptId?: string): Promise<void>;
	revoke(target: CollaborationTarget, binding: RequestBinding): Promise<void>;
	copyInstructions(target: CollaborationTarget, binding: RequestBinding): Promise<void>;
}

export const collaborationChannels = {
	overview: "thermal:collaboration:overview",
	connectionState: "thermal:collaboration:connection-state",
	connectionCommand: "thermal:collaboration:connection-command",
	configure: "thermal:collaboration:configure",
	connect: "thermal:collaboration:connect",
	disconnect: "thermal:collaboration:disconnect",
	shareConnection: "thermal:collaboration:share-connection",
	clearConnectionShare: "thermal:collaboration:clear-connection-share",
	openChatGPT: "thermal:collaboration:openChatGPT",
	preview: "thermal:collaboration:preview",
	publish: "thermal:collaboration:publish",
	publishSavedDraft: "thermal:collaboration:publish-saved-draft",
	list: "thermal:collaboration:list",
	details: "thermal:collaboration:details",
	result: "thermal:collaboration:result",
	validate: "thermal:collaboration:validate",
	importCad: "thermal:collaboration:import-cad",
	importBrowserCadModel: "thermal:collaboration:import-browser-cad-model",
	saveCadSource: "thermal:collaboration:save-cad-source",
	browserStepPreview: "thermal:collaboration:browser-step-preview",
	browserStepState: "thermal:collaboration:browser-step-state",
	startBrowserStep: "thermal:collaboration:start-browser-step",
	cancelBrowserStep: "thermal:collaboration:cancel-browser-step",
	reject: "thermal:collaboration:reject",
	adopt: "thermal:collaboration:adopt",
	adoptAndContinue: "thermal:collaboration:adopt-and-continue",
	continueSimulation: "thermal:collaboration:continue-simulation",
	revoke: "thermal:collaboration:revoke",
	copyInstructions: "thermal:collaboration:copyInstructions",
} as const satisfies Record<keyof CollaborationApi, string>;
