import { appendPolygonTriangles } from "../../../engine/foam/mesh-polygon.ts";
import type { ContactMappingPreview } from "../../shared/contact-mapping.ts";
import type { InterfacePreview } from "../../shared/interface-repair.ts";

/** Each polygon is drawn once. A complete planar proof covers the whole face.
 * Curved pieces keep their native source triangles and bounded subdivisions. */
export function contactSurfaceReview(result:ContactMappingPreview) {
	const groups = new Map<string,InterfacePreview["regions"][number]>();
	const areas = result.faces.some(face=>face.curvedProof) ? {planar:0,curved:0,approvedOverlap:0,ownerMismatch:0,unresolved:0} : undefined;
	function add(region:string, points:number[][]) {
		const group = groups.get(region) ?? {region,positions:[],indices:[]};
		const start = group.positions.length / 3;
		for (const point of points) group.positions.push(...point);
		appendPolygonTriangles(group.positions,points.map((_,i)=>start+i),group.indices);
		groups.set(region,group);
	}
	for (const face of result.faces) {
		if (!areas) {
			add(face.classification,face.pointsMm);
		} else if (Number.isFinite(face.planarProof?.m2KPerW) && face.planarProof?.status.endsWith("_proved")) {
			add("planar_proved",face.pointsMm);
			areas.planar += face.facetedAreaMm2;
		} else if (face.curvedProof?.pieces.length) {
			const ownerMismatch = face.curvedProof.nativeOwnerSamplesAgree === false || face.blockedReasons.includes("source_owner_mismatch");
			for (const piece of face.curvedProof.pieces) {
				const kind = piece.status === "curved_positive_gap_proved" ? "curved" :
					piece.status === "curved_approved_overlap_proved" ? "approvedOverlap" : "unresolved";
				areas[kind] += piece.areaMm2;
				if (kind === "unresolved") add("coverage_unresolved",piece.verticesMm);
				else if (ownerMismatch) {
					areas.ownerMismatch += piece.areaMm2;
					add("proved_interface_owner_mismatch",piece.verticesMm);
				} else add(piece.status,piece.verticesMm);
			}
		} else {
			add("coverage_unresolved",face.pointsMm);
			areas.unresolved += face.facetedAreaMm2;
		}
	}
	return {surface:{regions:[...groups.values()]},areas};
}
