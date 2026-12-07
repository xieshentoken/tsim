"""Phase 5 model simplification on OCP 8: defeaturing by feature class and size, small-body
removal, closing of measured contact gaps, and STL import. Every operation is two-step: `find`
measures and lists candidates (nothing written), `apply` writes a NEW STEP plus a provenance
sidecar for the candidates the user approved. Geometry is handled in millimetres.

Feature classes (per body, by B-rep face type and size):
  hole      concave cylinder faces around one axis covering the full circle (radius <= limit),
            with their blind-hole bottoms and drill-tip cones
  fillet    connected blend faces (cylinder or torus, either convexity, not a full circle) with
            radius <= limit
  chamfer   narrow planar strips (width <= limit) set obliquely between their two neighbours
  detail    connected clusters of small faces (each and all together within a size) that are not
            the body's main faces: logos, embossed or engraved text, small pads and pockets
  smallBody whole bodies with volume or size below the limits (labels, screws, washers)

Removal uses BRepAlgoAPI_Defeaturing (the neighbouring faces are extended over the feature).
Each body's result must be one valid solid; a feature whose removal fails or would make the
body overlap another one is left in place and reported, never forced.
"""
import hashlib
import json
import math
import os
import struct
import time

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Defeaturing, BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import (BRepBuilderAPI_MakeFace, BRepBuilderAPI_Transform, BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeSolid,
                                BRepBuilderAPI_Sewing)
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepGProp import BRepGProp, BRepGProp_Face
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
from OCP.BRepTools import BRepTools
from OCP.GeomAbs import GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Torus
from OCP.GProp import GProp_GProps
from OCP.gp import gp_Pnt, gp_Vec
from OCP.IFSelect import IFSelect_RetDone
from OCP.Interface import Interface_Static
from OCP.ShapeFix import ShapeFix_Shape, ShapeFix_Solid
from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
from OCP.STEPCAFControl import STEPCAFControl_Reader, STEPCAFControl_Writer
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_SHELL, TopAbs_SOLID
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS
from OCP.collections import (IndexedDataMap_TopoDS_Shape_List_TopoDS_Shape_TopTools_ShapeMapHasher as EdgeFaceMap,
                             IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher as ShapeMap)
from OCP.TopLoc import TopLoc_Location
from OCP.XCAFDoc import XCAFDoc_DocumentTool

from assembly_step import bounds, inventory, items, subshapes
from worker_progress import progress

ANGLE_TOL = math.radians(1.0)
FULL_CIRCLE = 2 * math.pi - 1e-3
MAX_FEATURES = 400
MAX_STL_TRIANGLES = 2_000_000
MAX_SOLID_FACES = 40_000


# ---------------------------------------------------------------------------------------------
# STEP in and out (any declared length unit; geometry in mm)

def read_bodies(path):
    """The STEP's solids in file order with their product names, geometry in millimetres."""
    doc = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
    XCAFDoc_DocumentTool.SetLengthUnit_s(doc, 0.001)
    reader = STEPCAFControl_Reader()
    reader.SetNameMode(True)
    if reader.ReadFile(path) != IFSelect_RetDone:
        raise ValueError("Could not read the STEP file.")
    reader.ChangeReader().SetSystemLengthUnit(1.0)
    if not reader.Transfer(doc):
        raise ValueError("Could not transfer the STEP geometry.")
    _, instances, _ = inventory(doc)
    out, seen = [], {}
    for i, inst in enumerate(instances):
        label = inst.path[-1].split(": ", 1)[-1].strip() if inst.path else ""
        if not label or "STEP translator" in label:
            label = f"body{i + 1}"
        seen[label] = seen.get(label, 0) + 1
        out.append({"name": label if seen[label] == 1 else f"{label}_{seen[label]}", "shape": inst.shape})
    return out


def write_bodies(bodies, path):
    """A flat STEP (mm): one named product per solid, the names the app maps materials by."""
    doc = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
    XCAFDoc_DocumentTool.SetLengthUnit_s(doc, 0.001)
    tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    for b in bodies:
        shape = b["shape"]
        if not shape.Location().IsIdentity():
            # Bake the placement in: a located shape would be written as an instance of an unnamed product.
            shape = BRepBuilderAPI_Transform(shape.Located(TopLoc_Location()), shape.Location().Transformation(), True).Shape()
        label = tool.AddShape(shape, False)
        TDataStd_Name.Set_s(label, TCollection_ExtendedString(b["name"]))
    writer = STEPCAFControl_Writer()
    writer.SetNameMode(True)
    for key, value in (("write.step.unit", "MM"), ("write.step.schema", "AP214IS")):
        Interface_Static.SetCVal_s(key, value)
    if not writer.Transfer(doc) or writer.Write(path) != IFSelect_RetDone:
        raise ValueError("Could not write the candidate STEP.")


def sha256_file(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


# ---------------------------------------------------------------------------------------------
# Measurements

def volume(shape):
    p = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, p)
    return p.Mass()


def area(shape):
    p = GProp_GProps()
    BRepGProp.SurfaceProperties_s(shape, p)
    return p.Mass()


def center(shape):
    p = GProp_GProps()
    BRepGProp.SurfaceProperties_s(shape, p)
    return list(p.CentreOfMass().Coord())


def valid_solid(shape):
    return not shape.IsNull() and BRepCheck_Analyzer(shape).IsValid() and len(subshapes(shape, TopAbs_SOLID)) == 1


def diag(box):
    return math.dist(box[:3], box[3:])


def face_point_normal(face):
    """A point inside the face and the outward normal there (the face's orientation applied)."""
    umin, umax, vmin, vmax = BRepTools.UVBounds_s(face)
    u, v = (umin + umax) / 2, (vmin + vmax) / 2
    p, n = gp_Pnt(), gp_Vec()
    BRepGProp_Face(face).Normal(u, v, p, n)
    length = n.Magnitude()
    return p, (n.X() / length, n.Y() / length, n.Z() / length) if length > 0 else (0, 0, 0)


def dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def sub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


class BodyFaces:
    """Faces of one solid with their type, size and neighbours (1-based indices as in OCC maps)."""

    def __init__(self, shape):
        self.shape = shape
        face_map = ShapeMap()
        TopExp.MapShapes_s(shape, TopAbs_FACE, face_map)
        self.faces = [TopoDS.Face(face_map.FindKey(i)) for i in range(1, face_map.Size() + 1)]
        edge_faces = EdgeFaceMap()
        TopExp.MapShapesAndAncestors_s(shape, TopAbs_EDGE, TopAbs_FACE, edge_faces)
        self.neighbours = [set() for _ in self.faces]
        self.edges = [[] for _ in self.faces]  # per face: (edge length, neighbour face index or -1)
        for e in range(1, edge_faces.Size() + 1):
            edge = edge_faces.FindKey(e)
            owners = sorted({face_map.FindIndex(f) - 1 for f in edge_faces.FindFromIndex(e)})
            owners = [o for o in owners if o >= 0]
            length = edge_length(edge)
            for a in owners:
                others = [b for b in owners if b != a]
                self.edges[a].append((length, others[0] if others else -1))
                self.neighbours[a].update(others)
        self.info = [self._info(i) for i in range(len(self.faces))]

    def _info(self, i):
        face = self.faces[i]
        ad = BRepAdaptor_Surface(face)
        kind = ad.GetType()
        p, n = face_point_normal(face)
        umin, umax, vmin, vmax = BRepTools.UVBounds_s(face)
        row = {"type": "other", "area": area(face), "box": bounds(face), "normal": n, "point": p.Coord()}
        if kind == GeomAbs_Plane:
            row["type"] = "plane"
            row["offset"] = dot(n, p.Coord())
        elif kind == GeomAbs_Cylinder:
            cyl = ad.Cylinder()
            ax = cyl.Axis()
            d = ax.Direction().Coord()
            o = ax.Location().Coord()
            w = sub(o, p.Coord())
            w = sub(w, tuple(dot(w, d) * x for x in d))  # from the point to the axis, perpendicular
            row.update(type="cylinder", radius=cyl.Radius(), axis=(o, d), span=umax - umin,
                       concave=dot(w, n) > 0)
        elif kind == GeomAbs_Torus:
            tor = ad.Torus()
            row.update(type="torus", radius=tor.MinorRadius(), span=vmax - vmin)
        elif kind == GeomAbs_Cone:
            cone = ad.Cone()
            ax = cone.Axis()
            row.update(type="cone", axis=(ax.Location().Coord(), ax.Direction().Coord()))
        return row


def edge_length(edge):
    p = GProp_GProps()
    BRepGProp.LinearProperties_s(edge, p)
    return p.Mass()


def coaxial(a, b, tol):
    (o1, d1), (o2, d2) = a, b
    if abs(abs(dot(d1, d2)) - 1) > 1e-6:
        return False
    w = sub(o2, o1)
    w = sub(w, tuple(dot(w, d1) * x for x in d1))
    return math.sqrt(dot(w, w)) <= tol


def components(indices, neighbours, joinable=lambda a, b: True):
    left, out = set(indices), []
    while left:
        seed = left.pop()
        group, stack = {seed}, [seed]
        while stack:
            f = stack.pop()
            for g in neighbours[f]:
                if g in left and joinable(f, g):
                    left.discard(g)
                    group.add(g)
                    stack.append(g)
        out.append(sorted(group))
    return out


def union_box(rows):
    return [min(r["box"][i] for r in rows) for i in range(3)] + [max(r["box"][i] for r in rows) for i in range(3, 6)]


def find_body_features(body, limits):
    """The features of one body; each lists its faces (0-based) and its size in mm."""
    bf = BodyFaces(body["shape"])
    info = bf.info
    size = diag(bounds(body["shape"]))
    used = set()
    out = []

    def add(kind, faces, size_mm, note):
        rows = [info[f] for f in faces]
        box = union_box(rows)
        out.append({"kind": kind, "body": body["name"], "faces": faces, "sizeMm": round(size_mm, 6),
                    "areaMm2": round(sum(r["area"] for r in rows), 6),
                    "centerMm": [round((box[i] + box[i + 3]) / 2, 6) for i in range(3)],
                    "boxMm": [round(x, 6) for x in box], "note": note})
        used.update(faces)

    cylinders = [i for i, r in enumerate(info) if r["type"] == "cylinder"]
    tol = 1e-6 * max(size, 1)
    groups = components(cylinders, bf.neighbours, lambda a, b: coaxial(info[a]["axis"], info[b]["axis"], tol)
                        and abs(info[a]["radius"] - info[b]["radius"]) <= tol and info[a]["concave"] == info[b]["concave"])
    full = []
    for g in groups:
        span = sum(info[f]["span"] for f in g)
        if span >= FULL_CIRCLE:
            full.append(g)
            r = info[g[0]]["radius"]
            if info[g[0]]["concave"] and limits.get("holeRadiusMm") and r <= limits["holeRadiusMm"] * (1 + 1e-9):
                faces = set(g)
                # Bottoms and drill tips: neighbours bounded only by the hole and themselves.
                grew = True
                while grew:
                    grew = False
                    for f in list(faces):
                        for nb in bf.neighbours[f]:
                            if nb in faces:
                                continue
                            if all(o in faces or o == nb for _, o in bf.edges[nb]) or (
                                    info[nb]["type"] == "cone" and coaxial(info[nb]["axis"], info[g[0]]["axis"], tol)
                                    and diag(info[nb]["box"]) <= 6 * r):  # countersinks and drill tips
                                faces.add(nb)
                                grew = True
                axis_dir = info[g[0]]["axis"][1]
                along = [dot(p, axis_dir) for f in faces for p in (info[f]["box"][:3], info[f]["box"][3:])]
                depth = abs(dot(sub(info[g[0]]["box"][3:], info[g[0]]["box"][:3]), axis_dir))
                depth = max(depth, max(along) - min(along)) if any(abs(abs(c) - 1) < 1e-9 for c in axis_dir) else depth
                cones = sum(1 for f in faces if info[f]["type"] == "cone")
                bottoms = len(faces) - len(g) - cones
                add("hole", sorted(faces), 2 * r, f"Ø{2 * r:.4g} mm, {depth:.4g} mm deep" + (", blind" if bottoms else ", through")
                    + (", countersunk or drill tip" if cones else ""))
    in_full = {f for g in full for f in g}
    if limits.get("filletRadiusMm"):
        blends = [i for i, r in enumerate(info) if i not in used and i not in in_full and r["type"] in ("cylinder", "torus")
                  and r["radius"] <= limits["filletRadiusMm"] * (1 + 1e-9) and r.get("span", 0) < math.pi + 1e-6]
        for g in components(blends, bf.neighbours):
            r = max(info[f]["radius"] for f in g)
            convex = [not info[f].get("concave", False) for f in g if info[f]["type"] == "cylinder"]
            add("fillet", g, r, f"r {r:.4g} mm, {len(g)} face(s)" + (", rounded edge" if all(convex) else ""))
    if limits.get("chamferWidthMm"):
        w_max = limits["chamferWidthMm"] * (1 + 1e-9)
        strips = {}
        for i, r in enumerate(info):
            if i in used or r["type"] != "plane":
                continue
            perimeter = sum(length for length, _ in bf.edges[i])
            width = 2 * r["area"] / perimeter if perimeter else math.inf
            if width > w_max:
                continue
            long_edges = sorted(bf.edges[i], key=lambda e: -e[0])[:2]
            if all(o >= 0 and 0.17 < abs(dot(info[o]["normal"], r["normal"])) < 0.985 for _, o in long_edges):
                strips[i] = width
        # Corner pieces where a chamfer turns round a rounded corner (cones and the like) join it.
        corners = {nb for i in strips for nb in bf.neighbours[i] if nb not in strips and nb not in used
                   and info[nb]["type"] not in ("plane", "cylinder") and diag(info[nb]["box"]) <= 3 * w_max}
        for g in components(set(strips) | corners, bf.neighbours):
            if not any(f in strips for f in g):
                continue
            width = max(strips.get(f, 0) for f in g)
            add("chamfer", g, width, f"{width:.3g} mm wide, {len(g)} face(s)")
    if limits.get("detailSizeMm"):
        s = limits["detailSizeMm"]
        small = [i for i, r in enumerate(info) if i not in used and i not in in_full and diag(r["box"]) <= s]
        for g in components(small, bf.neighbours):
            box = union_box([info[f] for f in g])
            if diag(box) > s or len(g) == len(info) or len(g) < 2:
                continue
            # A cluster must sit on a larger face (an emboss or engraving), not be an edge of the body.
            border = {nb for f in g for nb in bf.neighbours[f]} - set(g)
            if not border or any(diag(info[nb]["box"]) <= s for nb in border):
                continue
            add("detail", g, diag(box), f"{len(g)} faces within {diag(box):.3g} mm")
    return out, bf


def find_features(job, gmsh, load, step_length_unit):
    limits = job["limits"]
    progress("simplify-read")
    bodies = read_bodies(job["file"])
    features = []
    for b in bodies:
        progress("simplify-measure", body=b["name"])
        found, _ = find_body_features(b, limits)
        features.extend(found)
    # Small bodies, with the bodies they touch (their heat path).
    total = sum(volume(b["shape"]) for b in bodies)
    for i, b in enumerate(bodies):
        v = volume(b["shape"])
        box = bounds(b["shape"])
        small = (limits.get("bodyVolumeMm3") and v <= limits["bodyVolumeMm3"]) or (
            limits.get("bodySizeMm") and diag(box) <= limits["bodySizeMm"])
        if small and len(bodies) > 1:
            touching = [o["name"] for j, o in enumerate(bodies) if j != i and touches(b["shape"], o["shape"])]
            features.append({"kind": "smallBody", "body": b["name"], "faces": [], "sizeMm": round(diag(box), 6),
                             "volumeMm3": round(v, 6), "areaMm2": round(area(b["shape"]), 6),
                             "centerMm": [round((box[k] + box[k + 3]) / 2, 6) for k in range(3)],
                             "boxMm": [round(x, 6) for x in box], "touching": touching,
                             "note": f"{v:.4g} mm³ ({100 * v / total:.2g} % of the model), touches {', '.join(touching) or 'nothing'}"})
    if len(features) > MAX_FEATURES:
        raise ValueError(f"{len(features)} features match; narrow the limits (at most {MAX_FEATURES}).")
    for k, f in enumerate(features):
        f["id"] = f"{f['kind']}-{k + 1}"
    return {"bodies": [{"name": b["name"], "volumeMm3": volume(b["shape"]), "faces": len(subshapes(b["shape"], TopAbs_FACE))} for b in bodies],
            "features": features}


def touches(a, b, tol=1e-4):
    ba, bb = bounds(a), bounds(b)
    if any(ba[i] > bb[i + 3] + tol or bb[i] > ba[i + 3] + tol for i in range(3)):
        return False
    d = BRepExtrema_DistShapeShape(a, b)
    return d.IsDone() and d.Value() <= tol


def overlap_volume(a, b):
    ba, bb = bounds(a), bounds(b)
    if any(ba[i] >= bb[i + 3] or bb[i] >= ba[i + 3] for i in range(3)):
        return 0.0
    common = BRepAlgoAPI_Common(a, b)
    return volume(common.Shape()) if common.IsDone() else math.inf


def defeature(shape, faces):
    """The solid without the faces, or None. The history must show every face removed:
    the algorithm can return a valid solid that silently kept some of them."""
    algo = BRepAlgoAPI_Defeaturing()
    algo.SetShape(shape)
    for f in faces:
        algo.AddFaceToRemove(f)
    algo.SetRunParallel(False)
    algo.SetToFillHistory(True)
    algo.Build()
    if not algo.IsDone() or not all(algo.IsDeleted(f) for f in faces):
        return None
    solids = subshapes(algo.Shape(), TopAbs_SOLID)
    return solids[0] if len(solids) == 1 and valid_solid(solids[0]) else None


def apply_simplification(job, gmsh, load, step_length_unit):
    """Remove the approved features (ids from find_features with the same limits) and write a NEW STEP."""
    started = time.time()
    found = find_features(job, gmsh, load, step_length_unit)
    wanted = set(job["featureIds"])
    unknown = wanted - {f["id"] for f in found["features"]}
    if unknown:
        raise ValueError(f"No such feature(s) with these limits: {', '.join(sorted(unknown))}. Run find_features again.")
    bodies = read_bodies(job["file"])
    by_name = {b["name"]: b for b in bodies}
    before = {b["name"]: volume(b["shape"]) for b in bodies}
    removed, skipped = [], []
    drop = {f["body"] for f in found["features"] if f["id"] in wanted and f["kind"] == "smallBody"}
    for b in bodies:
        mine = [f for f in found["features"] if f["id"] in wanted and f["body"] == b["name"] and f["kind"] != "smallBody"]
        if not mine or b["name"] in drop:
            continue
        progress("simplify-defeature", body=b["name"], features=len(mine))
        bf = BodyFaces(b["shape"])
        others = [o["shape"] for o in bodies if o["name"] != b["name"] and o["name"] not in drop]

        def attempt(features):
            result = defeature(b["shape"], [bf.faces[i] for f in features for i in f["faces"]])
            if result is None:
                return None, "the defeaturing algorithm could not close the gap it leaves"
            for o, other in zip([o for o in bodies if o["name"] != b["name"] and o["name"] not in drop], others):
                v = overlap_volume(result, other)
                if v > 1e-6 * max(volume(result), 1e-9):
                    return None, f"filling it would overlap {o['name']} by {v:.3g} mm³"
            return result, None

        result, why = attempt(mine)
        if result is not None:
            b["shape"] = result
            removed.extend(f["id"] for f in mine)
            continue
        # One at a time: keep what can be removed, report the rest.
        for f in mine:
            bf = BodyFaces(b["shape"])
            again = find_body_features(b, job["limits"])[0]
            match = [g for g in again if g["kind"] == f["kind"] and g["centerMm"] == f["centerMm"]]
            if not match:
                skipped.append({"id": f["id"], "reason": "not found again after removing its neighbours"})
                continue
            result, why = attempt(match)
            if result is None:
                skipped.append({"id": f["id"], "reason": why})
            else:
                b["shape"] = result
                removed.append(f["id"])
    removed.extend(sorted(f["id"] for f in found["features"] if f["kind"] == "smallBody" and f["id"] in wanted))
    kept = [b for b in bodies if b["name"] not in drop]
    if not kept:
        raise ValueError("Every body would be removed.")
    for b in kept:
        fix = ShapeUpgrade_UnifySameDomain(b["shape"], True, True, False)
        fix.Build()
        if valid_solid(fix.Shape()):
            b["shape"] = fix.Shape()
    write_bodies(kept, job["outputFile"])
    after = {b["name"]: volume(b["shape"]) for b in kept}
    return {
        "removed": removed, "skipped": skipped, "removedBodies": sorted(drop),
        "bodies": [{"name": n, "beforeVolumeMm3": before[n], **({"afterVolumeMm3": after[n]} if n in after else {"removed": True}),
                    "faces": len(subshapes(by_name[n]["shape"], TopAbs_FACE)) if n in after else 0} for n in before],
        "features": [f for f in found["features"] if f["id"] in wanted],
        "outputSha256": sha256_file(job["outputFile"]), "seconds": round(time.time() - started, 2),
    }


# ---------------------------------------------------------------------------------------------
# Contact gaps

def planar_faces(shape):
    out = []
    for f in map(TopoDS.Face, subshapes(shape, TopAbs_FACE)):
        if BRepAdaptor_Surface(f).GetType() == GeomAbs_Plane:
            p, n = face_point_normal(f)
            out.append((f, n, dot(n, p.Coord()), bounds(f)))
    return out


def gap_region(fa, na, fb, nb, g):
    """The solid between two parallel facing faces: their prisms toward each other, intersected."""
    pa = BRepPrimAPI_MakePrism(fa, gp_Vec(*(x * g for x in na))).Shape()
    pb = BRepPrimAPI_MakePrism(fb, gp_Vec(*(x * g for x in nb))).Shape()
    common = BRepAlgoAPI_Common(pa, pb)
    if not common.IsDone():
        return None
    solids = subshapes(common.Shape(), TopAbs_SOLID)
    return solids or None


def find_gaps(job, gmsh, load, step_length_unit):
    max_gap = job["maxGapMm"]
    bodies = read_bodies(job["file"])
    tol = 1e-6
    gaps = []
    for i, a in enumerate(bodies):
        for j in range(i + 1, len(bodies)):
            b = bodies[j]
            ba, bb = bounds(a["shape"]), bounds(b["shape"])
            if any(ba[k] > bb[k + 3] + max_gap or bb[k] > ba[k + 3] + max_gap for k in range(3)):
                continue
            d = BRepExtrema_DistShapeShape(a["shape"], b["shape"])
            if not d.IsDone() or d.Value() > max_gap:
                continue
            progress("simplify-gaps", pair=f"{a['name']}/{b['name']}")
            fb_list = planar_faces(b["shape"])
            for fa, na, oa, boxa in planar_faces(a["shape"]):
                for fb, nb, ob, boxb in fb_list:
                    if dot(na, nb) > -math.cos(ANGLE_TOL):
                        continue
                    g = -ob - oa  # plane of b along a's normal, minus plane of a
                    if not (tol < g <= max_gap * (1 + 1e-9)):
                        continue
                    if any(boxa[k] > boxb[k + 3] + max_gap or boxb[k] > boxa[k + 3] + max_gap for k in range(3)):
                        continue
                    region = gap_region(fa, na, fb, nb, g)
                    if not region:
                        continue
                    v = sum(volume(s) for s in region)
                    if v <= tol * g:
                        continue
                    blocked = [o["name"] for o in bodies if o is not a and o is not b
                               and any(overlap_volume(s, o["shape"]) > 1e-6 * v for s in region)]
                    box = bounds(region[0])
                    gaps.append({"bodyA": a["name"], "bodyB": b["name"], "gapMm": round(g, 9), "areaMm2": round(v / g, 6),
                                 "normal": [round(x, 9) for x in na], "centerMm": [round((box[k] + box[k + 3]) / 2, 6) for k in range(3)],
                                 **({"blockedBy": blocked} if blocked else {})})
    gaps.sort(key=lambda x: (-x["areaMm2"], x["gapMm"]))
    for k, g in enumerate(gaps):
        g["id"] = f"gap-{k + 1}"
    return {"gaps": gaps, "bodies": [b["name"] for b in bodies]}


def close_gaps(job, gmsh, load, step_length_unit):
    """Close the approved gaps: fill each with a new body, or extend one of the two bodies across it."""
    found = find_gaps(job, gmsh, load, step_length_unit)
    by_id = {g["id"]: g for g in found["gaps"]}
    bodies = read_bodies(job["file"])
    named = {b["name"]: b for b in bodies}
    before = {b["name"]: volume(b["shape"]) for b in bodies}
    added = []
    for c in job["closures"]:
        g = by_id.get(c["gapId"])
        if not g:
            raise ValueError(f"No gap '{c['gapId']}' with this maximum gap; run find_gaps again.")
        if g.get("blockedBy"):
            raise ValueError(f"{c['gapId']}: another body ({', '.join(g['blockedBy'])}) lies in the gap; it cannot be closed.")
        a, b = named[g["bodyA"]], named[g["bodyB"]]
        fa = fb = None
        for f, n, o, _ in planar_faces(a["shape"]):
            for f2, n2, o2, _ in planar_faces(b["shape"]):
                if dot(n, n2) <= -math.cos(ANGLE_TOL) and abs((-o2 - o) - g["gapMm"]) <= 1e-7 and dot(n, g["normal"]) > 1 - 1e-9:
                    region = gap_region(f, n, f2, n2, g["gapMm"])
                    if region and abs(sum(volume(s) for s in region) / g["gapMm"] - g["areaMm2"]) <= 1e-6 * g["areaMm2"] + 1e-9:
                        fa, fb, na = f, f2, n
                        filler = region
        if fa is None:
            raise ValueError(f"{c['gapId']}: the facing faces were not found again.")
        mode = c["mode"]
        if mode == "fill":
            name = c.get("name") or f"GAP_{g['bodyA']}_{g['bodyB']}"
            if name in named:
                raise ValueError(f"A body named '{name}' exists already; choose another name for the filler.")
            for k, s in enumerate(filler):
                entry = {"name": name if len(filler) == 1 else f"{name}_{k + 1}", "shape": s}
                bodies.append(entry)
                named[entry["name"]] = entry
                added.append(entry["name"])
        else:
            target = a if mode == "extendA" else b
            shape = target["shape"]
            for s in filler:
                fuse = BRepAlgoAPI_Fuse(shape, s)
                if not fuse.IsDone():
                    raise ValueError(f"{c['gapId']}: could not extend {target['name']} across the gap.")
                shape = fuse.Shape()
            unify = ShapeUpgrade_UnifySameDomain(shape, True, True, False)
            unify.Build()
            solids = subshapes(unify.Shape(), TopAbs_SOLID)
            if len(solids) != 1 or not valid_solid(solids[0]):
                raise ValueError(f"{c['gapId']}: extending {target['name']} did not give one valid solid.")
            target["shape"] = solids[0]
    # Verification: no two bodies overlap; the closed gaps are now contacts.
    for i, x in enumerate(bodies):
        for y in bodies[i + 1:]:
            v = overlap_volume(x["shape"], y["shape"])
            if v > 1e-6 * min(volume(x["shape"]), volume(y["shape"])):
                raise ValueError(f"Closing the gaps would make {x['name']} and {y['name']} overlap by {v:.3g} mm³; nothing was written.")
    for c in job["closures"]:
        g = by_id[c["gapId"]]
        d = BRepExtrema_DistShapeShape(named[g["bodyA"]]["shape"], named[g["bodyB"]]["shape"]).Value() if c["mode"] != "fill" else 0.0
        if d > 1e-6:
            raise ValueError(f"{c['gapId']}: {g['bodyA']} and {g['bodyB']} are still {d:.3g} mm apart after closing.")
    write_bodies(bodies, job["outputFile"])
    return {"closed": [{**by_id[c["gapId"]], "mode": c["mode"], **({"filler": c.get("name") or added[0]} if c["mode"] == "fill" else {})} for c in job["closures"]],
            "addedBodies": added,
            "bodies": [{"name": b["name"], "beforeVolumeMm3": before.get(b["name"], 0.0), "afterVolumeMm3": volume(b["shape"])} for b in bodies],
            "outputSha256": sha256_file(job["outputFile"])}


# ---------------------------------------------------------------------------------------------
# STL import

UNIT_MM = {"mm": 1.0, "m": 1000.0, "cm": 10.0, "um": 1e-3, "in": 25.4}


def read_stl(path):
    data = open(path, "rb").read()
    if len(data) >= 84:
        n = struct.unpack_from("<I", data, 80)[0]
        if 84 + 50 * n == len(data):
            if n > MAX_STL_TRIANGLES:
                raise ValueError(f"The STL has {n} triangles; at most {MAX_STL_TRIANGLES} are read.")
            tris = []
            for k in range(n):
                v = struct.unpack_from("<12f", data, 84 + 50 * k)
                tris.append((v[3:6], v[6:9], v[9:12]))
            return tris, "binary"
    text = data.decode("latin1")
    if not text.lstrip().lower().startswith("solid"):
        raise ValueError("Not an STL file (neither binary nor ASCII).")
    verts = []
    for line in text.splitlines():
        parts = line.split()
        if parts and parts[0].lower() == "vertex":
            verts.append(tuple(float(x) for x in parts[1:4]))
    if len(verts) % 3 or not verts:
        raise ValueError("The ASCII STL's facets do not have three vertices each.")
    if len(verts) // 3 > MAX_STL_TRIANGLES:
        raise ValueError(f"The STL has {len(verts) // 3} triangles; at most {MAX_STL_TRIANGLES} are read.")
    return [tuple(verts[i:i + 3]) for i in range(0, len(verts), 3)], "ascii"


def weld(tris):
    """Shared vertices by exact position (after rounding far below the model's size)."""
    lo = [min(v[k] for t in tris for v in t) for k in range(3)]
    hi = [max(v[k] for t in tris for v in t) for k in range(3)]
    q = max(max(h - l for l, h in zip(lo, hi)), 1e-30) * 1e-9
    index, points, faces = {}, [], []
    for t in tris:
        ids = []
        for v in t:
            key = tuple(round(x / q) for x in v)
            if key not in index:
                index[key] = len(points)
                points.append(tuple(float(x) for x in v))
            ids.append(index[key])
        if len(set(ids)) == 3:
            faces.append(tuple(ids))
    return points, faces, lo, hi


def mesh_check(points, faces):
    edges = {}
    for f in faces:
        for a, b in ((f[0], f[1]), (f[1], f[2]), (f[2], f[0])):
            edges.setdefault((min(a, b), max(a, b)), []).append((a, b))
    open_edges = sum(1 for v in edges.values() if len(v) == 1)
    nonmanifold = sum(1 for v in edges.values() if len(v) > 2)
    flipped = sum(1 for v in edges.values() if len(v) == 2 and v[0] == v[1])
    vol = 0.0
    for a, b, c in faces:
        pa, pb, pc = points[a], points[b], points[c]
        vol += dot(pa, cross(pb, pc)) / 6
    shells = len(components(range(len(faces)), triangle_neighbours(faces)))
    return {"openEdges": open_edges, "nonManifoldEdges": nonmanifold, "inconsistentEdges": flipped,
            "signedVolume": vol, "shells": shells, "closed": open_edges == 0 and nonmanifold == 0 and flipped == 0}


def cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def triangle_neighbours(faces):
    by_edge = {}
    for i, f in enumerate(faces):
        for a, b in ((f[0], f[1]), (f[1], f[2]), (f[2], f[0])):
            by_edge.setdefault((min(a, b), max(a, b)), []).append(i)
    nb = [set() for _ in faces]
    for owners in by_edge.values():
        for x in owners:
            nb[x].update(o for o in owners if o != x)
    return nb


def inspect_stl(job, gmsh, load, step_length_unit):
    tris, fmt = read_stl(job["file"])
    points, faces, lo, hi = weld(tris)
    check = mesh_check(points, faces)
    size = [h - l for l, h in zip(lo, hi)]
    return {"format": fmt, "triangles": len(tris), "vertices": len(points), "degenerate": len(tris) - len(faces),
            "rawBox": {"min": lo, "max": hi, "size": size}, **check,
            "asUnits": {u: [round(s * f, 6) for s in size] for u, f in UNIT_MM.items()}}


def remesh(points, faces, target_mm, gmsh):
    """A new, coarser surface mesh of the same shape (gmsh reparametrises the triangulation)."""
    gmsh.model.add("stl-remesh")
    try:
        gmsh.model.addDiscreteEntity(2, 1)
        gmsh.model.mesh.addNodes(2, 1, list(range(1, len(points) + 1)), [x for p in points for x in p])
        gmsh.model.mesh.addElementsByType(1, 2, [], [i + 1 for f in faces for i in f])
        gmsh.model.mesh.classifySurfaces(math.radians(40), True, True, math.pi)
        gmsh.model.mesh.createGeometry()
        gmsh.option.setNumber("Mesh.MeshSizeMin", target_mm / 2)
        gmsh.option.setNumber("Mesh.MeshSizeMax", target_mm)
        gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", 12)
        gmsh.option.setNumber("Mesh.MeshSizeFromPoints", 0)
        gmsh.option.setNumber("Mesh.MeshSizeExtendFromBoundary", 0)
        gmsh.option.setNumber("Mesh.Algorithm", 6)
        gmsh.model.mesh.generate(2)
        tags, coords, _ = gmsh.model.mesh.getNodes()
        where = {int(t): k for k, t in enumerate(tags)}
        new_points = [tuple(coords[3 * k:3 * k + 3]) for k in range(len(tags))]
        new_faces = []
        for _, s in gmsh.model.getEntities(2):
            types, _, nodes = gmsh.model.mesh.getElements(2, s)
            for t, n in zip(types, nodes):
                if t != 2:
                    continue
                for k in range(0, len(n), 3):
                    new_faces.append((where[int(n[k])], where[int(n[k + 1])], where[int(n[k + 2])]))
        # Weld again: gmsh duplicates nodes on the curves between the classified patches.
        return weld([tuple(new_points[i] for i in f) for f in new_faces])[:2]
    finally:
        gmsh.model.remove()


def point_triangle_distance(p, a, b, c):
    # Ericson, Real-Time Collision Detection, 5.1.5.
    ab, ac, ap = sub(b, a), sub(c, a), sub(p, a)
    d1, d2 = dot(ab, ap), dot(ac, ap)
    if d1 <= 0 and d2 <= 0:
        return math.dist(p, a)
    bp = sub(p, b)
    d3, d4 = dot(ab, bp), dot(ac, bp)
    if d3 >= 0 and d4 <= d3:
        return math.dist(p, b)
    vc = d1 * d4 - d3 * d2
    if vc <= 0 and d1 >= 0 and d3 <= 0:
        v = d1 / (d1 - d3)
        return math.dist(p, tuple(a[k] + v * ab[k] for k in range(3)))
    cp = sub(p, c)
    d5, d6 = dot(ab, cp), dot(ac, cp)
    if d6 >= 0 and d5 <= d6:
        return math.dist(p, c)
    vb = d5 * d2 - d1 * d6
    if vb <= 0 and d2 >= 0 and d6 <= 0:
        w = d2 / (d2 - d6)
        return math.dist(p, tuple(a[k] + w * ac[k] for k in range(3)))
    va = d3 * d6 - d5 * d4
    if va <= 0 and (d4 - d3) >= 0 and (d5 - d6) >= 0:
        w = (d4 - d3) / ((d4 - d3) + (d5 - d6))
        return math.dist(p, tuple(b[k] + w * (c[k] - b[k]) for k in range(3)))
    denom = 1 / (va + vb + vc)
    v, w = vb * denom, vc * denom
    return math.dist(p, tuple(a[k] + ab[k] * v + ac[k] * w for k in range(3)))


def max_deviation(sample, points, faces, cell):
    """Largest distance from sample points to the original triangles (grid-accelerated)."""
    grid = {}
    for i, (a, b, c) in enumerate(faces):
        pa, pb, pc = points[a], points[b], points[c]
        lo = [int(math.floor(min(pa[k], pb[k], pc[k]) / cell)) for k in range(3)]
        hi = [int(math.floor(max(pa[k], pb[k], pc[k]) / cell)) for k in range(3)]
        for x in range(lo[0], hi[0] + 1):
            for y in range(lo[1], hi[1] + 1):
                for z in range(lo[2], hi[2] + 1):
                    grid.setdefault((x, y, z), []).append(i)
    worst = 0.0
    for p in sample:
        key = tuple(int(math.floor(p[k] / cell)) for k in range(3))
        best = math.inf
        ring = 0
        while best == math.inf or ring * cell <= best + cell:
            cand = set()
            for x in range(key[0] - ring, key[0] + ring + 1):
                for y in range(key[1] - ring, key[1] + ring + 1):
                    for z in range(key[2] - ring, key[2] + ring + 1):
                        if max(abs(x - key[0]), abs(y - key[1]), abs(z - key[2])) == ring:
                            cand.update(grid.get((x, y, z), ()))
            for i in cand:
                a, b, c = faces[i]
                best = min(best, point_triangle_distance(p, points[a], points[b], points[c]))
            ring += 1
            if ring > 64:
                break
        worst = max(worst, best)
    return worst


def planar_groups(points, faces):
    """Adjacent coplanar triangles merged: one polygon (with holes) per planar region."""
    normals, offsets = [], []
    for a, b, c in faces:
        n = cross(sub(points[b], points[a]), sub(points[c], points[a]))
        length = math.sqrt(dot(n, n)) or 1
        n = tuple(x / length for x in n)
        normals.append(n)
        offsets.append(dot(n, points[a]))
    size = max(math.dist(points[0], p) for p in points[:: max(1, len(points) // 1000)]) or 1
    nb = triangle_neighbours(faces)
    return components(range(len(faces)), nb, lambda i, j: dot(normals[i], normals[j]) > 1 - 1e-10
                      and abs(offsets[i] - offsets[j]) <= 1e-9 * size), normals


def boundary_loops(group, faces):
    count = {}
    for i in group:
        f = faces[i]
        for a, b in ((f[0], f[1]), (f[1], f[2]), (f[2], f[0])):
            count[(a, b)] = count.get((a, b), 0) + 1
    directed = [e for e in count if (e[1], e[0]) not in count]
    nxt = {}
    for a, b in directed:
        if a in nxt:
            raise ValueError("A planar region touches itself at a vertex; this STL cannot be converted.")
        nxt[a] = b
    loops, seen = [], set()
    for start in nxt:
        if start in seen:
            continue
        loop, v = [], start
        while v not in seen:
            seen.add(v)
            loop.append(v)
            v = nxt[v]
        loops.append(loop)
    return loops


def loop_area(loop, points, n):
    s = (0.0, 0.0, 0.0)
    for k in range(len(loop)):
        s = tuple(x + y for x, y in zip(s, cross(points[loop[k]], points[loop[(k + 1) % len(loop)]])))
    return dot(s, n) / 2


def solid_from_triangles(points, faces):
    groups, normals = planar_groups(points, faces)
    if len(groups) > MAX_SOLID_FACES:
        raise ValueError(f"The surface has {len(groups)} planar regions; at most {MAX_SOLID_FACES} faces are built. Remesh coarser.")
    sewing = BRepBuilderAPI_Sewing(1e-7 * max(1.0, max(abs(x) for p in points for x in p)))
    vertices = {}

    def pnt(i):
        return gp_Pnt(*points[i])

    for g in groups:
        n = normals[g[0]]
        loops = boundary_loops(g, faces)
        loops.sort(key=lambda lp: -abs(loop_area(lp, points, n)))
        wires = []
        for lp in loops:
            poly = BRepBuilderAPI_MakePolygon()
            for i in lp:
                poly.Add(pnt(i))
            poly.Close()
            wires.append(poly.Wire())
        mk = BRepBuilderAPI_MakeFace(wires[0], True)
        for w in wires[1:]:
            mk.Add(w)
        if not mk.IsDone():
            raise ValueError("Could not build a planar face from the STL.")
        sewing.Add(mk.Face())
    sewing.Perform()
    sewed = sewing.SewedShape()
    shells = subshapes(sewed, TopAbs_SHELL)
    if len(shells) != 1:
        raise ValueError(f"The STL surface sews into {len(shells)} shells; one closed surface is needed.")
    mk = BRepBuilderAPI_MakeSolid(TopoDS.Shell(shells[0]))
    fix = ShapeFix_Solid(mk.Solid())
    fix.Perform()
    solid = subshapes(fix.Shape(), TopAbs_SOLID)
    if len(solid) != 1:
        raise ValueError("The STL surface does not form one solid.")
    s = solid[0]
    if not BRepCheck_Analyzer(s).IsValid():
        sf = ShapeFix_Shape(s)
        sf.Perform()
        s = subshapes(sf.Shape(), TopAbs_SOLID)[0]
    if not valid_solid(s) or volume(s) <= 0:
        raise ValueError("The solid built from the STL is not valid.")
    return s, len(groups)


def import_stl(job, gmsh, load, step_length_unit):
    """STL in the confirmed unit → (optionally remeshed) → planar faces sewn into one solid → STEP."""
    started = time.time()
    scale = UNIT_MM[job["units"]]
    tris, fmt = read_stl(job["file"])
    points, faces, _, _ = weld(tris)
    check = mesh_check(points, faces)
    if not check["closed"]:
        raise ValueError(f"The STL is not a closed surface: {check['openEdges']} open, {check['nonManifoldEdges']} non-manifold and "
                         f"{check['inconsistentEdges']} inconsistently oriented edges. Repair it (close holes, fix normals) before import.")
    if check["shells"] != 1:
        raise ValueError(f"The STL has {check['shells']} separate surfaces; import each part as its own STL.")
    points = [tuple(x * scale for x in p) for p in points]
    if check["signedVolume"] < 0:
        faces = [(a, c, b) for a, b, c in faces]
    original = (points, faces)
    deviation = None
    if job.get("remeshMm"):
        progress("stl-remesh", triangles=len(faces))
        points, faces = remesh(points, faces, job["remeshMm"], gmsh)
        again = mesh_check(points, faces)
        if not again["closed"] or again["shells"] != 1:
            raise ValueError("The remeshed surface is not closed; try a smaller remeshMm, or import without remeshing.")
        if again["signedVolume"] < 0:
            faces = [(a, c, b) for a, b, c in faces]
        # Both ways (a Hausdorff distance on samples): the new vertices lie on the old surface, so
        # the deviation that matters is mostly the old surface's distance from the new triangles.
        box = [max(p[k] for p in original[0]) - min(p[k] for p in original[0]) for k in range(3)]
        cell = max(job["remeshMm"], max(box) / 64)
        deviation = max(max_deviation(points[:: max(1, len(points) // 3000)], original[0], original[1], cell),
                        max_deviation(original[0][:: max(1, len(original[0]) // 3000)], points, faces, cell))
    progress("stl-solid", triangles=len(faces))
    solid, nfaces = solid_from_triangles(points, faces)
    name = job["name"]
    write_bodies([{"name": name, "shape": solid}], job["outputFile"])
    v0 = abs(sum(dot(original[0][a], cross(original[0][b], original[0][c])) for a, b, c in original[1]) / 6)
    v = volume(solid)
    box = bounds(solid)
    return {"format": fmt, "triangles": len(tris), "facesBuilt": nfaces, "units": job["units"], "scaleToMm": scale,
            "boxMm": {"min": list(box[:3]), "max": list(box[3:])}, "volumeMm3": v, "stlVolumeMm3": v0,
            "volumeChangePercent": 100 * (v - v0) / v0 if v0 else 0.0,
            **({"remeshMm": job["remeshMm"], "maxDeviationMm": deviation} if job.get("remeshMm") else {}),
            "outputSha256": sha256_file(job["outputFile"]), "seconds": round(time.time() - started, 2), "body": name}


find = find_features
apply = apply_simplification
gaps = find_gaps
close = close_gaps
stl_inspect = inspect_stl
stl = import_stl
