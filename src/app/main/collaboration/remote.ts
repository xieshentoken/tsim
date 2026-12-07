import {
	CollaborationError, bindingOf, requestBinding, type RequestBinding, type RequestSnapshot,
} from "../../../collaboration/contracts.ts";
import { checkJson } from "../../../collaboration/json.ts";
import { hashBasis, openCollaboration } from "../../../collaboration/service.ts";
import { isAutomaticStepCall, isBrowserStepCall, parseToolInput, type AutomaticStepCall, type StandardHandoffCall } from "../../../integrations/chatgpt/mcp/contracts.ts";
import type { CollaborationTarget } from "../../shared/collaboration.ts";
import { automaticSourceBytes, automaticStepTransfer } from "./automatic-step.ts";
import type { CollaborationHost } from "./host.ts";

const hiddenInList = new Set(["NOT_SHARED", "REVOKED", "REVISION_CONFLICT", "TARGET_INACTIVE"]);

/** After token verification, the lifecycle may dispatch only through a locally selected grant. */
export function remoteHandoffs(host: CollaborationHost, fetchFile: typeof fetch = fetch) {
	function grant(selectedTarget: CollaborationTarget, rawBinding: unknown, allowAutomaticStep = false) {
		const binding = checkJson(requestBinding, rawBinding);
		const target = { project: selectedTarget?.project, taskId: selectedTarget?.taskId };
		const revocation = new AbortController();

		function open() {
			const { context, state } = host.resolve(target);
			if (state === "archived" || state === "deleted") throw new CollaborationError("TARGET_INACTIVE");
			const service = openCollaboration(context);
			return { service, snapshot: service.getShared(binding) };
		}

		function currentBasis(snapshot: RequestSnapshot) {
			try {
				const basis = host.basis(target, snapshot.shared);
				return { basis, fingerprint: hashBasis(basis) };
			} catch (error) {
				if (error instanceof CollaborationError) throw error;
				throw new CollaborationError("REVISION_CONFLICT", { cause: error });
			}
		}

		const initial = open();
		const initialBasis = currentBasis(initial.snapshot);
		if (initialBasis.fingerprint !== binding.baseFingerprint) throw new CollaborationError("REVISION_CONFLICT");

		const selected = allowAutomaticStep ? host.cadSelection(target) : undefined;
		const transfer = selected && automaticStepTransfer(fetchFile);
		const source = selected && (() => {
			if (initial.snapshot.kind !== "cad") throw new CollaborationError("NOT_SHARED");
			const { context } = host.resolve(target);
			return initial.service.freezeAutomaticStepSource(binding, initialBasis.basis, automaticSourceBytes(context.projectDir, initialBasis.basis));
		})();

		function dispatch(raw: StandardHandoffCall, { signal }: { signal?: AbortSignal } = {}) {
			function assertAuthorized() {
				if (revocation.signal.aborted || signal?.aborted) throw new CollaborationError("REVOKED");
			}
			assertAuthorized();
			const call = parseToolInput(raw?.name, raw?.input);
			if (!call || isAutomaticStepCall(call) || isBrowserStepCall(call)) throw new CollaborationError("VALIDATION_FAILED");
			if (call.name !== "list_handoffs") verifyBinding(call.input, binding);
			try {
				const { service, snapshot } = open();
				const { basis, fingerprint } = currentBasis(snapshot);
				assertAuthorized();
				if (call.name === "get_handoff_result") {
					const { receipt, validation, decision, continuation } = service.getResultState(binding, call.input.resultId);
					// The same authorized grant can read the durable status after continuation completes missing setup.
					if (fingerprint !== binding.baseFingerprint &&
						!(decision?.status === "applied" && (fingerprint === decision.intent.afterFingerprint || continuation))) {
						throw new CollaborationError("REVISION_CONFLICT");
					}
					return {
						receipt, validationStatus: validation?.status ?? "received", issues: validation?.issues ?? [],
						adoptionStatus: decision?.status ?? "not_adopted", continuationStatus: continuation?.status ?? "not_requested",
					};
				}
				if (fingerprint !== binding.baseFingerprint) throw new CollaborationError("REVISION_CONFLICT");
				switch (call.name) {
					case "list_handoffs":
						return { handoffs: [{ binding: bindingOf(snapshot), kind: snapshot.kind, createdAt: snapshot.createdAt }] };
					case "get_handoff":
						return { ...service.getHandoff(binding), ...(source && host.resolve(target).state === "active" ? { automaticStep: source } : {}) };
					case "read_handoff_reference":
						return service.readReference(binding, call.input.referenceId, call.input.excerptIndex);
					case "submit_cad_proposal": {
						const receipt = service.submit(call.input, basis);
						return { receipt, validationStatus: "received", issues: [], next: call.input.proposal.cad.kind === "downloadedStep"
							? "Download the STEP from this ChatGPT conversation, then use Manual import on the candidate in ThermalSim."
							: "Open the candidate in ThermalSim and choose Validate and save to create and inspect a new STEP locally." };
					}
					case "submit_material_proposal":
					case "submit_setup_proposal":
					case "submit_handoff_note": {
						const receipt = service.submit(call.input, basis);
						assertAuthorized();
						const { validation } = service.validateResult(binding, receipt.resultId, basis);
						return { receipt, validationStatus: validation.status, issues: validation.issues };
					}
				}
			} catch (error) {
				if (call.name === "list_handoffs" && !revocation.signal.aborted && !signal?.aborted &&
					error instanceof CollaborationError && hiddenInList.has(error.code)) return { handoffs: [] };
				throw error;
			}
		}

		async function dispatchStep(raw: AutomaticStepCall, { signal, expiresAt }: { signal: AbortSignal; expiresAt: number }) {
			if (!transfer || !selected) throw new CollaborationError("NOT_SHARED");
			const call = parseToolInput(raw?.name, raw?.input);
			if (!call || !isAutomaticStepCall(call)) throw new CollaborationError("VALIDATION_FAILED");
			verifyBinding(call.input, binding);
			const assertSelection = () => {
				if (revocation.signal.aborted || signal.aborted || Date.now() >= expiresAt) throw new CollaborationError("REVOKED");
				selected();
			};
			const access = () => {
				assertSelection();
				const { service, snapshot } = open();
				const { basis, fingerprint } = currentBasis(snapshot);
				if (snapshot.kind !== "cad" || fingerprint !== binding.baseFingerprint) throw new CollaborationError("REVISION_CONFLICT");
				assertSelection();
				return { service, basis };
			};
			if (call.name === "get_handoff_step") return transfer.source(call, access());
			const deadline = AbortSignal.timeout(Math.max(1, Math.min(9000, expiresAt - Date.now())));
			return transfer.submit(call, access, assertSelection, AbortSignal.any([signal, revocation.signal, deadline]));
		}

		return {
			dispatch,
			dispatchStep,
			...(source && transfer ? { autoStep: { sourceSha256: source.sha256, sourceSizeBytes: source.sizeBytes }, autoStepStatus: transfer.state } : {}),
			revoke() { revocation.abort(); },
		};
	}

	return { grant };
}

function verifyBinding(supplied: RequestBinding, selected: RequestBinding): void {
	if (supplied.requestId !== selected.requestId || supplied.projectId !== selected.projectId || supplied.taskId !== selected.taskId) {
		throw new CollaborationError("NOT_SHARED");
	}
	if (supplied.requestRevision !== selected.requestRevision || supplied.baseFingerprint !== selected.baseFingerprint) {
		throw new CollaborationError("REVISION_CONFLICT");
	}
}
