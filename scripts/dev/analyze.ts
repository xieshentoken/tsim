/** Verification + metrics for an already-run case. Usage: node scripts/dev/analyze.ts <spec.json> <caseDir> */
import { readFileSync } from "node:fs";
import { metrics, verify } from "../../src/engine/analysis.ts";
import { buildCase } from "../../src/engine/templates/case.ts";

const [specPath, caseDir] = process.argv.slice(2);
const spec = JSON.parse(readFileSync(specPath, "utf8"));
const { plan, monitors, maxIterations } = buildCase(spec);
const meta = { spec, plan, monitors, maxIterations };
const label = { pass: "PASS", warning: "NOTE", fail: "FAIL", notApplicable: "N/A " };
for (const c of verify(caseDir, meta, { converged: true, iterations: 0, maxResidual: 0, meshOk: true, meshProblems: [] })) {
	console.log(`${label[c.status]} ${c.name}: ${c.detail}`);
}
for (const m of metrics(caseDir, meta, spec.outputs.metrics)) console.log(`  ${m.metric} = ${m.value} ${m.unit}  (${m.where ?? ""})`);
