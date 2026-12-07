import { Type, type Static } from "typebox";

export const sha256Pattern = "^[a-f0-9]{64}$";
export const geometryEvidenceIdPattern = "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$";

export const CadPatchSelector = Type.Object({ kind: Type.Literal("cadPatch"),
	evidenceId: Type.String({ pattern: geometryEvidenceIdPattern }), evidenceSha256: Type.String({ pattern: sha256Pattern }),
}, { additionalProperties: false, description: "Use the where object returned by preview_surface_patch for a fully covered STEP heating rectangle." });
export type SurfacePatchTarget = Static<typeof CadPatchSelector>;
