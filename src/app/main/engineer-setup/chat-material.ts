/** Explicit offline command; arbitrary chat prose is never interpreted as material data. */
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { materialCommand } from "../../shared/chat-commands.ts";
const positive = Type.Number({ exclusiveMinimum: 0 });
const schema = Type.Object({
	stepSha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
	components: Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { minItems: 1, maxItems: 200 }),
	name: Type.String({ minLength: 1, maxLength: 200 }),
	conductivity: Type.Object({ value: positive, unit: Type.Literal("W/(m*K)") }, { additionalProperties: false }),
	density: Type.Object({ value: positive, unit: Type.Literal("kg/m^3") }, { additionalProperties: false }),
	specificHeat: Type.Object({ value: positive, unit: Type.Literal("J/(kg*K)") }, { additionalProperties: false }),
	source: Type.String({ minLength: 1, maxLength: 2000 }),
	stationaryAir: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type ChatMaterialInput = Static<typeof schema>;
export const CHAT_MATERIAL_RECEIPT = "thermal.chat-material";
export const MATERIAL_COMMAND_HELP = 'Use /material followed by one JSON object with stepSha256, exact components, name, conductivity {value, unit:"W/(m*K)"}, density {value, unit:"kg/m^3"}, specificHeat {value, unit:"J/(kg*K)"}, source and optional stationaryAir. In Simulation Setup select components and click Enter properties in chat to insert a source-bound template.';
export function parseChatMaterial(text: string): ChatMaterialInput {
	if (!materialCommand(text) || text.length > 16_000) throw new Error(MATERIAL_COMMAND_HELP);
	let input: unknown;
	try { input = JSON.parse(text.trim().replace(/^\/material\b/i, "").trim()); }
	catch { throw new Error(`Material JSON could not be read. ${MATERIAL_COMMAND_HELP}`); }
	if (!Value.Check(schema, input)) throw new Error(`Material inputs require positive finite SI values, exact supported unit strings and a source. ${MATERIAL_COMMAND_HELP}`);
	if (input.components.some(name => name !== name.trim() || /[*?]/.test(name)) || new Set(input.components).size !== input.components.length) throw new Error("List distinct, exact CAD component names; wildcard or ambiguous targets are not accepted.");
	if (!input.name.trim() || !input.source.trim() || /^REPLACE/i.test(input.name) || /^REPLACE/i.test(input.source)) throw new Error("Replace the template material name and source with the actual user-provided values.");
	return input;
}
