"""Three solid products with a shared 3D edge that leaves both plane supports."""
import sys

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.Geom import Geom_BSplineCurve
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopoDS import TopoDS
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from OCP.collections import Array1_double, Array1_gp_Pnt, Array1_int
from OCP.gp import gp_Pnt, gp_Vec

from assembly_step import subshapes, write_step

def off_support_box(start, *, spike_center=.1411):
    body = BRepPrimAPI_MakeBox(gp_Pnt(start, 0, 0), 1., 1., 1.).Shape()
    edge = TopoDS.Edge(subshapes(body, TopAbs_EDGE)[0].Oriented(TopAbs_FORWARD))
    incident = [TopoDS.Face(face) for face in subshapes(body, TopAbs_FACE)
                if any(other.IsSame(edge) for other in subshapes(face, TopAbs_EDGE))]
    assert len(incident) == 2
    builder = BRep_Builder()
    first, last = BRep_Tool.Range_s(edge)
    for face in incident:
        trim = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
        builder.UpdateEdge(edge, trim, face, 0.)
        builder.Range(edge, face, first, last)

    # A narrow true 3D displacement survives reading the exchange file while
    # retaining endpoints, parameter range and both original incident trims.
    adaptor = BRepAdaptor_Curve(edge)
    center, half_width = spike_center, .00005
    fractions = [0., center - half_width, center, center + half_width, 1.]
    poles = Array1_gp_Pnt(1, len(fractions))
    knots = Array1_double(1, len(fractions))
    multiplicities = Array1_int(1, len(fractions))
    for i, fraction in enumerate(fractions, 1):
        parameter = first + fraction * (last - first)
        point = adaptor.Value(parameter)
        if fraction == center:
            point.Translate(gp_Vec(2e-7, 2e-7, 0.))
        poles.SetValue(i, point)
        knots.SetValue(i, parameter)
        multiplicities.SetValue(i, 2 if i in (1, len(fractions)) else 1)
    builder.UpdateEdge(edge, Geom_BSplineCurve(poles, knots, multiplicities, 1), 0.)
    return body

doc = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
XCAFDoc_DocumentTool.SetLengthUnit_s(doc, .001)
tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
middle = ((off_support_box(.9999), "Off-support trim owner") if "--ownership-window" in sys.argv[2:]
          else (BRepPrimAPI_MakeBox(gp_Pnt(5, 0, 0), 1, 1, 1).Shape(), "Protected aluminium"))
parts = [(off_support_box(0.), "Off-support edge"), middle,
         (BRepPrimAPI_MakeBox(gp_Pnt(10, 0, 0), 1, 1, 1).Shape(), "Protected polymer")]
for shape, name in parts:
    TDataStd_Name.Set_s(tool.AddShape(shape, False), TCollection_ExtendedString(name))
write_step(doc, sys.argv[1])
