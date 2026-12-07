import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import { cadUuid } from "../../../engine/cad/repair-path.ts";
import { digestPattern, readNativeJson, writeWorkflowRecord } from "./execution-store.ts";

interface MeshReturnRequest {
	id: string;
	attemptId: string;
	revision: number;
	fingerprint: string;
}

export class MeshReturnStore {
	private readonly project: string;
	private readonly taskId: string;

	constructor(project: string, taskId: string) {
		if (!/^[\w-]{1,128}$/.test(taskId)) throw new Error("Invalid mesh return task.");
		this.project = project;
		this.taskId = taskId;
	}

	private get folder() { return `.thermal/simulation-workflow/${this.taskId}/mesh-return`; }

	request(): MeshReturnRequest | undefined {
		const raw = this.read(join(this.project, this.folder, "request.json"));
		if (raw === undefined) return;
		if (!raw || typeof raw !== "object") throw new Error("The mesh return request is invalid.");
		if ("closed" in raw && raw.closed === true) return;
		const value = raw as MeshReturnRequest;
		if (!cadUuid.test(value.id) || !cadUuid.test(value.attemptId) || !digestPattern.test(value.fingerprint) ||
			!Number.isSafeInteger(value.revision)) throw new Error("The mesh return request is invalid.");
		return value;
	}

	begin(basis: Omit<MeshReturnRequest, "id">) {
		const current = this.request();
		if (current?.attemptId === basis.attemptId && current.fingerprint === basis.fingerprint && current.revision === basis.revision) return current;
		const request = { ...basis, id: randomUUID() };
		this.save(request);
		return request;
	}

	complete(requestId: string) {
		if (this.request()?.id === requestId) this.save(null);
	}

	candidate(requestId: string): string | undefined {
		if (!cadUuid.test(requestId)) throw new Error("Invalid mesh return request ID.");
		const value = this.read(join(this.project, this.folder, `${requestId}.json`)) as { caseId?: unknown } | undefined;
		if (value === undefined) return;
		if (typeof value?.caseId !== "string" || !/^[\w-]{1,128}$/.test(value.caseId))
			throw new Error("The mesh return must name a Case in this project.");
		return value.caseId;
	}

	submit(requestId: string, caseId: string): void {
		if (!cadUuid.test(requestId) || !/^[\w-]{1,128}$/.test(caseId)) throw new Error("Invalid mesh request or Case ID.");
		if (this.candidate(requestId) === caseId) return;
		if (this.request()?.id !== requestId) throw new Error("The mesh request is no longer active.");
		const directory = projectGeometryDirectory(this.project, this.folder);
		const result = join(directory, `${requestId}.json`);
		// Reserve one result per approval. The report is published by rename.
		try { mkdirSync(join(directory, `${requestId}.claim`), { mode: 0o700 }); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST" && this.candidate(requestId) === caseId) return;
			throw new Error("This approval already has a result submission. Cancel and request a new return if it was interrupted.", { cause: error });
		}
		writeWorkflowRecord(result, { caseId });
	}

	private save(request: MeshReturnRequest | null) {
		const directory = projectGeometryDirectory(this.project, this.folder);
		writeWorkflowRecord(join(directory, "request.json"), request ?? { closed: true });
	}

	private read(file: string): unknown {
		try { return readNativeJson(file).value; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
	}
}
