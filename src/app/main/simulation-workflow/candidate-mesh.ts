import { CurrentReviewGridStore } from "./current-review-grid.ts";
import { reviewMeshProgress } from "../../shared/current-review-grid.ts";
import { candidateNativeMetrics } from "../../shared/candidate-native-metrics.ts";
import { retainCandidateCheck } from "./candidate-check-history.ts";
import { TaskCandidateContactAudit } from "./candidate-contact-audit.ts";
import { sampleCandidateMesh, type CandidateSurfaceSelection } from "../../../engine/foam/candidate-mesh-preview.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, realpath, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Home } from "../../../platform/home.ts";
import { openfoamPathProblem } from "../../../platform/home.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
import { findRuntime } from "../../../engine/runtime.ts";
import { parseStrictMeshQuality, STRICT_CHECK_MESH } from "../../../engine/foam/mesh-quality.ts";
import { readNativeMeshFile } from "../../../engine/foam/poly-mesh-ascii.ts";
import { candidateMeshSnapshot as snapshot, candidateFileSignature as fileSignature, candidateMeshFileInventory, candidateFileInventoryMatches } from "../../../engine/foam/candidate-mesh-identity.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import type { CandidateMeshReview } from "../../shared/candidate-mesh.ts";
import { jsonHash } from "./execution-store.ts";

export interface CandidateBasis { identity: string; sourceFile: string; sourceSha256: string; workflowSettingsSha256?:string; spec: SimulationSpec; }
const validName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const busy = (value?: CandidateMeshReview) => value?.status === "generating" || value?.status === "checking";

/** Source-bound diagnostics are deliberately separate from accepted execution meshes. */
export class TaskCandidateMesh {
	readonly contactAudits: TaskCandidateContactAudit;
	readonly reviewGrid:CurrentReviewGridStore;
	private current?: CandidateMeshReview;
	private displayMetadataKey?:string;
	private controller?: AbortController;
	private readonly folder: string;
	private readonly receiptFile: string;
	constructor(privateHome: Home | undefined, project: string, taskId: string, readBasis: (identity: string) => Promise<CandidateBasis>, geometryWorkerPath?: string) {
		this.geometryWorkerPath = geometryWorkerPath; this.home = privateHome; this.project = project; this.readBasis = readBasis;
		this.folder = join(project, ".thermal", "simulation-workflow", taskId, "candidate-mesh");
		this.receiptFile = join(this.folder, "receipt.json");
		this.reviewGrid=new CurrentReviewGridStore(this.folder);
		this.contactAudits = new TaskCandidateContactAudit({home:privateHome,project,folder:this.folder,geometryWorkerPath,readBasis,
			readCandidate:async(identity,id)=>{const candidate=await this.view(identity);if(!candidate||candidate.id!==id)throw new Error("The current candidate changed.");return candidate;}});
	}
	private geometryWorkerPath?: string;
	private home?: Home;
	private project: string;
	private readBasis: (identity: string) => Promise<CandidateBasis>;
	async view(identity?: string): Promise<CandidateMeshReview | undefined> {
		if (!this.current) {
			try {
				const saved = JSON.parse(await readFile(this.receiptFile, "utf8")) as CandidateMeshReview;
				if (saved.receiptFile !== this.receiptFile || !Array.isArray(saved.regions)) throw new Error("Invalid candidate mesh receipt.");
				this.current = busy(saved) ? { ...saved, status: "failed", message: "The previous mesh operation was interrupted. Run strict checks again." } : saved;
			} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		}
		if (this.current?.identity !== identity) { if (busy(this.current)) this.controller?.abort(); return; }
		if (this.current?.caseDir && this.displayMetadataKey!==`${this.current.id}:${this.current.meshSha256??""}` && !busy(this.current)) {
			try {
				const raw = JSON.parse((await readNativeMeshFile(join(this.current.caseDir,"candidate-mesh.json"),2*1024*1024)).toString("utf8"));
				if (raw.sourceHash === this.current.sourceSha256) { this.displayMetadataKey=`${this.current.id}:${this.current.meshSha256??""}`; this.current = { ...this.current, settingsBound:raw.settingsSha256===this.current.settingsSha256,nativeMetrics:candidateNativeMetrics(raw), ...(raw.geometryEvidence && typeof raw.geometryEvidence === "object" && !Array.isArray(raw.geometryEvidence) && {geometryEvidence:raw.geometryEvidence}) }; }
			} catch { /* A missing optional CAD agreement record is shown as unavailable. */ }
		}
		if (this.current?.meshSha256 && this.current.caseDir) {
			let unchanged = false;
			try {
				await this.readBasis(identity!);
				const inventory = await candidateMeshFileInventory(this.current.caseDir, this.current.regions);
				unchanged = candidateFileInventoryMatches(inventory, this.current.checkedFiles);
			} catch { unchanged = false; }
			if (unchanged) for (const file of this.current.checkedFiles!) {
				try { if (await fileSignature(join(this.current.caseDir, file.file)) !== file.signature) unchanged = false; }
				catch { unchanged = false; }
			}
			if (!unchanged) await this.save({ ...this.current, status: "failed", quality: undefined, meshSha256: undefined, checkedFiles: undefined, message: "Candidate files changed after the saved strict run. Run strict checks again." });
		}
		return this.current;
	}
	async reviewView(identity?:string) {
		const candidate=await this.view(identity);
		return candidate&&{...candidate,sourceContactAudit:await this.contactAudits.view(candidate)};
	}

	async reviewGridView(identity?:string,candidate?:CandidateMeshReview){
		return this.reviewGrid.view(identity,candidate??await this.view(identity),async selection=>{
			if(!identity)return false;
			const basis=await this.readBasis(identity);
			return basis.sourceSha256===selection.sourceSha256&&jsonHash(basis.spec)===selection.settingsSha256&&(selection.workflowSettingsSha256===undefined||basis.workflowSettingsSha256===selection.workflowSettingsSha256);
		});
	}
	async reviewProgress(identity?:string){const candidate=await this.view(identity);return reviewMeshProgress(candidate,await this.reviewGridView(identity,candidate));}
	async stageReviewGrid(identity:string,id:string,meshSha256:string){
		const basis=await this.readBasis(identity),candidate=await this.view(identity);
		if(!candidate||candidate.id!==id||candidate.status!=="passed"||!candidate.quality?.passed||!candidate.caseDir||!candidate.strictReceiptFile||candidate.meshSha256!==meshSha256)throw new Error("Stage the current candidate only after its strict checks pass.");
		const manifest=await this.manifest(candidate.caseDir,basis);
		if(!manifest.settingsBound)throw new Error("This mesh has no exact current-settings provenance. Generate a new source/settings-bound candidate before staging it.");
		const measured=await snapshot(candidate.caseDir,candidate.regions,new AbortController().signal);
		if(measured.hash!==meshSha256)throw new Error("The native mesh changed before selection. Run strict checks again.");
		await this.fresh(basis);
		if(this.current?.id!==id||this.current.status!=="passed"||this.current.meshSha256!==meshSha256)throw new Error("The candidate changed while selecting the review grid.");
		await this.reviewGrid.select({version:1,candidateId:id,identity,sourceSha256:basis.sourceSha256,settingsSha256:jsonHash(basis.spec),workflowSettingsSha256:basis.workflowSettingsSha256,meshSha256,caseDir:candidate.caseDir,strictReceiptFile:candidate.strictReceiptFile,selectedAt:new Date().toISOString(),cells:candidate.cells!,regions:[...candidate.regions]});
	}
	async clearReviewGrid(identity:string){await this.readBasis(identity);await this.reviewGrid.clear();}
	async evidencePath(identity:string,id:string,target:"case"|"strict"){
		const basis=await this.readBasis(identity),active=await this.view(identity);
		const selected=active?.id===id?undefined:await this.reviewGridView(identity,active);
		const candidate=active?.id===id?active:selected?.selection?.candidateId===id?selected.candidate:undefined;
		const caseDir=candidate?.caseDir??(selected?.selection?.candidateId===id&&selected.selection.identity===identity?selected.selection.caseDir:undefined);
		if(!caseDir)throw new Error("The grid belongs to a different source or task.");
		await this.manifest(caseDir,basis);
		if(target==="case")return caseDir;
		const file=candidate?.strictReceiptFile??candidate?.logFile??selected?.selection?.strictReceiptFile;
		if(!file||!file.startsWith(this.folder+"/"))throw new Error("No native strict-run evidence is available for this grid.");
		return file;
	}

	private async save(value: CandidateMeshReview) {
		this.current = value;
		await mkdir(this.folder, { recursive: true });
		const temporary = join(this.folder, `${randomUUID()}.tmp`);
		await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
		await rename(temporary, this.receiptFile);
	}
	private async fresh(b: CandidateBasis) {
		const latest = await this.readBasis(b.identity);
		if (latest.sourceSha256 !== b.sourceSha256 || latest.workflowSettingsSha256!==b.workflowSettingsSha256 || jsonHash(latest.spec) !== jsonHash(b.spec) ||
			(await inspectedSource(b.sourceFile)).sha256 !== b.sourceSha256) throw new Error("The source or settings changed during candidate review.");
	}
	private start(value: CandidateMeshReview, work: (signal: AbortSignal) => Promise<void>) {
		if (busy(this.current)) throw new Error("Wait for the current candidate operation or cancel it.");
		const controller = this.controller = new AbortController();
		this.current = value;
		void this.save(value).then(() => work(controller.signal)).catch(async error => {
			let failure:CandidateMeshReview={...this.current!,status:controller.signal.aborted?"cancelled":"failed",message:error instanceof Error?error.message:String(error)};
			if(this.current?.status==="checking"&&this.current.logFile&&!this.current.strictReceiptFile){
				try{failure=await retainCandidateCheck(failure);}catch(historyError){failure.message+=` Failed to retain strict-check history: ${historyError instanceof Error?historyError.message:String(historyError)}`;}
			}
			await this.save(failure);
		}).finally(() => { if (this.controller === controller) this.controller = undefined; });
	}
	async generate(identity: string, spacingMm: number, method?: "adaptive") {
		if (!this.home) throw new Error("The local runtime is unavailable.");
		if (method !== undefined && method !== "adaptive") throw new Error("Choose an available Cartesian method.");
		if (!Number.isFinite(spacingMm) || spacingMm <= 0 || spacingMm > 1000) throw new Error("Choose a positive cell spacing up to 1000 mm.");
		const basis = await this.readBasis(identity);
		await this.fresh(basis);
		const initial: CandidateMeshReview = { id: randomUUID(), identity, status: "generating", message: "Generating source-bound Cartesian candidate…", sourceSha256: basis.sourceSha256,
			settingsSha256: jsonHash(basis.spec), regions: [], receiptFile: this.receiptFile };
		this.start(initial, async signal => {
			const { generateCartesianCandidate } = await import("../../../engine/cad/cartesian-candidate.ts");
			const result = await generateCartesianCandidate({ home: this.home!, projectDir: this.project, sourceFile: basis.sourceFile,
				geometryWorkerPath: this.geometryWorkerPath, sourceSha256: basis.sourceSha256, specSha256: jsonHash(basis.spec), spec: basis.spec, outputParent: this.folder, spacingMm, signal, ...(method && {method}),
				onProgress: (message: string) => { if (this.current) this.current = { ...this.current, message }; } });
			await this.fresh(basis); signal.throwIfAborted();
			const manifest = await this.manifest(result.caseDir, basis);
			await this.save({ ...initial, settingsBound:manifest.settingsBound,nativeMetrics:manifest.nativeMetrics, geometryEvidence: manifest.geometryEvidence, status: "ready", caseDir: result.caseDir, regions: result.regions, cells: result.cells,
				message: "Candidate generated. Run strict topology and geometry checks for every region." });
		});
	}
	async select(identity: string, directory: string) {
		if (busy(this.current)) throw new Error("Wait for the current candidate operation or cancel it.");
		const basis = await this.readBasis(identity);
		const caseDir = await realpath(directory);
		const manifest = await this.manifest(caseDir, basis);
		await this.save({ id: randomUUID(), identity, status: "ready", message: "Candidate selected. Existing check logs are not trusted; run strict checks.",
			caseDir, settingsBound:manifest.settingsBound,nativeMetrics:manifest.nativeMetrics, geometryEvidence: manifest.geometryEvidence, sourceSha256: basis.sourceSha256, settingsSha256: jsonHash(basis.spec), regions: manifest.regions.map(r => r.name), receiptFile: this.receiptFile });
	}
	cancel(id: string) { if (this.current?.id !== id) throw new Error("The candidate changed."); this.controller?.abort(); }
	async check(identity: string, id: string) {
		const basis = await this.readBasis(identity);
		const candidate = await this.view(identity);
		if (!candidate?.caseDir || candidate.id !== id) throw new Error("Select or generate the current candidate first.");
		const caseDir = candidate.caseDir;
		const problem = openfoamPathProblem(caseDir); if (problem) throw new Error(problem);
		const runtime = this.home && findRuntime(this.home); if (!runtime) throw new Error("OpenFOAM is unavailable.");
		this.start({ ...candidate, status: "checking", logFile: undefined, strictReceiptFile: undefined, checkedAt: undefined, checkedFiles: undefined, quality: undefined, meshSha256: undefined, message: "Verifying source, regions and mesh identity…" }, async signal => {
			const manifest = await this.manifest(caseDir, basis);
			const regions = manifest.regions.map(r => r.name);
			const before = await snapshot(caseDir, regions, signal);
			// Candidate dictionaries are data, never an extension mechanism for native execution.
			for (const file of ["system/controlDict", "constant/regionProperties"]) {
				const dictionary = (await readNativeMeshFile(join(caseDir, file), 2 * 1024 * 1024, signal)).toString("utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
				if (/[#$]/.test(dictionary) || /\b(?:libs|functions|code[A-Za-z]*)\b/.test(dictionary)) throw new Error("Candidate dictionaries must not load libraries, execute code or include external dictionaries.");
			}
			await this.fresh(basis); signal.throwIfAborted();
			const logFile = join(this.folder, `checkMesh-${candidate.id}-${Date.now()}.log`);
			await this.save({ ...this.current!, regions, boundaries: before.boundaries, logFile, message: `Running checkMesh -allTopology -allGeometry on all ${regions.length} regions…` });
			const result = await runtime.run(`${STRICT_CHECK_MESH} -noFunctionObjects`, { cwd: caseDir, logFile, signal });
			signal.throwIfAborted();
			const quality = parseStrictMeshQuality(result, regions);
			const after = await snapshot(caseDir, regions, signal);
			if (after.hash !== before.hash) throw new Error("Candidate files changed while strict checks were running. No result accepted.");
			await this.fresh(basis);
			await this.save(await retainCandidateCheck({ ...this.current!, status: quality.passed ? "passed" : "failed", quality, meshSha256: after.hash, checkedFiles: after.files, checkedAt: new Date().toISOString(),
				cells: quality.regions.reduce((n, r) => n + (r.cells ?? 0), 0),
				message: quality.passed ? `Strict topology and geometry checks passed for ${regions.length}/${regions.length} regions. Geometry checks only; thermal and contact adoption remain separate.` : `Strict checks failed or were incomplete. ${quality.regions.filter(r => r.status === "passed").length}/${regions.length} regions passed.` }));
		});
	}
	async preview(identity: string, id: string, selection?: CandidateSurfaceSelection, signal?: AbortSignal) {
		const basis = await this.readBasis(identity);
		const current = await this.view(identity);
		if (!current?.caseDir || current.id !== id || busy(current)) throw new Error("Wait for candidate generation or strict checks to finish before opening its surface.");
		const manifest = await this.manifest(current.caseDir, basis);
		const regions = manifest.regions.map(r => ({ name:r.name, kind: basis.spec.geometry.kind === "cad" && basis.spec.geometry.bodies.some(b => b.id === r.bodyId && b.role === "solid") ? "solid" as const : "fluid" as const }));
		const result = await sampleCandidateMesh(current.caseDir, regions, selection, signal);
		await this.fresh(basis); signal?.throwIfAborted();
		if (this.current?.id !== id || this.current.caseDir !== current.caseDir || busy(this.current)) throw new Error("The candidate changed while loading its display.");
		return { ...result, identity: jsonHash([identity,id,current.meshSha256,selection]) };
	}

	private async manifest(caseDir: string, basis: CandidateBasis): Promise<{ regions: Array<{ name: string; bodyId: string }>; geometryEvidence?: Record<string, unknown>; nativeMetrics?:ReturnType<typeof candidateNativeMetrics>; settingsBound:boolean }> {
		await this.fresh(basis);
		const raw = JSON.parse((await readNativeMeshFile(join(caseDir, "candidate-mesh.json"), 2 * 1024 * 1024)).toString("utf8"));
		if (!raw || typeof raw !== "object" || raw.schemaVersion !== 1 || raw.sourceHash !== basis.sourceSha256 || !Array.isArray(raw.regions)) throw new Error("Candidate manifest must bind this exact STEP SHA-256 and declare its regions.");
		if (raw.settingsSha256 != null && raw.settingsSha256 !== jsonHash(basis.spec))
			throw new Error("The candidate was generated with different simulation settings. Select the matching case or generate a new candidate.");
		// Older candidate writers omitted bodyId for the generated air region.
		// Its exact declared region name still has to match a current spec ID below.
		const regions = raw.regions.map((row: unknown) => row && typeof row === "object" && "name" in row
			? { ...row, bodyId: "bodyId" in row && row.bodyId !== undefined ? row.bodyId : row.name } : row) as Array<{ name: string; bodyId: string }>;
		const expected = basis.spec.geometry.kind === "cad" ? basis.spec.geometry.bodies.filter(b => b.role !== "ignore").map(b => b.id) : [];
		for (const id of [basis.spec.fluidDomain && "material" in basis.spec.fluidDomain ? basis.spec.fluidDomain.material : undefined, basis.spec.exteriorAir?.material]) if (id) expected.push(id);
		if (!regions.length || regions.length !== expected.length || new Set(expected).size !== expected.length || regions.some(r => !r || typeof r !== "object" || typeof r.name !== "string" || typeof r.bodyId !== "string" || !validName.test(r.name) || !expected.includes(r.bodyId)) || new Set(regions.map(r => r.name)).size !== regions.length ||
			new Set(regions.map(r => r.bodyId)).size !== expected.length || expected.some(id => !regions.some(r => r.bodyId === id))) throw new Error("The candidate must contain exactly the regions declared by the current settings.");
		return { regions, settingsBound:raw.settingsSha256===jsonHash(basis.spec),nativeMetrics:candidateNativeMetrics(raw), ...(raw.geometryEvidence && typeof raw.geometryEvidence === "object" && !Array.isArray(raw.geometryEvidence) && { geometryEvidence: raw.geometryEvidence }) };
	}
}
