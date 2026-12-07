"""Real OCCT fixed-endpoint sections, including a rotated cylinder and C0 knot."""
from dataclasses import replace
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace
from OCP.ElSLib import ElSLib
from OCP.Geom import Geom_BSplineSurface, Geom_CylindricalSurface
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAdaptor import GeomAdaptor_Curve, GeomAdaptor_Surface
from OCP.collections import (
    Array1_double, Array1_int, Array1_gp_Pnt2d, Array2_gp_Pnt, HArray1_gp_Pnt2d,
)
from OCP.gp import gp_Ax3, gp_Dir, gp_Pnt, gp_Pnt2d, gp_Vec

from reconstruction_curves import BoundaryError, Trim, deviation, interpolate
from reconstruction_ruled_cylinder import fit_ruled_cylinder_boundary
from reconstruction_support_domain import continue_finite_support


def array(values, kind):
    result = kind(1, len(values))
    for i, value in enumerate(values, 1):
        result.SetValue(i, value)
    return result


def fixture(frame):
    poles = []
    spans = [0., .37, 1.]
    for n in range(2):
        low, high = n * math.pi / 8, (n + 1) * math.pi / 8
        k = 4 / 3 * math.tan((high - low) / 4)
        yz = [(math.cos(low), math.sin(low)),
              (math.cos(low) - k * math.sin(low), math.sin(low) + k * math.cos(low)),
              (math.cos(high) + k * math.sin(high), math.sin(high) - k * math.cos(high)),
              (math.cos(high), math.sin(high))]
        for j, (y, z) in enumerate(yz):
            if n and j == 0:
                continue
            x = spans[n] + (spans[n + 1] - spans[n]) * j / 3
            poles.append((x, y, z))
    native = Array2_gp_Pnt(1, 2, 1, len(poles))
    for i in (1, 2):
        for j, (x, y, z) in enumerate(poles, 1):
            p = frame.Location().Translated(gp_Vec(frame.Direction()).Multiplied(x))
            p.Translate(gp_Vec(frame.XDirection()).Multiplied(y + (i - 1) * .1))
            p.Translate(gp_Vec(frame.YDirection()).Multiplied(z))
            native.SetValue(i, j, p)
    surface = Geom_BSplineSurface(native, array([0., 1.], Array1_double),
        array(spans, Array1_double), array([2, 2], Array1_int), array([4, 3, 4], Array1_int), 1, 3)
    freeform = BRepBuilderAPI_MakeFace(surface, 1e-7).Face()
    cylinder = Geom_CylindricalSurface(frame, 1.)
    machined = BRepBuilderAPI_MakeFace(cylinder, -.1, 1., -.1, 1.1, 1e-7).Face()
    guide = surface.UIso(0.)
    edge = BRepBuilderAPI_MakeEdge(guide).Edge()
    builder = BRep_Builder()
    builder.UpdateEdge(edge, 1e-6)
    source_pc = Geom2d_BSplineCurve(array([gp_Pnt2d(0., 0.), gp_Pnt2d(0., 1.)], Array1_gp_Pnt2d),
                                   array([0., 1.], Array1_double), array([2, 2], Array1_int), 1)
    parameters = [i / 16 for i in range(17)]
    cylinder_pc = interpolate(parameters, [gp_Pnt2d(*ElSLib.Parameters_s(cylinder.Cylinder(), guide.Value(t)))
                                         for t in parameters], HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
    for face, pc in ((freeform, source_pc), (machined, cylinder_pc)):
        builder.UpdateEdge(edge, pc, face, 0.)
        builder.Range(edge, face, 0., 1.)
    builder.SameRange(edge, True)
    builder.SameParameter(edge, True)
    return edge, [Trim.from_face(1, edge, freeform), Trim.from_face(2, edge, machined)]


for frame in [gp_Ax3(gp_Pnt(), gp_Dir(1., 0., 0.)),
              gp_Ax3(gp_Pnt(3., -2., 5.), gp_Dir(1., 2., 3.))]:
    edge, trims = fixture(frame)
    old = BRepAdaptor_Curve(edge)
    anchors = [old.Value(t).Coord() for t in (0., 1.)]
    result = fit_ruled_cylinder_boundary(edge, trims, 5e-8)
    assert result and result.evidence["sourceSpanCount"] == 2, repr([(type(t.surface).__name__, str(t.adaptor.GetType()), t.surface.Bounds(), t.pcurve.Value(0.).Coord(),t.pcurve.Value(1.).Coord()) for t in trims])
    assert result.evidence["retainedControlNetExactlyPreserved"]
    assert [result.boundary.curve.Value(t).Coord() for t in (0., 1.)] == anchors
    assert [old.Value(t).Coord() for t in (0., 1.)] == anchors
    updated, _ = continue_finite_support(trims[0].surface, result.continued_domain)
    supports = [GeomAdaptor_Surface(updated), trims[1].adaptor]
    for matched, support in zip(result.boundary.trims, supports):
        assert deviation(GeomAdaptor_Curve(result.boundary.curve, 0., 1.),
                         Geom2dAdaptor_Curve(matched.curve, 0., 1.), support) < 5e-8
    assert fit_ruled_cylinder_boundary(edge, [replace(trims[0], protected=True), trims[1]], 5e-8) is None
    # A damaged original pcurve can bow near the intended terminal side. Its
    # positive control hull identifies that side without requiring an already
    # repaired constant parameter, and without using station sampling as proof.
    for bow, expected in ((.001, True), (.6, False)):
        rail = Geom2d_BSplineCurve(array([gp_Pnt2d(0., 0.), gp_Pnt2d(bow, 1 / 3),
            gp_Pnt2d(bow, 2 / 3), gp_Pnt2d(0., 1.)], Array1_gp_Pnt2d),
            array([0., 1.], Array1_double), array([4, 4], Array1_int), 3)
        BRep_Builder().UpdateEdge(edge, rail, trims[0].face, 0.)
        refreshed = [Trim.from_face(1, edge, trims[0].face), trims[1]]
        assert (fit_ruled_cylinder_boundary(edge, refreshed, 5e-8) is not None) == expected
    edge, trims = fixture(frame)
    incompatible = BRep_Tool.Curve_s(edge, 0., 1.).Copy()
    incompatible.SetPole(1, incompatible.Pole(1).Translated(gp_Vec(.01, .02, .03)))
    BRep_Builder().UpdateEdge(edge, incompatible, 0.)
    try:
        fit_ruled_cylinder_boundary(edge, trims, 5e-8)
    except BoundaryError:
        pass
    else:
        raise AssertionError("An incompatible fixed endpoint must remain unresolved")
print("PASS source-knot sections, rotated cylinder, exact fixed endpoints/control net, protection, incompatible endpoint rejection")
