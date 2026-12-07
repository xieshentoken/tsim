"""Candidate cold plate from an optimised layout (docs/topology-optimisation.md §8.2), OCP 8.

Job (lengths in the STEP's millimetres):
    {"file": original STEP, "candidate": candidate STEP (must not exist),
     "floorZ", "coverZ", "cavity": {"xMin", "xMax", "yMin", "yMax"},
     "islands": [[[x, y], ...], ...]}      # closed stock islands, counter-clockwise, no repeated end

Everything of the original above the floor inside the cavity (the old pins) is cut away, and each
island becomes a polygon face (its contour points, ~2 raster cells apart) extruded from floor to
cover and fused onto the base. job["curves"] = "spline" tries periodic B-splines instead, with a
polygon fallback per island. Not the default: in phase 2b, OCP's volume integration and booleans
on interpolated periodic splines disagreed by up to 2 %, while the polygon path is exact. The
result must be one valid solid whose volume matches the base plus the islands. The islands'
outlines are sampled back for a raster comparison with the enforced layout (the caller, which has
NumPy). Pure Python + OCP: the CAD runtime has no NumPy.
"""
import hashlib
import os

from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeWire
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepGProp import BRepGProp
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakePrism
from OCP.GeomAPI import GeomAPI_Interpolate
from OCP.GProp import GProp_GProps
from OCP.gp import gp_Pnt, gp_Vec
from OCP.IFSelect import IFSelect_RetDone
from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Reader, STEPControl_Writer
from OCP.collections import HArray1_gp_Pnt as TColgp_HArray1OfPnt
from OCP.TopAbs import TopAbs_EDGE, TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS
from OCP.collections import List_TopoDS_Shape as TopTools_ListOfShape


def _volume(shape):
    p = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, p)
    return p.Mass()


def _area(face):
    p = GProp_GProps()
    BRepGProp.SurfaceProperties_s(face, p)
    return p.Mass()


def _count(shape, kind):
    n, e = 0, TopExp_Explorer(shape, kind)
    while e.More():
        n += 1
        e.Next()
    return n


def _read(path):
    r = STEPControl_Reader()
    if r.ReadFile(path) != IFSelect_RetDone:
        raise ValueError(f"Could not read the STEP file {os.path.basename(path)}.")
    r.TransferRoots()
    return r.OneShape()


def _island_face(points, z):
    pts = TColgp_HArray1OfPnt(1, len(points))
    for k, (x, y) in enumerate(points, start=1):
        pts.SetValue(k, gp_Pnt(float(x), float(y), z))
    interp = GeomAPI_Interpolate(pts, True, 1e-7)        # periodic: a smooth closed curve through the points
    interp.Perform()
    if not interp.IsDone():
        raise ValueError("A stock island outline could not be fitted with a B-spline.")
    edge = BRepBuilderAPI_MakeEdge(interp.Curve()).Edge()
    wire = BRepBuilderAPI_MakeWire(edge).Wire()
    face = BRepBuilderAPI_MakeFace(wire, True).Face()
    return face, edge


def _polygon_area(points):
    return 0.5 * sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(points, points[1:] + points[:1]))


def _polygon_face(points, z):
    poly = BRepBuilderAPI_MakePolygon()
    for x, y in points:
        poly.Add(gp_Pnt(float(x), float(y), z))
    poly.Close()
    return BRepBuilderAPI_MakeFace(poly.Wire(), True).Face()


def _sample_wire(face, n=200):
    """Boundary points of a face (any edges), for the raster comparison."""
    out, e = [], TopExp_Explorer(face, TopAbs_EDGE)
    edges = []
    while e.More():
        edges.append(TopoDS.Edge(e.Current())); e.Next()
    per = max(2, n // max(1, len(edges)))
    for edge in edges:
        c = BRepAdaptor_Curve(edge)
        a, b = c.FirstParameter(), c.LastParameter()
        for k in range(per):
            p = c.Value(a + (b - a) * k / per)
            out.append([p.X(), p.Y()])
    return out


def _sample(edge, n=200):
    c = BRepAdaptor_Curve(edge)
    a, b = c.FirstParameter(), c.LastParameter()
    out = []
    for k in range(n):
        p = c.Value(a + (b - a) * k / n)
        out.append([p.X(), p.Y()])
    return out


def reconstruct(job, gmsh=None, load=None, step_length_unit=None):
    out_path = job["candidate"]
    if os.path.exists(out_path):
        raise ValueError("The candidate STEP already exists; candidates are never overwritten.")
    floor, cover = float(job["floorZ"]), float(job["coverZ"])
    cav = job["cavity"]
    if not cover > floor:
        raise ValueError("The cover must lie above the floor.")
    original = _read(job["file"])
    box = BRepPrimAPI_MakeBox(gp_Pnt(cav["xMin"], cav["yMin"], floor), gp_Pnt(cav["xMax"], cav["yMax"], cover + 1.0)).Shape()
    removed = BRepAlgoAPI_Common(original, box).Shape()
    base = BRepAlgoAPI_Cut(original, box).Shape()
    prisms, island_areas, sampled, fallbacks = TopTools_ListOfShape(), [], [], 0
    for loop in job["islands"]:
        if len(loop) < 4:
            raise ValueError("A stock island outline has fewer than four points.")
        target = abs(_polygon_area([tuple(p) for p in loop]))
        ok = False
        if job.get("curves") == "spline":
            try:
                face, edge = _island_face(loop, floor)
                ok = BRepCheck_Analyzer(face).IsValid() and abs(_area(face) - target) <= 0.01 * target
            except ValueError:
                ok = False
        if ok:
            sampled.append(_sample(edge))
        else:
            face = _polygon_face(loop, floor)
            fallbacks += job.get("curves") == "spline"
            sampled.append([list(p) for p in loop])
        island_areas.append(_area(face))
        prisms.Append(BRepPrimAPI_MakePrism(face, gp_Vec(0, 0, cover - floor)).Shape())
    if prisms.Size():
        args = TopTools_ListOfShape(); args.Append(base)
        fuse = BRepAlgoAPI_Fuse()
        fuse.SetArguments(args); fuse.SetTools(prisms)
        fuse.Build()
        if not fuse.IsDone():
            raise ValueError("Fusing the stock islands onto the base failed.")
        shape = fuse.Shape()
    else:
        shape = base
    unify = ShapeUpgrade_UnifySameDomain(shape, True, True, False)
    unify.Build()
    shape = unify.Shape()
    valid = BRepCheck_Analyzer(shape).IsValid()
    solids = _count(shape, TopAbs_SOLID)
    volume = _volume(shape)
    expected = _volume(original) - _volume(removed) + sum(island_areas) * (cover - floor)
    problems = []
    if not valid:
        problems.append("The candidate solid is not valid.")
    if solids != 1:
        problems.append(f"The candidate has {solids} solids; a milled plate is one.")
    if abs(volume - expected) > 1e-6 * max(abs(expected), 1.0):
        problems.append(f"The candidate volume {volume:.6g} mm³ differs from the base plus islands {expected:.6g} mm³.")
    if problems:
        return {"ok": False, "problems": problems, "volumeMm3": volume, "expectedVolumeMm3": expected,
                "valid": valid, "solids": solids, "islandAreasMm2": island_areas, "sampled": sampled}
    tmp = out_path + ".part.step"
    writer = STEPControl_Writer()
    writer.Transfer(shape, STEPControl_AsIs)
    if writer.Write(tmp) != IFSelect_RetDone:
        raise ValueError("Writing the candidate STEP failed.")
    reread = _read(tmp)
    readback_valid = BRepCheck_Analyzer(reread).IsValid()
    readback_solids = _count(reread, TopAbs_SOLID)
    readback_volume = _volume(reread)
    if (not readback_valid or readback_solids != 1 or not readback_volume > 0 or
            abs(readback_volume - expected) > 1e-6 * max(abs(expected), 1.0)):
        os.unlink(tmp)
        raise ValueError("Independent STEP readback failed solid validity, count or volume verification.")
    os.replace(tmp, out_path)
    with open(out_path, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    return {"ok": True, "problems": [], "file": out_path, "sha256": digest, "outputSha256": digest, "valid": valid, "solids": solids,
            "volumeMm3": readback_volume, "expectedVolumeMm3": expected, "removedMm3": _volume(removed),
            "islandAreasMm2": island_areas, "islands": len(island_areas), "polygonIslands": fallbacks, "sampled": sampled}
