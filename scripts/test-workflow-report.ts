/** Isolated workflow reports from saved-run fixtures, without a solver or model provider. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Study } from "../src/engine/study.ts";
import type { MetricValue, RunStatus, VerificationCheck } from "../src/engine/types.ts";
import { ReportStore } from "../src/report/store.ts";
import { ReportService, type WorkflowReportSource } from "../src/report/service.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const spec = JSON.parse(readFileSync(new URL("../tutorials/01-tim-stack/spec.json", import.meta.url), "utf8")) as SimulationSpec;
const savedRun = { runId: "run-1@123", state: "converged" };
const savedMesh = { cells: 120, regions: [{ name: "chip", kind: "solid", cells: 120 }], checkMeshPassed: true, problems: [] };
const source: WorkflowReportSource = {
	analysisId: "analysis-1",
	attemptId: "attempt-1",
	runId: "run-1@123",
	savedRunSha256: createHash("sha256").update(JSON.stringify(savedRun)).digest("hex"),
	specSha256: createHash("sha256").update(JSON.stringify(spec)).digest("hex"),
};
const confirm = async () => {};
const pass: VerificationCheck = { name: "Energy balance", status: "pass", detail: "Balanced" };
const metric: MetricValue = { metric: "maxTemperature", value: 56.538, unit: "°C", where: "chip" };

async function fixture(test: (f: {
	projectDir: string;
	records: string;
	service: () => ReportService;
	setRun: (patch: { state?: RunStatus["state"]; checks?: VerificationCheck[]; metrics?: MetricValue[] }) => void;
	setStudy: (state: Study["state"]) => void;
	onMetrics: (hook: () => void) => void;
	collections: () => number;
}) => Promise<void>) {
	const projectDir = mkdtempSync(join(realpathSync(tmpdir()), "workflow-report-"));
	const caseDir = join(projectDir, "cases", "run-1");
	const records = join(caseDir, ".thermal");
	mkdirSync(records, { recursive: true });
	writeFileSync(join(records, "case.json"), JSON.stringify({ spec, plan: { cells: 120, regions: [] } }));
	writeFileSync(join(records, "mesh.json"), JSON.stringify(savedMesh));
	writeFileSync(join(records, "run.json"), JSON.stringify(savedRun));
	let run: { state: RunStatus["state"]; checks: VerificationCheck[]; metrics: MetricValue[] } = { state: "converged", checks: [pass], metrics: [metric] };
	const study: Study = { id: "study-1", title: "Case comparison", createdAt: new Date().toISOString(), state: "running",
		variants: [{ label: "Reference case", changes: [], state: "converged", runId: source.runId, verified: true }] };
	let collections = 0;
	let metricsHook: (() => void) | undefined;
	const engine = {
		caseDirOf(runId: string) { assert.equal(runId, source.runId); return caseDir; },
		async runStatus(runId: string) { return { runId, state: run.state, iteration: 120, residuals: {}, logTail: [] }; },
		async verify() { return run.checks; },
		async metrics() { collections++; metricsHook?.(); return run.metrics; },
	};
	try {
		await test({ projectDir, records, service: () => new ReportService({ engine, projectDir, app: "Workflow fixture",
			studies: { get(id) { assert.equal(id, study.id); return study; } } }),
			setRun: patch => { run = { ...run, ...patch }; }, setStudy: state => { study.state = state; },
			onMetrics: hook => { metricsHook = hook; }, collections: () => collections });
	} finally { rmSync(projectDir, { recursive: true, force: true }); }
}

await fixture(async ({ service, collections }) => {
	const a = service();
	const b = service();
	const [first, concurrent] = await Promise.all([
		a.generateWorkflowReport(source, confirm),
		b.generateWorkflowReport(source, confirm),
	]);
	assert.equal(concurrent.id, first.id);
	assert.deepEqual(a.store.read(first.id).provenance.workflow, source);
	assert.match(readFileSync(first.html, "utf8"), /Saved run SHA-256/);
	assert.equal((await service().generateWorkflowReport(source, confirm)).id, first.id);
	assert.equal(collections(), 1, "reuse must not collect a second report");
	assert.equal(a.store.list().length, 1);
	await assert.rejects(service().generateWorkflowReport(source, async () => { throw new Error("Saved receipt changed."); }), /Saved receipt changed/);
	assert.equal(collections(), 1, "a stale receipt cannot trigger collection");
	const chinese = await service().generateWorkflowReport(source, confirm, "zh");
	assert.notEqual(chinese.id, first.id, "an explicit Chinese request generates a second artifact");
	assert.match(readFileSync(chinese.html, "utf8"), /已保存运行 SHA-256/);
	assert.match(readFileSync(chinese.html, "utf8"), new RegExp(source.savedRunSha256));
	assert.match(readFileSync(chinese.html, "utf8"), /ThermalSim 根据已验证的工作流运行生成了本摘要/);
	assert.equal((await service().generateWorkflowReport(source, confirm, "zh")).id, chinese.id);
	assert.equal(collections(), 2, "a repeat in the same language reuses its report");

	const data = a.store.read(first.id);
	data.provenance.workflow!.attemptId = "different-attempt";
	writeFileSync(join(a.store.folder(first.id), "report.json"), JSON.stringify(data));
	await assert.rejects(service().generateWorkflowReport(source, confirm), /different workflow evidence/);
	assert.equal(a.store.read(first.id).provenance.workflow?.attemptId, "different-attempt");
});

await fixture(async ({ service, projectDir }) => {
	const reports = service();
	const other = join(projectDir, "reports", ".report-other-attempt");
	mkdirSync(other, { recursive: true });
	let validations = 0;
	await assert.rejects(reports.generateWorkflowReport(source, async () => {
		if (++validations === 2) throw new Error("Saved run changed during report generation.");
	}), /Saved run changed during report generation/);
	assert.equal(validations, 2);
	assert.deepEqual(readdirSync(join(projectDir, "reports")), [".report-other-attempt"]);
	assert.equal(reports.store.list().length, 0);
	assert.ok((await reports.generateWorkflowReport(source, confirm)).id, "valid evidence can be retried after a rejected publication");
});

await fixture(async ({ service, projectDir }) => {
	const original = await service().generateWorkflowReport(source, confirm);
	const data = service().store.read(original.id);
	const aliases = join(projectDir, "aliases");
	mkdirSync(aliases);
	const aliasRoot = join(aliases, "project");
	symlinkSync(projectDir, aliasRoot);
	const reports = new ReportStore(aliasRoot);
	const entry = reports.save({ ...data, id: "alias-manual" }, []);
	const verified = await reports.saveVerified({ ...data, id: "alias-verified" }, [], confirm);
	assert.equal(entry.html, join(projectDir, "reports", entry.id, "report.html"));
	assert.equal(reports.published(verified.id)?.entry.html, verified.html);
	assert.equal(reports.read(entry.id).id, entry.id);
	assert.equal(reports.list().length, 3);

	const folder = reports.folder(entry.id);
	const html = join(folder, "report.html");
	renameSync(html, join(aliases, "html"));
	symlinkSync(join(aliases, "html"), html);
	assert.throws(() => reports.published(entry.id), /missing or linked/);
	assert.ok(!reports.list().some(report => report.id === entry.id));
	const json = join(reports.folder(verified.id), "report.json");
	renameSync(json, join(aliases, "json"));
	symlinkSync(join(aliases, "json"), json);
	assert.throws(() => reports.read(verified.id), /ELOOP|linked/);
	assert.ok(!reports.list().some(report => report.id === verified.id));

	const moved = join(projectDir, "moved-reports");
	renameSync(reports.dir, moved);
	symlinkSync(moved, reports.dir);
	assert.throws(() => reports.save({ ...data, id: "linked-manual" }, []), /cannot be linked/);
	await assert.rejects(reports.saveVerified({ ...data, id: "linked-verified" }, [], confirm), /cannot be linked/);
	assert.throws(() => reports.published(original.id), /cannot be linked/);
	assert.throws(() => reports.read(original.id), /cannot be linked/);
	assert.throws(() => reports.list(), /cannot be linked/);
	assert.deepEqual(readdirSync(moved).sort(), ["alias-manual", "alias-verified", original.id].sort());
});

await fixture(async ({ service, setRun }) => {
	const reports = service();
	setRun({ state: "stopped" });
	await assert.rejects(reports.generateWorkflowReport(source, confirm), /converged and verified run/);
	setRun({ state: "converged", checks: [{ ...pass, status: "fail" }] });
	await assert.rejects(reports.generateWorkflowReport(source, confirm), /Checks failed/);
	setRun({ checks: [pass], metrics: [] });
	await assert.rejects(reports.generateWorkflowReport(source, confirm), /converged and verified run/);
	setRun({ metrics: [metric] });
	await assert.rejects(reports.generateWorkflowReport({ ...source, specSha256: "b".repeat(64) }, confirm), /converged and verified run/);
	assert.equal(reports.store.list().length, 0);
	const manual = await reports.generate({ runId: source.runId }, { summary: "Peak temperature {{maxTemperature}}." });
	assert.equal(manual.data.provenance.workflow, undefined);
	assert.equal(reports.store.list().length, 1);
});

await fixture(async ({ service, records, setRun, setStudy }) => {
	const reports = service();
	const scope = { runId: source.runId };
	const runFile = join(records, "run.json");
	rmSync(runFile);
	await assert.rejects(reports.generateCompletedReport(scope), /saved converged and verified run/);
	writeFileSync(runFile, JSON.stringify({ ...savedRun, runId: "run-1@456" }));
	await assert.rejects(reports.generateCompletedReport(scope), /saved run ID/);
	writeFileSync(runFile, JSON.stringify({ ...savedRun, state: "stopped" }));
	await assert.rejects(reports.generateCompletedReport(scope), /converged solver state/);
	writeFileSync(runFile, JSON.stringify({ ...savedRun, iteration: 120 }));
	await assert.rejects(reports.generateWorkflowReport(source, confirm), /saved run does not match/);
	writeFileSync(runFile, JSON.stringify(savedRun));
	writeFileSync(join(records, "mesh.json"), JSON.stringify({ ...savedMesh, checkMeshPassed: false }));
	await assert.rejects(reports.generateCompletedReport(scope), /passed mesh check/);
	writeFileSync(join(records, "mesh.json"), JSON.stringify(savedMesh));
	setRun({ checks: [{ ...pass, status: "notApplicable" }] });
	await assert.rejects(reports.generateCompletedReport(scope), /substantive verification/);
	setRun({ checks: [pass], metrics: [metric, { ...metric, value: Number.NaN }] });
	await assert.rejects(reports.generateCompletedReport(scope), /finite results/);
	setRun({ metrics: [metric] });
	const studyScope = { studyId: "study-1" };
	await assert.rejects(reports.generateCompletedReport(studyScope), /still running/);
	assert.equal(reports.store.list().length, 0);
	const report = await reports.generateCompletedReport(scope, "zh");
	assert.equal(reports.store.read(report.id).provenance.savedRunSha256, source.savedRunSha256);
	assert.match(readFileSync(report.html, "utf8"), /ThermalSim 根据已保存的结果生成了本摘要/);
	setStudy("stopped");
	const study = await reports.generateCompletedReport(studyScope);
	assert.deepEqual(study.scope, { kind: "study", studyId: "study-1" });
	assert.equal(reports.store.read(study.id).provenance.runId, source.runId);
});

await fixture(async ({ service, projectDir, records, onMetrics }) => {
	const reports = service();
	onMetrics(() => writeFileSync(join(records, "mesh.json"), JSON.stringify({ ...savedMesh, cells: 121 })));
	await assert.rejects(reports.generateCompletedReport({ runId: source.runId }), /saved run or Case metadata changed/i);
	assert.deepEqual(readdirSync(join(projectDir, "reports")), []);
});

await fixture(async ({ service, records }) => {
	const reports = service();
	const scope = { runId: source.runId };
	writeFileSync(join(records, "case.json"), JSON.stringify({ spec, coupled: { stressDir: "mechanics", solver: "calculix" } }));
	const coupledFile = join(records, "coupled-run.json");
	writeFileSync(coupledFile, JSON.stringify({ ...savedRun, state: "running", stage: "stress" }));
	await assert.rejects(reports.generateCompletedReport(scope), /coupled solver steps must finish and converge/);
	writeFileSync(coupledFile, JSON.stringify({ ...savedRun, stage: "done" }));
	assert.ok((await reports.generateCompletedReport(scope)).id);
});

await fixture(async ({service,records,setRun,onMetrics}) => {
	const scope = {runId:source.runId};
	const root = join(records,"..");
	const file = (path: string, data: unknown) => writeFileSync(join(root,path),typeof data === "string" ? data : JSON.stringify(data));
	const meta = { spec, plan:{mesher:"blockMesh",regions:[{name:"chip",kind:"solid",material:"si",cells:120,patches:[]}],interfaces:[],patchTypes:{},cells:120} };
	for (const path of ["system","120/chip"]) mkdirSync(join(root,path),{recursive:true});
	file(".thermal/case.json",meta);
	file("system/controlDict","application chtMultiRegionSimpleFoam;\nendTime 120;\n");
	file("120/chip/T","internalField uniform 329.688;");
	const a=service(), b=service();
	const [one,two]=await Promise.all([a.generateWorkflowReport(source,confirm,"zh",true),b.generateWorkflowReport(source,confirm,"zh",true)]);
	assert.equal(one.id,two.id);
	assert.equal(service().store.read(one.id).simulation?.solver,"openfoam");
	assert.notEqual(one.id,(await a.generateWorkflowReport(source,confirm,"zh")).id);
	assert.match(readFileSync(one.html,"utf8"),/实际单元总数/);
	assert.equal((await b.generateWorkflowReport(source,confirm,"zh",true)).id,one.id);
	file("120/chip/T","internalField uniform 330;");
	onMetrics(()=>file("120/chip/T","internalField uniform 331;"));
	await assert.rejects(b.generateCompletedReport(scope,"zh",true),/导出期间/);
	file(".thermal/case.json",{...meta,coupled:{solver:"calculix",stressDir:"mechanics"}});
	file(".thermal/coupled-run.json",{...savedRun,stage:"done",stressRunId:"run-1/mechanics@456"});
	await assert.rejects(a.generateCompletedReport(scope,"zh",true),/mechanics/);
	mkdirSync(join(root,"mechanics/.thermal"),{recursive:true});
	file("mechanics/.thermal/case.json",{...meta,solver:"calculix",deck:{mapped:true},thermal:{solver:"openfoam",runId:"other@999"}});
	file("mechanics/.thermal/run.json",{runId:"run-1/mechanics@456",state:"converged"});
	file("mechanics/.thermal/mesh.json",savedMesh);
	await assert.rejects(a.generateCompletedReport(scope,"zh",true),/未绑定到同一工况/);
	setRun({state:"running"});
	file(".thermal/run.json",{...savedRun,state:"running"});
	await assert.rejects(a.generateCompletedReport(scope,"zh",true),/converged/);
});
console.log("PASS simulation reports bind the exact run, publish once and reject changed fields, missing mechanics and mismatched thermal sources.");
console.log("PASS workflow and requested reports bind verified Case evidence, preserve manual reports, and reject stale or unverified runs.");
