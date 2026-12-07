import { realpathSync } from "node:fs";
import { join } from "node:path";
import { cadUuid } from "../../../engine/cad/repair-path.ts";
import type { MeshReport } from "../../../engine/types.ts";
import { DecisionLog, type DecisionEntry } from "../../../workflow/decisions.ts";
import type { CadProcessingEntry } from "../../shared/cad-processing-history.ts";
import type { CheckedMeshReference } from "../../shared/simulation-workflow.ts";
import { CasePreparationStore } from "./case-preparation-store.ts";
import { digestPattern, readNativeJson, SimulationExecutionStore, type ExecutionRecord } from "./execution-store.ts";

import { readHistoryFile, type HistoryFileCache } from "./cad-history-files.ts";

export type MeshHistoryCache = HistoryFileCache;

const safeId = /^[\w-]{1,128}$/;

// Each mesh cache slot belongs to a single native receipt type at its fixed path.
function readFile<T>(path: string, cache: MeshHistoryCache | undefined, read: () => T) {
	return readHistoryFile(path, 4 * 1024 * 1024, cache as HistoryFileCache<T> | undefined, read);
}

function failedAttempt(entry: ExecutionRecord | undefined, sourceSha256: string, file: string): CadProcessingEntry | undefined {
	const failure = entry?.meshFailure;
	if (!entry || entry.stage !== "failed" || !failure || failure.sourceSha256 !== sourceSha256 ||
		typeof failure.message !== "string" || typeof failure.phase !== "string" || typeof entry.updatedAt !== "string" ||
		(failure.caseDirectory && failure.caseDirectory !== `cases/${entry.caseName}`)) return;
	return { kind: "mesh", stepEffect: "unchanged", id: `mesh-failure:${entry.attemptId}`, title: "Mesh preparation failed",
		detail: failure.message.slice(0, 1600), at: entry.updatedAt,
		evidence: { file, facts: [{ label: "Case", value: entry.caseName }, { label: "Stage", value: failure.phase }] } };
}

function strictCheck(mesh: MeshReport | undefined, caseId: string, file: string): CadProcessingEntry | undefined {
	const quality = mesh?.quality;
	if (!mesh || mesh.checkMeshPassed !== true || !Array.isArray(mesh.problems) || mesh.problems.length ||
		quality?.mode !== "strict" || quality.passed !== true || quality.exitCode !== 0 ||
		!Array.isArray(quality.regions) || !quality.regions.length || quality.regions.some(r => r?.status !== "passed" || typeof r.name !== "string") ||
		!Number.isSafeInteger(mesh.cells) || mesh.cells <= 0) return;
	const facts = [{ label: "Case", value: caseId },
		{ label: "Cells", value: mesh.cells.toLocaleString("en-US") },
		{ label: "Regions passed", value: quality.regions.map(r => r.name).join(", ") }];
	for (const port of (Array.isArray(mesh.coverPorts) ? mesh.coverPorts : []).slice(0, 16)) {
		if (typeof port?.patch === "string" && port.comparison?.passed && Number.isFinite(port.areaM2)) {
			facts.push({ label: `${port.patch} mesh opening`, value: `${(port.areaM2 * 1e6).toFixed(4)} mm² · passed` });
		}
	}
	return { id: `mesh-check:${caseId}`, kind: "mesh", stepEffect: "unchanged", title: "Strict mesh checks passed",
		detail: `OpenFOAM checkMesh passed in all ${quality.regions.length} recorded regions.`, evidence: { file, facts } };
}

type TrialReceipt = { caseId?: string; operation?: string; savedAt?: string; stepSha256?: string; hashes?: Record<string, string> };

function meshApproval(entry: DecisionEntry) {
	if (entry.stage !== "mesh" || entry.by !== "user" || entry.kind !== "user-confirmation" ||
		!entry.specHash || !digestPattern.test(entry.specHash) || !Array.isArray(entry.evidence)) return;
	const retry = entry.summary === "The user approved the proposed mesh retry.";
	if (!retry && entry.summary !== "The user approved checking a mesh returned to this task.") return;
	const prefix = retry ? "preparation " : "attempt ";
	const scope = entry.evidence.find(item => typeof item === "string" && item.startsWith(prefix) && cadUuid.test(item.slice(prefix.length)));
	if (!scope) return;
	const sourceRef = entry.evidence.find(item => typeof item === "string" && item.startsWith("source STEP sha256 "));
	return { entry, retry, scope, specHash: entry.specHash, sourceRef, attemptId: retry ? undefined : scope.slice(prefix.length) };
}

/** Read-only history of the selected source. Decisions identify approvals; native mesh receipts identify outcomes. */
export function meshHistory(projectDir: string, taskId: string, sourceSha256: string, checkedMesh?: CheckedMeshReference,
	cache?: MeshHistoryCache): CadProcessingEntry[] {
	if (typeof taskId !== "string" || !safeId.test(taskId) || !digestPattern.test(sourceSha256)) return [];
	const root = realpathSync(projectDir);
	const folder = `.thermal/simulation-workflow/${taskId}`;
	const native = (file: string) => readFile(join(root, file), cache, () => readNativeJson(join(root, file)));
	const current = readFile(join(root, folder, "execution.json"), cache, () => new SimulationExecutionStore(root, taskId).read());
	const preparation = readFile(join(root, folder, "case-preparation.json"), cache, () => new CasePreparationStore(root, taskId).read());
	const prepared = current && preparation?.sourceSha256 === sourceSha256 && preparation.setupFingerprint === current.fingerprint &&
		preparation.case?.attemptId === current.attemptId && preparation.case.directory === `cases/${current.caseName}` &&
		!!current.inputsHash && preparation.case.inputsSha256 === current.inputsHash;
	const failure = failedAttempt(current, sourceSha256, `${folder}/execution.json`);
	const received = current?.receivedMesh;
	const decisions = new DecisionLog(root, taskId);
	const approvals = (readFile(decisions.file, cache, () => decisions.list()) ?? []).map(meshApproval).filter(x => x !== undefined);
	const archiveIds = new Set(approvals.flatMap(a => a.attemptId ? [a.attemptId] : []));
	if (received) archiveIds.add(received.previousAttemptId);

	// Older approvals have a spec hash only. Establish its source from a task-owned native receipt.
	const specHashes = new Set<string>();
	const sourceAttempts = new Set<string>();
	const archiveFailures: CadProcessingEntry[] = [];
	let receivedSourceBound = false;
	for (const id of archiveIds) {
		const file = `${folder}/attempts/${id}.json`;
		const prior = native(file)?.value as ExecutionRecord | undefined;
		if (prior?.version !== 1 || prior.taskId !== taskId || prior.attemptId !== id || !digestPattern.test(prior.specHash) ||
			typeof prior.caseName !== "string" || !safeId.test(prior.caseName) || !prior.caseName.endsWith(`-${id}`)) continue;
		const archived = failedAttempt(prior, sourceSha256, file);
		if (!archived) continue;
		specHashes.add(prior.specHash);
		sourceAttempts.add(id);
		archiveFailures.push(archived);
		if (received?.previousAttemptId === id && current?.specHash === prior.specHash && current.fingerprint === prior.fingerprint) receivedSourceBound = true;
	}
	const currentBound = prepared || failure || receivedSourceBound;
	if (currentBound && current) {
		specHashes.add(current.specHash);
		sourceAttempts.add(current.attemptId);
	}
	if (preparation?.sourceSha256 === sourceSha256 && preparation.meshRepairIntent) {
		specHashes.add(preparation.meshRepairIntent.beforeSpecHash);
		specHashes.add(preparation.meshRepairIntent.afterSpecHash);
	}
	const entries: CadProcessingEntry[] = [];
	for (const { entry, retry, scope, sourceRef, specHash, attemptId } of approvals) {
		const matchesSource = sourceRef ? sourceRef === `source STEP sha256 ${sourceSha256}` :
			specHashes.has(specHash) && (!attemptId || sourceAttempts.has(attemptId));
		if (!matchesSource) continue;
		entries.push({ kind: "mesh", stepEffect: "unchanged", id: `mesh-decision:${entry.id}`, at: entry.at,
			title: retry ? "Mesh retry approved" : "Returned mesh check approved",
			detail: retry ? "The user approved a new meshing attempt in Simulation Setup." : "The user approved local checks on a returned mesh.",
			evidence: { file: `.thermal/decisions/${taskId}.jsonl`, facts: [{ label: "Approval reference", value: scope }] } });
	}
	entries.push(...archiveFailures);
	if (failure && !archiveFailures.some(e => e.id === failure.id)) entries.push(failure);
	if (!current || !currentBound) return entries;

	const caseId = received?.caseId ?? checkedMesh?.caseId;
	if (caseId && safeId.test(caseId)) {
		const file = `cases/${caseId}/.thermal/mesh-trial.json`;
		const trial = native(file)?.value as TrialReceipt | undefined;
		const linked = received ? received.sha256 === trial?.hashes?.["mesh.msh"] :
			trial?.hashes?.[".thermal/mesh.json"] === native(`cases/${caseId}/.thermal/mesh.json`)?.hash && !!trial?.hashes?.[".thermal/mesh.json"];
		if (linked && trial?.stepSha256 === sourceSha256 && (trial.caseId === undefined || trial.caseId === caseId) &&
			typeof trial.operation === "string" && trial.operation.trim()) {
			entries.push({ id: `mesh-operation:${caseId}`, kind: "mesh", stepEffect: "unchanged", title: "Returned mesh operation",
				detail: trial.operation.slice(0, 1600), at: typeof trial.savedAt === "string" ? trial.savedAt : undefined,
				evidence: { file, facts: [{ label: "Case", value: caseId }] } });
		}
	}

	const checkedCase = prepared ? current.caseName : checkedMesh?.caseId;
	if (checkedCase && safeId.test(checkedCase)) {
		const file = `cases/${checkedCase}/.thermal/mesh.json`;
		const receipt = native(file);
		const mesh = receipt?.value as MeshReport | undefined;
		if (prepared ? !!current.meshHash && current.meshHash === receipt?.hash : !!mesh && mesh.cells === checkedMesh?.cells) {
			const check = strictCheck(mesh, checkedCase, file);
			if (check) entries.push(check);
		}
	}
	return entries;
}
