import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { listModels, listRuns } from "../../engine/history.ts";
import type { Study } from "../../engine/study.ts";
import type { ProjectDeleteItem, ProjectDeleteOutcome } from "../shared/project-delete.ts";

/** Resolve only catalogued project entries. Never follow a nested symlink. */
function checked(root: string, path: string): string {
	const rel = relative(root, path);
	if (!rel || rel.startsWith(".." + sep) || rel === "..") throw new Error("Deletion target is outside the project.");
	let cursor = root;
	for (const part of rel.split(sep)) {
		cursor = join(cursor, part);
		if (lstatSync(cursor).isSymbolicLink()) throw new Error("Linked project entries cannot be deleted here.");
	}
	if (!realpathSync(path).startsWith(root + sep)) throw new Error("Deletion target is outside the project.");
	return path;
}

export async function deleteProjectEntries(projectDir: string, items: ProjectDeleteItem[], trash: (path: string) => Promise<void>, activeStudies: string[] = []): Promise<ProjectDeleteOutcome> {
	if (!Array.isArray(items) || !items.length || items.length > 500 || items.some(i => !i || !["model", "run", "study"].includes(i.kind) || typeof i.id !== "string")) throw new Error("Select between 1 and 500 valid project entries.");
	const root = realpathSync(projectDir);
	const models = listModels(root), runs = listRuns(root);
	const studyDir = join(root, ".thermal", "studies");
	const studies = existsSync(studyDir) ? readdirSync(checked(root, studyDir)).filter(f => f.endsWith(".json")).map(f => {
		const path = checked(root, join(studyDir, f));
		const study = JSON.parse(readFileSync(path, "utf8")) as Study;
		if (!Array.isArray(study.variants) || typeof study.id !== "string") throw new Error("Invalid study record: " + f);
		return { path, study };
	}) : [];
	const unique = [...new Map(items.map(item => [JSON.stringify([item.kind, item.id]), item])).values()];
	const targets = unique.map(item => {
		let path: string | undefined;
		if (item.kind === "model" && models.some(m => m.path === item.id)) path = join(root, item.id);
		if (item.kind === "run") {
			const run = runs.find(r => r.runId === item.id);
			if (run && ["queued", "meshing", "running"].includes(run.state)) throw new Error("Stop the calculation before deleting: " + run.title);
			if (run) path = join(root, "cases", run.caseName);
			for (const { study } of studies) if (study.variants.some(v => v.runId === item.id) && !unique.some(i => i.kind === "study" && i.id === study.id)) throw new Error(`Select the study '${study.title}' as well, or delete it first.`);
		}
		if (item.kind === "study") {
			if (activeStudies.includes(item.id)) throw new Error("Stop the study before deleting it.");
			path = studies.find(s => s.study.id === item.id)?.path;
		}
		if (!path) throw new Error("This item is no longer in the project. Refresh the list: " + item.id);
		return { item, path: checked(root, path) };
	}).sort((a, b) => Number(b.item.kind === "study") - Number(a.item.kind === "study"));
	const result: ProjectDeleteOutcome = { deleted: [], failures: [] };
	for (const { item, path } of targets) {
		try {
			checked(root, path);
			// A failed Study move must not leave its variants dangling.
			if (item.kind === "run" && studies.some(s => existsSync(s.path) && s.study.variants.some(v => v.runId === item.id))) throw new Error("The referencing study could not be deleted; this run was kept.");
			await trash(path);
			result.deleted.push(item);
		} catch (error) { result.failures.push({ item, message: error instanceof Error ? error.message : String(error) }); }
	}
	return result;
}
