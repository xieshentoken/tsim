import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { colabCpuLabel, type ColabRuntimeInventory, type ColabRuntimeStatus } from "../../shared/colab-runtime.ts";
import type { CloudJobBackend } from "../simulation-workflow/cloud-job-backend.ts";
import { createColabCloudBackend, colabLimits } from "./colab-backend.ts";
import { ColabAllocationRefused, ColabCli, colabExecutable } from "./colab-cli.ts";
import { colabRuntimeProbe, inspectColabRuntime, installColabOpenFoam } from "./colab-runtime.ts";

const sessionName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
const shapeType = z.enum(["standard", "high-ram"]);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const choiceType = z.object({ session: sessionName, shape: shapeType, assignment: hash });
const creationType = choiceType.omit({ assignment: true });
const observationType = colabRuntimeProbe.extend({
	origin: z.enum(["borrowed", "created", "creation-unconfirmed"]),
	assignment: hash,
	observedAt: z.string().datetime(),
});
const targetConfig = z.object({
	cliPath: z.string(),
	session: sessionName,
	shape: shapeType.optional(),
	limits: z.object({ maxCores: z.number().int().positive(), maxMemoryGiB: z.number().positive() }),
	observation: observationType.optional(),
});
const pendingType = creationType.extend({
	cliPath: z.string(),
	confirmed: z.boolean(),
	assignment: hash.optional(),
	boot: hash.optional(),
});
const settings = z.object({
	version: z.literal(1),
	selected: z.string().optional(),
	cliPath: z.string().optional(),
	targets: z.array(targetConfig),
	pending: z.array(pendingType).default([]),
});

type TargetConfig = z.infer<typeof targetConfig>;
type TargetEntries = Map<string, { config: TargetConfig; backend: CloudJobBackend }>;
type PendingCreation = z.infer<typeof pendingType>;
type Inspection = Awaited<ReturnType<typeof inspectColabRuntime>>;
type Confirm = (title: string, detail: string, button: string) => Promise<boolean>;
const creationUnconfirmed = "The Colab assignment could not be confirmed. Use Reconcile Colab creation to check the same name and instance before making another request.";

function checkedSession(session: unknown): string {
	if (!sessionName.safeParse(session).success) {
		throw new Error("Enter the session name, up to 64 letters, numbers, dots, underscores or hyphens.");
	}
	return session as string;
}

/** Local runtime selection and allocation intents. Authentication remains with the official CLI. */
export class ColabTargetSettings {
	private readonly file: string;
	private readonly lifetime = new AbortController();
	private selected?: string;
	private cliPath?: string;
	private pending: PendingCreation[] = [];
	private entries: TargetEntries = new Map();
	problem?: string;

	constructor(dataDirectory: string) {
		this.file = join(dataDirectory, "cloud-job-targets.json");
		try {
			const file = lstatSync(this.file, { throwIfNoEntry: false });
			if (!file) return;
			if (!file.isFile()) throw new Error("Invalid Colab target file.");
			const saved = settings.parse(JSON.parse(readFileSync(this.file, "utf8")));
			const restored: TargetEntries = new Map();
			for (const config of saved.targets) {
				const backend = createColabCloudBackend(config);
				restored.set(backend.target.id, { config, backend });
			}
			if (saved.selected && !restored.has(saved.selected)) throw new Error("Invalid saved Colab selection.");
			this.selected = saved.selected;
			this.cliPath = saved.cliPath ?? (saved.selected ? restored.get(saved.selected)?.config.cliPath : undefined);
			this.pending = saved.pending;
			this.entries = restored;
		} catch {
			this.problem = "Saved Colab settings could not be read. Connect the original runtime again to recover its jobs.";
		}
	}

	get = (targetId = this.selected): CloudJobBackend | undefined => targetId ? this.entries.get(targetId)?.backend : undefined;

	get hasCli(): boolean { return this.cliPath !== undefined; }

	pendingCreations(): ColabRuntimeInventory["pendingCreations"] {
		return this.pending.filter(intent => intent.cliPath === this.cliPath)
			.map(({ session, shape }) => ({ session, shape }));
	}

	runtime(): ColabRuntimeStatus | undefined {
		const config = this.selected ? this.entries.get(this.selected)?.config : undefined;
		if (!this.selected || !config?.observation) return;
		const { boot: _boot, assignment: _assignment, ...observation } = config.observation;
		return { targetId: this.selected, session: config.session, shape: config.shape ?? "standard", ...observation };
	}

	async list(choose?: () => Promise<string | undefined>): Promise<ColabRuntimeInventory | undefined> {
		const path = choose ? await choose() : this.chosenCli();
		if (!path) return;
		const cliPath = await colabExecutable(path);
		const signal = this.lifetime.signal;
		const cli = new ColabCli({ cliPath, session: "thermal-sim" });
		await cli.checkVersion(signal);
		const sessions = ColabCli.cpuChoices(await cli.sessions(signal));
		if (cliPath !== this.cliPath) this.save({ cliPath });
		return { sessions, pendingCreations: this.pendingCreations() };
	}

	async connect(session: string, choose: () => Promise<string | undefined>): Promise<boolean> {
		checkedSession(session);
		const path = await choose();
		if (!path) return false;
		const cliPath = await colabExecutable(path);
		const cli = new ColabCli({ cliPath, session });
		await cli.checkVersion(this.lifetime.signal);
		await this.connectTo(cli);
		return true;
	}

	async connectListed(raw: unknown): Promise<boolean> {
		const choice = choiceType.parse(raw);
		const cli = new ColabCli({ cliPath: this.chosenCli(), session: choice.session });
		await this.connectTo(cli, choice);
		return true;
	}

	async create(raw: unknown, approve: Confirm): Promise<boolean> {
		const request = creationType.parse(raw);
		const cliPath = this.chosenCli();
		const cli = new ColabCli({ cliPath, session: request.session });
		const signal = this.lifetime.signal;
		if (this.pendingFor(cliPath, request.session)) throw new Error(creationUnconfirmed);
		if (!await approve("Create Colab runtime?",
			`Create ${request.session} as ${colabCpuLabel(request.shape)} using your signed-in Colab account. This may consume quota or compute units. High-RAM availability depends on your entitlement.`,
			"Create runtime")) return false;
		await cli.checkVersion(signal);
		const rows = await cli.sessions(signal);
		if (rows.some(row => row.session === request.session)) {
			throw new Error("This Colab session name is already in use. Select the existing instance or choose a new name.");
		}
		// Save the intent before invoking the mutating CLI command so a lost response never causes a second allocation.
		if (this.pendingFor(cliPath, request.session)) throw new Error(creationUnconfirmed);
		let intent: PendingCreation = { ...request, cliPath, confirmed: false };
		this.save({ pending: [...this.pending, intent] });
		try {
			await cli.createCpuRuntime(request.shape, signal);
			intent = { ...intent, confirmed: true };
			this.savePending(intent);
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof ColabAllocationRefused) {
				this.save({ pending: this.withoutPending(intent) });
				throw error;
			}
		}
		return this.reconcileIntent(cliPath, request.session);
	}

	reconcile(session: unknown): Promise<boolean> {
		return this.reconcileIntent(this.chosenCli(), checkedSession(session));
	}

	private async reconcileIntent(cliPath: string, session: string): Promise<boolean> {
		const intent = this.pendingFor(cliPath, session);
		if (!intent) throw new Error("There is no pending creation for this Colab CLI.");
		const cli = new ColabCli({ cliPath, session: intent.session });
		const signal = this.lifetime.signal;
		try {
			const rows = (await cli.sessions(signal)).filter(row => row.session === intent.session);
			const [choice] = ColabCli.cpuChoices(rows);
			if (rows.length !== 1 || !choice || choice.shape !== intent.shape ||
				(intent.assignment && intent.assignment !== choice.assignment)) throw new Error(creationUnconfirmed);
			this.savePending({ ...intent, assignment: choice.assignment });
			const inspection = await inspectColabRuntime(cli, signal, choice);
			if (intent.boot && intent.boot !== inspection.probe.boot) throw new Error(creationUnconfirmed);
			this.savePending({ ...intent, assignment: choice.assignment, boot: inspection.probe.boot });
			this.select(cli, inspection, intent.confirmed ? "created" : "creation-unconfirmed",
				this.withoutPending(intent));
		} catch {
			signal.throwIfAborted();
			throw new Error(creationUnconfirmed);
		}
		return true;
	}

	async check(targetId: unknown): Promise<boolean> {
		const config = this.selectedConfig(targetId);
		const cli = new ColabCli(config);
		const inspection = await this.inspectSelected(cli, config);
		this.select(cli, inspection, config.observation?.origin ?? "borrowed");
		return true;
	}

	async install(targetId: unknown, observedAt: unknown, approve: Confirm, script: () => string): Promise<boolean> {
		const config = this.selectedConfig(targetId);
		if (!config.observation || config.observation.observedAt !== observedAt) throw new Error("Check this runtime before approving OpenFOAM installation.");
		if (config.observation.openFoamReady) return true;
		if (!await approve("Install OpenFOAM v2512?",
			`Run ThermalSim’s bundled OpenCFD repository and package setup on ${config.session} (${colabCpuLabel(config.shape ?? "standard")}). This changes packages on that instance.`,
			"Install OpenFOAM")) return false;
		const signal = this.lifetime.signal;
		const cli = new ColabCli(config);
		const current = await this.inspectSelected(cli, config);
		let installFailure: Error | undefined;
		if (!current.probe.openFoamReady) {
			const source = script();
			try { await installColabOpenFoam(cli, signal, current.probe.boot, source); }
			catch (error) {
				signal.throwIfAborted();
				installFailure = error instanceof Error ? error : new Error("The OpenFOAM installation could not be confirmed.");
			}
		}
		// A failed connection can lose the installer reply after packages were installed.
		const checked = await this.inspectSelected(cli, config).catch(error => {
			signal.throwIfAborted();
			if (!installFailure) throw error;
			const detail = error instanceof Error ? ` ${error.message}` : "";
			throw new Error(`${installFailure.message} The follow-up runtime check also failed.${detail}`);
		});
		this.select(cli, checked, config.observation.origin);
		if (!checked.probe.openFoamReady) {
			throw installFailure ?? new Error("The setup finished, but the follow-up check could not verify OpenCFD OpenFOAM v2512. Check the package and solver versions on this named runtime.");
		}
		return true;
	}

	close(): void { this.lifetime.abort(); }

	private async connectTo(cli: ColabCli, expected?: z.infer<typeof choiceType>) {
		if (this.pendingFor(cli.selector.cliPath, cli.selector.session)) throw new Error(creationUnconfirmed);
		const inspection = await inspectColabRuntime(cli, this.lifetime.signal, expected);
		this.select(cli, inspection);
	}

	private async inspectSelected(cli: ColabCli, config: TargetConfig) {
		const known = config.observation;
		const shape = config.shape ?? "standard";
		const inspection = await inspectColabRuntime(cli, this.lifetime.signal, known && {
			session: config.session, assignment: known.assignment, shape,
		});
		if (inspection.runtime.shape !== shape || (known && known.boot !== inspection.probe.boot)) {
			throw new Error("This Colab instance was replaced. Select the current runtime before preparing new work.");
		}
		return inspection;
	}

	private selectedConfig(targetId: unknown): TargetConfig {
		const config = this.selected && targetId === this.selected ? this.entries.get(this.selected)?.config : undefined;
		if (!config) throw new Error("Select the Colab runtime you want to check or prepare.");
		return config;
	}

	private chosenCli(): string {
		if (!this.cliPath) throw new Error("Choose the installed Google Colab CLI first.");
		return this.cliPath;
	}

	private pendingFor(cliPath: string, session: string) {
		return this.pending.find(intent => intent.cliPath === cliPath && intent.session === session);
	}

	private withoutPending(intent: PendingCreation) {
		return this.pending.filter(other => other.cliPath !== intent.cliPath || other.session !== intent.session);
	}

	private savePending(intent: PendingCreation) {
		this.save({ pending: [...this.withoutPending(intent), intent] });
	}

	private select(cli: ColabCli, { runtime, probe }: Inspection, origin?: ColabRuntimeStatus["origin"], pending = this.pending): void {
		const limits = colabLimits(probe.cores, probe.memoryGiB);
		const config = { ...cli.selector, shape: runtime.shape, limits };
		const backend = createColabCloudBackend(config);
		const id = backend.target.id;
		const known = this.entries.get(id)?.config.observation;
		const same = known?.assignment === runtime.assignment && known.boot === probe.boot;
		const observation = { ...probe, assignment: runtime.assignment, origin: origin ?? (same ? known.origin : "borrowed"),
			observedAt: new Date().toISOString() } as const;
		const entries = new Map(this.entries);
		entries.set(id, { config: { ...config, observation }, backend });
		this.save({ entries, selected: id, cliPath: config.cliPath, pending });
	}

	private save({ entries = this.entries, selected = this.selected, cliPath = this.cliPath, pending = this.pending }: {
		entries?: TargetEntries; selected?: string; cliPath?: string; pending?: PendingCreation[];
	}): void {
		this.lifetime.signal.throwIfAborted();
		const content = { version: 1, selected, cliPath, targets: [...entries.values()].map(entry => entry.config), pending };
		const temporary = `${this.file}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, JSON.stringify(content, null, 2) + "\n", { flag: "wx", mode: 0o600 });
			renameSync(temporary, this.file);
		} catch (error) {
			rmSync(temporary, { force: true });
			throw error;
		}
		this.entries = entries;
		this.selected = selected;
		this.cliPath = cliPath;
		this.pending = pending;
		this.problem = undefined;
	}
}
