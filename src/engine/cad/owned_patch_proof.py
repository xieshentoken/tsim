"""Continuous source geometry proofs for finite ownership boxes; no client pass flags."""
import math

def validate_proof(proof, source_sha, brep_sha, indices, bounds):
    if proof.get("sourceSha256") != source_sha or proof.get("sourceBrepSha256") != brep_sha:
        raise ValueError("The continuous ownership proof has a different original STEP or native BREP identity.")
    if proof.get("method") == "native-four-half-prism-source-enclosure-v1":
        raise ValueError("Native enclosure v1 lacks complete original edge/vertex tolerance exclusion; rerun the current source with native enclosure v2.")
    if proof.get("method") == "native-four-half-prism-source-enclosure-v2":
        from owned_box_enclosure import validate
        return validate(proof, indices, bounds)
    if proof.get("method") == "analytic-planar-source-boxes-v1":
        if proof.get("bodyIndices") != indices or proof.get("boundsMm") != bounds or proof.get("unionFill") is not True or proof.get("negativeOverlapMm", 0) <= 0:
            raise ValueError("The planar union-fill proof does not cover the complete ownership box.")
        return {"componentEnclosed": proof["componentEnclosed"], "overlapVolumeBoundsMm3": proof["overlapVolumeBoundsMm3"]}
    if proof.get("method") != "exact-rational-bernstein-curved-source-patch-v1":
        raise ValueError("Unsupported continuous source ownership proof.")
    centre = [(bounds[k]+bounds[k+3])/2 for k in range(3)]
    widths = [bounds[k+3]-bounds[k] for k in range(3)]
    patches = [p for p in proof.get("patches", []) if p.get("bodyIndices") == indices and
               math.dist(p.get("centreMm", [math.inf]*3), centre) < 1e-9]
    if len(patches) != 1:
        raise ValueError("The continuous negative-gap patch does not uniquely identify this source scope.")
    patch, = patches
    square, integral = patch.get("requestedYzSquare", {}), patch.get("integral", {})
    union = patch.get("twoOwnerUnionCoversRequestedBox", {})
    interval = integral.get("directedGapBoundsMm", [])
    support = square.get("xSupportBoundsMm", [])
    if (patch.get("status") != "certified-negative-source-patch" or patch.get("completeProjectedGraph") is not True or
            len(patch.get("trimCertificates", [])) != 2 or any(p.get("passed") is not True for p in patch["trimCertificates"]) or
            patch.get("allSourceBoundaryExclusion", {}).get("passed") is not True or
            union.get("passed") is not True or union.get("thirdSourceBodyExcluded") is not True or
            union.get("sourceBodyIndices") != indices or len(union.get("halfWidthsMm", [])) != 3 or
            any(abs(2*union["halfWidthsMm"][k]-widths[k]) > 1e-9 for k in range(3)) or
            not math.isclose(widths[1], widths[2], abs_tol=1e-9) or not math.isclose(square.get("sideMm", -1), widths[1], abs_tol=1e-9) or
            integral.get("exactFootprintAreaClosed") is not True or integral.get("unresolvedAreaMm2") != 0 or
            len(interval) != 2 or not interval[0] <= interval[1] < 0 or
            len(support) != 2 or not bounds[0] < support[0] <= support[1] < bounds[3]):
        raise ValueError("The curved proof does not establish complete negative support, trims, source exclusion and X union-fill inside the requested box.")
    return {"componentEnclosed": bool(square.get("componentEnclosed")),
            "overlapVolumeBoundsMm3": integral["overlapVolumeBoundsMm3"], "negativeGapBoundsMm": interval}


def certify_source_box(shapes, all_shapes, source_sha, brep_sha, indices, bounds, owner_body_index, progress=lambda *a, **k: None, source_proof=None):
    if source_proof is not None:
        from owned_box_enclosure import certify
        return certify(shapes, all_shapes, source_sha, brep_sha, indices, bounds, owner_body_index, source_proof, progress)
    from OCP.BRep import BRep_Builder, BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Plane
    from OCP.TopAbs import TopAbs_FACE, TopAbs_VERTEX
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS
    from OCP.gp import gp_Pnt
    def each(shape, kind):
        explorer, rows = TopExp_Explorer(shape, kind), []
        while explorer.More():
            item = explorer.Current()
            if not any(item.IsSame(previous) for previous in rows): rows.append(item)
            explorer.Next()
        return rows
    origin = [(bounds[k]+bounds[k+3])/2 for k in range(3)]
    widths = [bounds[k+3]-bounds[k] for k in range(3)]
    boxes = []
    for shape in shapes:
        faces = each(shape, TopAbs_FACE)
        vertices = [BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord() for v in each(shape, TopAbs_VERTEX)]
        if len(faces) != 6 or len(vertices) != 8 or any(BRepAdaptor_Surface(TopoDS.Face(f)).GetType() != GeomAbs_Plane for f in faces):
            boxes = []
            break
        lo = [min(p[k] for p in vertices) for k in range(3)]
        hi = [max(p[k] for p in vertices) for k in range(3)]
        if any(any(p[k] not in (lo[k], hi[k]) for k in range(3)) for p in vertices):
            boxes = []
            break
        boxes.append([*lo, *hi])
    if len(boxes) == 2:
        from owned_patch_native import third_body_clearance
        for index, other in enumerate(all_shapes):
            if index not in indices and not third_body_clearance(other, bounds)["clear"]:
                raise ValueError("A third source body intersects the planar ownership box or is within native tolerance.")
        owner_index = indices.index(owner_body_index)
        own, cover = boxes[owner_index], boxes[1-owner_index]
        if (not own[0] <= bounds[0] < cover[0] < own[3] < bounds[3] <= cover[3] or
                any(box[k] > bounds[k] or box[k+3] < bounds[k+3] for box in boxes for k in (1, 2))):
            raise ValueError("The complete source boxes do not prove X union-fill and negative overlap throughout this scope.")
        removed = (own[3]-cover[0])*widths[1]*widths[2]
        proof = {"schemaVersion": 1, "method": "analytic-planar-source-boxes-v1", "sourceSha256": source_sha,
                 "sourceBrepSha256": brep_sha, "bodyIndices": indices, "boundsMm": bounds, "sourceBoxesMm": boxes,
                 "unionFill": True, "negativeOverlapMm": own[3]-cover[0], "overlapVolumeBoundsMm3": [removed, removed],
                 "componentEnclosed": all(min(box[k] for box in boxes) >= bounds[k] and max(box[k+3] for box in boxes) <= bounds[k+3] for k in (1, 2))}
    else:
        if not math.isclose(widths[1], widths[2], abs_tol=1e-9):
            raise ValueError("Curved ownership currently requires a square YZ footprint and X graph projection.")
        from OCP.BRepExtrema import BRepExtrema_DistShapeShape
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
        from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
        from OCP.TopAbs import TopAbs_COMPOUND
        from OCP.TopoDS import TopoDS_Compound
        from contact_curved_patch import certify_patch
        face_indices, seeds = [], []
        probe = BRepBuilderAPI_MakeVertex(gp_Pnt(*origin)).Vertex()
        for shape in shapes:
            faces = each(shape, TopAbs_FACE)
            skin = TopoDS_Compound()
            builder = BRep_Builder()
            builder.MakeCompound(skin)
            for face in faces:
                builder.Add(skin, face)
            distance = BRepExtrema_DistShapeShape(probe, skin)
            if not distance.IsDone():
                raise ValueError("The selected source surface could not be located.")
            matched = {i for k in range(1, distance.NbSolution()+1) for i, face in enumerate(faces)
                       if "IsInFace" in str(distance.SupportTypeShape2(k)) and face.IsSame(distance.SupportOnShape2(k))}
            if len(matched) != 1:
                raise ValueError("The nearest source boundary is not a unique face interior; choose a bounded interior overlap window.")
            index, = matched
            face = TopoDS.Face(faces[index])
            projection = GeomAPI_ProjectPointOnSurf(gp_Pnt(*origin), BRep_Tool.Surface_s(face))
            if projection.NbPoints() < 1:
                raise ValueError("The original support has no verified parameter seed.")
            face_indices.append(index)
            seeds.append(list(projection.LowerDistanceParameters()))
        progress("two-solid-ownership", status="continuous-source-proof", faceIndices=face_indices)
        site = {"label": "finite-owned-source-patch", "bodyIndices": indices, "faceIndices": face_indices,
                "uvSeeds": seeds, "centreMm": origin, "sideMm": widths[1], "yzSquareSideMm": widths[1],
                "projectionAxis": "x", "geometryMode": "overlap", "conductivityWPerMK": .02551, "divisions": 16,
                "xBoxHalfWidthMm": widths[0]/2}
        certified = certify_patch(all_shapes, site)
        proof = {"schemaVersion": 1, "method": "exact-rational-bernstein-curved-source-patch-v1",
                 "sourceSha256": source_sha, "sourceBrepSha256": brep_sha, "patches": [certified],
                 "generatedBy": "two-solid-source-ownership-current-native-geometry", "physicalAdoption": False}
    return proof
