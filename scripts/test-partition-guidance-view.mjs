import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const work=await mkdtemp(join(tmpdir(),"thermal-partition-guidance-view-"));
try {
	const output=join(work,"test.mjs");
	await build({entryPoints:[join(import.meta.dirname,"test-partition-guidance-view.tsx")],outfile:output,bundle:true,platform:"node",format:"esm",target:"node22",jsx:"automatic",banner:{js:"import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"},logLevel:"warning"});
	await import(pathToFileURL(output).href);
}finally{await rm(work,{recursive:true,force:true});}
