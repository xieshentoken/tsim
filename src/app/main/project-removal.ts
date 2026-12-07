import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ProjectDeletePreview } from "../shared/project-management.ts";
import { ProjectSelection } from "./project-selection.ts";
import { assertProjectStorageIdle, managedDirectory, projectManagedReturns } from "./project-managed-returns.ts";

/** One confirmation belongs to the exact project folder and external folders reviewed. */
export class ProjectRemoval {
	private reviewed?: { token: string; snapshot: Awaited<ReturnType<ProjectRemoval["snapshot"]>> };
	private readonly projects: ProjectSelection;
	constructor(projects: ProjectSelection) { this.projects = projects; }

	private async snapshot(project: string) {
		const { projectDir: selected } = this.projects.resolve(project, true);
		const projectDir = join(realpathSync(dirname(selected)), basename(selected));
		const root = managedDirectory(projectDir);
		if (!root) throw new Error("The project folder is unavailable.");
		assertProjectStorageIdle(projectDir);
		const external = await projectManagedReturns(projectDir, project);
		return { project, name: this.projects.name(project), projectDir,
			identity: [root.dev, root.ino, root.birthtimeMs], ...external };
	}

	async preview(project: string): Promise<ProjectDeletePreview> {
		const snapshot = await this.snapshot(project);
		const token = randomUUID();
		this.reviewed = { token, snapshot };
		return { project, name: snapshot.name, projectDirectory: snapshot.projectDir,
			externalReturns: snapshot.fingerprint.map(row => row[0]), preservedReturns: snapshot.preserved, token };
	}

	async move(project: string, token: string, prepare: () => Promise<void>, trash: (path: string) => Promise<void>) {
		const reviewed = this.reviewed;
		if (!reviewed || reviewed.token !== token || reviewed.snapshot.project !== project) throw new Error("Review the current project deletion before confirming.");
		this.reviewed = undefined;
		const verify = async () => {
			const snapshot = await this.snapshot(project);
			if (!isDeepStrictEqual(snapshot, reviewed.snapshot)) throw new Error("The project or its return folders changed. Review the deletion again.");
			return snapshot;
		};
		await verify();
		await prepare();
		const snapshot = await verify();
		let moved = 0;
		try {
			for (const [path, device, inode, changed] of snapshot.fingerprint) {
				const info = managedDirectory(path);
				if (!info || info.dev !== device || info.ino !== inode || info.ctimeMs !== changed) throw new Error("A return folder changed after review.");
				await trash(path);
				moved++;
			}
			const root = managedDirectory(snapshot.projectDir);
			if (!root || !isDeepStrictEqual([root.dev, root.ino, root.birthtimeMs], snapshot.identity)) throw new Error("The project folder changed after review.");
			assertProjectStorageIdle(snapshot.projectDir);
			await trash(snapshot.projectDir);
		} catch (cause) {
			const detail = cause instanceof Error ? cause.message : String(cause);
			throw new Error(`${moved ? `${moved} return folder(s) moved to Trash. ` : ""}The project folder was kept. ${detail}`, { cause });
		}
	}
}
