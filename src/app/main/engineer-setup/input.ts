/** IPC and persisted GUI values are data, never trusted renderer authority. */
import { Type } from "typebox";
import { Value } from "typebox/value";
import { SolidMaterial } from "../../../spec/schema.ts";
import type { EngineerSetupInput } from "../../shared/engineer-setup.ts";
import { registryMaterialSource } from "../../shared/registry-materials.ts";
const id = Type.String({ pattern: "^[a-z][a-zA-Z0-9_]*$", maxLength: 100 });
const side = Type.Enum(["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"]);
const draftNumber = Type.Union([Type.Number(), Type.Null()]);
const schema = Type.Object({
	assignments: Type.Array(Type.Object({ cadName: Type.String({ minLength: 1, maxLength: 1024 }), id,
		status: Type.Enum(["missing", "assigned", "ignored"]), material: Type.Optional(SolidMaterial), stationaryAir: Type.Optional(Type.Boolean()),
		registry: Type.Optional(registryMaterialSource),
	}, { additionalProperties: false }), { maxItems: 20_000 }),
	settings: Type.Object({ mode: Type.Enum(["conduction", "stationaryAir"]), units: Type.Enum(["m", "mm", "um", "in"]),
		unitsConfirmed: Type.Boolean(), gasConfirmed: Type.Boolean(), heatBody: Type.String({ maxLength: 100 }), heatSide: side,
		heatKind: Type.Enum(["heatFlux", "surfacePower"]), heatValue: draftNumber, sinkBody: Type.String({ maxLength: 100 }), sinkSide: side,
		sinkTemperatureC: draftNumber, boundariesConfirmed: Type.Boolean(),
	}, { additionalProperties: false }),
}, { additionalProperties: false });
export function readEngineerInput(value: unknown): EngineerSetupInput {
	const text = JSON.stringify(value);
	if (!text || Buffer.byteLength(text) > 8 * 1024 * 1024) throw new Error("GUI setup exceeds the bounded local input size.");
	const normalized = JSON.parse(text) as unknown;
	if (!Value.Check(schema, normalized)) throw new Error("Invalid component materials or thermal conditions; refresh the setup editor.");
	return normalized as EngineerSetupInput;
}
