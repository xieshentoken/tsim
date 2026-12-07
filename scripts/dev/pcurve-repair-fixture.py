"""Curved STEP with a finite, localized pcurve deviation and a protected second solid."""
import sys

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCone, BRepPrimAPI_MakeCylinder
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.GeomAbs import GeomAbs_Cone, GeomAbs_Cylinder
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopoDS import TopoDS
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from OCP.collections import Array1_double, Array1_gp_Pnt2d, Array1_int
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Pnt2d, gp_Vec

from assembly_step import inventory, read_step, subshapes, write_step


def paired_trim_body():
    cylinder = BRepPrimAPI_MakeCylinder(3., 4.).Shape()
    cone = BRepPrimAPI_MakeCone(gp_Ax2(gp_Pnt(0., 0., 4.), gp_Dir(0., 0., 1.)), 3., 2., 3.).Shape()
    shape = BRepAlgoAPI_Fuse(cylinder, cone).Shape()
    faces = [TopoDS.Face(face) for face in subshapes(shape, TopAbs_FACE)
             if BRepAdaptor_Surface(TopoDS.Face(face)).GetType() in (GeomAbs_Cylinder, GeomAbs_Cone)]
    assert len(faces) == 2
    first, second = [subshapes(face, TopAbs_EDGE) for face in faces]
    shared = [item for item in first if any(item.IsSame(other) for other in second)]
    assert len(shared) == 1
    edge = TopoDS.Edge(shared[0].Oriented(TopAbs_FORWARD))
    for i, face in enumerate(faces):
        assert not BRep_Tool.IsClosed_s(edge, face)
        if i == 0 or "--fit-target-single" not in sys.argv:
            perturb_trim(edge, face, (1e-6, 0.))
    if "--fit-target" in sys.argv:
        first, last = BRep_Tool.Range_s(edge)
        # The frozen guide offset is above the default search target but within the existing native budgets.
        guide = BRep_Tool.Curve_s(edge, first, last).Translated(gp_Vec(2e-8, 0., 0.))
        BRep_Builder().UpdateEdge(edge, guide, 0.)
    if "--paired-partial" in sys.argv:
        wall = next(face for face in faces if BRepAdaptor_Surface(face).GetType() == GeomAbs_Cylinder)
        extra, = [TopoDS.Edge(item.Oriented(TopAbs_FORWARD)) for item in subshapes(wall, TopAbs_EDGE)
                  if not edge.IsSame(item) and not BRep_Tool.IsClosed_s(TopoDS.Edge(item), wall)]
        perturb_trim(extra, wall, (1e-6, 0.))
    return shape


def perturb_trim(edge, face, xy_offset):
    original = BRepAdaptor_Curve2d(edge, face)
    first, last = original.FirstParameter(), original.LastParameter()
    fractions = [0, .141, .1411, .1412, 1]
    poles = Array1_gp_Pnt2d(1, len(fractions))
    knots = Array1_double(1, len(fractions))
    multiplicities = Array1_int(1, len(fractions))
    for i, fraction in enumerate(fractions, 1):
        parameter = first + (last - first) * fraction
        uv = original.Value(parameter)
        dx, dy = xy_offset if i == 3 else (0., 0.)
        poles.SetValue(i, gp_Pnt2d(uv.X() + dx, uv.Y() + dy))
        knots.SetValue(i, parameter)
        multiplicities.SetValue(i, 2 if i in (1, len(fractions)) else 1)
    BRep_Builder().UpdateEdge(edge, Geom2d_BSplineCurve(poles, knots, multiplicities, 1), face, 0.)


def inject_pcurve_deviation(cylinder):
    for item in subshapes(cylinder, TopAbs_FACE):
        face = TopoDS.Face(item)
        if BRepAdaptor_Surface(face).GetType() != GeomAbs_Cylinder:
            continue
        for item in subshapes(face, TopAbs_EDGE):
            edge = TopoDS.Edge(item.Oriented(TopAbs_FORWARD))
            if BRep_Tool.IsClosed_s(edge, face):
                continue
            perturb_trim(edge, face, (0., 1e-6))
            return
    raise RuntimeError("Cylinder edge was not found.")


path = sys.argv[1]
document = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
XCAFDoc_DocumentTool.SetLengthUnit_s(document, .001)
tool = XCAFDoc_DocumentTool.ShapeTool_s(document.Main())
paired = any(flag in sys.argv for flag in ("--paired", "--paired-partial", "--fit-target"))
cylinder = paired_trim_body() if paired else BRepPrimAPI_MakeCylinder(3., 4.).Shape()
if not paired:
    inject_pcurve_deviation(cylinder)
corner = gp_Pnt(7., 1., 1.) if paired else (gp_Pnt(3.000001, -1., 1.) if "--protected-near" in sys.argv else gp_Pnt(3.0001, -1., 1.))
protected = BRepPrimAPI_MakeBox(corner, 2., 2., 2.).Shape()
for shape, name in ((cylinder, "Paired Trim Control" if paired else "Curved Control"), (protected, "Protected Solid")):
    label = tool.AddShape(shape, False)
    TDataStd_Name.Set_s(label, TCollection_ExtendedString(name))
write_step(document, path)
_, objects, _ = inventory(read_step(path))
assert len(objects) == 2
assert (BRepCheck_Analyzer(objects[0].shape, True, False, False).IsValid()
        and not BRepCheck_Analyzer(objects[0].shape, True, False, True).IsValid())
assert BRepCheck_Analyzer(objects[1].shape, True, False, True).IsValid()
