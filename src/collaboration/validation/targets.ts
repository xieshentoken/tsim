import type { JsonValue } from "../contracts.ts";
import { solidConstantIssues } from "../../spec/material-check.ts";
import type { ThermalConstants, ValidationIssue } from "./contracts.ts";

export function object(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

export function entry(value: JsonValue | undefined, key: string): JsonValue | undefined {
	const record = object(value);
	return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function draftConstants(value: JsonValue | undefined): ThermalConstants | undefined {
	const material = object(value);
	const conductivity = object(material?.conductivity);
	if (material?.kind !== "solid" || conductivity?.kind !== "isotropic" ||
		typeof conductivity.wPerMK !== "number" || typeof material.densityKgPerM3 !== "number" ||
		typeof material.specificHeatJPerKgK !== "number") return undefined;
	return {
		conductivityWPerMK: conductivity.wPerMK,
		densityKgPerM3: material.densityKgPerM3,
		specificHeatJPerKgK: material.specificHeatJPerKgK,
	};
}

export function constantsOf({ conductivityWPerMK, densityKgPerM3, specificHeatJPerKgK }: ThermalConstants): ThermalConstants {
	return { conductivityWPerMK, densityKgPerM3, specificHeatJPerKgK };
}

export function sameConstants(left: ThermalConstants, right: ThermalConstants): boolean {
	return left.conductivityWPerMK === right.conductivityWPerMK &&
		left.densityKgPerM3 === right.densityKgPerM3 && left.specificHeatJPerKgK === right.specificHeatJPerKgK;
}

export function checkConstants(values: ThermalConstants, field: string, issues: ValidationIssue[]): void {
	for (const issue of solidConstantIssues(values.conductivityWPerMK, values.densityKgPerM3, values.specificHeatJPerKgK)) {
		issues.push({
			severity: issue.level, code: "MATERIAL_VALUE",
			field: `${field}.${issue.field === "conductivity" ? "conductivityWPerMK" : issue.field}`,
			message: issue.message,
		});
	}
}

export function scopedTarget<T>(
	matches: readonly T[], field: string, issues: ValidationIssue[], where: "shared" | "draft",
): T | undefined {
	if (matches.length === 1) return matches[0];
	issues.push({
		severity: where === "shared" ? "error" : "conflict",
		code: matches.length > 1 ? "AMBIGUOUS_TARGET" : where === "shared" ? "NOT_SHARED" : "BASELINE_MISMATCH",
		field,
		message: matches.length > 1 ? `The target is ambiguous in the ${where === "shared" ? "shared snapshot" : "current draft"}.`
			: where === "shared" ? "Select an existing target and field from the frozen shared snapshot."
				: "The shared target is missing from the current draft.",
	});
	return undefined;
}
