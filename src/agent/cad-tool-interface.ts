import { createHash } from "node:crypto";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";

export const CAD_PREPARATION_TOOL = "prepare_conformal_mesh";
export const CAD_PREPARATION_SKILL = "cad-preparation";
const CAD_INTERFACE_VERSION = 2;
const targetModes = ["default", "auto", "explicit"] as const;

export interface CadPreparationInterface {
	tool: typeof CAD_PREPARATION_TOOL;
	version: number;
	schemaSha256: string;
	actions: string[];
	pcurveFit: { targetModes: string[]; proposalReceipt: boolean };
}

/** Inspect the same schema Pi exposes to the model. These probes never execute a tool. */
export function cadPreparationInterface(schema: TSchema): CadPreparationInterface {
	const actions = (schema as { properties?: { action?: { enum?: unknown } } }).properties?.action?.enum;
	if (!Array.isArray(actions) || !actions.every(action => typeof action === "string") ||
		new Set(actions).size !== actions.length || !actions.includes("repair_status")) {
		throw new Error(`The registered ${CAD_PREPARATION_TOOL} schema has no valid action list.`);
	}
	const evidenceId = "11111111-1111-4111-8111-111111111111";
	const binding = { sourceSha256: "a".repeat(64), probeEvidenceId: evidenceId, cadValidityEvidenceId: evidenceId };
	const probe = { ...binding, boundaryEvidenceId: evidenceId, bodyIndex: 0, edgeIndex: 1, faceIndices: [1, 2] };
	const acceptsTarget = (target: { mode: string; targetMm?: number }) => Value.Check(schema, {
		action: "diagnose_pcurve_fit", pcurveFit: { ...probe, target },
	});
	const modes = targetModes.filter(mode => acceptsTarget(mode === "explicit" ? { mode, targetMm: 1e-8 } : { mode }));
	const acceptsReceipt = (digest: string) => Value.Check(schema, {
		action: "propose_repair", repair: {
			...binding, strategy: "edge-surface-reconstruction", bodyIndices: [0], description: "Check CAD interface",
			deriveProtection: "preserve-paired-guide", pairedEdgeIndex: 1, pcurveFitReceiptSha256: digest,
		},
	});
	const proposalReceipt = acceptsReceipt("b".repeat(64)) && !acceptsReceipt("invalid-receipt");
	if (!actions.includes("diagnose_pcurve_fit") || modes.length !== targetModes.length ||
		acceptsTarget({ mode: "explicit" }) || acceptsTarget({ mode: "unsupported" }) || !proposalReceipt) {
		throw new Error(`The registered ${CAD_PREPARATION_TOOL} schema is missing the numerical fit action, target modes or proposal receipt for interface ${CAD_INTERFACE_VERSION}.`);
	}
	return { tool: CAD_PREPARATION_TOOL, version: CAD_INTERFACE_VERSION,
		schemaSha256: createHash("sha256").update(JSON.stringify(schema)).digest("hex"),
		actions: [...actions], pcurveFit: { targetModes: modes, proposalReceipt } };
}

export function verifyCadPreparationSkill(text: string, contract: CadPreparationInterface): void {
	const revisions = [...text.matchAll(/^<!-- prepare_conformal_mesh interface: ([0-9]+) -->\r?$/gm)];
	if (revisions.length !== 1 || Number(revisions[0]?.[1]) !== contract.version) {
		throw new Error(`The cad-preparation skill needs a single declaration matching registered CAD interface ${contract.version}. Use the skill and app from the same build.`);
	}
	for (const [, action] of text.matchAll(/prepare_conformal_mesh\(\s*action="([a-z_]+)"/g)) {
		if (!contract.actions.includes(action!)) throw new Error(`The cad-preparation skill refers to an unregistered CAD action: ${action}.`);
	}
}
