import type { GeometryProgress } from "../../../engine/cad/worker.ts";

export function describeStepInspection({ phase, details }: GeometryProgress): string | undefined {
	const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
	switch (phase) {
		case "step-read": return "Reading the STEP geometry";
		case "measure-body": {
			const index = count(details.bodyIndex), total = count(details.bodyCount);
			return index !== undefined && total !== undefined ? `Measuring CAD body ${index + 1} of ${total}` : "Measuring CAD bodies";
		}
		case "overlap-start":
		case "overlap-check": {
			const done = count(details.testedPairs), total = count(details.candidatePairs);
			return total === undefined ? "Checking overlaps" : `Checking overlaps · ${done ?? 0} of ${total} candidate pairs`;
		}
		case "inspection-complete": return "Saving the STEP inspection";
		case "inspection-incomplete": return "Saving the incomplete STEP inspection";
	}
}
