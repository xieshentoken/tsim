import { interfaceRegionOptions } from "../../shared/interface-repair.ts";
import { Value } from "typebox/value";
import { SimulationSpec } from "../../../spec/schema.ts";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { ProjectState } from "../../../agent/project-state.ts";
import { GeometryWorkerError } from "../../../engine/cad/worker-process.ts";
import { readSourceShellEvidence } from "../../../engine/cad/source-shell-evidence.ts";
import { readOwnedPatchEvidence } from "../../../engine/cad/owned-patch-evidence.ts";
import { readMeshPartitionEvidence } from "../../../engine/cad/mesh-partition-evidence.ts";
import type { MeshFailureEvidence } from "../../../engine/mesh-failure.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { projectGeometryDirectory, projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { DomainDiagnosticMode, ThermalDomainPreview } from "../../../engine/cad/thermal-domain-preview.ts";
import type { SimulationEngine } from "../../../engine/types.ts";
import { firstUnconfirmedModelReview, type ModelOperationReview, type ModelReviewEdit, type ModelReviewStep } from "../../shared/model-operation-review.ts";
import { jsonHash, readNativeJson, writeWorkflowRecord, type ExecutionRecord } from "./execution-store.ts";
import { hasStrictMesh } from "./viewport-artifact.ts";
import { modelReviewChanges, reviewGeometrySpec } from "./model-review-spec.ts";
import { nativeWorkflowMessage } from "../../shared/legacy-native-workflow-copy.ts";
import type { CadPreprocessingBinding } from "../../shared/cad-preprocessing.ts";

interface Source { file: string; sha256: string; revision: number; alternateFile?: string }
interface Inspection { key: string; clear: boolean; message: string }
interface Receipt { inspection?: Inspection; domainFailure?: { key: string; evidence: MeshFailureEvidence }; confirmed: Partial<Record<ModelReviewStep, string>> }
const steps: ModelReviewStep[] = ["inspection", "domains", "ports", "interfaces", "mesh"];
const geometrySteps: ModelReviewStep[] = ["domains", "ports", "interfaces"];
const stale = () => new Error("The model, conversation, or setup changed. Review the current model again.");

export class TaskModelReview {
	private readonly folder: string;
	private readonly file: string;
	private loaded?: { key: string; data: ThermalDomainPreview };
	private readonly state: ProjectState;
	private readonly taskId: string;
	private readonly engine: SimulationEngine;
	private readonly source: () => Source | undefined;
	private readonly execution: () => ExecutionRecord | undefined;
	private readonly saveDraft: (next: Record<string, unknown>) => void;
	private readonly guided: () => { sourceSha256?: string; status: string; message: string } | undefined;
	private readonly investigate: (signal?: AbortSignal) => Promise<void>;
	private readonly editDraft: (next: Record<string, unknown>, save: () => void) => void;
	constructor(state: ProjectState, taskId: string, engine: SimulationEngine, source: TaskModelReview["source"],
		execution: TaskModelReview["execution"], saveDraft: TaskModelReview["saveDraft"], guided: TaskModelReview["guided"],
		investigate: TaskModelReview["investigate"], editDraft: TaskModelReview["editDraft"]) {
		this.state = state; this.taskId = taskId; this.engine = engine; this.source = source; this.execution = execution;
		this.saveDraft = saveDraft; this.guided = guided; this.investigate = investigate; this.editDraft = editDraft;
		this.folder = `.thermal/simulation-workflow/${taskId}`;
		this.file = join(state.projectDir, this.folder, "model-review.json");
	}
	private receipt(): Receipt {
		if (!existsSync(this.file)) return { confirmed: {} };
		const receipt = readNativeJson(this.file).value as Receipt & { version: number; taskId: string };
		if (receipt?.version !== 1 || receipt.taskId !== this.taskId || !receipt.confirmed) throw new Error("Invalid model review record.");
		return receipt;
	}
	private save(receipt: Receipt) {
		projectGeometryDirectory(this.state.projectDir, this.folder);
		writeWorkflowRecord(this.file, { ...receipt, version: 1, taskId: this.taskId });
	}
	private basis() {
		const source = this.source();
		if (!source) return;
		const spec = reviewGeometrySpec(this.state.draft, source.file);
		const raw = this.execution();
		const record = raw?.sourceSha256 === source.sha256 && raw.specHash === this.state.hash() ? raw : undefined;
		const sourceKey = jsonHash([this.taskId, source]);
		const previewKey = jsonHash([sourceKey, spec]);
		const meshKey = jsonHash([previewKey, record?.attemptId, record?.meshHash, record?.inputsHash]);
		return { source, spec, record, sourceKey, previewKey, meshKey, identity: jsonHash([previewKey, meshKey, this.state.hash()]) };
	}
	private async checked(identity: string, preview = false, signal?: AbortSignal) {
		const basis = this.basis();
		if (!basis || identity !== (preview ? basis.previewKey : basis.identity)) throw stale();
		const current = await inspectedSource(projectStepFile(this.state.projectDir, basis.source.file), signal);
		const latest = this.basis();
		if (current.sha256 !== basis.source.sha256 || !latest || latest.identity !== basis.identity) throw stale();
		return { ...basis, sourceSize: current.size };
	}
	async candidateBasis(identity: string) {
		const basis = await this.checked(identity);
		if (!basis.spec) throw new Error("Assign current computational regions and materials before generating a candidate.");
		const nativeMesh = this.state.draft.mesh;
		const spec = { ...basis.spec, ...(nativeMesh && typeof nativeMesh === "object" && !Array.isArray(nativeMesh) ? { mesh: { ...basis.spec.mesh, ...nativeMesh } } : {}) };
		if (!Value.Check(SimulationSpec, spec)) throw new Error("Review the current mesh settings before generating a candidate.");
		return { identity, sourceFile: projectStepFile(this.state.projectDir, basis.source.file), sourceSha256: basis.source.sha256, workflowSettingsSha256:this.state.hash(), spec };
	}

	async cadInspectionBasis(identity: string, signal?: AbortSignal) {
		const { source } = await this.checked(identity, false, signal);
		return { file: source.file, sha256: source.sha256 };
	}

	async preview(identity: string, signal?: AbortSignal, diagnostics?: DomainDiagnosticMode) {
		const basis = await this.checked(identity, true, signal);
		if (!basis.spec || !this.engine.previewThermalDomains) throw new Error("Assign regions and materials for the current STEP first.");
		if (this.loaded?.key === identity) return this.loaded.data;
		let data: ThermalDomainPreview;
		try {
			data = await this.engine.previewThermalDomains(basis.spec, { signal, diagnostics });
		} catch (error) {
			if (error instanceof GeometryWorkerError && error.code !== "aborted") {
				await this.checked(identity, true, signal);
				const receipt = this.receipt();
				receipt.domainFailure = { key: identity, evidence: { phase: error.phase, message: error.message, sourceSha256: basis.source.sha256,
					sourceShell: readSourceShellEvidence(error.details.sourceShellPartition,basis.source.sha256),
					ownedPatches: readOwnedPatchEvidence(error.details.ownedPatchGraft,basis.source.sha256),
					meshPartition: readMeshPartitionEvidence(error.details.meshPartition, { sha256: basis.source.sha256, sizeBytes: basis.sourceSize }) } };
				for (const step of geometrySteps) delete receipt.confirmed[step];
				this.save(receipt);
			}
			throw error;
		}
		await this.checked(identity, true, signal);
		if (data.identity.specSha256 !== jsonHash(basis.spec) || data.identity.geometrySha256 !== basis.source.sha256 || data.identity.geometryFile !== basis.source.file || data.volumeMeshGenerated !== false)
			throw new Error("The native preview does not match the current STEP.");
		const receipt = this.receipt();
		if (receipt.domainFailure) {
			delete receipt.domainFailure;
			this.save(receipt);
		}
		this.loaded = { key: identity, data };
		return data;
	}
	async inspectCurrent(file: string, signal?: AbortSignal) {
		const basis = this.basis();
		if (!basis) return;
		if (file === basis.source.file) return this.inspect(basis.identity, signal);
		if (file !== basis.source.alternateFile) return;
		const alias = projectStepFile(this.state.projectDir, file);
		if ((await inspectedSource(alias, signal)).sha256 !== basis.source.sha256) throw stale();
		const report = await this.inspect(basis.identity, signal);
		if ((await inspectedSource(alias, signal)).sha256 !== basis.source.sha256) throw stale();
		return report;
	}
	async inspect(identity: string, signal?: AbortSignal) {
		const basis = await this.checked(identity, false, signal);
		await this.investigate(signal);
		const report = await this.engine.inspectGeometry(basis.source.file, { signal });
		await this.checked(identity, false, signal);
		const guided = this.guided();
		const clear = report.bodyCount > 0 && report.overlapCheck?.complete === true && !report.overlaps.length &&
			!report.geometryIssues?.length && !report.bodies.some(body => !(body.volumeMm3 > 0)) &&
			!(guided?.sourceSha256 === basis.source.sha256 && guided.status !== "clear");
		const message = !clear && guided?.sourceSha256 === basis.source.sha256 && guided.status !== "clear" ? guided.message
			: `${report.bodyCount} solids, ${report.overlaps.length} overlaps, ${report.geometryIssues?.length ?? 0} volume issues. Overlap check ${report.overlapCheck?.complete ? "complete" : "incomplete"}.`;
		const receipt = this.receipt();
		const inspection = { key: basis.sourceKey, clear, message };
		const previous = receipt.inspection && { ...receipt.inspection, message: nativeWorkflowMessage(receipt.inspection.message) };
		if (!previous || jsonHash(inspection) !== jsonHash(previous)) {
			receipt.inspection = inspection;
			delete receipt.confirmed.inspection;
			this.save(receipt);
		}
		return report;
	}
	view(): ModelOperationReview | undefined {
		const b = this.basis(); if (!b) return;
		const { confirmed, inspection, domainFailure: savedFailure } = this.receipt();
		const domainFailure = savedFailure?.key === b.previewKey ? savedFailure.evidence : undefined;
		const data = this.loaded?.key === b.previewKey ? this.loaded.data : undefined;
		const rows: ModelOperationReview["steps"] = [];
		const add = (step: ModelReviewStep, key: string, message: string, status: "pending" | "blocked" | "unavailable" = "pending") => {
			rows.push({ step, status: status === "pending" && confirmed[step] === key ? "confirmed" : status, message });
		};
		const inspected = inspection?.key === b.sourceKey ? inspection : undefined;
		add("inspection", b.sourceKey, inspected ? nativeWorkflowMessage(inspected.message) : "Inspect the current STEP and review the native geometry results.", inspected?.clear ? "pending" : "blocked");
		if (inspected && !inspected.clear) Object.assign(rows[0], { canAcknowledge: true, acknowledged: confirmed.inspection === b.sourceKey });
		const previewAvailable = !!b.spec && !!this.engine.previewThermalDomains;
		for (const step of geometrySteps) {
			let message = "Review the surfaces generated from native geometry before confirming.";
			let blocked = !previewAvailable;
			if (blocked) message = "Assign regions and materials for the current STEP in this conversation first.";
			if (data && b.spec) {
				if (step === "domains") {
					blocked = !data.regions.length || data.regions.some(r => !(r.volumeMm3 > 0) || b.spec!.materials[r.material]?.kind !== r.kind);
					message = `${data.regions.length} computational domains. Review their extents, materials, and volumes.`;
				} else if (step === "ports") {
					const faces = data.faces.filter(f => f.role === "inlet" || f.role === "outlet");
					const flow = b.spec.boundaries.filter(row => row.condition.kind === "inlet" || row.condition.kind === "outlet");
					const prescribed = b.spec.fluidDomain && "ports" in b.spec.fluidDomain ? b.spec.fluidDomain.ports : [];
					blocked = prescribed.some(p => !flow.some(row => row.where.kind === "port" && row.where.id === p.id)) ||
						flow.some(row => !faces.some(f => f.role === row.condition.kind && (f.patchId === row.id || (row.where.kind === "port" && f.portId === row.where.id)))) ||
						(prescribed.length > 0 && (!faces.some(f => f.role === "inlet") || !faces.some(f => f.role === "outlet")));
					message = blocked ? "Some specified openings could not be resolved to actual inlet or outlet faces. Complete the boundary conditions in this conversation." : faces.length ? `${faces.length} inlet/outlet faces. Review their fluid regions and normals.` : "This setup has no prescribed forced-flow inlet or outlet.";
				} else {
					blocked = b.spec.interfaces.some(link => !data.interfaces.some(f => link.between.every(id => f.regions.includes(id)) && f.areaMm2 > 0));
					message = blocked ? "A specified coupled interface was not found in the geometry. Check the contacts." : `${data.interfaces.length} actual shared interface pairs.`;
				}
			}
			add(step, b.previewKey, domainFailure?.message ?? message, blocked || domainFailure ? "blocked" : "pending");
		}
		add("mesh", b.meshKey, b.record?.mesh ? "Review the strict mesh checks for each region and the coupled interfaces." : "Generate the mesh and pass strict checks before accepting it here.",
			hasStrictMesh(b.record?.mesh) && !!b.record?.meshHash ? "pending" : "blocked");
		const materials = b.spec && Object.fromEntries(Object.entries(b.spec.materials).map(([id, m]) => [id, { kind: m.kind, name: m.name }]));
		const options = b.spec && interfaceRegionOptions(b.spec);
		return { identity: b.identity, solidRegionIds:options?.solids, materialRegionIds:options?.materials, materials, sourceSha256: b.source.sha256, geometryFile: b.source.file, previewIdentity: b.previewKey, previewAvailable, domainFailure, steps: rows };
	}
	async confirm(identity: string, step: ModelReviewStep) {
		const b = await this.checked(identity);
		if (!steps.includes(step)) throw new Error("Unknown model review step.");
		const row = this.view()!.steps.find(s => s.step === step)!;
		if (row.status === "confirmed") return;
		if (row.status !== "pending" && !row.canAcknowledge) throw new Error(row.message);
		if (geometrySteps.includes(step) && this.loaded?.key !== b.previewKey) throw new Error("Open the native computational-domain preview for the current model first.");
		if (step === "mesh") await this.assertReady();
		await this.checked(identity);
		const receipt = this.receipt();
		receipt.confirmed[step] = step === "inspection" ? b.sourceKey : step === "mesh" ? b.meshKey : b.previewKey;
		this.save(receipt);
	}
	async edit(identity: string, edit: ModelReviewEdit) {
		const b = await this.checked(identity);
		if (!b.spec || this.loaded?.key !== b.previewKey) throw new Error("Open the native computational-domain preview for the current model first.");
		const changes = modelReviewChanges(b.spec, this.loaded.data, edit);
		this.state.applyChanges(changes, next => this.editDraft(next, () => this.saveDraft(next)));
		this.loaded = undefined;
	}
	/** Reuse only the already-open native preview; listing choices never rebuilds a domain. */
	localPortBindings(identity:string):CadPreprocessingBinding[]{
		const b=this.basis();
		if(!b||b.identity!==identity||!b.spec||this.loaded?.key!==b.previewKey)return [];
		const data=this.loaded.data,spec=b.spec;
		return spec.boundaries.filter(row=>row.condition.kind==="inlet"||row.condition.kind==="outlet").flatMap(boundary=>{
			const first=data.faces.find(face=>face.patchId===boundary.id&&(face.role==="inlet"||face.role==="outlet"));
			if(!first)return [];
			const choices=data.faces.filter(face=>{
				if(face.id===first.id)return true;
				try{modelReviewChanges(spec,data,{kind:"port-face",portId:boundary.id,faceId:face.id});return true;}catch{return false;}
			}).map(face=>face.id);
			return [{id:`boundary:${boundary.id}`,label:`Native port face · ${boundary.id}`,sourceRegion:first.id,candidateRegion:first.id,candidateFaceId:first.id,
				status:"verified" as const,choices,sourceBodyIndices:data.regions.find(region=>region.id===first.regionId)?.sourceBodyIndices}];
		});
	}
	localPortChanges(identity:string,bindings:CadPreprocessingBinding[]){
		const b=this.basis();
		const changed=bindings.filter(binding=>binding.candidateFaceId&&binding.candidateRegion!==binding.sourceRegion);
		if(!changed.length)return [];
		if(!b||b.identity!==identity||!b.spec||this.loaded?.key!==b.previewKey)throw stale();
		const options=this.localPortBindings(identity),selected=new Set<string>();
		return changed.flatMap(binding=>{
			const option=options.find(row=>row.id===binding.id),target=binding.candidateRegion;
			if(!option||!target||!option.choices.includes(target)||selected.has(target))throw new Error("The selected native opening no longer has a unique verified mapping.");
			selected.add(target);
			return modelReviewChanges(b.spec!,this.loaded!.data,{kind:"port-face",portId:binding.id.slice("boundary:".length),faceId:target});
		});
	}
	async assertReady(attemptId?: string) {
		const view = this.view();
		if (!view) return;
		await this.checked(view.identity);
		const issue = firstUnconfirmedModelReview(this.view()!, attemptId !== undefined);
		if (issue || (attemptId && this.execution()?.attemptId !== attemptId))
			throw new Error(`Confirm the current model's ${({ inspection: "CAD inspection", domains: "computational domains", ports: "inlets and outlets", interfaces: "coupled interfaces", mesh: "mesh quality" })[issue?.step ?? "mesh"]} in the model preview first.`);
	}
}
