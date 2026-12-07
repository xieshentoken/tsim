/** Writes the OpenFOAM case for a spec, for inspection. Usage: node scripts/build-case.ts <spec.json> <outDir> */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildCase } from "../src/engine/templates/case.ts";
import { validateSpec } from "../src/spec/validate.ts";

const [specPath, outDir] = process.argv.slice(2);
if (!specPath || !outDir) throw new Error("usage: node scripts/build-case.ts <spec.json> <outDir>");
const spec = JSON.parse(readFileSync(specPath, "utf8"));
const issues = validateSpec(spec);
for (const i of issues) console.log(`${i.level} ${i.path}: ${i.message}`);
if (issues.some((i) => i.level === "error")) process.exit(1);
const build = buildCase(spec);
for (const [rel, content] of Object.entries(build.files)) {
	mkdirSync(dirname(join(outDir, rel)), { recursive: true });
	writeFileSync(join(outDir, rel), content);
}
console.log(`${Object.keys(build.files).length} files, ${build.plan.cells} cells, regions: ${build.plan.regions.map((r) => `${r.name}(${r.kind}, ${r.cells})`).join(", ")}`);
