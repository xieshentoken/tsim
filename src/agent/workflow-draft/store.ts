import { basename } from "node:path";
import { projectStepFile } from "../../engine/cad/project-diagnostics.ts";
import { inspectedSource } from "../../engine/cad/inspection-cache.ts";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Value } from "typebox/value";
import type {
	SimulationWorkflowDraft, WorkflowField, WorkflowFieldCandidate, WorkflowModel, WorkflowModelOption,
} from "../../app/shared/workflow-draft.ts";
import type { AttachmentStore } from "../attachments/store.ts";
import { includesValue, normalizedQuote, verifyExcerpt } from "./evidence.ts";
import { DraftUpdate, ModelSelection, PersistedDraft } from "./schema.ts";

type SourceIdentity = Pick<WorkflowModelOption, "attachmentId" | "memberPath">;
type UserEvidence = { id: string; text: string };
type SourceReader = (identity: SourceIdentity) => ReturnType<AttachmentStore["readSentSource"]>;
type CandidateInput = DraftUpdate["fields"][number]["candidates"][number];
const defaultTitle = "Simulation workflow";
const maxDraftBytes = 512 * 1024;
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const isStep = (extension: string) => /^\.?(?:step|stp)$/i.test(extension);
const identityKey = (source: SourceIdentity) => JSON.stringify([source.attachmentId, source.memberPath]);

function statusOf(candidates: WorkflowFieldCandidate[]): WorkflowField["status"] {
	if (candidates.length === 0) return "missing";
	const distinct = new Set(candidates.map(candidate => JSON.stringify([candidate.value, candidate.unit ?? ""])));
	return distinct.size > 1 ? "conflict" : "draft";
}

function readDraftFile(path: string): unknown {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxDraftBytes) throw new Error("The workflow draft file is linked or oversized.");
		const bytes = Buffer.alloc(stat.size + 1);
		let length = 0;
		while (length < bytes.length) {
			const count = readSync(fd, bytes, length, bytes.length - length, null);
			if (count === 0) break;
			length += count;
		}
		if (length !== stat.size) throw new Error("The workflow draft changed while it was being read.");
		return JSON.parse(bytes.toString("utf8", 0, length));
	} finally {
		closeSync(fd);
	}
}

async function verifiedCandidate(input: CandidateInput, readSource: SourceReader, messages: readonly UserEvidence[]): Promise<WorkflowFieldCandidate> {
	const candidate: WorkflowFieldCandidate = {
		kind: input.kind,
		value: typeof input.value === "string" ? normalizedQuote(input.value) : input.value,
		...(input.unit !== undefined ? { unit: normalizedQuote(input.unit) } : {}),
		...(input.note !== undefined ? { note: normalizedQuote(input.note) } : {}),
	};
	if (input.kind === "user") {
		const quote = normalizedQuote(input.userQuote);
		const message = messages.find(message => normalizedQuote(message.text).includes(quote));
		if (!message || !includesValue(quote, candidate.value)) {
			throw new Error("A user-provided value must appear in a literal quotation from a user message in this task.");
		}
		return { ...candidate, userMessage: { id: message.id, quote } };
	}
	if (!input.citation) return candidate;
	const { attachmentId, memberPath, quote, locator } = input.citation;
	const source = await readSource(input.citation);
	if (!source.text) throw new Error("The cited file has no readable extracted text.");
	const label = verifyExcerpt(source.text, source.extension, locator, quote, candidate.value);
	return {
		...candidate,
		source: { attachmentId, ...(memberPath ? { memberPath } : {}), fileName: source.name, sha256: source.sha256, locator: label, quote: normalizedQuote(quote) },
	};
}

/** Task-local staging for discussion. Never applies a project spec or starts a run. */
export class WorkflowDraftStore {
	private readonly projectDir: string;
	private readonly attachments: AttachmentStore;
	private readonly beforeModelChange?: (draft: SimulationWorkflowDraft) => void;
	readonly taskId: string;

	constructor(projectDir: string, attachments: AttachmentStore, beforeModelChange?: (draft: SimulationWorkflowDraft) => void) {
		this.projectDir = realpathSync(projectDir);
		this.attachments = attachments;
		this.beforeModelChange = beforeModelChange;
		this.taskId = attachments.taskId;
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(this.taskId)) throw new Error("Invalid workflow task ID.");
	}

	get(): SimulationWorkflowDraft {
		const empty: SimulationWorkflowDraft = { version: 1, taskId: this.taskId, revision: 0, title: defaultTitle, fields: [] };
		const directory = this.directory(false);
		if (!directory) return empty;
		const path = join(directory, this.taskId + ".json");
		try {
			const saved = readDraftFile(path);
			if (!Value.Check(PersistedDraft, saved) || saved.taskId !== this.taskId ||
				new Set(saved.fields.map(field => field.key)).size !== saved.fields.length ||
				saved.fields.some(field => field.status !== statusOf(field.candidates))) {
				throw new Error("The saved workflow draft is invalid.");
			}
			return saved;
		} catch (error) {
			if (isMissing(error)) return empty;
			throw error;
		}
	}

	readSentJson(attachmentId: string, maxBytes: number) {
		return this.attachments.readSentJson(attachmentId, maxBytes);
	}

	listModels(signal?: AbortSignal): WorkflowModelOption[] {
		signal?.throwIfAborted();
		const models: WorkflowModelOption[] = [];
		for (const attachment of this.attachments.listSent()) {
			signal?.throwIfAborted();
			if (attachment.geometry && isStep(attachment.extension)) {
				models.push({ attachmentId: attachment.id, name: attachment.name, bytes: attachment.bytes, ...attachment.geometry });
			}
			if (!attachment.collection) continue;
			for (const file of this.attachments.listStepMembers(attachment.id)) {
				models.push({ attachmentId: attachment.id, memberPath: file.path, name: file.path, sha256: file.sha256, bytes: file.bytes });
			}
		}
		return models;
	}

	async selectModel(input: ModelSelection, signal?: AbortSignal): Promise<SimulationWorkflowDraft> {
		if (!Value.Check(ModelSelection, input)) throw new Error("Select a valid sent STEP attachment or package member from this task.");
		const current = this.atRevision(input.revision);
		const model = await this.readModel(input, this.sourceReader(signal));
		return this.saveModel(current, model, signal);
	}

	/** GUI intake binds local bytes without pretending the file was sent in chat. */
	async selectLocalModel(input: { revision: number; file: string; name?: string; sha256?: string }, signal?: AbortSignal): Promise<SimulationWorkflowDraft> {
		const current = this.atRevision(input.revision);
		const source = await inspectedSource(projectStepFile(this.projectDir, input.file), signal);
		if (source.size <= 0 || (input.sha256 && input.sha256 !== source.sha256)) throw new Error("The selected STEP changed. Select the current file again.");
		const model: WorkflowModel = { origin: "gui", attachmentId: `gui_${source.sha256.slice(0, 40)}`, name: input.name ?? basename(input.file), projectFile: input.file, sha256: source.sha256, bytes: source.size };
		return this.saveModel(current, model, signal);
	}

	private async saveModel(current: SimulationWorkflowDraft, model: WorkflowModel, signal?: AbortSignal) {
		signal?.throwIfAborted();
		this.atRevision(current.revision);
		if (current.model?.sha256 === model.sha256) {
			await this.verifyModel(signal);
			return this.atRevision(current.revision);
		}
		if (current.model) this.beforeModelChange?.(current);
		return this.save(current, { ...current, model }, signal);
	}

	async verifyModel(signal?: AbortSignal): Promise<WorkflowModel> {
		const { model } = this.get();
		if (!model) throw new Error("Select a baseline STEP from this task before preparing the simulation.");
		if (model.origin === "gui") {
			const source = await inspectedSource(projectStepFile(this.projectDir, model.projectFile), signal);
			if (source.sha256 !== model.sha256 || source.size !== model.bytes) throw new Error("The selected STEP changed. Select and review the baseline again.");
			return model;
		}
		const verified = await this.readModel(model, this.sourceReader(signal));
		if (!isDeepStrictEqual(model, verified)) throw new Error("The selected STEP changed. Select and review the baseline again.");
		return verified;
	}

	async previewModel(option: WorkflowModelOption, signal?: AbortSignal): Promise<WorkflowModel> {
		const model = await this.readModel(option, this.sourceReader(signal));
		if (model.sha256 !== option.sha256 || model.bytes !== option.bytes || (option.projectFile && model.projectFile !== option.projectFile)) {
			throw new Error("The sent STEP changed since the preview was selected.");
		}
		return model;
	}

	/** Recheck source bytes on the current revision before using a reviewed draft. */
	async verifyEvidence(signal?: AbortSignal): Promise<SimulationWorkflowDraft> {
		const draft = this.get();
		if (draft.model?.origin === "gui") await this.verifyModel(signal);
		const readSource = this.sourceReader(signal);
		for (const { candidates } of draft.fields) {
			for (const { source } of candidates) {
				if (source && (await readSource(source)).sha256 !== source.sha256) {
					throw new Error("A cited file changed. Recheck the cited field before preparing the simulation.");
				}
			}
		}
		return this.atRevision(draft.revision);
	}

	async update(input: DraftUpdate, messages: readonly UserEvidence[] = [], signal?: AbortSignal): Promise<SimulationWorkflowDraft> {
		if (!Value.Check(DraftUpdate, input) || new Set(input.fields.map(field => field.key)).size !== input.fields.length) {
			throw new Error("The workflow draft update has invalid or repeated field entries.");
		}
		const current = this.atRevision(input.revision);
		const fields = new Map(current.fields.map(field => [field.key, field]));
		const readSource = this.sourceReader(signal);
		for (const field of input.fields) {
			const candidates: WorkflowFieldCandidate[] = [];
			for (const candidate of field.candidates) {
				signal?.throwIfAborted();
				candidates.push(await verifiedCandidate(candidate, readSource, messages));
			}
			fields.set(field.key, { ...field, label: normalizedQuote(field.label), candidates, status: statusOf(candidates) });
		}
		if (fields.size > 64) throw new Error("Keep at most 64 fields in the simulation draft.");
		const options = !current.model && !current.revision ? this.listModels(signal) : [];
		const model = options.length === 1 ? await this.readModel(options[0]!, readSource) : current.model;
		const next = {
			...current, ...(model ? { model } : {}),
			title: input.title ? normalizedQuote(input.title) : current.title, fields: [...fields.values()],
		};
		return this.save(current, next, signal);
	}

	private sourceReader(signal?: AbortSignal): SourceReader {
		const verified = new Map<string, ReturnType<SourceReader>>();
		return identity => {
			signal?.throwIfAborted();
			const key = identityKey(identity);
			const existing = verified.get(key);
			if (existing) return existing;
			const reading = this.attachments.readSentSource(identity.attachmentId, identity.memberPath, signal);
			verified.set(key, reading);
			return reading;
		};
	}

	private async readModel(identity: SourceIdentity, readSource: SourceReader): Promise<WorkflowModel> {
		const { name, bytes, projectFile, sha256, extension } = await readSource(identity);
		if (!projectFile || !isStep(extension) || bytes <= 0) throw new Error("Only a verified STEP attachment or STEP member can be selected.");
		return {
			attachmentId: identity.attachmentId, ...(identity.memberPath ? { memberPath: identity.memberPath } : {}),
			name, bytes, projectFile, sha256,
		};
	}

	private directory(create: boolean): string | undefined {
		let directory = this.projectDir;
		for (const part of [".thermal", "workflow-drafts"]) {
			directory = join(directory, part);
			try {
				if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) {
					throw new Error("The workflow draft directory must be a local directory inside the project.");
				}
			} catch (error) {
				if (!isMissing(error)) throw error;
				if (!create) return undefined;
				mkdirSync(directory, { mode: 0o700 });
			}
		}
		return directory;
	}

	private atRevision(revision: number): SimulationWorkflowDraft {
		const current = this.get();
		if (current.revision !== revision) throw new Error("The workflow draft changed. Read it again before updating.");
		return current;
	}

	private save(current: SimulationWorkflowDraft, next: SimulationWorkflowDraft, signal?: AbortSignal): SimulationWorkflowDraft {
		signal?.throwIfAborted();
		this.atRevision(current.revision);
		if (isDeepStrictEqual(next, current)) return current;
		const saved = { ...next, revision: current.revision + 1, updatedAt: new Date().toISOString() };
		const bytes = Buffer.from(JSON.stringify(saved) + "\n");
		if (bytes.length > maxDraftBytes || !Value.Check(PersistedDraft, saved)) throw new Error("The workflow draft exceeds the local storage limits or contains invalid evidence.");
		const directory = this.directory(true)!;
		const temporary = join(directory, `.${this.taskId}-${randomUUID()}.tmp`);
		try {
			writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
			renameSync(temporary, join(directory, this.taskId + ".json"));
		} finally {
			rmSync(temporary, { force: true });
		}
		return saved;
	}
}
