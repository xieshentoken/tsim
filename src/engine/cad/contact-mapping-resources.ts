import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** Explicit worker paths survive bundling. Packagers may place this small
 * runtime next to worker.py or in its cad-runtime sibling directory. */
export function contactMappingResources(geometryWorkerPath?:string) {
	const base=geometryWorkerPath?dirname(geometryWorkerPath):import.meta.dirname;
	const required=["contact_facet_probe.py","contact_void_segments.py","contact_planar_map.py"];
	const folder=[base,join(base,"cad-runtime")].find(folder=>required.every(file=>existsSync(join(folder,file))));
	if(!folder)throw new Error("The application contact-mapping CAD helper files are missing from the geometry-worker resources.");
	const native=[join(base,"contact_native_faces.cpp"),join(base,"cad-runtime/contact_native_faces.cpp"),join(base,"../foam/contact_native_faces.cpp")].find(existsSync);
	if(!native)throw new Error("The application native contact-geometry exporter source is missing.");
	return {folder,native};
}

export function curvedContactMappingResources(geometryWorkerPath?:string) {
	const resources=contactMappingResources(geometryWorkerPath);
	const names=["contact_curved_map.py","contact_curved_patch.py","contact_bernstein.py","contact_graph_trim.py","contact_graph_void.py","contact_polygon.py","contact_source_surface.py","contact_coaxial.py"];
	if(!names.every(name=>existsSync(join(resources.folder,name))))throw new Error("The application curved source-contact proof helpers are missing from the geometry-worker resources.");
	return resources;
}
