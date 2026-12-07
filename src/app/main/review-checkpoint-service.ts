import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import type { ReviewGridCheckpoint, ReviewGridCheckpointStatus } from "../shared/review-grid-checkpoint.ts";
import type { WorkflowScope } from "../shared/simulation-workflow.ts";
import { cloudReturnLocation, setCloudReturnLocation } from "./cloud-return-location.ts";
import { checkpointId, listCheckpoints, openCheckpoint, saveCheckpoint, type CheckpointBasis } from "./review-checkpoint-results.ts";
import { ReviewCheckpointWatch, type CheckpointBinding } from "./review-checkpoint-watch.ts";

const key = (scope: WorkflowScope) => JSON.stringify([scope.project,scope.taskId]);
export class ReviewCheckpointService {
	private readonly watcher: ReviewCheckpointWatch;
	private readonly pending = new Map<string, ReturnType<typeof saveCheckpoint>>();
	private readonly statusChanged?: (scope:WorkflowScope)=>void;
	private readonly errors = new Map<string,string>();
	private readonly shutdown = new AbortController();
	private readonly onResult: (c: ReviewGridCheckpoint) => void;

	constructor(onResult: (checkpoint: ReviewGridCheckpoint) => void, downloadsDir?: string, statusChanged?:(scope: WorkflowScope)=>void) {
		this.statusChanged = statusChanged;
		this.onResult = onResult;
		this.watcher = new ReviewCheckpointWatch(async (dir,binding,zip,archiveSha256) => {
			try {
				await openCheckpoint(dir,binding,checkpointId(binding,archiveSha256,binding.inputFingerprint));
				return;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					this.errors.set(key(binding),error instanceof Error ? error.message : String(error));
					this.statusChanged?.({project:binding.project,taskId:binding.taskId});
					throw error;
				}
			}
			await this.receive(dir,binding,binding.gridArchive,zip,async () => {});
		}, downloadsDir);
	}
	activate(dir:string) { this.watcher.activate(dir); }
	suspend() { this.watcher.activate(undefined); }
	get busy() { return this.pending.size !== 0; }
	bind(dir:string,binding:CheckpointBinding) { return this.watcher.add(dir,binding); }

	async status(dir:string, scope:WorkflowScope, mesh?:string):Promise<ReviewGridCheckpointStatus> {
		const checkpoints = (await listCheckpoints(dir,scope.project)).filter(c => c.taskId === scope.taskId && (!mesh || c.meshSha256 === mesh));
		return {...cloudReturnLocation(dir),checkpoints,importing:[...this.pending.keys()].some(id => id.startsWith(key(scope) + "/")),
			error:this.errors.get(key(scope))};
	}
	async setLocation(dir:string, folder?:string) {
		await setCloudReturnLocation(dir,folder);
		this.watcher.refresh();
	}
	async manual(dir:string, basis:CheckpointBasis, choose:(kind:"checkpoint"|"grid", start:string)=>Promise<string|undefined>,
		stillCurrent:()=>Promise<void>, start:string) {
		const zip = await choose("checkpoint",start);
		if (!zip) return;
		const sibling = join(dirname(zip),"thermal-review-grid.zip");
		const grid = existsSync(sibling) ? sibling : await choose("grid",dirname(zip));
		if (!grid) return;
		await stillCurrent();
		const result = await this.receive(dir,basis,grid,zip,stillCurrent);
		// Bind later iterations of an export originally created before automatic returns existed.
		await this.bind(dir,{...basis, inputFingerprint:result.inputFingerprint,
			gridArchive:join(result.checkpoint.path,"thermal-review-grid.zip"),
			gridArchiveSha256:result.gridArchiveSha256,landingDirectory:dirname(zip)});
		return result.checkpoint;
	}
	private receive(dir:string, basis:CheckpointBasis, grid:string, zip:string, check:()=>Promise<void>) {
		const id = key(basis) + "/" + JSON.stringify([basis.meshSha256,basis.specSha256,grid,zip]);
		const active = this.pending.get(id);
		if (active) return active;
		this.errors.delete(key(basis));
		const work = (async () => {
			const result = await saveCheckpoint(dir,basis,grid,zip,this.shutdown.signal,check);
			if (result.added) this.onResult(result.checkpoint);
			return result;
		})().catch(error => {
			this.errors.set(key(basis),error instanceof Error ? error.message : String(error));
			throw error;
		}).finally(() => { this.pending.delete(id); this.statusChanged?.({project:basis.project, taskId:basis.taskId}); });
		this.pending.set(id,work);
		this.statusChanged?.({project:basis.project, taskId:basis.taskId});
		return work;
	}
	async close() {
		this.watcher.close();
		this.shutdown.abort();
		await Promise.allSettled([...this.pending.values()]);
	}
}
