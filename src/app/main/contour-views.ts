import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import type { SurfaceBundle } from "../../engine/surfaces.ts";
import { parseContours, type ContourSave, type ContourView } from "../shared/contours.ts";

interface ActiveResult { key: string; projectDir: string; caseDir: string; runId: string; time: string; fields: string[]; regions: string[]; slices: boolean; flow: boolean }
function fingerprint(caseDir: string, runId: string, time: string): string {
	const hash = createHash("sha256").update(JSON.stringify([realpathSync(caseDir), runId, time]));
	for (const name of ["case.json", "run.json"]) hash.update(readFileSync(join(caseDir, ".thermal", name)));
	return hash.digest("hex");
}

/** Per-result sidecars live outside cases; no solver file or result is modified. */
export class ContourViews {
	private active?: ActiveResult;
	prepare(projectDir: string, caseDir: string, runId: string, bundle: SurfaceBundle, flowRegions?:string[]): ContourView {
		const key = fingerprint(caseDir, runId, bundle.time);
		const current: ActiveResult = { key, projectDir: realpathSync(projectDir), caseDir, runId, time: bundle.time,
			fields: ["T", ...(bundle.fields ?? []).map(f => f.id)], regions: [...new Set(bundle.patches.map(p => p.region))], slices: !bundle.fields?.length, flow: !bundle.twoD && !bundle.fields?.length && bundle.patches.some(p => p.regionKind === "solid") && (flowRegions ? flowRegions.length > 0 : bundle.patches.some(p => p.regionKind === "fluid")) };
		this.active = current;
		try {
			const file = this.file(current, false);
			if (!existsSync(file)) return { key };
			if (lstatSync(file).size > 128 * 1024) throw new Error("Saved view is too large.");
			const saved = JSON.parse(readFileSync(file, "utf8"));
			if (saved.key !== key) throw new Error("Saved view belongs to a different result.");
			return { key, settings: parseContours(saved.settings, current.fields, current.regions, current.slices, current.flow) };
		} catch (error) { return { key, warning: `Saved contour view could not be loaded: ${error instanceof Error ? error.message : String(error)}` }; }
	}

	assertCurrent(projectDir: string, key: unknown): ActiveResult {
		const a = this.active;
		if (!a || typeof key !== "string" || key !== a.key || realpathSync(projectDir) !== a.projectDir || fingerprint(a.caseDir, a.runId, a.time) !== a.key)
			throw new Error("The result changed. Reopen it before saving or exporting its contour view.");
		return a;
	}

	save(projectDir: string, input: ContourSave): void {
		const a = this.assertCurrent(projectDir, input?.key);
		const settings = parseContours(input.settings, a.fields, a.regions, a.slices, a.flow);
		const file = this.file(a, true), temp = `${file}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temp, JSON.stringify({ key: a.key, settings }, null, 2), { mode: 0o600, flag: "wx" });
			renameSync(temp, file);
		} finally { rmSync(temp, { force: true }); }
	}

	private file(a: ActiveResult, create: boolean): string {
		let folder = a.projectDir;
		for (const name of [".thermal", "contour-views"]) {
			folder = join(folder, name);
			if (existsSync(folder)) {
				if (lstatSync(folder).isSymbolicLink()) throw new Error("Contour storage cannot be a symbolic link.");
				const rel = relative(a.projectDir, realpathSync(folder));
				if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("Contour storage is outside the project.");
			} else if (create) mkdirSync(folder, { mode: 0o700 });
		}
		const file = join(folder, `${a.key}.json`);
		if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error("Saved contour view cannot be a symbolic link.");
		return file;
	}
}
