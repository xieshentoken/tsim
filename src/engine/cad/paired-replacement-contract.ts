/** Serializable source-bound paired CAD contract shared by native workers and workflow. */
export interface PairedReplacementSelection { receiptFile: string; receiptSha256: string }
export interface PairedReplacementAsset { path: string; sha256: string; units?: "mm" }
export interface PairedReplacementResult {
	schemaVersion: 1; contract: "paired-source-replacement"; status: "verified" | "blocked";
	canPreview: boolean; canAdopt: boolean; engineeringAccepted: false;
	source: { sha256: string; preserved: boolean; bodyCount: number };
	scope: { bodyIndices: [number, number]; regionNames: [string, string]; overlapOwnerBodyIndex: number };
	patches: Array<{ receiptSha256: string; boundsMm: number[] }>;
	candidate: { brep?: PairedReplacementAsset; regionMap?: PairedReplacementAsset; preview?: PairedReplacementAsset };
	checks: { independentReadback?: { passed: boolean; bodies: number; exact: boolean }; wholePairCoverage?: { complete: boolean; alerts?: unknown[]; reason?: string };
		candidatePair?: {complete:boolean;alerts?:unknown[];reason?:string}; nativeTolerances?: {passed:boolean}; protection?: { passed: boolean }; [key: string]: unknown };
	blockers: string[];
}
export interface PreparedPairedReplacement extends PairedReplacementSelection { brepFile: string; regionMapFile: string }

export function parsePairedReplacement(value: unknown): PairedReplacementResult {
	const r = value as PairedReplacementResult;
	const digest = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
	if (!r || r.schemaVersion !== 1 || r.contract !== "paired-source-replacement" || !["verified", "blocked"].includes(r.status) ||
		!digest(r.source?.sha256) || r.source.preserved !== true || !Number.isInteger(r.source.bodyCount) || r.source.bodyCount < 2 ||
		!Array.isArray(r.scope?.bodyIndices) || r.scope.bodyIndices.length !== 2 || new Set(r.scope.bodyIndices).size !== 2 ||
		r.scope.bodyIndices.some(i => !Number.isInteger(i) || i < 0 || i >= r.source.bodyCount) || !r.scope.bodyIndices.includes(r.scope.overlapOwnerBodyIndex) ||
		!Array.isArray(r.scope.regionNames) || r.scope.regionNames.length !== 2 || new Set(r.scope.regionNames).size !== 2 || r.scope.regionNames.some(n => typeof n !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) ||
		!Array.isArray(r.patches) || !r.patches.length || r.patches.length > 8 || new Set(r.patches.map(p => p.receiptSha256)).size !== r.patches.length ||
		r.patches.some(p => !digest(p.receiptSha256) || !Array.isArray(p.boundsMm) || p.boundsMm.length !== 6 || p.boundsMm.some(v => !Number.isFinite(v)) || [0, 1, 2].some(k => p.boundsMm[k] >= p.boundsMm[k + 3])) ||
		!Array.isArray(r.blockers) || r.blockers.some(s => typeof s !== "string") || typeof r.canPreview !== "boolean" || typeof r.canAdopt !== "boolean" || r.engineeringAccepted !== false || !r.candidate || !r.checks)
		throw new Error("Malformed paired CAD replacement receipt.");
	for (const asset of Object.values(r.candidate)) if (!asset || typeof asset.path !== "string" || !digest(asset.sha256)) throw new Error("Malformed paired replacement asset.");
	if (r.canPreview && (!r.candidate.brep || !r.candidate.regionMap || !r.candidate.preview)) throw new Error("Paired preview has no independently identified native geometry.");
	if (r.canAdopt !== (r.status === "verified") || r.canAdopt && (!r.canPreview || r.blockers.length || r.checks.independentReadback?.passed !== true || r.checks.independentReadback.exact !== true || r.checks.independentReadback.bodies !== 2 || r.checks.wholePairCoverage?.complete !== true || r.checks.candidatePair?.complete !== true || r.checks.nativeTolerances?.passed !== true || r.checks.protection?.passed !== true)) throw new Error("Unclosed or inexact paired CAD cannot be adopted.");
	return r;
}

