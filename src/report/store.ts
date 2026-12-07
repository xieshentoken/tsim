/**
 * Reports on disk: <project>/reports/<id>/report.html (self-contained), report.json (the data, the
 * figures as files), figures/*.png. A report is written once and never changed; a new one gets a
 * new id.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReportData } from "./model.ts";
import { renderReportHtml } from "./render.ts";
import type { RenderedFigure } from "./collect.ts";

export interface ReportEntry {
	id: string;
	title: string;
	createdAt: string;
	scope: ReportData["scope"];
	status: ReportData["status"];
	language: ReportData["language"];
	html: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const FIGURE = /^figures\/[A-Za-z0-9_-]+\.png$/;

function localDirectory(path: string): boolean {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return false;
	if (!info.isDirectory() || realpathSync(path) !== path) throw new Error("The report directory must be local to the project and cannot be linked.");
	return true;
}

function reportFile(path: string): boolean {
	const file = lstatSync(path, { throwIfNoEntry: false });
	return !!file?.isFile() && file.nlink === 1 && file.size > 0;
}

function figurePaths(data: ReportData): string[] {
	if (!Array.isArray(data.figures) || data.figures.some(figure => !figure || !FIGURE.test(figure.file)))
		throw new Error("The report contains an invalid figure path.");
	return data.figures.map(figure => figure.file);
}

export class ReportAlreadyExists extends Error {}

/** A new report id: date, time and a slug of the title. */
export function reportId(title: string, now = new Date()): string {
	const slug = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "report";
	return `${now.toISOString().slice(0, 19).replace(/[-:T]/g, "").replace(/^(\d{8})(\d{6})$/, "$1-$2")}-${slug}`;
}

export class ReportStore {
	readonly dir: string;
	private readonly project: string;

	constructor(projectDir: string) {
		this.project = realpathSync(projectDir);
		if (!localDirectory(this.project)) throw new Error("The report project directory is unavailable.");
		this.dir = join(this.project, "reports");
	}

	private reportsExist(create = false): boolean {
		if (!localDirectory(this.project)) throw new Error("The report project directory is unavailable.");
		if (create) {
			try { mkdirSync(this.dir, { mode: 0o700 }); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		}
		return localDirectory(this.dir);
	}

	folder(id: string): string {
		if (!ID.test(id)) throw new Error(`Invalid report id '${id}'.`);
		return join(this.dir, id);
	}

	/** Writes the report folder; refuses to overwrite an existing report. */
	save(data: ReportData, figures: RenderedFigure[]): ReportEntry {
		const staging = this.stage(data, figures);
		try { return this.publish(data, staging); }
		finally { this.removeStage(staging); }
	}

	async saveVerified(data: ReportData, figures: RenderedFigure[], validate: () => Promise<void>): Promise<ReportEntry> {
		const staging = this.stage(data, figures);
		try {
			await validate();
			return this.publish(data, staging);
		} finally { this.removeStage(staging); }
	}

	private removeStage(staging: string): void {
		// A failed validation may have replaced an ancestor. Never clean up through that path.
		let local: boolean;
		try { local = this.reportsExist(); } catch { return; }
		if (local) rmSync(staging, { recursive: true, force: true });
	}

	private stage(data: ReportData, figures: RenderedFigure[]): string {
		const folder = this.folder(data.id);
		this.reportsExist(true);
		if (lstatSync(folder, { throwIfNoEntry: false })) throw new ReportAlreadyExists(`Report ${data.id} already exists.`);
		figurePaths(data);
		const staging = mkdtempSync(join(this.dir, ".report-"));
		try {
			mkdirSync(join(staging, "figures"));
			const byId = new Map(figures.map((f) => [f.id, f]));
			for (const f of data.figures) writeFileSync(join(staging, f.file), byId.get(f.id)!.png);
			writeFileSync(join(staging, "report.json"), `${JSON.stringify(data, null, 2)}\n`);
			const inline: ReportData = { ...data, figures: data.figures.map((f) => ({ ...f, dataUri: `data:image/png;base64,${byId.get(f.id)!.png.toString("base64")}` })) };
			writeFileSync(join(staging, "report.html"), renderReportHtml(inline));
			return staging;
		} catch (error) {
			rmSync(staging, { recursive: true, force: true });
			throw error;
		}
	}

	private publish(data: ReportData, staging: string): ReportEntry {
		if (!this.reportsExist() || !localDirectory(staging)) throw new Error("The staged report changed before publication.");
		this.checkFiles(staging, data);
		const folder = this.folder(data.id);
		if (lstatSync(folder, { throwIfNoEntry: false })) throw new ReportAlreadyExists(`Report ${data.id} already exists.`);
		try { renameSync(staging, folder); }
		catch (error) {
			if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
				throw new ReportAlreadyExists(`Report ${data.id} already exists.`);
			}
			throw error;
		}
		return this.entry(data, folder);
	}

	private entry(data: ReportData, folder: string): ReportEntry {
		return { id: data.id, title: data.title, createdAt: data.createdAt, scope: data.scope, status: data.status, language: data.language, html: join(folder, "report.html") };
	}

	private readData(id: string, folder: string): ReportData {
		const fd = openSync(join(folder, "report.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const file = fstatSync(fd);
			if (!file.isFile() || file.nlink !== 1 || !file.size) throw new Error("The report data is missing or linked.");
			const data = JSON.parse(readFileSync(fd, "utf8")) as ReportData;
			if (data?.id !== id) throw new Error("The report data does not match its folder.");
			return data;
		} finally { closeSync(fd); }
	}

	private checkFiles(folder: string, data: ReportData): void {
		if (!reportFile(join(folder, "report.json")) || !reportFile(join(folder, "report.html")))
			throw new Error("The report files are missing or linked.");
		const figures = figurePaths(data);
		if (figures.length && (!localDirectory(join(folder, "figures")) || figures.some(file => !reportFile(join(folder, file)))))
			throw new Error("The report figures are missing or linked.");
	}

	read(id: string): ReportData {
		const folder = this.folder(id);
		if (!this.reportsExist() || !localDirectory(folder)) throw new Error("The report is not available in this project.");
		return this.readData(id, folder);
	}

	published(id: string): { data: ReportData; entry: ReportEntry } | undefined {
		const folder = this.folder(id);
		if (!this.reportsExist() || !localDirectory(folder)) return;
		const data = this.readData(id, folder);
		this.checkFiles(folder, data);
		return { data, entry: this.entry(data, folder) };
	}

	/** Newest first. */
	list(): ReportEntry[] {
		if (!this.reportsExist()) return [];
		const out: ReportEntry[] = [];
		for (const name of readdirSync(this.dir)) {
			if (!ID.test(name)) continue;
			try {
				const report = this.published(name);
				if (report) out.push(report.entry);
			} catch {
				// Broken or linked entries are not available for viewing.
			}
		}
		return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	}

	/** The newest report of a run or study. */
	latestFor(scope: { runId?: string; studyId?: string }): ReportEntry | undefined {
		return this.list().find((r) => (scope.runId && r.scope.kind === "run" && r.scope.runId === scope.runId) || (scope.studyId && r.scope.kind === "study" && r.scope.studyId === scope.studyId));
	}
}
