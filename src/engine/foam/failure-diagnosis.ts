/** Read-only, bounded OpenFOAM evidence. Diagnosis never repairs or starts a Case. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";

export type OpenFoamStage = "mesh-conversion" | "mesh-check" | "field-initialization" | "decomposition" | "solver-startup" | "solver-iteration" | "unknown";
export interface OpenFoamEvidence {
	id: string;
	/** Relative to the selected Case; receipt messages use an explicit virtual source. */
	file: string;
	byteOffset: number;
	bytesRead: number;
	fileBytes: number;
	sha256: string;
	truncated: boolean;
	/** Zero based in the read window; no fabricated whole-file line numbers for tails. */
	lineOffset: number;
	lines: string[];
}
export interface OpenFoamFinding {
	code: "missing-temperature" | "boundary-mismatch" | "mpi-decomposition" | "floating-point-exception" | "unknown";
	certainty: "confirmed" | "suspected" | "unknown";
	summary: string;
	stage: OpenFoamStage;
	region?: string;
	file?: string;
	patch?: string;
	evidenceIds: string[];
	candidates: Array<{ instruction: string; requiresApproval: true }>;
}
export interface OpenFoamDiagnosis {
	schemaVersion: 1;
	source: { caseName: string; runId?: string; attemptId?: string; caseSha256?: string; sourceSha256?: string; bound: boolean };
	stage: OpenFoamStage;
	phases: Array<{ stage: OpenFoamStage; status: "passed" | "failed" | "observed" | "not-observed"; evidenceIds: string[] }>;
	findings: OpenFoamFinding[];
	evidence: OpenFoamEvidence[];
	limitations: string[];
}
export interface OpenFoamDiagnosisInput {
	projectDir: string;
	caseDir: string;
	runId?: string;
	attemptId?: string;
	expectedCaseHash?: string;
	sourceSha256?: string;
	observedStage?: string;
	observedMessage?: string;
}

const LOG_BYTES = 256 * 1024;
const METADATA_BYTES = 4 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const stageOrder: OpenFoamStage[] = ["mesh-conversion", "mesh-check", "field-initialization", "decomposition", "solver-startup", "solver-iteration"];
const logs: Array<[string, OpenFoamStage]> = [["log.gmshToFoam", "mesh-conversion"], ["log.blockMesh", "mesh-conversion"], ["log.splitMeshRegions", "mesh-conversion"], ["log.checkMesh", "mesh-check"], ["log.initialize", "field-initialization"], ["log.decomposePar", "decomposition"], ["log.solver", "solver-startup"]];

/** Refuse links in every path component, special files, hard links and changed opens. */
function readWindow(root: string, file: string, limit: number, tail: boolean) {
	let path = root;
	const parts = file.split("/");
	for (const part of parts.slice(0, -1)) {
		path = join(path, part);
		if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error("Linked Case evidence directory refused.");
	}
	path = join(path, parts.at(-1)!);
	const before = lstatSync(path);
	if (!before.isFile() || before.nlink !== 1 || realpathSync(path) !== path) throw new Error("Non-regular or linked Case evidence refused.");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev || realpathSync(path) !== path) throw new Error("Case evidence changed during open.");
		if (!tail && opened.size > limit) throw new Error("Case metadata exceeds the diagnostic byte limit.");
		const offset = tail ? Math.max(0, opened.size - limit) : 0;
		const buffer = Buffer.alloc(Math.min(opened.size, limit));
		let count = 0;
		while (count < buffer.length) {
			const read = readSync(fd, buffer, count, buffer.length - count, offset + count);
			if (!read) break;
			count += read;
		}
		const bytes = buffer.subarray(0, count);
		if (bytes.includes(0)) throw new Error("Binary Case evidence refused.");
		const after = fstatSync(fd);
		if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) throw new Error("Case evidence changed while being read; inspect it again after this write finishes.");
		return { bytes, offset, size: opened.size };
	} finally { closeSync(fd); }
}

function stageFor(file: string, text: string, defaultStage: OpenFoamStage): OpenFoamStage {
	if (file === "log.solver") return /(?:^|\n)\s*Time\s*=\s*[\d.e+-]+|Solving for\s/.test(text) ? "solver-iteration" : "solver-startup";
	return defaultStage;
}

function location(text: string) {
	const file = /(?:file:|cannot (?:find|open) file)\s*["']?([^\s"'\n;]+)|\bin file\s+["']([^"']+)/i.exec(text);
	const path = file?.[1] ?? file?.[2];
	const region = /(?:^|\/)\d+(?:\.\d+)?\/([^/\s]+)\/(?:T|p|U)(?:\b|\.)/.exec(path ?? "")?.[1]
		?? /(?:region\s*[=:]?\s*|mesh for region\s+)["']?([\w.-]+)/i.exec(text)?.[1];
	const patch = /Cannot find patchField entry for\s+["']?([\w.-]+)/i.exec(text)?.[1]
		?? /\bboundaryField\/([\w.-]+)/.exec(path ?? "")?.[1]
		?? /\bpatch\s+["']?([\w.-]+)/i.exec(text)?.[1];
	return { ...(path && { file: path }), ...(region && { region }), ...(patch && { patch }) };
}

/** Pure classifier; each rule describes an observed failure, never an invented root cause. */
export function classifyOpenFoamFailure(text: string, stage: OpenFoamStage, evidenceId: string): OpenFoamFinding | undefined {
	const where = location(text);
	const finding = (code: OpenFoamFinding["code"], summary: string, instruction: string, certainty: OpenFoamFinding["certainty"] = "confirmed"): OpenFoamFinding => ({ code, certainty, summary, stage, ...where, evidenceIds: [evidenceId], candidates: [{ instruction, requiresApproval: true }] });
	if (/(?:cannot (?:find|open) file|file.*(?:not found|does not exist))[^\n]*(?:\/T["'\s.]|\/T$)/im.test(text))
		return finding("missing-temperature", "OpenFOAM could not read the named temperature field; this establishes a missing or inaccessible input, not numerical divergence.", "Compare the named region and start-time T file with this Case's saved region plan and initialization receipt. Prepare only the missing field in a separate candidate Case, preserve the original, then recheck all field and boundary entries before requesting a new start.");
	if (/Cannot find patchField entry for|inconsistent patch (?:and patchField|type)|Attempt to cast type\s+\S+\s+to type\s+mapped|(?:not|isn't) (?:a )?mapped(?:Wall|Patch)|(?:mapped|sample)(?:Patch|Region)[^\n]*(?:not found|cannot find|does not exist)|Unknown patchField type/i.test(text))
		return finding("boundary-mismatch", "The logged boundary or mapped-interface definition is incompatible or missing. The evidence names an input mismatch; it does not establish mesh corruption.", "Compare the named field boundary entry with constant/<region>/polyMesh/boundary and the saved paired interface. Propose only the named patch type, neighbour region or neighbour patch correction in a separate candidate; preserve the original Case and require review plus strict checks before starting.");
	if (/number of (?:processor directories|processors|subdomains)[^\n]*(?:not equal|does not match|inconsistent)|(?:different|incorrect|wrong) number of (?:processors|subdomains)|(?:cannot find|missing|no) processor director|numberOfSubdomains[^\n]*(?:mismatch|not match)|decompos(?:ed|ition)[^\n]*(?:mismatch|not match)/i.test(text))
		return finding("mpi-decomposition", "The log reports incompatible MPI allocation or processor decomposition.", "Compare the requested MPI rank count, numberOfSubdomains and existing processor directories for this same Case. Propose regenerating only the decomposition in a separate candidate using one reviewed rank count; do not delete processor data or retry this Case automatically.");
	const crashText = text.split("\n").filter(line => !/floating point exception trapping|FOAM_SIGFPE.*trapping|sigFpe\s*:\s*Enabling/i.test(line)).join("\n");
	if (/floating point exception|signal\s*:?\s*(?:8\b|floating)|\bSIGFPE\b|sigFpe::sigHandler/i.test(crashText))
		return finding("floating-point-exception", "An actual floating-point exception or FPE handler was logged. The exact physical or numerical cause remains unproven.", "Review the first exception with its named field, region and stack context; compare material ranges, initialization and the last residuals. Prepare one evidence-supported minimal candidate change for review; do not relax strict mesh checks or rerun unchanged.");
	if (/FOAM FATAL|MPI_ABORT|segmentation fault|exited with (?:code|status)\s*[1-9]|Failed\s+[1-9]\d*\s+mesh checks|(?:error|failed)\s*:/i.test(text))
		return finding("unknown", "A failure is present, but these bounded lines do not establish a supported diagnosis.", "Inspect the first fatal block and the named source file within this same Case. Retain the original inputs and logs; propose no automatic repair or retry until the cause is supported.", "unknown");
}

/** Synchronous bounded IO for both Pi diagnose_case and the native desktop evidence action. */
export function diagnoseOpenFoamCase(input: OpenFoamDiagnosisInput): OpenFoamDiagnosis {
	const report: OpenFoamDiagnosis = { schemaVersion: 1, source: { caseName: basename(input.caseDir), runId: input.runId, attemptId: input.attemptId, bound: false }, stage: "unknown", phases: stageOrder.map(stage => ({ stage, status: "not-observed", evidenceIds: [] })), findings: [], evidence: [], limitations: [] };
	let caseDir: string;
	try {
		const suppliedProject = resolve(input.projectDir);
		const project = realpathSync(suppliedProject);
		const parts = relative(suppliedProject, resolve(suppliedProject, input.caseDir)).split(sep);
		if (parts.length !== 2 || parts[0] !== "cases" || !/^[\w.-]+$/.test(parts[1]) || [".", ".."].includes(parts[1])) throw new Error("Diagnosis requires a Case directly inside this project's cases directory.");
		caseDir = join(project, ...parts);
		for (const path of [join(project, "cases"), caseDir]) if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error("Linked Case directory refused.");
		if (input.attemptId && !basename(caseDir).endsWith(`-${input.attemptId}`)) throw new Error("The Case does not match the selected attempt.");
		const meta = readWindow(caseDir, ".thermal/case.json", METADATA_BYTES, false);
		const parsed = JSON.parse(meta.bytes.toString("utf8"));
		if (!parsed?.spec || typeof parsed.spec !== "object") throw new Error("This folder has no valid Case specification record.");
		report.source.caseSha256 = hash(meta.bytes);
		if (input.expectedCaseHash && (!HASH.test(input.expectedCaseHash) || input.expectedCaseHash !== report.source.caseSha256)) throw new Error("The Case record does not match the selected attempt hash.");
		if (input.runId) {
			if (!new RegExp(`^${basename(caseDir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}@[0-9]{1,16}$`).test(input.runId)) throw new Error("The run identifier does not match this Case.");
			let matching = false;
			for (const file of [".thermal/run.json", ".thermal/run-inputs.json"]) {
				try {
					const savedId = JSON.parse(readWindow(caseDir, file, METADATA_BYTES, false).bytes.toString("utf8"))?.runId;
					if (savedId !== input.runId) throw new Error("A saved run record or launch seal belongs to a different run; logs may have been replaced.");
					matching = true;
				}
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
			}
			if (!matching) throw new Error("No saved run record or launch seal matches the selected run; shared Case logs cannot be attributed to it.");
		}
		if (input.sourceSha256 && HASH.test(input.sourceSha256)) report.source.sourceSha256 = input.sourceSha256;
		report.source.bound = true;
	} catch (error) {
		report.limitations.push(error instanceof Error ? error.message : String(error));
		report.findings.push({ code: "unknown", certainty: "unknown", summary: "Case evidence could not be safely bound to the selected source.", stage: "unknown", evidenceIds: [], candidates: [] });
		return report;
	}
	const consume = (file: string, data: { bytes: Buffer; offset: number; size: number }, defaultStage: OpenFoamStage) => {
		if (!data.bytes.length) { report.limitations.push(`${file}: the evidence file is empty.`); return; }
		// A tail may start midway through a line. Discard that partial line for classification.
		const text = data.bytes.toString("utf8");
		const lines = text.split(/\r?\n/);
		if (data.offset > 0) lines[0] = "";
		const stage = stageFor(file, lines.join("\n"), defaultStage);
		const phase = report.phases.find(item => item.stage === stage);
		const errors = lines.flatMap((line, i) => /FOAM FATAL|cannot (?:find|open) file|Cannot find patchField|Attempt to cast|MPI_ABORT|processor director|number of processors|numberOfSubdomains|floating point exception|signal\s*:\s*(?:8|Floating)|\bSIGFPE\b|sigFpe::sigHandler|segmentation fault|Failed\s+[1-9]\d*\s+mesh checks|error\s*:/i.test(line) && !/floating point exception trapping/i.test(line) ? [i] : []);
		const blocks: number[] = [];
		for (const index of errors) if (!blocks.length || index >= blocks.at(-1)! + 28) blocks.push(index);
		if (blocks.length > 4) report.limitations.push(`${file}: evidence excerpts include only the first four error blocks in the read window.`);
		const centers = blocks.length ? blocks.slice(0, 4) : [Math.max(0, lines.length - 16)];
		for (const center of centers) {
			const start = Math.max(0, center - 4), end = Math.min(lines.length, center + 28);
			const excerpt = lines.slice(start, end).map(line => line.length > 2048 ? `${line.slice(0, 2048)} [line truncated]` : line);
			const evidence: OpenFoamEvidence = { id: `e${report.evidence.length + 1}`, file, byteOffset: data.offset, bytesRead: data.bytes.length, fileBytes: data.size, sha256: hash(data.bytes), truncated: data.offset > 0 || start > 0 || end < lines.length || excerpt.some(line => line.endsWith(" [line truncated]")), lineOffset: start, lines: excerpt };
			report.evidence.push(evidence);
			const finding = classifyOpenFoamFailure(excerpt.join("\n"), stage, evidence.id);
			if (finding) {
				const prior = report.findings.find(item => item.code === finding.code && item.file === finding.file && item.region === finding.region && item.patch === finding.patch && item.stage === finding.stage);
				if (prior) prior.evidenceIds.push(evidence.id); else report.findings.push(finding);
				if (phase) phase.status = "failed";
			}
			if (phase) phase.evidenceIds.push(evidence.id);
		}
		if (phase && phase.status !== "failed") phase.status = !data.offset && /\bMesh OK\./.test(text) && /^End\s*$/m.test(text) && !/Failed\s+[1-9]\d*\s+mesh checks/i.test(text) && stage === "mesh-check" ? "passed" : "observed";
		if (stage !== "unknown" && (report.stage === "unknown" || stageOrder.indexOf(stage) >= stageOrder.indexOf(report.stage))) report.stage = stage;
		if (data.offset > 0) report.limitations.push(`${file}: only the last ${LOG_BYTES} bytes were read; earlier errors may be absent.`);
	};
	for (const [file, stage] of logs) {
		try { consume(file, readWindow(caseDir, file, LOG_BYTES, true), stage); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") report.limitations.push(`${file}: ${error instanceof Error ? error.message : String(error)}`); }
	}
	if (input.observedMessage) {
		const bytes = Buffer.from(input.observedMessage.slice(0, 8192)).subarray(0, 8192);
		consume("[selected execution receipt]", { bytes, offset: 0, size: Buffer.byteLength(input.observedMessage) }, "unknown");
	}
	const failure = report.findings.find(item => item.stage !== "unknown");
	if (failure) report.stage = failure.stage;
	if (!report.findings.length) report.findings.push({ code: "unknown", certainty: "unknown", summary: "No supported fatal failure was found in the bounded evidence. An FPE trapping startup banner is configuration, not a crash. This does not establish convergence or readiness.", stage: report.stage, evidenceIds: report.evidence.map(item => item.id), candidates: [] });
	if (input.observedStage) report.limitations.push(`Selected execution stage: ${input.observedStage}; receipt state alone does not prove completion of an OpenFOAM phase.`);
	report.limitations.push("Case evidence describes the saved Case, which may differ from the current setup draft.", "Evidence is a bounded read-only snapshot. Candidate instructions require review, preserve the original Case and do not authorize file changes, relaxed checks or a solver start.");
	return report;
}
