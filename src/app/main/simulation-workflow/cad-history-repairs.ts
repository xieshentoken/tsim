import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import type { CadProcessingEntry } from "../../shared/cad-processing-history.ts";
import { repairOutputId } from "../../../engine/cad/repair-path.ts";
import { lineageFileOf, readLineage } from "../../../engine/cad/simplify.ts";
import { DecisionLog } from "../../../workflow/decisions.ts";
import { CadRepairStore, cadRecordId, type CadRepairRecord } from "./cad-repair-store.ts";
import { readHistoryFile, type HistoryFileCache } from "./cad-history-files.ts";
import { digestPattern } from "./execution-store.ts";

const archive = /^(dismissed|protected|approved|adopted)-([0-9a-f-]{36})\.json$/;
const simplified = /^cad\/simplified\/[A-Za-z0-9_-]+\.step$/;
const stageLabels: Record<CadRepairRecord["stage"], string> = {
	review: "Awaiting review", repairing: "Creation started", candidate: "Candidate created", adopted: "Adopted",
	blocked: "Blocked", cancelled: "Cancelled", interrupted: "Interrupted", meshing: "Mesh check started",
	mesh_verified: "Mesh checks passed", mesh_failed: "Mesh checks failed",
};
type Facts = NonNullable<NonNullable<CadProcessingEntry["evidence"]>["facts"]>;
type Snapshot = { entry: CadProcessingEntry; sourceFile: string; sourceSha256: string };
type Adoption = { id: string; at: string; file: string; sha256: string };
type LineageSummary = { sourceFile: string; sourceSha256: string; sha256: string; summary: string };
export class RepairHistoryCache {
	readonly repairs: HistoryFileCache<Snapshot> = new Map();
	readonly adoptions: HistoryFileCache<Adoption[]> = new Map();
	readonly lineages: HistoryFileCache<LineageSummary> = new Map();
}

function safePath(file: unknown, taskId: string): file is string {
	return typeof file === "string" && file.length > 0 && file.length <= 4096 && !/[\u0000-\u001f\\]/.test(file) &&
		!file.startsWith("/") && !file.split("/").some(segment => !segment || segment === "." || segment === "..") &&
		(!file.startsWith(".thermal/attachments/") || file.startsWith(`.thermal/attachments/${taskId}/`));
}

function repairSnapshot(store: CadRepairStore, folder: string, name: string, savedAt: string): Snapshot | undefined {
	const record = store.read(name);
	if (!record) return;
	const { plan, stage, candidate, failure } = record;
	if (!safePath(plan.sourceFile, record.taskId)) return;
	const suffix = archive.exec(name);
	const outputId = candidate && repairOutputId(candidate.outputFile);
	if (suffix && suffix[2] !== (["adopted", "approved"].includes(suffix[1]) ? outputId : plan.id)) return;
	if ((suffix?.[1] === "adopted" && !record.adoptedSpecHash) || (suffix?.[1] === "approved" && stage !== "candidate") ||
		(suffix?.[1] === "dismissed" && stage !== "blocked")) return;
	if (candidate && (!outputId || candidate.metadataFile !== candidate.outputFile.replace(/step$/, "json") ||
		candidate.source.sha256 !== plan.sourceSha256)) return;
	const effect = candidate ? record.adoptedSpecHash ? "adopted" : "candidate" : "unchanged";
	const strategy = plan.strategy === "edge-surface-reconstruction" ? "Edge and support reconstruction" :
		plan.strategy === "pcurve-reprojection" ? "Parameter curve repair" :
			plan.strategy === "protected-healing" ? (plan.operation.method === "sew" ? "Protected sewing" : "Same-domain merge") : "Overlap trim";
	const facts: Facts = [
		{ label: "Source STEP", value: plan.sourceFile }, { label: "Source SHA-256", value: plan.sourceSha256 },
		{ label: "Plan", value: plan.id }, { label: "Recorded status", value: stageLabels[stage] },
	];
	if (suffix?.[1] === "dismissed") facts.push({ label: "Review", value: "Archived on dismissal" });
	if (plan.baseline && safePath(plan.baseline.file, record.taskId)) facts.push({ label: "Original STEP", value: plan.baseline.file }, { label: "Original SHA-256", value: plan.baseline.sha256 });
	if (candidate) {
		facts.push({ label: "Candidate STEP", value: candidate.outputFile }, { label: "Candidate SHA-256", value: candidate.outputSha256 });
		if (candidate.schemaVersion === 3 || candidate.schemaVersion === 4 || candidate.schemaVersion === 5) {
			facts.push({ label: "Native validation", value: "Passed" }, { label: "STEP readback", value: "Passed" });
		} else {
			facts.push({ label: "Residual overlap", value: `${candidate.residualOverlapMm3} mm³` },
				{ label: "Contact area", value: `${candidate.contactAreaMm2} mm²` });
		}
		if (record.adoptedSpecHash) facts.push({ label: "Adopted settings SHA-256", value: record.adoptedSpecHash });
	}
	if (failure) {
		if (typeof failure.phase === "string") facts.push({ label: "Failure phase", value: failure.phase });
		if (cadRecordId.test(failure.evidenceId ?? "") && failure.evidenceFile === `.thermal/geometry/evidence/${failure.evidenceId}.json`)
			facts.push({ label: "Failure evidence", value: failure.evidenceFile });
		if (Array.isArray(failure.reconstruction?.bodyChecks)) for (const row of failure.reconstruction.bodyChecks.slice(0, 64)) {
			if (!row || !Number.isSafeInteger(row.bodyIndex)) continue;
			const checks: string[] = [];
			if (typeof row.nativeExact === "boolean") checks.push(`Native ${row.nativeExact ? "passed" : "failed"}`);
			if (typeof row.readback?.exact === "boolean") checks.push(`STEP readback ${row.readback.exact ? "passed" : "failed"}`);
			if (checks.length) facts.push({ label: `Body ${row.bodyIndex}`, value: checks.join(" · ") });
		}
	}
	const reason = typeof record.problem === "string" && record.problem.split("\n")[0];
	const scope = plan.description.trim();
	const detail = [scope.slice(0, 500), reason && reason.slice(0, 500)].filter(Boolean).join(" ");
	return { sourceFile: plan.sourceFile, sourceSha256: plan.sourceSha256, entry: {
		id: `repair:${plan.id}`, kind: candidate ? "revision" : "repair", title: `${strategy} · ${stageLabels[stage]}`,
		detail, stepEffect: effect, at: savedAt, evidence: { file: posix.join(folder, name), facts },
		modelFile: candidate?.outputFile ?? plan.sourceFile, modelSha256: candidate?.outputSha256 ?? plan.sourceSha256,
	} };
}

function approvedSimplifications(projectDir: string, taskId: string, cache: RepairHistoryCache): Snapshot[] {
	const log = new DecisionLog(projectDir, taskId);
	const confirmed = readHistoryFile(log.file, 16 * 1024 * 1024, cache.adoptions, () => log.list().flatMap(entry => {
		if (entry.stage !== "geometry" || entry.kind !== "user-confirmation" || entry.by !== "user" ||
			entry.summary !== "Adopted the reviewed STEP candidate." || !cadRecordId.test(entry.id) ||
			!Array.isArray(entry.evidence) || entry.evidence.length !== 2 || !simplified.test(entry.evidence[0]) ||
			!digestPattern.test(entry.evidence[1]) || !Number.isFinite(Date.parse(entry.at))) return [];
		return [{ id: entry.id, at: entry.at, file: entry.evidence[0], sha256: entry.evidence[1] }];
	}));
	return (confirmed ?? []).flatMap(receipt => {
		const lineageFile = lineageFileOf(receipt.file);
		const lineage = readHistoryFile(join(projectDir, lineageFile), 4 * 1024 * 1024, cache.lineages, () => {
			const data = readLineage(projectDir, receipt.file);
			if (!data || !safePath(data.source?.file, taskId) || !digestPattern.test(data.source.sha256) ||
				!digestPattern.test(data.output.sha256) || typeof data.summary !== "string") return;
			return { sourceFile: data.source.file, sourceSha256: data.source.sha256, sha256: data.output.sha256, summary: data.summary.slice(0, 500) };
		});
		const matched = lineage && lineage.sha256 === receipt.sha256 ? lineage : undefined;
		const facts: Facts = [{ label: "Candidate STEP", value: receipt.file }, { label: "Candidate SHA-256", value: receipt.sha256 },
			{ label: "Adoption decision", value: receipt.id }];
		if (matched) facts.push({ label: "Source model", value: matched.sourceFile }, { label: "Source SHA-256", value: matched.sourceSha256 },
			{ label: "Lineage", value: lineageFile });
		return [{ sourceFile: matched?.sourceFile ?? "", sourceSha256: matched?.sourceSha256 ?? "", entry: {
			id: `adoption:${receipt.id}`, kind: "revision", title: "Reviewed STEP adopted", detail: matched?.summary ?? receipt.file,
			stepEffect: "adopted", at: receipt.at, evidence: { file: `.thermal/decisions/${taskId}.jsonl`, facts },
			modelFile: receipt.file, modelSha256: receipt.sha256,
		} }];
	});
}

/** Historical observations only. An archived receipt never enables an approval or adopts a revision. */
export function repairHistory(projectDir: string, taskId: string, cache = new RepairHistoryCache()): CadProcessingEntry[] {
	const store = new CadRepairStore(projectDir, taskId);
	const folder = `.thermal/simulation-workflow/${taskId}/cad`;
	const dir = join(store.projectDir, folder);
	const snapshots = new Map<string, Snapshot>();
	if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && realpathSync(dir) === dir) {
		const files = readdirSync(dir).filter(name => name === "current.json" || archive.test(name));
		// Fold copies of the same plan. The latest checkpoint takes precedence over its archived candidate.
		for (const name of files.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
			const file = join(dir, name);
			const saved = readHistoryFile(file, 8 * 1024 * 1024, cache.repairs, at => repairSnapshot(store, folder, name, at));
			if (saved) snapshots.set(saved.entry.id, saved);
		}
	}
	for (const saved of approvedSimplifications(store.projectDir, taskId, cache)) snapshots.set(saved.entry.id, saved);
	const sources = new Map<string, CadProcessingEntry>();
	for (const { sourceFile, sourceSha256, entry } of snapshots.values()) {
		if ((entry.stepEffect === "candidate" || entry.stepEffect === "adopted") && /\.(step|stp)$/i.test(sourceFile)) {
			const id = `repair-source:${sourceSha256}:${sourceFile}`;
			sources.set(id, { id, kind: "source", title: "Source STEP for revision", detail: sourceFile, stepEffect: "source",
				modelFile: sourceFile, modelSha256: sourceSha256, evidence: { file: entry.evidence!.file,
					facts: [{ label: "Source SHA-256", value: sourceSha256 }] } });
		}
	}
	return [...snapshots.values()].map(row => row.entry).concat([...sources.values()])
		.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "") || a.id.localeCompare(b.id));
}

function rank(name: string): number {
	if (name === "current.json") return 3;
	if (name.startsWith("adopted-") || name.startsWith("dismissed-")) return 2;
	return 1;
}
