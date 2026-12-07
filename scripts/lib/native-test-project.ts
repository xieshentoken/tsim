import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

function inside(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return path === "" || !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

/** Check both lexical and resolved ancestry before any output directory is created. */
export function independentNativeTestProject(sourceProject: string, output: string): string {
	if (!isAbsolute(output)) throw new Error("Native test output must be absolute.");
	const source = resolve(sourceProject), target = resolve(output), sourceReal = realpathSync(source);
	if (!lstatSync(sourceReal).isDirectory()) throw new Error("Native test source project must be a directory.");
	let ancestor = target;
	const missing: string[] = [];
	while (!lstatSync(ancestor, { throwIfNoEntry: false })) { missing.unshift(basename(ancestor)); ancestor = dirname(ancestor); }
	const targetReal = resolve(realpathSync(ancestor), ...missing);
	if (inside(source, target) || inside(target, source) || inside(sourceReal, targetReal) || inside(targetReal, sourceReal)) throw new Error("Native test output must be independent: source/output cannot overlap or contain one another, including through symbolic links.");
	return targetReal;
}
