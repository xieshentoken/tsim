/**
 * Hand estimate against finished runs on this machine. Usage: node scripts/dev/quick-vs-runs.ts <caseDir>...
 * Cover plates need gmsh (layer analysis of the case's STEP file).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { metrics, type CaseMeta } from "../../src/engine/analysis.ts";
import { findGeometryWorker } from "../../src/engine/cad/worker.ts";
import { layerJob, mapBodies } from "../../src/engine/cad/plan.ts";
import { HAND_CHECK_METRICS, handCheck, quickEstimate, quickText } from "../../src/engine/quick.ts";
import { home } from "../lib/dev-home.ts";

const worker = findGeometryWorker(home);
for (const caseDir of process.argv.slice(2)) {
	const meta = JSON.parse(readFileSync(join(caseDir, ".thermal", "case.json"), "utf8")) as CaseMeta;
	const spec = meta.spec;
	let layer;
	if (spec.geometry.kind === "cad" && spec.fluidDomain?.kind === "coverPlate" && worker) {
		const project = dirname(dirname(caseDir));
		const file = join(project, spec.geometry.file);
		const work = join(project, ".thermal", "geometry");
		const bodies = mapBodies(spec.geometry, await worker.inspect(file, work));
		layer = await worker.layer(layerJob(spec, bodies, file), work);
	}
	const e = quickEstimate(spec, { layer });
	console.log(`== ${spec.title} (${caseDir.split("/").pop()})`);
	console.log(quickText(e));
	for (const m of metrics(caseDir, meta, ["heatedSurfaceTemperature", "coolantTemperatureRise", "pressureDrop", "maxTemperature", "thermalResistance"])) console.log(`   CFD ${m.metric}: ${m.value} ${m.unit} (${m.where})`);
	const c = handCheck(e, metrics(caseDir, meta, HAND_CHECK_METRICS));
	if (c) console.log(`   CHECK ${c.status.toUpperCase()} ${c.name}: ${c.detail}`);
}
