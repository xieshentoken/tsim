import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeAdapter } from "../runtime.ts";
import { shellQuote } from "../runtime.ts";
import type { GeometryWorker, WorkerRunOptions } from "./worker.ts";

/** One native read per region, independent of CAD classification batch count. */
export async function exportNativeMaterialRows(input:{caseDir:string;regions:Array<{name:string;cells:number}>;worker:GeometryWorker;runtime:RuntimeAdapter;batchSize:number;rowsFile:string;signal?:AbortSignal;onProgress?:WorkerRunOptions["onProgress"]}) {
	input.signal?.throwIfAborted();
	if(input.regions.some(row=>!/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.name)))throw new Error("Invalid native material region name.");
	const source=await readFile(input.worker.nativeMaterialExporterSource());
	const tool=await mkdtemp(join(input.caseDir,".thermal/native-material-reader-"));await mkdir(join(tool,"Make"));
	await writeFile(join(tool,"nativeMaterialPoints.C"),source);
	await writeFile(join(tool,"Make/files"),"nativeMaterialPoints.C\n\nEXE = nativeMaterialPoints\n");
	await writeFile(join(tool,"Make/options"),"EXE_INC = -I$(LIB_SRC)/meshTools/lnInclude\nEXE_LIBS = -lmeshTools\n");
	const build=await input.runtime.run("wmake",{cwd:tool,logFile:join(tool,"build.log"),signal:input.signal});
	if(build.code!==0)throw new Error(`The native material reader did not build: ${build.output.slice(-1200)}`);
	const metadata=join(input.caseDir,".thermal/native-material-export.json");
	input.onProgress?.({phase:"native-material-read-batch",elapsedMs:0,details:{mode:"native-single-pass",regions:input.regions.length}});
	const result=await input.runtime.run(`${shellQuote(join(tool,"nativeMaterialPoints"))} -regions ${shellQuote(`(${input.regions.map(row=>row.name).join(" ")})`)} -output ${shellQuote(input.rowsFile)} -metadata ${shellQuote(metadata)} -batch-size ${input.batchSize}`,{cwd:input.caseDir,logFile:join(tool,"export.log"),signal:input.signal});
	if(result.code!==0)throw new Error(`Native material geometry export failed: ${result.output.slice(-1200)}`);
	const measured=JSON.parse(await readFile(metadata,"utf8"));
	if(measured.coverage.totalCells!==input.regions.reduce((sum,row)=>sum+row.cells,0))throw new Error("The final native cell counts differ from the strict region inventory.");
	return {...measured,nativeReader:"OpenFOAM polyMesh cellCentres/faceCentres with pointInCell",nativeReaderSourceSha256:createHash("sha256").update(source).digest("hex")};
}
