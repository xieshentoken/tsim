import { createHash } from "node:crypto";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";

type BoundaryFeatureCounts = { faces: number; edges: number; vertices: number };
type HalfPrism = { bodyIndex: number; completeSourceSkinExcluded: boolean; sourceBoundaryFeatureCounts: BoundaryFeatureCounts };
type NativeEnclosure = {
	boundaryFeatureVersion?: number;
	sourceBoundaryFeatureCounts?: Record<number, BoundaryFeatureCounts>;
	leaves?: { certificates?: Record<string, HalfPrism> }[];
};

function hasCompleteBoundaryInventory(proof: NativeEnclosure): boolean {
	return proof.boundaryFeatureVersion === 1 && Array.isArray(proof.leaves) && proof.leaves.length > 0
		&& proof.leaves.every(leaf => ["Lh", "Uh", "Lc", "Uc"].every(key => {
			const half = leaf?.certificates?.[key];
			if (!half?.completeSourceSkinExcluded) return false;
			const source = proof.sourceBoundaryFeatureCounts?.[half.bodyIndex];
			return (["faces", "edges", "vertices"] as const).every(feature => {
				const count = source?.[feature];
				return typeof count === "number" && Number.isSafeInteger(count) && count >= 0
					&& half.sourceBoundaryFeatureCounts?.[feature] === count;
			});
		}));
}

/** Validate the proof bytes that accompany a selected or previously generated Case. */
export async function assertCurrentOwnershipProof(
	file: string, expectedSha256: string, sourceSha256: string, sourceBrepSha256: string, signal?: AbortSignal,
): Promise<void> {
	const bytes = await readNativeMeshFile(file, 64 * 1024 * 1024, signal);
	if (createHash("sha256").update(bytes).digest("hex") !== expectedSha256)
		throw new Error("The continuous ownership proof changed. Rebuild the local repair candidate.");
	const proof = JSON.parse(bytes.toString("utf8"));
	if (!proof || !/^[a-f0-9]{64}$/.test(sourceSha256) || !/^[a-f0-9]{64}$/.test(sourceBrepSha256)
		|| proof.sourceSha256 !== sourceSha256 || proof.sourceBrepSha256 !== sourceBrepSha256)
		throw new Error("The continuous ownership proof does not identify the selected STEP and source BREP.");
	switch (proof.method) {
		case "analytic-planar-source-boxes-v1":
		case "exact-rational-bernstein-curved-source-patch-v1":
			if (proof.schemaVersion === 1) return;
			break;
		case "native-four-half-prism-source-enclosure-v2":
			if (proof.schemaVersion === 1 && hasCompleteBoundaryInventory(proof)) return;
			throw new Error("The native enclosure lacks a complete source face, edge and vertex inventory. Rebuild the local repair candidate.");
		case "native-four-half-prism-source-enclosure-v1":
			throw new Error("This native enclosure proof predates source edge and vertex tolerance checks. Rebuild the local repair candidate.");
		default:
			throw new Error("Unsupported continuous source ownership proof. Rebuild the local repair candidate.");
	}
	throw new Error("Unsupported ownership proof schema for this method. Rebuild the local repair candidate.");
}
