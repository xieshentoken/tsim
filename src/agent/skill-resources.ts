/** App-owned Pi resources. No settings, packages or ambient Pi discovery enter this loader. */
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	VERSION, createEventBus, createExtensionRuntime, createSyntheticSourceInfo, defineTool,
	formatSkillsForPrompt, parseFrontmatter,
	type EventBus, type Extension, type ExtensionFactory, type ExtensionRuntime,
	type InlineExtension, type LoadExtensionsResult, type ResourceDiagnostic, type ResourceLoader, type Skill,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CAD_PREPARATION_SKILL, verifyCadPreparationSkill, type CadPreparationInterface } from "./cad-tool-interface.ts";

export const SKILL_READER_TOOL_NAME = "read_skill";
export const SKILL_TEXT_BYTES = 64 * 1024;
const MAX_SKILL_FILES = 512;
const MAX_SKILL_DEPTH = 12;
const MAX_SKILL_SOURCE_BYTES = 1024 * 1024;
const TEXT_EXTENSIONS = /\.(md|txt|rst|json|ya?ml|toml|csv|ts|tsx|js|mjs|cjs|py|sh|html|css|svg|xml|ini|conf)$/i;

export interface AppResourceLoaderOptions {
	cwd: string;
	agentDir: string;
	skillsDir: string;
	extensionFactories?: InlineExtension[];
	systemPrompt: string;
}

type InlineFactoryLoader = (factory: ExtensionFactory, cwd: string, eventBus: EventBus, runtime: ExtensionRuntime, path?: string) => Promise<Extension>;
let factoryLoader: Promise<InlineFactoryLoader> | undefined;
/** Pi 1.3.0 does not export this factory-only API at its package entry. Keep that compatibility boundary here. */
async function sdkInlineFactoryLoader(): Promise<InlineFactoryLoader> {
	if (VERSION !== "1.3.0") throw new Error(`App resource loader requires Pi SDK 1.3.0; found ${VERSION}. Verify the inline extension API before upgrading.`);
	return factoryLoader ??= (async () => {
		// This SDK exposes only an ESM import condition, so CommonJS require.resolve cannot resolve it.
		const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
		const module = await import(pathToFileURL(join(dirname(entry), "core", "extensions", "loader.js")).href);
		if (typeof module.loadExtensionFromFactory !== "function") throw new Error("Pi SDK inline extension loader is unavailable.");
		return module.loadExtensionFromFactory as InlineFactoryLoader;
	})();
}

function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/** Reject links at every component, including the skill root; verify the opened file before reading it. */
function localText(root: string, file: string, maxBytes: number): string {
	if (!inside(root, file)) throw new Error("Skill file must stay inside its skill directory.");
	let current = root;
	const parts = ["", ...relative(root, file).split(sep).filter(Boolean)];
	for (const part of parts) {
		if (part) current = join(current, part);
		if (lstatSync(current).isSymbolicLink()) throw new Error("Symbolic links are not allowed in application skills.");
	}
	const expected = lstatSync(file);
	if (!expected.isFile()) throw new Error("Skill reader accepts regular text files only.");
	if (expected.size > maxBytes) throw new Error(`Skill text file exceeds ${maxBytes} bytes; split it into smaller reference files.`);
	const canonicalRoot = realpathSync(root);
	const canonicalFile = realpathSync(file);
	if (!inside(canonicalRoot, canonicalFile)) throw new Error("Skill file resolves outside its skill directory.");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size > maxBytes) throw new Error("Skill file changed while opening; retry after the file is stable.");
		// Bound reads even if a different process appends to the file after fstat.
		const buffer = Buffer.allocUnsafe(maxBytes + 1);
		let used = 0;
		while (used < buffer.length) {
			const count = readSync(fd, buffer, used, buffer.length - used, null);
			if (!count) break;
			used += count;
		}
		const bytes = buffer.subarray(0, used);
		if (bytes.length > maxBytes || bytes.includes(0)) throw new Error("Skill reader accepts bounded UTF-8 text only.");
		try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
		catch { throw new Error("Skill reader accepts UTF-8 text only."); }
	} finally { closeSync(fd); }
}

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
const detail = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Load SKILL.md roots only. README and arbitrary Markdown are supporting files, not executable skill declarations. */
function discoverSkills(roots: Array<{ path: string; container: string }>): { skills: Skill[]; diagnostics: ResourceDiagnostic[]; roots: Map<string, { path: string; canonical: string }> } {
	const skills: Skill[] = [], diagnostics: ResourceDiagnostic[] = [];
	const skillRoots = new Map<string, { path: string; canonical: string }>();
	const names = new Map<string, Skill>();
	let visited = 0;
	for (const { path: root, container } of roots) {
		const warn = (path: string, message: string) => diagnostics.push({ type: "warning", path, message });
		try {
			const stat = lstatSync(container);
			if (stat.isSymbolicLink() || !stat.isDirectory()) { warn(container, "Application skill containers must be real directories; symbolic links are not loaded."); continue; }
		} catch (error) { if (!missing(error)) warn(container, detail(error)); continue; }
		function visit(dir: string, depth: number): void {
			if (++visited > MAX_SKILL_FILES) throw new Error(`Application skill discovery exceeds ${MAX_SKILL_FILES} directories.`);
			if (depth > MAX_SKILL_DEPTH) { warn(dir, "Application skill nesting exceeds the supported depth."); return; }
			let entries;
			try {
				const stat = lstatSync(dir);
				if (stat.isSymbolicLink() || !stat.isDirectory()) { warn(dir, "Skill directories must be real directories; symbolic links are not loaded."); return; }
				entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
			} catch (error) { if (!missing(error)) warn(dir, detail(error)); return; }
			const declaration = entries.find(entry => entry.name === "SKILL.md");
			if (declaration) {
				const filePath = join(dir, "SKILL.md");
				try {
					// Parsing uses Pi's own frontmatter parser, with file access bounded by this app.
					const { frontmatter } = parseFrontmatter<Record<string, unknown>>(localText(container, filePath, SKILL_TEXT_BYTES));
					const name = typeof frontmatter.name === "string" ? frontmatter.name : dir.split(sep).at(-1)!;
					const description = frontmatter.description;
					if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) throw new Error("Skill name must contain at most 64 lowercase letters, numbers and single hyphens.");
					if (typeof description !== "string" || !description.trim() || description.length > 1024) throw new Error("Skill needs a nonempty description of at most 1024 characters.");
					if (names.has(name)) {
						diagnostics.push({ type: "collision", path: filePath, message: `Application skill '${name}' is already defined; the bundled/earlier skill is retained.`, collision: { resourceType: "skill", name, winnerPath: names.get(name)!.filePath, loserPath: filePath } });
						return;
					}
					const skill: Skill = { name, description: description.trim(), filePath, baseDir: dir, disableModelInvocation: frontmatter["disable-model-invocation"] === true,
						sourceInfo: createSyntheticSourceInfo(filePath, { source: "app", scope: "user", baseDir: dir }) };
					names.set(name, skill); skills.push(skill);
					skillRoots.set(filePath, { path: container, canonical: realpathSync(container) });
				} catch (error) { warn(filePath, detail(error)); }
				return;
			}
			for (const entry of entries) {
				if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
				if (entry.isSymbolicLink()) warn(join(dir, entry.name), "Symbolic links are not loaded as application skills.");
				else if (entry.isDirectory()) visit(join(dir, entry.name), depth + 1);
			}
		}
		visit(root, 0);
	}
	return { skills, diagnostics, roots: skillRoots };
}

export class AppResourceLoader implements ResourceLoader {
	private readonly options: AppResourceLoaderOptions;
	private readonly eventBus = createEventBus();
	private extensions: LoadExtensionsResult = { extensions: [], errors: [], runtime: createExtensionRuntime() };
	private skills: ReturnType<typeof discoverSkills> = { skills: [], diagnostics: [], roots: new Map() };
	private cadInterface?: CadPreparationInterface;

	constructor(options: AppResourceLoaderOptions) {
		this.options = { ...options, cwd: resolve(options.cwd), agentDir: resolve(options.agentDir), skillsDir: resolve(options.skillsDir), extensionFactories: [...(options.extensionFactories ?? [])] };
	}

	getExtensions() { return this.extensions; }
	getSkills() { return { skills: this.skills.skills.map(skill => ({ ...skill })), diagnostics: [...this.skills.diagnostics] }; }
	getPrompts() { return { prompts: [], diagnostics: [] }; }
	getThemes() { return { themes: [], diagnostics: [] }; }
	getAgentsFiles() { return { agentsFiles: [] }; }
	getSystemPrompt() { return this.options.systemPrompt; }
	getSystemPromptSource() { return undefined; }
	getAppendSystemPromptSources() { return []; }
	getAppendSystemPrompt(): string[] {
		const listed = this.skills.skills.filter(skill => !skill.disableModelInvocation);
		return listed.length ? [`Application skills are stored only in this application's directories. Use read_skill with a listed skill name and an optional relative text-file path to read their instructions and references. It never executes scripts.\n${formatSkillsForPrompt(listed, "indirect")}`] : [];
	}
	extendResources(paths: Parameters<ResourceLoader["extendResources"]>[0]): void {
		if (Object.values(paths).some(value => value?.length)) throw new Error("Application resources are sealed; extension-discovered skill, prompt and theme paths are not accepted.");
	}

	async reload(): Promise<void> {
		// No DefaultResourceLoader/PackageManager is constructed: settings cannot trigger discovery, installs or network.
		const skills = discoverSkills([{ path: this.options.skillsDir, container: this.options.skillsDir }, { path: join(this.options.agentDir, "skills"), container: this.options.agentDir }]);
		const loadFactory = await sdkInlineFactoryLoader();
		const runtime = createExtensionRuntime();
		const result: LoadExtensionsResult = { extensions: [], errors: [], runtime };
		for (const [index, input] of this.options.extensionFactories!.entries()) {
			const named = typeof input !== "function";
			const path = `<inline:${named ? input.name : index + 1}>`;
			try {
				const extension = await loadFactory(named ? input.factory : input, this.options.cwd, this.eventBus, runtime, path);
				extension.hidden = named && input.hidden;
				extension.replaceable = named && input.replaceable === true;
				result.extensions.push(extension);
			} catch (error) { result.errors.push({ path, error: detail(error) }); }
		}
		this.skills = skills;
		this.extensions = result;
	}

	checkCadPreparationSkill(contract: CadPreparationInterface) {
		this.cadInterface = contract;
		if (!this.skills.skills.some(skill => skill.name === CAD_PREPARATION_SKILL)) return { status: "missing" as const };
		try {
			this.readSkill(CAD_PREPARATION_SKILL, "SKILL.md", 1, 1);
			return { status: "consistent" as const, version: contract.version };
		} catch (error) {
			return { status: "mismatch" as const, problem: detail(error) };
		}
	}

	readSkill(name: string, file = "SKILL.md", offset = 1, limit = 200) {
		const skill = this.skills.skills.find(entry => entry.name === name);
		if (!skill) throw new Error(`Unknown application skill '${name}'. Use a skill listed by this application.`);
		if (!file || isAbsolute(file) || file.includes("\\") || file.includes("\0") || file.split("/").some(part => part === ".." || part.startsWith("."))) throw new Error("Skill path must be a relative path inside its skill, without parent or hidden components.");
		if (!TEXT_EXTENSIONS.test(file)) throw new Error("Skill reader supports text reference files only.");
		if (!Number.isInteger(offset) || offset < 1 || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("Skill line offset must be positive and limit must be between 1 and 1000.");
		const target = resolve(skill.baseDir, file);
		const root = this.skills.roots.get(skill.filePath)!;
		if (realpathSync(root.path) !== root.canonical) throw new Error("Application skill root changed or resolves outside its original directory; reload application skills.");
		if (!inside(skill.baseDir, target)) throw new Error("Skill file must stay inside its skill directory.");
		const text = localText(root.path, target, MAX_SKILL_SOURCE_BYTES);
		if (this.cadInterface && name === CAD_PREPARATION_SKILL && target === skill.filePath) {
			verifyCadPreparationSkill(text, this.cadInterface);
		}
		const lines = text.split(/\r?\n/);
		const selected = lines.slice(offset - 1, offset - 1 + limit);
		let output = "", count = 0;
		for (const line of selected) {
			const next = `${offset + count}: ${line}\n`;
			if (Buffer.byteLength(output) + Buffer.byteLength(next) > SKILL_TEXT_BYTES - 256) break;
			output += next; count++;
		}
		if (!count && selected.length) throw new Error("A skill text line exceeds the reader's 64 KiB output limit; split it into shorter lines.");
		return { name, path: file, text: output, totalLines: lines.length, nextOffset: offset - 1 + count < lines.length ? offset + count : undefined };
	}

	skillTools() { return createSkillTools(this); }
}

export function createAppResourceLoader(options: AppResourceLoaderOptions): AppResourceLoader { return new AppResourceLoader(options); }

export function createSkillTools(loader: AppResourceLoader) {
	return [defineTool({
		name: SKILL_READER_TOOL_NAME, label: "Read application skill",
		description: "Read an application-local skill's SKILL.md or a relative text reference inside that same skill. Only discovered app skills are accepted; no general file access, script execution, symbolic links or parent-directory paths. Output is limited to 64 KiB; use nextOffset for continuation.",
		parameters: Type.Object({ name: Type.String({ minLength: 1 }), path: Type.Optional(Type.String({ minLength: 1 })), offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })) }),
		async execute(_id, input, signal) {
			signal?.throwIfAborted();
			const result = loader.readSkill(input.name, input.path, input.offset, input.limit);
			return { content: [{ type: "text" as const, text: result.text + (result.nextOffset ? `\n[More lines available: offset ${result.nextOffset}.]` : "") }], details: result };
		},
	})];
}
