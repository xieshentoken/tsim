/** True source STEP and native writer regression: zero, positive and negative gaps remain distinct. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import { appNumericEnvironment } from "../src/engine/topology/runtime.ts";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { inspectedSource } from "../src/engine/cad/inspection-cache.ts";
import { TaskCandidateMesh } from "../src/app/main/simulation-workflow/candidate-mesh.ts";
import { auditCandidateContacts } from "../src/engine/cad/candidate-contact-audit.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const root=resolve(import.meta.dirname,"..");
const work=await mkdtemp(join(tmpdir(),"thermal-contact-audit-native-"));
const home=homeLayout(join(work,"home"));ensureHome(home);await symlink(join(process.env.THERMAL_HOME??join(root,".thermal-home"),"runtime"),home.runtime);
const gmshEnv=join(home.runtime,"gmsh/gmsh-env.sh"),script=join(root,"src/engine/cad/worker.py");
const env=appNumericEnvironment(home,appCadEnvironment(home,childEnv(home)));
env.GMSH_PYTHON_DIR=join(home.runtime,"gmsh/python");
const python=join(home.runtime,"python/bin/python3");
const reports=[];
for(const [gap,angle] of [[0,0],[.5,0],[-.5,0],[.5,Math.PI/6],[-.5,Math.PI/6]]){
	const project=join(work,`gap-${gap}-angle-${angle}`);await mkdir(project);const sourceFile=join(project,"source.step"),caseDir=join(project,"case");
	execFileSync("bash",["-c",'. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"',"fixture",gmshEnv,`
import os,sys
sys.path.insert(0,os.environ['GMSH_PYTHON_DIR'])
import gmsh
gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber('General.Terminal',0)
gmsh.model.add('source-contact-fixture')
gmsh.model.occ.addBox(0,0,0,8,8,8)
gmsh.model.occ.addBox(8+float(sys.argv[2]),0,0,8,8,8)
gmsh.model.occ.rotate(gmsh.model.occ.getEntities(3),0,0,0,0,0,1,float(sys.argv[3]))
gmsh.model.occ.synchronize()
gmsh.write(sys.argv[1])
gmsh.finalize()
`,sourceFile,String(gap),String(angle)],{env,stdio:"pipe"});
	const worker=new GeometryWorker(gmshEnv,{env,script});
	const inventory=await worker.inspect(sourceFile,join(project,"inspect"));
	const sha=(await inspectedSource(sourceFile)).sha256;
	const spec:SimulationSpec={schemaVersion:"0.1",title:"Native source contact audit",scale:"device",runtime:{distribution:"esi",version:"v2512"},geometry:{kind:"cad",file:"source.step",format:"step",units:"mm",unitsConfirmedByUser:true,bodies:inventory.bodies.map((b,i)=>({id:`solid_${i}`,cadName:b.cadName,role:"solid",material:"al"}))},materials:{al:{kind:"solid",name:"Aluminium",densityKgPerM3:2700,specificHeatJPerKgK:900,conductivity:{kind:"isotropic",wPerMK:200},source:{kind:"library",libraryId:"al6063"}},air:{kind:"fluid",name:"Air",preset:"air"}},heatSources:[],interfaces:[],boundaries:[],assumptions:[],physics:{time:{kind:"steady"},flowRegime:"laminar",gravity:{kind:"off"},radiation:"none",initialTemperatureC:25},mesh:{mesher:"auto",resolution:"coarse",maxCells:10000,boundaryLayers:false},outputs:{metrics:["maxTemperature"],probes:[]},fluidDomain:{kind:"enclosure",material:"air",paddingMm:{xMin:4,xMax:4,yMin:4,yMax:4,zMin:4,zMax:4}}};
	const jobFile=join(project,"writer-job.json"),grid=join(project,"grid.npz");
	await writeFile(jobFile,JSON.stringify({file:sourceFile,sourceHash:sha,fluidRegion:"air",bodies:inventory.bodies.map((b,i)=>({index:b.index,region:`solid_${i}`})),patches:[],maxCells:10000}));
	execFileSync(python,["-I","-c",`
import os,sys
sys.path.insert(0,os.environ['THERMAL_NUMERIC_PYTHON_DIR'])
import numpy as np
labels=np.zeros((4,3,3),dtype=np.int16);labels[1,1,1]=1;labels[2,1,1]=2
np.savez(sys.argv[1],x=np.array([-4,0,8,16,20]),y=np.array([-4,0,8,12]),z=np.array([-4,0,8,12]),labels=labels)
`,grid],{env,stdio:"pipe"});
	execFileSync(python,["-I",join(root,"src/engine/cad/cartesian_region_writer.py"),"--grid",grid,"--job",jobFile,"--case",caseDir,"--split","1"],{env,stdio:"pipe"});
	if(angle){
		for (const region of ["air","solid_0","solid_1"]){
			const pointsFile=join(caseDir,"constant",region,"polyMesh","points");
			const points=await readFile(pointsFile,"utf8");
			const rotation=points.replace(/^\(([+\-\d.eE]+) ([+\-\d.eE]+) ([+\-\d.eE]+)\)$/gm,(_,xs,ys,z)=>{
				const x=Number(xs),y=Number(ys);
				return `(${x*Math.cos(angle)-y*Math.sin(angle)} ${x*Math.sin(angle)+y*Math.cos(angle)} ${z})`;
			});
			assert.notEqual(rotation,points);await writeFile(pointsFile,rotation);
		}
	}
	const before=await readFile(join(caseDir,"candidate-mesh.json"));
	const report=await auditCandidateContacts({home,projectDir:project,sourceFile,sourceSha256:sha,spec,caseDir,outputParent:join(project,"audit"),geometryWorkerPath:script});
	assert.equal(report.coverage.complete,true);assert.equal(report.coverage.totalFaces,1);assert.equal(report.coverage.auditedFaces,1);
	const expected=(gap>0?'positive':gap<0?'negative':'zero')+(angle?'_normal_gap':'_axial_gap');
	assert.equal(report.method,'occt-normal-ray-native-polyhedra-v2');
	assert.equal(report.categories[expected],1,JSON.stringify(report));assert(Math.abs(report.pairs[0].minGapMm!-gap)<1e-9);
	// This overlap makes assignment order observable when OCCT bodies run in separate processes.
	if (!angle && gap < 0) {
		const geometry=join(project,"centres.bin"), jobFile=join(project,"centroids.job.json");
		const originalJob=JSON.parse(await readFile(join(dirname(report.file),"audit.job.json"),"utf8"));
		await writeFile(jobFile,JSON.stringify({...originalJob,fluidRegion:"air",maxCells:10}));
		const centres=[[-1,4,4],[4,4,4],[7.75,4,4],[12,4,4]];
		const rows=new Float64Array(centres.flatMap(c=>[...c,...c,...c]));
		await writeFile(geometry,Buffer.from(rows.buffer));
		const results=[];
		for(const count of [1,2]){
			const output=join(project,`classified-${count}.bin`), reportFile=output+".json";
			execFileSync(python,["-I",join(root,"src/engine/cad/cartesian_native_occupancy.py"),"--job",jobFile,"--geometry",geometry,"--output",output,"--report",reportFile,"--workers",String(count)],{env,stdio:"pipe"});
			assert.deepEqual([...await readFile(output)],[0,1,1,2]);
			results.push(JSON.parse(await readFile(reportFile,"utf8")));
		}
		assert.deepEqual(results[0],results[1]);
		assert.deepEqual(results[0].regions[1].overlapsWith,{solid_0:1});
	}
	assert.deepEqual(await readFile(join(caseDir,"candidate-mesh.json")),before,"audit must not rewrite the candidate");
	const identity="b".repeat(64);
	const workflow=new TaskCandidateMesh(home,project,"contact-import-native",async requested=>{assert.equal(requested,identity);return {identity,sourceFile,sourceSha256:sha,spec};},script);
	await workflow.select(identity,caseDir);const selected=await workflow.view(identity);await workflow.check(identity,selected!.id);
	let checked=await workflow.view(identity);const deadline=Date.now()+60_000;
	while(checked?.status==="checking"&&Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,100));checked=await workflow.view(identity);}
	assert.equal(checked?.status,"failed",checked?.message??"Native check did not finish.");
	assert.equal(checked?.quality?.passed,false,"single-cell native determinant failures remain failures after contact audit");
	await workflow.contactAudits.load(identity,selected!.id,report.file);
	const loaded=await workflow.reviewView(identity);assert.equal(loaded?.sourceContactAudit?.status,"complete");assert.equal(loaded?.sourceContactAudit?.receipt?.coverage.auditedFaces,1);
	const badFile=join(project,"wrong-source-audit.json");await writeFile(badFile,JSON.stringify({...report,sourceSha256:"0".repeat(64)}));
	await assert.rejects(()=>workflow.contactAudits.load(identity,selected!.id,badFile),/does not match/);
	reports.push({gapMm:gap,category:expected,file:report.file,candidateSha256:report.candidateSha256});
}
console.log(JSON.stringify({passed:true,work,loadedOnlyMatchingSourceAndMesh:true,reports},null,2));
