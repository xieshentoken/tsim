/** Versioned numerical policy for independently confirmed steady CHT validation.
 * This changes the fluid energy matrix solve and relaxation, never spatial schemes or physics.
 */
import type { FoamDict } from "./foam/dict.ts";

export const STEADY_CHT_ENTHALPY_PROFILE = "steady-cht-accurate-enthalpy-v1" as const;
export type SteadyChtNumericalProfile = typeof STEADY_CHT_ENTHALPY_PROFILE;
export const STEADY_CHT_ENTHALPY_DESCRIPTION = "The fluid enthalpy equation uses a separate PBiCGStab/DILU solver with absolute tolerance 1e-12, relative tolerance 0, and equation relaxation 0.5. Solid, flow, and spatial-discretization settings are preserved.";

export function applySteadyChtEnthalpyProfile(solution: FoamDict, profile: SteadyChtNumericalProfile): void {
	if (profile !== STEADY_CHT_ENTHALPY_PROFILE) throw new Error("Unsupported steady CHT numerical profile.");
	const solvers = solution.solvers as FoamDict;
	// Preserve the U/turbulence settings while removing h from their shared regex.
	for (const [shared, remaining] of [['"(U|h)"', "U"], ['"(U|h|k|omega)"', '"(U|k|omega)"']] as const) {
		if (solvers[shared]) { solvers[remaining] = solvers[shared]; delete solvers[shared]; }
	}
	solvers.h = { solver: "PBiCGStab", preconditioner: "DILU", tolerance: 1e-12, relTol: 0 };
	const relaxation = solution.relaxationFactors as FoamDict;
	(relaxation.equations as FoamDict).h = 0.5;
}
