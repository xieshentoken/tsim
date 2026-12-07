import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { LocalEngine } from "../../src/engine/local-engine.ts";
import { listRuns } from "../../src/engine/history.ts";
import { parseLegacyVtk } from "../../src/engine/surfaces.ts";

const wanted = ["maxTemperature","heatedSurfaceTemperature","surfaceTemperatureSpread","coolantTemperatureRise","pressureDrop","outletTemperature","thermalResistance","averageTemperature"];

/** Read existing output only. This runtime explicitly refuses every external command. */
export async function existingResults(projectDir) {
	const runtime = { description: "GUI read-only validation", run() { throw new Error("Commands are forbidden in GUI read-only validation."); }, start() { throw new Error("Solver starts are forbidden in GUI read-only validation."); } };
	const engine = new LocalEngine({ projectDir, runtime, localModelBytes: async () => 0 });
	const runs = listRuns(projectDir);
	const existing = {};
	const fingerprints = {};
	for (const entry of runs) {
		const caseDir = join(projectDir,"cases",entry.caseName);
		const meta = JSON.parse(readFileSync(join(caseDir,".thermal/case.json"),"utf8"));
		for (const name of ["case.json","run.json","mesh.json"]) {
			const file = join(caseDir,".thermal",name);
			fingerprints[file] = { sha256: createHash("sha256").update(readFileSync(file)).digest("hex"), mtime: statSync(file).mtimeMs };
		}
		const patches = [];
		let time = "";
		const kinds = Object.fromEntries(meta.plan.regions.map((region) => [region.name,region.kind]));
		for (const region of meta.plan.regions) {
			const folder = join(caseDir,"VTK-viewer",region.name);
			assert.ok(existsSync(folder),"No existing VTK cache for " + entry.caseName + "; this validator will not generate one.");
			for (const patchName of readdirSync(folder)) {
				const patchDir = join(folder,patchName);
				if (!statSync(patchDir).isDirectory()) continue;
				const file = readdirSync(patchDir).find((name) => name.endsWith(".vtk"));
				if (!file) continue;
				const vtk = parseLegacyVtk(readFileSync(join(patchDir,file),"utf8"));
				if (!vtk.pointData.T?.length) continue;
				time = /_([\d.e+-]+)\.vtk$/.exec(file)?.[1] ?? "";
				assert.equal(Number(time),entry.iterations,"Existing cache time must match the saved run.");
				const triangles = [];
				for (const polygon of vtk.polygons) for (let index=1;index<polygon.length-1;index++) triangles.push(polygon[0],polygon[index],polygon[index+1]);
				const match = /^(.+)_to_(.+)$/.exec(patchName);
				const neighbour = match && match[1] === region.name && kinds[match[2]] ? match[2] : undefined;
				patches.push({ region:region.name,regionKind:region.kind,patch:patchName,role:neighbour?"interface":"boundary",neighbour,
					positionsMm:Array.from(vtk.points,(value) => value*1000),triangles,temperatureC:Array.from(vtk.pointData.T,(value) => value-273.15) });
			}
		}
		assert.ok(patches.length,"Existing surface cache is empty.");
		let low=Infinity,high=-Infinity;
		for (const patch of patches) for (const value of patch.temperatureC) { low=Math.min(low,value);high=Math.max(high,value); }
		existing[entry.runId] = { title:entry.title,status:await engine.runStatus(entry.runId),checks:await engine.verify(entry.runId),metrics:await engine.metrics(entry.runId,wanted),
			bundle:{time,twoD:false,rangeC:[low,high],patches},regionKinds:kinds };
	}
	for (const [file,before] of Object.entries(fingerprints)) {
		assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"),before.sha256);
		assert.equal(statSync(file).mtimeMs,before.mtime);
	}
	const listed = runs.map((run) => {
		const metrics = existing[run.runId].metrics;
		const hot = metrics.find((metric) => metric.metric === "heatedSurfaceTemperature" && metric.where?.startsWith("maximum")) ?? metrics.find((metric) => metric.metric === "maxTemperature");
		const pressure = metrics.find((metric) => metric.metric === "pressureDrop");
		return { ...run, headline:[...(hot?[{label:"max",value:hot.value.toFixed(2)+" °C"}]:[]),...(pressure?[{label:"Δp",value:pressure.value.toFixed(1)+" Pa"}]:[])] };
	});
	return { runs:listed,existing,fingerprints,source:"Existing run records, monitor outputs and pre-existing VTK caches; no export or solver command was run." };
}
