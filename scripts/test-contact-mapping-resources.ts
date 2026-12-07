import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { contactMappingResources,curvedContactMappingResources } from "../src/engine/cad/contact-mapping-resources.ts";
const source=resolve(import.meta.dirname,"../src/engine/cad");
assert.equal(contactMappingResources(join(source,"worker.py")).folder,source);
assert.equal(curvedContactMappingResources(join(source,"worker.py")).folder,source);
const work=await mkdtemp(join(tmpdir(),"contact-packaged-resources-"));
try{
 const folder=join(work,"cad-runtime");await mkdir(folder);
 for(const name of ["contact_facet_probe.py","contact_void_segments.py","contact_planar_map.py"])await copyFile(join(source,name),join(folder,name));
 await writeFile(join(folder,"contact_native_faces.cpp"),"isolated resource-path fixture");
 assert.deepEqual(contactMappingResources(join(work,"worker.py")),{folder,native:join(folder,"contact_native_faces.cpp")});
 assert.throws(()=>curvedContactMappingResources(join(work,"worker.py")),/curved.*missing/);
 for(const name of ["contact_curved_map.py","contact_curved_patch.py","contact_bernstein.py","contact_graph_trim.py","contact_graph_void.py","contact_polygon.py","contact_source_surface.py","contact_coaxial.py"])await copyFile(join(source,name),join(folder,name));
 assert.equal(curvedContactMappingResources(join(work,"worker.py")).folder,folder);
 await rm(join(folder,"contact_planar_map.py"));assert.throws(()=>contactMappingResources(join(work,"worker.py")),/missing/);
}finally{await rm(work,{recursive:true,force:true});}
console.log("Source and packaged geometry-worker paths resolve helpers without relying on the bundle location.");
