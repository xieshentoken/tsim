"""Change only verified, scoped curve-on-face representations on a private XDE revision."""
import math
import os
import uuid

from OCP.Bnd import Bnd_Box, Bnd_Box2d
from OCP.BndLib import BndLib_Add2dCurve, BndLib_AddSurface
from OCP.BOPAlgo import BOPAlgo_CUT
from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.GeomAbs import (
    GeomAbs_BSplineCurve, GeomAbs_BezierCurve, GeomAbs_Circle, GeomAbs_Cylinder,
    GeomAbs_Ellipse, GeomAbs_Line, GeomAbs_Plane,
)
from OCP.GeomProjLib import GeomProjLib
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Vec2d

from assembly_repair import LocalBooleans, solid_mass, valid
from assembly_step import (
    gmsh_inventory, inventory, metrics, overlaps_bounds, read_step, reconcile,
    replace_instance, same_faces, same_metrics, subshapes, write_step,
)
from cad_validity import (
    CadValidityError, MAX_PCURVE_RELATIONS, curve_deviation,
    diagnose_loaded, indexed, require_source, selected_occurrences,
)
from geometry_diagnostics import source_info
from pcurve_exchange import verify_exchange
from worker_progress import progress

_ROUNDOFF_MM = 1e-12


def contains(box, region):
    return all(box[i] <= region[i] <= region[i + 3] <= box[i + 3] for i in range(3))


def face_extent(face):
    """Bound the whole trimmed face using analytic support and conservative pcurve bounds."""
    surface = BRepAdaptor_Surface(face, False)
    if surface.GetType() not in (GeomAbs_Plane, GeomAbs_Cylinder):
        raise ValueError("Pcurve repair requires planar or cylindrical support for the affected face.")
    uv = Bnd_Box2d()
    for item in subshapes(face, TopAbs_EDGE):
        edge = TopoDS.Edge(item.Oriented(TopAbs_FORWARD))
        directions = (edge, TopoDS.Edge(edge.Reversed())) if BRep_Tool.IsClosed_s(edge, face) else (edge,)
        for direction in directions:
            curve = BRepAdaptor_Curve2d(direction, face)
            if curve.GetType() not in (GeomAbs_Line, GeomAbs_Circle, GeomAbs_Ellipse,
                                       GeomAbs_BezierCurve, GeomAbs_BSplineCurve):
                raise ValueError("The affected trimming curve lacks a conservative support bound.")
            BndLib_Add2dCurve.Add_s(curve, curve.FirstParameter(), curve.LastParameter(), 0., uv)
    u0, v0, u1, v1 = uv.GetXMin(), uv.GetYMin(), uv.GetXMax(), uv.GetYMax()
    if not all(math.isfinite(n) and abs(n) < 1e50 for n in (u0, u1, v0, v1)):
        raise ValueError("The affected face has an unbounded parametric extent.")
    if surface.GetType() == GeomAbs_Cylinder and u1 - u0 > 2 * math.pi + _ROUNDOFF_MM:
        raise ValueError("The affected face spans multiple periodic branches.")
    box = Bnd_Box()
    BndLib_AddSurface.Add_s(surface, u0, u1, v0, v1, BRep_Tool.Tolerance_s(face), box)
    if box.IsVoid() or box.IsOpen():
        raise ValueError("The affected face could not be bounded.")
    return (*box.CornerMin().Coord(), *box.CornerMax().Coord())


def same_support(a, b):
    location_a, location_b = TopLoc_Location(), TopLoc_Location()
    return (BRep_Tool.Surface_s(a, location_a) is BRep_Tool.Surface_s(b, location_b)
            and location_a.IsEqual(location_b))


def verify_untouched_geometry(source, copy):
    # The private topology shares native geometry. The builder must not replace
    # any 3D edge curve, support, vertex position, range, or native tolerance.
    for kind, cast in ((TopAbs_FACE, TopoDS.Face), (TopAbs_EDGE, TopoDS.Edge), (TopAbs_VERTEX, TopoDS.Vertex)):
        originals, replacements = subshapes(source, kind), subshapes(copy.Shape(), kind)
        if len(originals) != len(replacements):
            raise ValueError("Pcurve repair changed native topology.")
        for item, replacement in zip(originals, replacements):
            old, new = cast(item), cast(replacement)
            same = (replacement.IsSame(copy.ModifiedShape(item)) and old.Location().IsEqual(new.Location()) and old.Orientation() == new.Orientation()
                    and BRep_Tool.Tolerance_s(old) == BRep_Tool.Tolerance_s(new))
            if kind == TopAbs_FACE:
                same = same and same_support(old, new)
            elif kind == TopAbs_EDGE:
                range_ = BRep_Tool.Range_s(old)
                a, b = TopLoc_Location(), TopLoc_Location()
                same = (same and range_ == BRep_Tool.Range_s(new)
                        and BRep_Tool.Curve_s(old, a, *range_) is BRep_Tool.Curve_s(new, b, *range_) and a.IsEqual(b)
                        and BRep_Tool.SameParameter_s(old) == BRep_Tool.SameParameter_s(new)
                        and BRep_Tool.SameRange_s(old) == BRep_Tool.SameRange_s(new))
            else:
                same = same and BRep_Tool.Pnt_s(old).Coord() == BRep_Tool.Pnt_s(new).Coord()
            if not same:
                raise ValueError("Pcurve repair changed protected native geometry or tolerance.")


def require_local_face(face, region, other_boxes):
    extent = face_extent(face)
    if not contains(region, extent):
        raise ValueError("An affected face or its trimming curves extend outside the authorized repair bounds.")
    if any(overlaps_bounds(extent, other_box) for other_box in other_boxes):
        raise ValueError("A potential inter-body contact intersects the affected face. Pcurve repair cannot verify its preservation.")


def project_relation(edge, face, copy):
    curve = BRepAdaptor_Curve(edge)
    a, b = BRep_Tool.Range_s(edge)
    tol = BRep_Tool.Tolerance_s(edge)
    if tol <= 0 or curve.GetType() not in (GeomAbs_Line, GeomAbs_Circle):
        raise ValueError("Pcurve repair supports analytic line or circle edges with a positive native tolerance.")
    pcurve = GeomProjLib.Curve2d_s(BRep_Tool.Curve_s(edge, a, b), a, b,
                                 BRep_Tool.Surface_s(face), min(tol / 32, 1e-9))
    if pcurve is None:
        raise ValueError("The shared 3D edge could not be projected on its existing face support.")
    old = BRepAdaptor_Curve2d(edge, face)
    surface = BRepAdaptor_Surface(face, False)
    if surface.IsUPeriodic():
        period = surface.UPeriod()
        turns = round((old.Value(a).X() - pcurve.Value(a).X()) / period)
        if abs(old.Value(b).X() - pcurve.Value(b).X() - turns * period) > period / 4:
            raise ValueError("The projected curve changes the periodic branch across the affected face.")
        if turns:
            pcurve = pcurve.Translated(gp_Vec2d(turns * period, 0))
    new_edge = TopoDS.Edge(copy.ModifiedShape(edge).Oriented(TopAbs_FORWARD))
    new_face = TopoDS.Face(copy.ModifiedShape(face))
    builder = BRep_Builder()
    builder.UpdateEdge(new_edge, pcurve, new_face, 0.)
    builder.Range(new_edge, new_face, a, b)
    after = curve_deviation(new_edge, new_face)
    if after is None or after["maxDeviationMm"] > tol:
        raise ValueError("The projected curve exceeds the original edge tolerance or could not be verified.")
    return after["maxDeviationMm"]


def apply_projection(shape, issues, region, other_boxes):
    relations = [(row["faceIndex"], edge) for row in issues for edge in row["edges"]]
    if not 0 < len(relations) <= MAX_PCURVE_RELATIONS:
        raise ValueError(f"The repair scope must contain between one and {MAX_PCURVE_RELATIONS} supported edge-face relationships.")
    all_faces = indexed(shape, TopAbs_FACE)
    all_edges = indexed(shape, TopAbs_EDGE)
    faces = {row["faceIndex"]: TopoDS.Face(all_faces.FindKey(row["faceIndex"])) for row in issues}
    for face in faces.values():
        require_local_face(face, region, other_boxes)
    copy = BRepBuilderAPI_Copy(shape, False, False)
    revisions = []
    for face_index, row in relations:
        face = faces[face_index]
        edge = TopoDS.Edge(all_edges.FindKey(row["edgeIndex"]).Oriented(TopAbs_FORWARD))
        # Edge pcurves are stored by support and location. Updating one face
        # with a support shared by another incident face would also edit it.
        for other in subshapes(shape, TopAbs_FACE):
            if not other.IsSame(face) and same_support(face, TopoDS.Face(other)) and any(
                    e.IsSame(edge) for e in subshapes(other, TopAbs_EDGE)):
                raise ValueError("An incident face shares the pcurve support of the selected relationship.")
        deviation_after = project_relation(edge, face, copy)
        revisions.append({"faceIndex": face_index, "edgeIndex": row["edgeIndex"],
                          "toleranceMm": row["toleranceMm"], "deviationBeforeMm": row["deviation"]["maxDeviationMm"],
                          "deviationAfterMm": deviation_after})
    verify_untouched_geometry(shape, copy)
    for face in faces.values():
        require_local_face(TopoDS.Face(copy.ModifiedShape(face)), region, other_boxes)
    if not all(valid(copy.Shape())):
        raise ValueError("The pcurve-only projection did not resolve all native validity failures. The face or common 3D edge requires further CAD work.")
    return copy.Shape(), revisions


def repair(job, gmsh, load, length_unit):
    path, index = job["file"], job["bodyIndex"]
    operation = {"bodyIndex": index, "boundsMm": job["boundsMm"], "cadValidityEvidenceId": job["cadValidityEvidenceId"]}
    lower, upper = operation["boundsMm"]["min"], operation["boundsMm"]["max"]
    if type(index) is not int or index < 0 or len(lower) != 3 or len(upper) != 3 or not all(
            type(value) in (int, float) and math.isfinite(value) for value in (*lower, *upper)) or any(
            a >= b for a, b in zip(lower, upper)):
        raise ValueError("Select a source body and finite ordered pcurve repair bounds in mm.")
    region = (*lower, *upper)
    output = job["candidateStep"]
    if os.path.lexists(output) or not os.path.isabs(output):
        raise ValueError("Pcurve repair requires a new absolute candidate path.")
    progress("pcurve-repair-source")
    source = require_source(path, job["sourceSha256"], length_unit)
    gmsh.option.setNumber("General.NumThreads", 1)
    names, formal = gmsh_inventory(gmsh, path, load)
    if index >= len(formal):
        raise ValueError("The selected body index is outside the imported STEP inventory.")
    doc = read_step(path)
    tool, instances, mode = inventory(doc)
    records = [metrics(instance.shape) for instance in instances]
    selected = selected_occurrences(formal, names, instances, records, [index])
    evidence = diagnose_loaded(source, names, formal, instances, selected, [index])
    detail = evidence["bodies"][0]
    if detail["policy"]["status"] != "pcurve_reprojection_possible":
        raise CadValidityError(detail["policy"]["reason"], evidence)
    progress("pcurve-repair-reconcile", bodyCount=len(formal))
    order = reconcile(formal, records, lambda a, b: same_metrics(a, b, gmsh=True), "Source XDE/Gmsh reconciliation")
    if order[index] != selected[0][0]:
        raise ValueError("Independent reconciliation did not confirm the selected instance.")
    instances = [instances[i] for i in order]
    records = [records[i] for i in order]
    lineage = job.get("sourceLineage")
    if lineage is not None and (len(lineage) != len(instances) or any(
        row["candidateIndex"] != n or row["candidateName"] != names[n] or list(row["candidatePath"]) != list(instances[n].path)
        or row["candidateFingerprint"] != records[n].fingerprint() for n, row in enumerate(lineage))):
        raise ValueError("Instance lineage does not match the current source inventory.")
    ids = [row["instanceId"] for row in lineage] if lineage is not None else [str(uuid.uuid4()) for _ in instances]
    shapes = [instance.shape for instance in instances]
    if any(row.volume <= 0 for row in records) or any(
            not all(valid(shape)) for n, shape in enumerate(shapes) if n != index):
        raise ValueError("Another source occurrence is invalid. Every protected occurrence must pass native validity.")
    progress("pcurve-repair-project", bodyIndex=index)
    replacement, revisions = apply_projection(shapes[index], detail["faces"], region,
                                               [row.box for n, row in enumerate(records) if n != index])
    shapes[index] = replacement
    expected = list(records)
    expected[index] = metrics(replacement)
    if not same_metrics(records[index], expected[index]):
        raise ValueError("Pcurve projection changed physical material properties beyond the exchange verification limits.")
    replace_instance(tool, instances[index], replacement)
    progress("pcurve-repair-export")
    try:
        write_step(doc, output)
        if os.stat(output).st_size > 256 * 1024 ** 2:
            raise ValueError("The exported STEP exceeds the project geometry size limit.")
        _, exported, actual_mode = inventory(read_step(output))
        if actual_mode != mode:
            raise ValueError("STEP exchange changed the assembly representation.")
        actual = [metrics(i.shape) for i in exported]
        revision_order = reconcile(expected, actual, same_metrics, "Pcurve revision XDE exchange")
        boolean = LocalBooleans(limit=len(instances) * 2)
        for n, j in enumerate(revision_order):
            original, after = instances[n], exported[j]
            if ([x.split(": ", 1)[-1] for x in original.path] != [x.split(": ", 1)[-1] for x in after.path] or
                    any(abs(a - b) > (_ROUNDOFF_MM if k % 4 == 3 else 1e-13)
                        for k, (a, b) in enumerate(zip(original.placement, after.placement)))):
                raise ValueError("STEP exchange changed a protected occurrence path or placement.")
            if not all(valid(after.shape)) or not same_faces(shapes[n], after.shape):
                raise ValueError(f"STEP readback did not verify the native face geometry of '{names[n]}'.")
            verify_exchange(shapes[n], after.shape, names[n])
            for a, b in ((shapes[n], after.shape), (after.shape, shapes[n])):
                if solid_mass(boolean(BOPAlgo_CUT, a, b, "Pcurve STEP exchange occupancy"), "Pcurve STEP exchange occupancy"):
                    raise ValueError(f"STEP exchange changed material occupancy of '{names[n]}'.")
        progress("pcurve-repair-gmsh", bodyCount=len(exported))
        candidate_names, candidate_metrics = gmsh_inventory(gmsh, output, load)
        candidate_order = reconcile([actual[j] for j in revision_order], candidate_metrics,
                                    lambda a, b: same_metrics(a, b, gmsh=True), "Pcurve revision Gmsh exchange")
        written = source_info(output, length_unit)
        if written["lengthUnit"] != "mm" or written["sha256"] == source["sha256"] or require_source(
                path, job["sourceSha256"], length_unit) != source:
            raise ValueError("The source or candidate identity changed during pcurve repair.")
        mapping = [{"instanceId": ids[n], "sourceIndex": n, "sourceName": names[n],
                    "candidateIndex": k, "candidateName": candidate_names[k],
                    "beforeVolumeMm3": records[n].volume, "afterVolumeMm3": actual[j].volume,
                    "sourcePath": instances[n].path, "candidatePath": exported[j].path,
                    "sourcePlacement": instances[n].placement, "candidatePlacement": exported[j].placement,
                    "sourceFingerprint": records[n].fingerprint(), "candidateFingerprint": actual[j].fingerprint()}
                   for n, (j, k) in enumerate(zip(revision_order, candidate_order))]
        return {"schemaVersion": 3, "strategy": "pcurve-reprojection", "assembly": mode, "source": source,
                "outputSha256": written["sha256"], "operation": operation, "bodyMapping": mapping,
                "verification": {"reprojected": revisions, "nativeExact": True, "stepReadbackExact": True,
                                 "toleranceIncrease": False, "protectedGeometry": "unchanged-3d-and-isolated-faces",
                                 "exchangeBooleanChecks": boolean.count},
                "requiresRemapping": ["materials", "boundaries", "interfaces", "heatSources"]}
    except Exception:
        if os.path.isfile(output):
            os.unlink(output)
        raise
