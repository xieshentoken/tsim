import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { Value } from "typebox/value";
import { parseLocalBoundaryResult, type LocalBoundaryEvidence } from "../../../engine/cad/local-boundary.ts";
import { PcurveExceptionRequest, type PcurveExceptionGuard } from "../../../engine/cad/pcurve-exception.ts";
import type { ReconstructionProtection } from "../../../engine/cad/reconstruction.ts";
import type { CadPcurveAuthorization, CadPcurveTrialReceipt } from "../../shared/cad-pcurve-trial.ts";
import { preservedGeometry } from "./cad-measured-protection.ts";
import { jsonHash } from "./execution-store.ts";

export type CadConversation = Pick<SessionManager, "getBranch">;

export interface PriorCadProtection {
	planId: string;
	sha256: string;
	protection: ReconstructionProtection;
}

type Selection = Pick<PcurveExceptionGuard, "bodyIndex" | "edgeIndex" | "faceIndices">;

// Match a single affirmative grant. General prose, draft notes and tool output are not authorization.
const directGrant = /^仅允许改写 P(\d+) E(\d+) 在 F(\d+)\/F(\d+) 上的两条参数曲线[；;]\s*(?:原)?三维导向边、(?:两侧)?支撑面、端点、(?:原生)?公差(?:及所有|和)其他保护(?:保持)?不变[。.]?$/u;
const proposedGrant = /^建议将 \*\*P(\d+) E(\d+) 的 F(\d+)\/F(\d+) 参数曲线\*\*从“不可修改”调整为：\n\n> 允许重建这两条参数曲线；原三维导向边、支撑面、端点、原生公差及所有其他保护保持不变。$/gmu;

function matchesGrant(match: RegExpMatchArray | undefined | null, scope: Selection) {
	return !!match && Number(match[1]) === scope.bodyIndex && Number(match[2]) === scope.edgeIndex &&
		isDeepStrictEqual([Number(match[3]), Number(match[4])].sort((a, b) => a - b), scope.faceIndices);
}

export function verifyPcurveAuthorization(conversation: CadConversation | undefined, userMessageId: string, scope: Selection): CadPcurveAuthorization {
	const messages = conversation?.getBranch().flatMap(entry => {
		if (entry.type !== "message" || (entry.message.role !== "assistant" && entry.message.role !== "user")) return [];
		const { content, role } = entry.message;
		const text = typeof content === "string" ? content : content.filter(part => part.type === "text").map(part => part.text).join("\n");
		return [{ id: entry.id, role, text: text.replace(/\r\n/g, "\n").trim() }];
	}) ?? [];
	const i = messages.findIndex(message => message.id === userMessageId && message.role === "user");
	const confirmation = messages[i];
	if (!confirmation) throw new Error("The parameter-curve exception requires the user's confirmation in this task's active conversation.");
	const userQuote = confirmation.text;
	if (matchesGrant(directGrant.exec(userQuote), scope)) {
		return { userQuote, scopeMessageId: confirmation.id, conversationSha256: jsonHash([confirmation]) };
	}
	const proposal = messages[i - 1];
	const cited = proposal?.role === "assistant" ? [...proposal.text.matchAll(proposedGrant)] : [];
	if (!/^同意(?:做)?上述调整[。.]?$/u.test(userQuote) || cited.length !== 1 || !matchesGrant(cited[0], scope) ||
		!proposal?.text.includes("是否同意仅作上述调整？")) {
		throw new Error("The cited confirmation does not authorize these two face-side parameter curves.");
	}
	return { userQuote, scopeMessageId: proposal.id, conversationSha256: jsonHash([proposal, confirmation]) };
}

export function verifyPcurveBoundary(saved: { value: unknown; hash: string }, request: PcurveExceptionRequest, sourceFile: string,
	guard: Pick<PcurveExceptionGuard, "sourceSha256" | "bodyIndex" | "instancePath" | "faceIndices" | "edgeIndex">): LocalBoundaryEvidence["edges"][number] {
	if (!Value.Check(PcurveExceptionRequest, request)) throw new Error("Invalid parameter-curve exception selection.");
	const edge = boundPcurveBoundary(saved, request.boundaryEvidenceId, sourceFile, guard);
	if (!edge.pairedTrimTrialSupported || !isDeepStrictEqual(edge.incidentFaces.map(face => face.faceIndex).sort((a, b) => a - b), guard.faceIndices)) {
		throw new Error("The saved boundary does not establish the two selected non-seam relationships on the original edge.");
	}
	return edge;
}

export function boundPcurveBoundary(saved: { value: unknown; hash: string }, boundaryId: string, sourceFile: string,
	scope: Pick<PcurveExceptionGuard, "sourceSha256" | "bodyIndex" | "instancePath" | "edgeIndex">): LocalBoundaryEvidence["edges"][number] {
	const { evidenceId, evidenceFile, file, ...result } = (saved.value ?? {}) as LocalBoundaryEvidence;
	if (evidenceId !== boundaryId || file !== sourceFile || !Array.isArray(result.edges)) {
		throw new Error("The boundary evidence does not identify this frozen STEP and selection.");
	}
	const measured = parseLocalBoundaryResult(result, { file, sourceSha256: scope.sourceSha256, bodyIndex: scope.bodyIndex,
		edgeIndices: result.edges.map(row => row.edgeIndex), assessCommon: !!result.edges[0]?.commonSupport });
	const edge = measured.edges.find(row => row.edgeIndex === scope.edgeIndex);
	if (!edge || !isDeepStrictEqual(measured.instancePath, scope.instancePath)) {
		throw new Error("The saved boundary does not establish the selected relationship on the original edge.");
	}
	return edge;
}

export function pcurveHistory(prior: PriorCadProtection[], scope: Pick<PcurveExceptionGuard, "bodyIndex" | "edgeIndex" | "faceIndices" | "instancePath">) {
	const history = new Map<string, PriorCadProtection>();
	for (const rule of prior) {
		const previous = history.get(rule.planId);
		if (previous && !isDeepStrictEqual(previous, rule)) throw new Error("Conflicting CAD protection receipts identify the same historical plan.");
		history.set(rule.planId, rule);
	}
	const ordered = [...history.values()].sort((a, b) => a.planId.localeCompare(b.planId));
	const blocking = ordered.filter(({ protection }) => {
		const [locks] = preservedGeometry([scope.bodyIndex], [protection]);
		return locks.edgeIndices.includes(scope.edgeIndex) || scope.faceIndices.some(face => locks.faceIndices.includes(face));
	});
	if (!blocking.length) throw new Error("The selected parameter curves have no matching historical protection to except.");
	const pairs = new Set<string>();
	for (const { protection } of blocking) {
		const paired = protection.pairedConicTrims ?? protection.pairedConicJunction;
		const exterior = protection.exteriorGuideTrims;
		if (protection.referenceGaps?.length || protection.naturalInterfaces?.length || protection.overlapWindows?.length || (!paired && !exterior)) {
			throw new Error("The selected curves reach a historical protection outside the supported parameter-curve exception.");
		}
		if (paired) {
			const side = paired.bodyIndices.indexOf(scope.bodyIndex);
			if (!isDeepStrictEqual(paired.instancePaths[side], scope.instancePath)) throw new Error("A historical CAD protection identifies a different occurrence.");
			pairs.add([...paired.bodyIndices].sort((a, b) => a - b).join("/"));
		}
		if (exterior?.rows.some(row => row.bodyIndex === scope.bodyIndex && row.edgeIndex === scope.edgeIndex &&
			!isDeepStrictEqual(row.instancePath, scope.instancePath))) throw new Error("A historical trim protection identifies a different occurrence.");
	}
	const ref = ({ planId, sha256 }: PriorCadProtection) => ({ planId, sha256 });
	return { historySha256: jsonHash(ordered.map(ref)), historicalProtections: blocking.map(ref),
		protectedBodyPairs: [...pairs].sort().map(key => key.split("/").map(Number) as [number, number]) };
}

export function pcurveAuthorizationHash(basis: Omit<CadPcurveTrialReceipt, "trial"> & { trial?: CadPcurveTrialReceipt["trial"] }): string {
	const { guard, trial: _trial, fitPlan: _fit, ...context } = basis;
	const { authorizationSha256: _omit, ...scope } = guard;
	return jsonHash({ ...context, scope });
}
