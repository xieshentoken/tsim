import { z } from "zod";

const nonnegative = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const cloudResourceUsage = z.object({
	version: z.literal(1),
	solverWallMs: nonnegative,
	peakSampledSolverTreeRssBytes: nonnegative.nullable(),
	rssSamples: nonnegative,
	peakSampledWorkCaseAllocatedBytes: nonnegative.nullable(),
	diskSamples: nonnegative,
}).refine(value =>
	(value.rssSamples === 0) === (value.peakSampledSolverTreeRssBytes === null) &&
	(value.diskSamples === 0) === (value.peakSampledWorkCaseAllocatedBytes === null),
{ message: "Cloud resource sample counts and values disagree." });

export type CloudResourceUsage = z.infer<typeof cloudResourceUsage>;
