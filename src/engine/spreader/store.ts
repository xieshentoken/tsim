import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { projectEvidenceFile, projectGeometryDirectory } from "../cad/project-diagnostics.ts";
import type { Law, LawInput } from "./law.ts";
import type { SpreaderInput } from "./problem.ts";
import type { VerifyComparison } from "./run.ts";

export const SPREADER_EXAMPLES = ["gan-welded-insert", "compact-welded-inserts", "single-die-layers", "single-die-layered-insert"] as const;
export const SPREADER_FIGURES = ["temperature", "filler", "history"] as const;
export type SpreaderFigure = typeof SPREADER_FIGURES[number];
export const SPREADER_ARTIFACTS = ["summary.md", "result.json", "recipe.csv", "inserts.dxf", ...SPREADER_FIGURES.map(key => `figure-${key}.png`)];

export interface SpreaderExample { title: string; material: LawInput; design: SpreaderInput }
export function readSpreaderExample(root: string, id: typeof SPREADER_EXAMPLES[number]): SpreaderExample {
	if (!SPREADER_EXAMPLES.includes(id)) throw new Error("Choose a bundled graded-spreader example.");
	return JSON.parse(readFileSync(join(root, id + ".json"), "utf8")) as SpreaderExample;
}

export interface SpreaderRun {
	schemaVersion: 1;
	id: string;
	title: string;
	mode: SpreaderInput["process"];
	createdAt: string;
	status: "running" | "passed" | "reference" | "diagnostic" | "stopped" | "failed";
	inputSha256: string;
	resultSha256?: string;
	fieldsSha256?: string;
	example?: typeof SPREADER_EXAMPLES[number];
	maxC?: number;
	uniformC?: number;
	cells?: number;
	files: string[];
	message?: string;
	verification?: Pick<VerifyComparison, "verdict" | "refine" | "worstK" | "gridErrorK" | "meshConverged"> & { checkId: string };
}

const idPattern = /^[a-f0-9]{32}$/;
const makeId = () => randomUUID().replaceAll("-", "");
const root = "spreader/runs";
const lawName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
export const spreaderHash = (data: string) => createHash("sha256").update(data).digest("hex");
const runPath = (id: string) => {
	if (typeof id !== "string" || !idPattern.test(id)) throw new Error("Supply the exact graded-spreader run ID.");
	return `${root}/${id}`;
};

export class SpreaderStore {
	readonly projectDir: string;
	constructor(projectDir: string) { this.projectDir = realpathSync(projectDir); }

	read(path: string, limit = 16 * 1024 * 1024): string {
		const file = projectEvidenceFile(this.projectDir, path, limit);
		if (!file) throw new Error(`Missing project file '${path}'.`);
		return readFileSync(file, "utf8");
	}

	saveLaw(law: Law): string {
		if (!lawName.test(law.name)) throw new Error("Give the law a unique file name using letters, numbers, '-', '_' or '.'.");
		const dir = projectGeometryDirectory(this.projectDir, "spreader/laws");
		const path = join(dir, `${law.name}.json`);
		const text = JSON.stringify(law, null, 2);
		try { writeFileSync(path, text, { flag: "wx", mode: 0o600 }); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (this.read(`spreader/laws/${law.name}.json`, 128 * 1024) !== text)
				throw new Error("A different law uses that name. Choose a new law name.");
		}
		return relative(this.projectDir, path);
	}

	loadLaw(name: string): Law {
		if (!lawName.test(name)) throw new Error("Supply the exact saved law name.");
		const law = JSON.parse(this.read(`spreader/laws/${name}.json`, 128 * 1024)) as Law;
		if (law.schemaVersion !== 1 || law.name !== name || law.model !== "hasselman-johnson" || !law.table?.phi?.length)
			throw new Error("Saved graded-spreader law is invalid.");
		return law;
	}

	create(input: SpreaderInput, law: Law, problem: Record<string, unknown>, title = input.name, example?: SpreaderRun["example"]) {
		const id = makeId(), parent = projectGeometryDirectory(this.projectDir, root);
		const dir = join(parent, id);
		mkdirSync(dir, { mode: 0o700 });
		const payload = JSON.stringify(problem);
		for (const [name, value] of [["input.json", JSON.stringify(input, null, 2)], ["law.json", JSON.stringify(law, null, 2)], ["problem.json", payload]])
			writeFileSync(join(dir, name), value, { flag: "wx", mode: 0o600 });
		const run: SpreaderRun = { schemaVersion: 1, id, title, mode: input.process, createdAt: new Date().toISOString(), status: "running", files: [], inputSha256: spreaderHash(payload), ...(example && { example }) };
		this.save(run);
		return { run, dir, relativeDir: runPath(id) };
	}

	save(run: SpreaderRun): void {
		const dir = projectGeometryDirectory(this.projectDir, runPath(run.id));
		const temp = join(dir, `.run-${makeId()}.json`);
		writeFileSync(temp, JSON.stringify(run, null, 2) + "\n", { flag: "wx", mode: 0o600 });
		renameSync(temp, join(dir, "run.json"));
	}

	get(id: string): SpreaderRun {
		const run = JSON.parse(this.read(`${runPath(id)}/run.json`, 32 * 1024)) as SpreaderRun;
		if (run.id !== id || run.schemaVersion !== 1 || typeof run.title !== "string" || typeof run.createdAt !== "string" || !Array.isArray(run.files))
			throw new Error("Saved graded-spreader run is invalid.");
		return run;
	}

	list(): SpreaderRun[] {
		const dir = join(this.projectDir, root);
		if (!existsSync(dir)) return [];
		return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
			if (!entry.isDirectory() || !idPattern.test(entry.name)) return [];
			try { return [this.get(entry.name)]; } catch { return []; }
		}).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	}

	verifiedInput(id: string) {
		const run = this.get(id);
		const path = runPath(id);
		const problem = this.read(`${path}/problem.json`);
		const result = this.read(`${path}/result.json`);
		if (spreaderHash(problem) !== run.inputSha256 || spreaderHash(result) !== run.resultSha256 || this.fieldsHash(id) !== run.fieldsSha256)
			throw new Error("Saved graded-spreader inputs or results changed. Start a new design study.");
		return { run, result, dir: join(this.projectDir, path) };
	}

	fieldsHash(id: string): string {
		const path = projectEvidenceFile(this.projectDir, `${runPath(id)}/fields.npz`, 64 * 1024 * 1024);
		if (!path) throw new Error("The graded-spreader fields are missing.");
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	}

	newCheck(id: string) {
		const root = projectGeometryDirectory(this.projectDir, `${runPath(id)}/checks`);
		const checkId = makeId();
		const dir = join(root, checkId);
		mkdirSync(dir, { mode: 0o700 });
		return { checkId, dir };
	}

	artifact(id: string, name: string) {
		if (!SPREADER_ARTIFACTS.includes(name) || !this.get(id).files.includes(name))
			throw new Error("That output does not belong to this graded-spreader run.");
		const path = projectEvidenceFile(this.projectDir, `${runPath(id)}/${name}`, 16 * 1024 * 1024);
		if (!path) throw new Error("The graded-spreader output is missing.");
		return path;
	}

	figure(id: string, kind: SpreaderFigure): string {
		if (!SPREADER_FIGURES.includes(kind)) throw new Error("Select an available graded-spreader figure.");
		const data = readFileSync(this.artifact(id, `figure-${kind}.png`));
		if (!data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
			throw new Error("The graded-spreader figure is not a PNG.");
		return `data:image/png;base64,${data.toString("base64")}`;
	}
}
