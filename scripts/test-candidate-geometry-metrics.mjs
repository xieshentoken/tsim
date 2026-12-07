import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const work=await mkdtemp(join(tmpdir(),"thermal-candidate-metric-ui-"));
try {
	const output=join(work,"test.cjs");
	await build({entryPoints:[join(import.meta.dirname,"test-candidate-geometry-metrics.tsx")],outfile:output,bundle:true,platform:"node",format:"cjs",target:"node22",jsx:"automatic",logLevel:"warning"});
	await import(pathToFileURL(output).href);
} finally { await rm(work,{recursive:true,force:true}); }
