import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ProjectState } from "../../../agent/project-state.ts";
import { createContinuationDraftGuard, type SimulationContinuation } from "../../../agent/simulation-continuation.ts";
import type { CaseMeta } from "../../../engine/analysis.ts";
import { caseDirectory } from "../../../engine/case-directory.ts";
import type { Engines } from "../../../engine/engines.ts";
import type { RunState } from "../../../engine/types.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
import { CollaborationError, type CandidateResult, type RequestBinding, type RequestSnapshot } from "../../../collaboration/contracts.ts";
import type { ContinuationIntent, ContinuationRecord, ContinuationUpdate } from "../../../collaboration/continuation.ts";
import type { AdoptionIntent } from "../../../collaboration/decision.ts";
import { hashJson } from "../../../collaboration/json.ts";
import type { openCollaboration } from "../../../collaboration/service.ts";
import type { ValidationResult } from "../../../collaboration/validation/contracts.ts";
import type { CollaborationTarget } from "../../shared/collaboration.ts";
import { promptHash } from "../attachment-prompt.ts";
import { assertCadPlan, assertCadRevisionArtifact } from "./cad-adoption.ts";

type Service = ReturnType<typeof openCollaboration>;
type Update = ContinuationUpdate extends infer Entry ? Entry extends ContinuationUpdate ? Omit<Entry, "resultId" | "attemptId" | "recordedAt"> : never : never;
type TerminalRun = NonNullable<ContinuationRecord["runState"]>;
const running = new Set<RunState>(["queued", "meshing", "running"]);

export interface LocalContinuationRequest {
	target: CollaborationTarget;
	binding: RequestBinding;
	adoption: AdoptionIntent;
	candidate: CandidateResult;
	validation: ValidationResult;
	service: Service;
	instructions: string;
	shared: RequestSnapshot["shared"];
	previousAttemptId?: string;
}

export interface LocalContinuationHost {
	assertReady(target: CollaborationTarget): void;
	start(request: LocalContinuationRequest): void;
	isActive(attemptId: string): boolean;
}

interface ActiveTask {
	session: AgentSession;
	state: ProjectState;
	engine: Engines;
	checkpointRun(runId: string): void;
	onPromptStarted(text: string): void;
	onSettled(): void;
	notice(message: string): void;
}

function instruction(request: LocalContinuationRequest, attemptId: string): string {
	const revision = request.validation.validation.changes.find(change => change.kind === "cadRevision");
	return [
		`Continue the adopted ThermalSim candidate ${request.adoption.resultId} in this task. Continuation ${attemptId}.`,
		`Handoff ${request.binding.requestId}, revision ${request.binding.requestRevision}. The local explanation.md for this result has SHA-256 ${request.validation.manifest.files["explanation.md"]}. The recorded changes below are values to retain.`,
		revision
			? `The STEP revision ${revision.file} (SHA-256 ${revision.sha256}) and all mappings have been selected in ThermalSim. Use get_spec to read the setup. Keep it unchanged and use choose_mesh for the new revision.`
			: `${JSON.stringify(request.validation.validation.changes)}\n\nCall get_spec. Preserve all adopted values and their targets. Complete missing setup only from explicit local instructions or ask the user for missing physical inputs. Use choose_mesh, even for parametric geometry.`,
		"Then use review_spec, estimate_resources, generate_case and mesh_case. Start at most one run with run_solver after all gates pass. If the user stops or asks for changes, end the turn. Once the solver starts, report the run ID and end the turn. ThermalSim will wait for and verify the saved results.",
		...(request.previousAttemptId ? [`The previous continuation ${request.previousAttemptId} ended before a solver launch. Follow the corrected instructions below.`] : []),
		...(request.instructions ? [`Local setup instructions from the user:\n${request.instructions}`] : []),
	].join("\n\n");
}

function textOf(content: unknown): string {
	return typeof content === "string" ? content : Array.isArray(content)
		? content.filter(part => part?.type === "text").map(part => part.text).join("") : "";
}

function persistedPrompt(session: AgentSession, expectedHash: string): boolean {
	const file = session.sessionManager.getSessionFile();
	if (!file || realpathSync(file) !== file) throw new Error("The original task transcript is unavailable.");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw new Error("The original task transcript is unavailable.");
		const text = readFileSync(fd, "utf8");
		for (const line of text.trimEnd().split("\n")) {
			const entry = JSON.parse(line);
			if (entry.type !== "message" || entry.message?.role !== "user") continue;
			if (promptHash(textOf(entry.message.content)) !== expectedHash) continue;
			fsyncSync(fd);
			return true;
		}
		return false;
	} finally { closeSync(fd); }
}

function write(request: LocalContinuationRequest, intent: ContinuationIntent, change: Update): ContinuationRecord {
	return request.service.recordContinuation(request.binding, {
		...change, resultId: intent.resultId, attemptId: intent.attemptId, recordedAt: new Date().toISOString(),
	});
}

export class TaskContinuation {
	private attempt?: { intent: ContinuationIntent; tools: SimulationContinuation; stop(): Promise<void>; done?: Promise<void> };

	tools = () => this.attempt?.tools;
	isActive = (attemptId: string) => this.attempt?.intent.attemptId === attemptId;
	settled = () => this.attempt?.done;
	stop = () => this.attempt?.stop();

	start(request: LocalContinuationRequest, task: ActiveTask): void {
		if (this.attempt) throw new CollaborationError("HOST_BUSY");
		if (request.previousAttemptId && !request.instructions.trim()) throw new Error("Enter the corrected instructions before continuing.");
		const attemptId = randomUUID();
		const text = instruction(request, attemptId);
		const intent: ContinuationIntent = {
			attemptId, resultId: request.adoption.resultId, adoptionId: request.adoption.adoptionId,
			promptHash: promptHash(text), createdAt: new Date().toISOString(),
			...(request.previousAttemptId ? { previousAttemptId: request.previousAttemptId } : {}),
		};
		const changes = request.validation.validation.changes;
		const revision = changes.find(change => change.kind === "cadRevision");
		const checkDraft = createContinuationDraftGuard(task.state.draft, changes);
		const checkArtifact = () => { if (revision) assertCadRevisionArtifact(task.state.projectDir, request.candidate, revision); };
		checkArtifact();
		let record = request.service.recordContinuation(request.binding, { kind: "continuation_intent", intent });
		// A previous prompt can have approved the same draft before it failed.
		task.state.restoreDraft(task.state.draft, revision && request.previousAttemptId ? undefined : task.state.caseDir);
		let stopped = false;
		let startedRun: string | undefined;
		const save = (change: Update) => { record = write(request, intent, change); };
		const ensurePrompt = () => {
			if (record.promptSaved) return;
			if (!persistedPrompt(task.session, intent.promptHash)) throw new Error("The continuation prompt could not be verified in the original transcript.");
			save({ kind: "continuation_prompt" });
		};
		const tools: SimulationContinuation = {
			caseKey: attemptId,
			...(revision ? { fixedCadSetup: true, cadRevision: revision } : {}),
			assertDraft(draft) {
				checkDraft(draft);
				checkArtifact();
			},
			onStage(stage) {
				checkArtifact();
				ensurePrompt();
				if (!record.claim && stage !== "run_solver" && stage !== "verify_results" && stage !== record.stage) {
					save({ kind: "continuation_stage", stage });
				}
			},
			claimRun(dir, spec) {
				if (stopped) throw new Error("The user stopped this continuation.");
				ensurePrompt();
				const expected = caseDirectory(task.state.projectDir, spec, attemptId);
				const specHash = hashJson(spec);
				if (dir !== expected) throw new Error("The generated case does not belong to this continuation.");
				const meta = readLocalRecord(join(dir, ".thermal", "case.json")) as CaseMeta;
				if (hashJson(meta.spec) !== specHash) throw new Error("The generated case does not match this continuation's approved specification.");
				if (revision) assertCadPlan(spec, meta.plan);
				save({ kind: "continuation_claim", caseName: basename(dir), specHash });
			},
			onRunStarted(runId) {
				startedRun = runId;
				if (stopped) void task.engine.stopRun(runId).catch(() => task.notice("The solver stop could not be confirmed. Inspect the active run."));
				save({ kind: "continuation_run", runId });
			},
		};
		const attempt: NonNullable<TaskContinuation["attempt"]> = { intent, tools, async stop() {
			stopped = true;
			if (startedRun) await task.engine.stopRun(startedRun);
		} };
		this.attempt = attempt;
		attempt.done = this.run(task, text, () => record, save, ensurePrompt).catch(() => {
			task.notice("The continuation receipt could not be confirmed. Refresh the candidate to inspect the saved state.");
		}).finally(() => {
			this.attempt = undefined;
			task.onSettled();
		});
	}

	private async run(task: ActiveTask, text: string, current: () => ContinuationRecord, save: (change: Update) => void, ensurePrompt: () => void): Promise<void> {
		const session = task.session;
		const previousExecution = session.agent.toolExecution;
		session.agent.toolExecution = "sequential";
		let accepted = false;
		let dispatchError = false;
		// The underlying agent awaits its listeners in registration order. The
		// session's existing listener appends the message before this runs.
		const unsubscribe = session.agent.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "user" ||
				textOf(event.message.content) !== text || current().promptSaved) return;
			try { ensurePrompt(); }
			catch {
				// Tools that mutate the setup still require durable prompt evidence.
				// The completion path reports uncertainty if it cannot confirm it.
			}
		});
		try {
			await session.prompt(text, { expandPromptTemplates: false, preflightResult: disposition => {
				if (disposition === "started") {
					accepted = true;
					task.onPromptStarted(text);
				}
			} });
		} catch { dispatchError = true; }
		finally {
			unsubscribe();
			session.agent.toolExecution = previousExecution;
		}

		if (current().runId) {
			const runId = current().runId!;
			let runState: TerminalRun | undefined;
			try {
				const status = await task.engine.waitForRun(runId);
				if (running.has(status.state)) throw new Error("The run did not reach a terminal state.");
				runState = status.state as TerminalRun;
				const checks = await task.engine.verify(runId);
				const persisted = savedContinuationRun(task.state.projectDir, current());
				if (!persisted || persisted.state !== runState) throw new Error("The final run was not saved.");
				task.checkpointRun(runId);
				const failures = checks.filter(check => check.status === "fail");
				if (runState === "converged" && failures.length === 0) save({ kind: "continuation_finished", outcome: "finished", runState });
				else save({ kind: "continuation_finished", outcome: "failed", runState,
					message: failures.length ? `Solver checks failed: ${failures.map(check => check.name).join(", ")}`.slice(0, 1000) : `Solver ended in state ${runState}.` });
			} catch {
				// An append can fail after rename. Leave reconciliation to a read of the durable log.
				if (current().finished) throw new Error("Could not confirm the saved run receipt.");
				save({ kind: "continuation_finished", outcome: "uncertain", runState, message: "The solver result or its verification could not be confirmed. Inspect the saved run." });
			}
			return;
		}
		if (current().claim) {
			save({ kind: "continuation_finished", outcome: "uncertain", message: "ThermalSim could not confirm whether the solver started. Inspect the case before starting another simulation." });
			return;
		}
		if (accepted && !current().promptSaved) {
			try { ensurePrompt(); }
			catch {
				save({ kind: "continuation_finished", outcome: "uncertain", message: "ThermalSim could not confirm whether the continuation instruction was saved. Inspect the original task before starting another simulation." });
				return;
			}
		}
		if (!accepted && !current().promptSaved) {
			save({ kind: "continuation_finished", outcome: "failed", retryable: true, message: "Pi did not accept the continuation instruction. Check the model configuration and retry explicitly." });
		} else {
			save({ kind: "continuation_finished", outcome: "failed", message: dispatchError
				? "The continuation stopped before a run was linked. Inspect the original task for details."
				: "The continuation ended before launching the solver. Inspect the original task for missing inputs, declined approvals, or tool errors." });
		}
	}
}

function readLocalRecord(file: string): unknown {
	const stat = lstatSync(file);
	if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || realpathSync(file) !== file) throw new Error("The run record is unavailable.");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const record = JSON.parse(readFileSync(fd, "utf8"));
		fsyncSync(fd);
		return record;
	} finally { closeSync(fd); }
}

function readCaseSpecHash(caseDir: string): string {
	const { spec } = readLocalRecord(join(caseDir, ".thermal", "case.json")) as { spec: SimulationSpec };
	return hashJson(spec);
}

/** Reopen only an already allocated case with matching native run metadata and exact spec. */
export function savedContinuationRun(projectDir: string, record: ContinuationRecord): { runId: string; state: TerminalRun } | undefined {
	const claim = record.claim;
	if (!claim) return undefined;
	const dir = join(projectDir, "cases", claim.caseName);
	try {
		const { runId, state } = readLocalRecord(join(dir, ".thermal", "run.json")) as { runId: unknown; state: TerminalRun };
		if (readCaseSpecHash(dir) !== claim.specHash || typeof runId !== "string" || !runId.startsWith(`${claim.caseName}@`) ||
			!/^[0-9]{1,16}$/.test(runId.slice(claim.caseName.length + 1)) || (record.runId && record.runId !== runId) ||
			!["converged", "stopped", "diverged", "failed"].includes(state)) return undefined;
		return { runId, state };
	} catch { return undefined; }
}
