import { repairTwoSolidOwnershipPatch } from "./two-solid-ownership.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { childEnv, type Home } from "../../platform/home.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import type { JunctionRequest } from "../../app/shared/interface-repair.ts";
import { appCadEnvironment } from "./runtime.ts";
import { appNumericEnvironment } from "../topology/runtime.ts";
import { inspectedSource } from "./inspection-cache.ts";
import { fluidProps, solidConductivity } from "../templates/materials.ts";
import { cadNameMatches } from "./plan.ts";
import { cachedSourceInspection, findGeometryWorker } from "./worker.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";

export async function repairLocalJunction(input: {
	home: Home; project: string; sourceFile:string; sourceSha256:string; spec:SimulationSpec;
	geometryWorkerPath?:string; folder:string; request:JunctionRequest; signal:AbortSignal;
}) {
	if (input.request.method==="two-solid-source-ownership") return repairTwoSolidOwnershipPatch(input);
	const {home,request,folder,signal} = input;
	const {geometry} = input.spec;
	if (geometry.kind !== "cad") throw new Error("Select a STEP model with assigned solid regions.");
	const script = input.geometryWorkerPath ?? join(import.meta.dirname,"worker.py");
	const worker = findGeometryWorker(home,script);
	if (!worker) throw new Error("Install the application CAD runtime to reconstruct local interfaces.");
	const source = await inspectedSource(input.sourceFile,signal);
	if (source.sha256 !== input.sourceSha256) throw new Error("The inspected STEP changed.");
	const inventory = cachedSourceInspection(source,join(input.project,".thermal/geometry")) ?? await worker.inspect(input.sourceFile,folder,{signal});
	const bodyIndices = request.window.regions.map(id => {
		const body = geometry.bodies.find(b => b.id === id && b.role === "solid");
		const matches = body && inventory.bodies.filter(row => cadNameMatches(body.cadName,row.cadName));
		if (matches?.length !== 1) throw new Error("Each selected region must identify one named source solid: "+id);
		return matches[0].index;
	});
	const dir = join(folder,"candidate");
	let conductivity:Record<string,number>|undefined;
	if(request.method==="source-ray-cartesian"&&input.spec.fluidDomain?.kind==="enclosure"){
		const material=input.spec.materials[input.spec.fluidDomain.material];
		const solids=request.window.regions.map(id=>input.spec.materials[geometry.bodies.find(b=>b.id===id)!.material!]);
		if(material?.kind==="fluid"&&material.preset==="air"&&solids.every(m=>m?.kind==="solid"&&m.conductivity.kind==="isotropic")){
			conductivity={air:fluidProps(material).k};
			for(const [i,m] of solids.entries())if(m.kind==="solid")conductivity[request.window.regions[i]]=solidConductivity(m);
		}
	}
	const job = { ...(request.repairSharedPcurves && { repairSharedPcurves:true }),
		...(request.transfiniteCells && { meshMethod:"transfinite", transfiniteCells:request.transfiniteCells }),
		subcellGasResistance:request.subcellGasResistance===true,method:request.method??"exact",conductivitiesWPerMK:conductivity,file:source.path,sourceSha256:source.sha256,bodyIndices,regionNames:request.window.regions,
		boundsMm:[...request.window.minMm,...request.window.maxMm],overlapOwnerBodyIndex:bodyIndices[request.window.regions.indexOf(request.owner)],
		meshSizeMm:request.meshSizeMm,gapWitnesses:request.witnesses,candidateDir:dir };
	const env = appNumericEnvironment(home,appCadEnvironment(home,childEnv(home)));
	env.GMSH_PYTHON_DIR ??= join(home.runtime,"gmsh/python");
	const launcher = join(home.runtime,"OpenFOAM-v2512.app/Contents/Resources/etc/openfoam");
	const foamEnv = env.THERMAL_OPENFOAM_ENV ?? join(home.runtime,"openfoam/openfoam-env.sh");
	if (existsSync(foamEnv)) env.THERMAL_OPENFOAM_BASHRC ??= foamEnv;
	else if (existsSync(launcher)) env.THERMAL_OPENFOAM_LAUNCHER ??= launcher;
	const jobFile = join(folder,"junction.job.json");
	await writeFile(jobFile,JSON.stringify(job),{flag:"wx",mode:0o600});
	const localWorker=[dirname(script),join(dirname(script),"cad-runtime")].map(d=>join(d,"local_junction_repair.py")).find(existsSync);
	if(!localWorker)throw new Error("The application local junction worker is missing.");
	await promisify(execFile)(join(home.runtime,"python/bin/python3"),["-I","-u",localWorker,jobFile],{env,signal,maxBuffer:4*1024*1024});
	const file = join(dir,"junction-result.json");
	const result = JSON.parse((await readNativeMeshFile(file,4*1024*1024,signal)).toString());
	if (result.schemaVersion !== 1 || result.source?.sha256 !== source.sha256 || !["verified","blocked"].includes(result.status) ||
		!Array.isArray(result.blockers) || !result.blockers.every((b:unknown)=>typeof b==="string") ||
		JSON.stringify(result.scope?.bodyIndices)!==JSON.stringify(bodyIndices) || JSON.stringify(result.scope?.boundsMm)!==JSON.stringify(job.boundsMm))
		throw new Error("The junction result does not match the requested source and window.");
	return {file,result};
}
