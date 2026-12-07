import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Home } from "../../platform/home.ts";

export const DEFAULT_PROJECT = "default";

function validName(value: unknown): value is string {
	return typeof value === "string" && /^[\w-][\w.-]{0,254}$/.test(value);
}

function displayName(input: unknown): string {
	const name = typeof input === "string" ? input.trim().normalize("NFC") : "";
	if (!name || name.length > 120 || /[\p{Cc}\p{Cf}]/u.test(name)) throw new Error("Enter a project name of 1–120 characters.");
	return name;
}

/** Local project folders and the startup selection. */
export class ProjectSelection {
	readonly file: string;
	private readonly directory: string;

	constructor(home: Home) {
		this.file = join(home.data, "project-selection.json");
		this.directory = home.projects;
	}

	list(): string[] {
		return readdirSync(this.directory, { withFileTypes: true })
			.filter(entry => entry.isDirectory() && validName(entry.name)).map(entry => entry.name).sort();
	}

	resolve(input: string, existingOnly: boolean): { name: string; projectDir: string } {
		if (typeof input !== "string") throw new Error("Invalid project name.");
		// Keep the existing name normalization for explicit creation.
		const name = existingOnly ? input : input.replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "") || DEFAULT_PROJECT;
		if (!validName(name)) throw new Error("Invalid project name.");
		const projectDir = join(this.directory, name);
		const entry = lstatSync(projectDir, { throwIfNoEntry: false });
		if (!entry && existingOnly) throw new Error(`Project "${name}" no longer exists.`);
		if (entry && !entry.isDirectory()) throw new Error(`Project "${name}" is not a project folder.`);
		if (!entry) mkdirSync(projectDir);
		return { name, projectDir };
	}

	create(input: unknown): { name: string; projectDir: string } {
		const name = typeof input === "string" ? input.trim().replace(/\s+/g, "-") : "";
		if (!validName(name)) {
			throw new Error("Use 1–255 letters (A–Z), numbers, hyphens, underscores or periods. Start with a letter, number, hyphen or underscore.");
		}
		const projectDir = join(this.directory, name);
		this.assertNameAvailable(name);
		try { mkdirSync(projectDir); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST")
				throw new Error(`A project named "${name}" already exists. Choose another name.`);
			throw error;
		}
		return { name, projectDir };
	}

	private namesFile(projectDir: string) { return join(projectDir, ".thermal-project-name.json"); }

	name(project: string): string {
		const { projectDir } = this.resolve(project, true);
		try {
			const file = this.namesFile(projectDir);
			const info = lstatSync(file, { throwIfNoEntry: false });
			if (info?.isFile() && info.size <= 4096) return displayName(JSON.parse(readFileSync(file, "utf8")).name);
		} catch (error) { console.error(`Could not read the name of project "${project}":`, error); }
		return project;
	}

	names(projects: string[]): Record<string, string> {
		return Object.fromEntries(projects.map(project => [project, this.name(project)]));
	}

	private assertNameAvailable(name: string, except?: string) {
		const key = name.normalize("NFC").toLowerCase();
		if (this.list().some(project => project !== except && [project, this.name(project)].some(value => value.normalize("NFC").toLowerCase() === key)))
			throw new Error(`A project named "${name}" already exists. Choose another name.`);
	}

	rename(project: string, input: unknown): void {
		const { projectDir } = this.resolve(project, true);
		const name = displayName(input);
		if (name === this.name(project)) return;
		this.assertNameAvailable(name, project);
		this.store(this.namesFile(projectDir), { name });
	}

	restore(): { name?: string; notice?: string } {
		try {
			const entry = lstatSync(this.file, { throwIfNoEntry: false });
			if (!entry) return {};
			if (!entry.isFile() || entry.size > 4096) throw new Error("Invalid project preference file.");
			const value: unknown = JSON.parse(readFileSync(this.file, "utf8"));
			if (value && typeof value === "object" && "lastProject" in value && validName(value.lastProject)) {
				return { name: value.lastProject };
			}
		} catch (error) { console.error("Could not read the last project preference:", error); }
		return { notice: "The last project preference could not be read. Opened default." };
	}

	remember(name: string): void {
		this.store(this.file, { lastProject: name });
	}

	private store(file: string, value: object): void {
		const temporary = `${file}.${randomUUID()}.tmp`;
		writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
		try { renameSync(temporary, file); }
		catch (error) { unlinkSync(temporary); throw error; }
	}
}
