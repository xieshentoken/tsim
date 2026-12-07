import { lstatSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { maxAutomaticStepBytes, type AutomaticStepIdentity } from "../../../collaboration/cad.ts";
import { CollaborationError, type FingerprintBasis, type Receipt } from "../../../collaboration/contracts.ts";
import type { openCollaboration } from "../../../collaboration/service.ts";
import { stepBytesMatch } from "../../../collaboration/step-artifact.ts";
import { readCandidateStep, unitsInStep } from "../../../engine/cad/candidate-file.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { AutomaticStepCall } from "../../../integrations/chatgpt/mcp/contracts.ts";
import { downloadProbeFile, ProbeDownloadError, validatedFileUrl } from "../../../integrations/chatgpt/mcp/p7-download.ts";
import type { AutomaticStepStatus, CollaborationDetails } from "../../shared/collaboration.ts";
import { originalStep } from "./cad-workflow.ts";

const maxEncodedBytes = 12 * 1024;
function encode(bytes: Buffer) { return gzipSync(bytes).toString("base64"); }

function inspectSource(projectDir: string, basis: FingerprintBasis) {
	const original = originalStep(basis);
	if (!original) return undefined;
	const file = projectStepFile(projectDir, original.file);
	const { size: sizeBytes } = lstatSync(file);
	if (sizeBytes > maxAutomaticStepBytes) return { state: "tooLarge" as const, sizeBytes, limit: "file" as const };
	const source = readCandidateStep(file, { ...original, sizeBytes });
	if (encode(source.bytes).length > maxEncodedBytes) return { state: "tooLarge" as const, sizeBytes, limit: "encoded" as const };
	return { state: "available" as const, ...source };
}

export function automaticStepAvailability(projectDir: string, basis: FingerprintBasis): CollaborationDetails["cadAutomaticStep"] {
	try {
		const source = inspectSource(projectDir, basis);
		if (!source) return undefined;
		return source.state === "tooLarge" ? source : { state: source.state, sizeBytes: source.sizeBytes };
	} catch {
		// A STEP outside the supported format or an input changed during inspection cannot be shared.
		return undefined;
	}
}

export function automaticSourceBytes(projectDir: string, basis: FingerprintBasis): Buffer {
	let source;
	try { source = inspectSource(projectDir, basis); }
	catch { throw new CollaborationError("STEP_FORMAT"); }
	if (!source) throw new CollaborationError("NOT_SHARED");
	if (source.state === "tooLarge") throw new CollaborationError("STEP_LIMIT");
	return source.bytes;
}

type Access = { service: ReturnType<typeof openCollaboration>; basis: FingerprintBasis };
type SubmitCall = Extract<AutomaticStepCall, { name: "submit_handoff_step" }>;

function downloadError(error: unknown): CollaborationError {
	if (!(error instanceof ProbeDownloadError)) return new CollaborationError("STEP_DOWNLOAD_FAILED");
	if (error.code === "CANCELLED") return new CollaborationError("REVOKED");
	if (error.code === "INVALID_URL" || error.code === "REDIRECT") return new CollaborationError("STEP_FILE_HOST");
	if (error.code === "TOO_LARGE") return new CollaborationError("STEP_LIMIT");
	return new CollaborationError("STEP_DOWNLOAD_FAILED");
}

function receiptResult(receipt: Receipt, source: AutomaticStepIdentity, received: AutomaticStepIdentity) {
	return {
		receipt, source, received, validationStatus: "received",
		next: "Open the received candidate in ThermalSim and choose Validate and save. Then review its geometry and map the settings before adopting.",
	};
}

/** One automatic transfer at a time per explicitly authorized grant. */
export function automaticStepTransfer(fetchFile: typeof fetch) {
	let status: AutomaticStepStatus = { state: "ready" };
	let pending = false;
	function failed(error: unknown) {
		status = { state: "failed", detail: error instanceof CollaborationError ? error.detail : "ThermalSim could not save the STEP." };
	}

	async function submit(
		{ input: { file, ...submission } }: SubmitCall,
		access: () => Access,
		assertSelection: () => void,
		signal: AbortSignal,
	) {
		const { automatic, sha256, sizeBytes } = submission.proposal.cad;
		const source = { sha256: automatic.sourceSha256, sizeBytes: automatic.sourceSizeBytes };
		const received = { sha256, sizeBytes };
		try {
			const initial = access();
			try { validatedFileUrl(file.download_url); }
			catch (error) { throw downloadError(error); }
			const prior = initial.service.getAutomaticStepReceipt(submission, initial.basis);
			if (prior) {
				if (!pending) status = { state: "received", resultId: prior.resultId };
				return receiptResult(prior, source, received);
			}
		} catch (error) {
			if (!pending) failed(error);
			throw error;
		}
		if (pending) throw new CollaborationError("HOST_BUSY");

		pending = true;
		status = { state: "downloading" };
		const changed = new AbortController();
		let selectionError: unknown;
		const check = setInterval(() => {
			try { assertSelection(); }
			catch (error) { selectionError = error; changed.abort(); }
		}, 250);
		try {
			let bytes: Buffer;
			try { bytes = await downloadProbeFile(file.download_url, AbortSignal.any([signal, changed.signal]), fetchFile); }
			catch (error) { throw selectionError ?? downloadError(error); }
			assertSelection();
			const current = access();
			if (!stepBytesMatch(bytes, received)) throw new CollaborationError("STEP_MISMATCH");
			try { unitsInStep(bytes); }
			catch { throw new CollaborationError("STEP_FORMAT"); }
			const receipt = current.service.submitAutomaticStep(submission, current.basis, bytes);
			status = { state: "received", resultId: receipt.resultId };
			return receiptResult(receipt, source, received);
		} catch (error) {
			failed(error);
			throw error;
		} finally {
			clearInterval(check);
			pending = false;
		}
	}

	return {
		state: () => status,
		source(call: Extract<AutomaticStepCall, { name: "get_handoff_step" }>, { service, basis }: Access) {
			const { bytes, ...identity } = service.getAutomaticStepSource(call.input, basis);
			const gzipBase64 = encode(bytes);
			if (gzipBase64.length > maxEncodedBytes) throw new CollaborationError("STEP_LIMIT");
			return { ...identity, fileName: "thermalsim-original.step", transport: "gzip_base64_text", gzipBase64 };
		},
		submit,
	};
}
