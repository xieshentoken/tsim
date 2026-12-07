/** Bounded, non-executing reader for the application's native ASCII dictionaries.
 * Includes and substitutions are never evaluated. Unsupported syntax fails closed.
 */
export interface FoamEntry { key: string; quoted: boolean; value: string[] | FoamDictionary }
export type FoamDictionary = FoamEntry[];

export function readFoamDictionary(text: string): FoamDictionary {
	const tokens = text.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|[{}();\[\]]|[^\s{}();\[\]"]+/g) ?? [];
	const words = tokens.filter(token => !token.startsWith("//") && !token.startsWith("/*"));
	let cursor = 0;
	function dictionary(nested = false): FoamDictionary {
		const out: FoamDictionary = [];
		while (cursor < words.length) {
			const token = words[cursor++];
			if (token === "}" && nested) return out;
			if (["{", "}", "(", ")", ";"].includes(token) || token.startsWith("#") || token.startsWith("$")) throw new Error(`Unsupported dictionary entry ${token}.`);
			const quoted = token.startsWith('"');
			const key = quoted ? JSON.parse(token) as string : token;
			if (out.some(entry => entry.key === key)) throw new Error(`Duplicate dictionary entry ${key}.`);
			if (words[cursor] === "{") {
				cursor++;
				out.push({ key, quoted, value: dictionary(true) });
				if (words[cursor] === ";") cursor++;
			} else {
				const value: string[] = [], stack: string[] = [];
				let closed = false;
				while (cursor < words.length) {
					const word = words[cursor++];
					if (word.startsWith("#")) throw new Error("Dictionary directives require native review.");
					if (word === ";" && !stack.length) { closed = true; break; }
					if (["(", "[", "{"].includes(word)) stack.push(word);
					if ([")", "]", "}"].includes(word) && stack.pop() !== ({ ")": "(", "]": "[", "}": "{" }[word])) throw new Error(`Unbalanced value of ${key}.`);
					value.push(word);
				}
				if (!closed || !value.length || stack.length) throw new Error(`Incomplete dictionary value ${key}.`);
				out.push({ key, quoted, value });
			}
		}
		if (nested) throw new Error("Unclosed OpenFOAM dictionary.");
		return out;
	}
	return dictionary();
}

export function foamBlock(dictionary: FoamDictionary, key: string): FoamDictionary {
	const value = dictionary.find(entry => entry.key === key)?.value;
	if (!value || (value.length && typeof value[0] === "string")) throw new Error(`Missing dictionary ${key}.`);
	return value as FoamDictionary;
}
export function foamValue(dictionary: FoamDictionary, key: string): string | undefined {
	const value = dictionary.find(entry => entry.key === key)?.value;
	if (!value || value.some(token => typeof token !== "string")) return undefined;
	return (value as string[]).map(token => token.startsWith('"') ? JSON.parse(token) as string : token).join(" ");
}

export function fieldPatch(dictionary: FoamDictionary, name: string): FoamDictionary | undefined {
	const direct = dictionary.find(entry => entry.key === name);
	const entry = direct ?? [...dictionary].reverse().find(entry => {
		if (!entry.quoted || entry.key.length > 512) return false;
		try { return new RegExp(`^(?:${entry.key})$`).test(name); } catch { throw new Error(`Invalid patch expression ${entry.key}.`); }
	});
	return entry ? foamBlock([entry], entry.key) : undefined;
}
