/** User action stays readable; original worker evidence remains available separately. */
export function cadFailureGuidance(detail: string): string {
	if (/split or consume|retain one valid solid|no resolvable volumetric overlap/i.test(detail))
		return "This trim would split or consume a whole component, or no trimmable overlap was measured. The current strategy cannot safely generate a candidate. Review the retained solid; if needed, correct the CAD and import a new STEP.";
	if (/occupancy|material balance|Protected material|Third-body/i.test(detail))
		return "The candidate failed material occupancy protection checks. The repair cannot prove that only the approved overlap volume changed. Keep the original model, review the retained and trimmed components and nearby contacts, then inspect diagnostics before choosing different ownership or importing a revised STEP.";
	if (/overlap|Boolean|BOPAlgo|OCCT/i.test(detail))
		return "Local trim geometry verification did not pass. No candidate is ready for adoption. Review the affected components and overlap location. If the native strategy still cannot verify the repair, correct the CAD and import a new STEP. Native diagnostics remain available.";
	if (/timeout|timed out/i.test(detail)) return "The geometry operation timed out. Unfinished verification remains unknown. Review diagnostics and narrow the scope, or import a corrected STEP and inspect it again.";
	if (/changed|expired|different STEP|stale/i.test(detail)) return "The model or setup changed, so this repair review expired. Inspect the current STEP and confirm its current impact before continuing.";
	return "The current native strategy cannot complete a safe repair. No candidate was adopted. Review the diagnostic limits, correct the source STEP or supply the missing evidence, then inspect it again.";
}

/** A successfully generated candidate may wait for assignments without any native repair failure. */
export function cadAdoptionSetupGuidance(detail: string): string | undefined {
	if (/Set the source STEP and assign each source instance a material and role|Source instance .+ has no material or role assignment|Some setup entries have no source instance/i.test(detail))
		return "The candidate was generated and passed geometry verification. It is waiting for materials and setup. In Simulation Setup, assign materials and roles to each source STEP component and confirm thermal boundaries. Review the candidate again against the current setup, then approve adoption separately.";
}
