/**
 * Sets patch types in constant/polyMesh/boundary. gmshToFoam writes every
 * patch as type "patch"; walls and symmetry planes need their own types.
 */
export function setPatchTypes(boundaryFile: string, types: Record<string, string>): string {
	let text = boundaryFile;
	for (const [name, type] of Object.entries(types)) {
		const entry = new RegExp(`(\\n\\s*${name}\\s*\\n\\s*\\{)([^}]*)\\}`);
		const m = entry.exec(text);
		if (!m) continue;
		const body = m[2].replace(/(\n\s*type\s+)\w+;/, `$1${type};`).replace(/(\n\s*physicalType\s+)\w+;/, `$1${type};`);
		text = text.slice(0, m.index) + m[1] + body + "}" + text.slice(m.index + m[0].length);
	}
	return text;
}
