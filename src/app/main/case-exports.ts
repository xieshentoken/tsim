import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { listRuns } from "../../engine/history.ts";
import { solverFor } from "../../engine/solver.ts";
import { checkSupported } from "../../engine/templates/case.ts";
import { validateSpec } from "../../spec/validate.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import { buildRemoteExport } from "../../engine/export/remote-bundle.ts";
import { buildSolverExport } from "../../engine/export/solver-case.ts";
import type { ExportFile } from "../../engine/export/files.ts";
import { checkedSource, digestFiles, inside, sha, stable, type ExportDigest } from "../../engine/export/snapshot.ts";
import { writeExportArchive } from "../../engine/export/archive.ts";
import type { CaseExportCheck, CaseExportFinding, CaseExportSelection } from "../shared/case-export.ts";

export interface CaseExportContext {
	project: string; scope: string; projectDir: string; tempDir: string;
	draft: Record<string, unknown>; caseDir?: string;
	geometryWorkerPath: string; remoteRunnerPath?: string;
	protectedRoots: string[]; blocked?: string;
}
interface Plan { files: ExportFile[]; roots: string[]; findings: CaseExportFinding[]; label: string; binding: string }
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const signature = (ctx: CaseExportContext) => sha(stable({ scope: ctx.scope, draft: ctx.draft, caseDir: ctx.caseDir }));

function selectionOf(input: CaseExportSelection): CaseExportSelection {
	if (!input || !["solver","remote"].includes(input.mode) || !["current","run"].includes(input.target) || !["fresh","resume"].includes(input.start) || (input.target === "run" && (typeof input.runId !== "string" || !input.runId)) || (input.mode === "remote" && input.start !== "fresh")) throw new Error("Choose a valid export mode, source and start mode.");
	return { mode: input.mode, target: input.target, start: input.start, ...(input.target === "run" ? {runId:input.runId} : {}) };
}

async function makePlan(ctx: CaseExportContext, selection: CaseExportSelection, signal?: AbortSignal): Promise<Plan> {
	const files: ExportFile[] = [], findings: CaseExportFinding[] = [];
	const root = realpathSync(ctx.projectDir), roots = [root];
	let label = selection.target === "current" ? "Current setup" : selection.runId!, binding = selection.target === "current" ? signature(ctx) : sha(stable({scope:ctx.scope,selection}));
	try {
		if (ctx.blocked) throw new Error(ctx.blocked);
		let caseDir = ctx.caseDir, spec: unknown = ctx.draft;
		if (selection.target === "run") {
			const run = listRuns(root).find(r => r.runId === selection.runId);
			if (!run) throw new Error("The selected result no longer belongs to this project.");
			caseDir = join(root, "cases", run.caseName); label = run.title;
		}
		if (selection.mode === "solver" || selection.target === "run") {
			if (!caseDir || !inside(join(root,"cases"), realpathSync(caseDir)) || lstatSync(caseDir).isSymbolicLink()) throw new Error("No generated case is available for this source.");
			caseDir = realpathSync(caseDir);
			const meta = JSON.parse(readFileSync(checkedSource(join(caseDir,".thermal","case.json"),[root]),"utf8"));
			binding = sha(stable({ binding, metadata: meta }));
			if (selection.target === "current" && stable(meta.spec) !== stable(ctx.draft)) throw new Error("The generated case is older than the current setup. Regenerate it or select a saved result.");
			spec = meta.spec;
		}
		const issues = validateSpec(spec);
		findings.push(...issues.map(i => ({level:i.level, message:`${i.path}: ${i.message}`})));
		if (issues.some(i => i.level === "error")) return { files, roots, findings, label, binding };
		const valid = spec as SimulationSpec;
		checkSupported(valid);
		label = valid.title || label;
		if (valid.runtime.version !== "v2512") throw new Error("Export supports the tested ESI/OpenCFD OpenFOAM v2512 templates only.");
		if (solverFor(valid) === "calculix") throw new Error("This setup uses CalculiX alone and is not an OpenFOAM case.");
		if (solverFor(valid) === "coupled") findings.push({level:"warning",message:"OpenFOAM thermal stage only. CalculiX stress, warpage and temperature mapping are not included."});
		if (selection.mode === "remote") {
			for (const path of [dirname(ctx.geometryWorkerPath), ...(ctx.remoteRunnerPath ? [dirname(ctx.remoteRunnerPath)] : [])]) if (existsSync(path)) roots.push(realpathSync(path));
			files.push(...await buildRemoteExport({projectDir:root,spec:valid,geometryWorkerPath:ctx.geometryWorkerPath,remoteRunnerPath:ctx.remoteRunnerPath}));
			findings.push({level:"info",message:"Ready to transfer the setup and sources. No CAD mesh, solver or hardware-capacity test was executed locally; the recipient must mesh and run checkMesh before solving."});
		} else {
			const result = await buildSolverExport({projectDir:root,caseDir:caseDir!,start:selection.start,signal});
			files.push(...result.files); findings.push(...result.findings);
		}
		findings.push({level:"info",message:"File/setup completeness is separate from physical validity and numerical convergence. Target-device execution has not been certified by this check."});
	} catch (error) { findings.push({level:"error",message:message(error)}); }
	return { files, roots, findings, label, binding };
}

/** Checks are in-memory receipts bound to task, source bytes and all export options. */
export class CaseExports {
	get busy() { return this.active.size !== 0; }
	private checks = new Map<string, { report: CaseExportCheck; scope: string; signature: string }>();
	private active = new Map<AbortController,{done:Promise<void>;finish:()=>void}>();
	private begin(): AbortController {
		const controller=new AbortController();let finish!:()=>void;
		const done=new Promise<void>(resolve=>{finish=resolve;});
		this.active.set(controller,{done,finish});return controller;
	}
	private end(controller:AbortController):void {this.active.get(controller)?.finish();this.active.delete(controller);}
	private readonly context: () => CaseExportContext;
	constructor(context: () => CaseExportContext) { this.context = context; }
	list(): CaseExportCheck[] {
		const ctx = this.context();
		return [...this.checks.values()].filter(r => r.scope === ctx.scope).map(({report,signature: saved}) => report.selection.target === "current" && saved !== signature(ctx) ? {...report,ready:false,findings:[...report.findings,{level:"error" as const,message:"The setup changed. Check completeness again."}]} : report).reverse();
	}
	async check(input: CaseExportSelection, external?: AbortSignal): Promise<CaseExportCheck> {
		const controller = this.begin();
		try {
			const signal = external ? AbortSignal.any([controller.signal, external]) : controller.signal;
			const selection = selectionOf(input), ctx = this.context();
			const plan = await makePlan(ctx, selection, signal);
			signal.throwIfAborted();
			let digests: ExportDigest[] = [];
			try { digests = await digestFiles(plan.files, plan.roots, signal); }
			catch (error) { signal.throwIfAborted(); plan.findings.push({level:"error",message:message(error)}); }
			const report: CaseExportCheck = { id:randomUUID(),project:ctx.project,selection,label:plan.label,checkedAt:new Date().toISOString(),ready:!!digests.length&&!plan.findings.some(i=>i.level==="error"),findings:plan.findings,files:digests.length,bytes:digests.reduce((a,f)=>a+f.bytes,0),fingerprint:sha(stable({scope:ctx.scope,selection,binding:plan.binding,files:digests})) };
			if (this.context().scope !== ctx.scope || signature(this.context()) !== signature(ctx)) throw new Error("The task or setup changed while checking. Check completeness again.");
			this.checks.set(report.id,{report,scope:ctx.scope,signature:signature(ctx)});
			while (this.checks.size>24) this.checks.delete(this.checks.keys().next().value!);
			return report;
		} finally { this.end(controller); }
	}
	get(id: string): CaseExportCheck {
		const report = this.list().find(r=>r.id===id);
		if (!report?.ready) throw new Error("A passing, current completeness check is required before export.");
		return report;
	}
	async write(id: string, destination: string): Promise<void> {
		const controller = this.begin();
		try {
			const previous = this.get(id), ctx = this.context(), signal = controller.signal;
			const plan = await makePlan(ctx, previous.selection, signal), digests = await digestFiles(plan.files, plan.roots, signal);
			const fingerprint = sha(stable({scope:ctx.scope,selection:previous.selection,binding:plan.binding,files:digests}));
			if (plan.findings.some(i=>i.level==="error") || fingerprint!==previous.fingerprint) {
				const receipt=this.checks.get(id)!; receipt.report={...receipt.report,ready:false,findings:[...receipt.report.findings,{level:"error",message:"Export inputs changed. Check completeness again before exporting."}]};
				throw new Error("Export inputs changed. Check completeness again before exporting.");
			}
			await writeExportArchive({files:plan.files,digests,roots:plan.roots,protectedRoots:[ctx.projectDir,...ctx.protectedRoots],tempDir:ctx.tempDir,destination,signal,
				beforePublish:()=>{ const latest=this.context(); if(latest.scope!==ctx.scope || latest.blocked || (previous.selection.target==="current" && signature(latest)!==signature(ctx))) throw new Error("The task, setup or active work changed while exporting. Check completeness again."); },
				manifest:{format:"thermal-openfoam-export-v1",mode:previous.selection.mode,start:previous.selection.start,openfoam:"ESI/OpenCFD v2512",scope:"OpenFOAM thermal stage",checkedAt:previous.checkedAt,exportedAt:new Date().toISOString(),fingerprint,files:digests}});
		} finally { this.end(controller); }
	}
	cancel(): void { for (const controller of this.active.keys()) controller.abort(new Error("Export/check cancelled.")); }
	async close():Promise<void> {this.cancel();await Promise.all([...this.active.values()].map(value=>value.done));}
}
