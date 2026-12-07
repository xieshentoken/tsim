"""Native rational boundary fitting and immutable original endpoints/supports."""
from dataclasses import replace
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace
from OCP.Geom import Geom_BSplineSurface, Geom_Plane
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.GeomProjLib import GeomProjLib
from OCP.collections import Array1_double, Array1_int, Array1_gp_Pnt2d, Array2_double, Array2_gp_Pnt
from OCP.gp import gp_Ax3, gp_Dir, gp_Pnt, gp_Pnt2d, gp_Vec

from reconstruction_curves import Trim
from reconstruction_plane_boundary import fit_plane_terminal_boundary
from reconstruction_terminal_isocurve import terminal_isocurve_guide


def array(values, kind):
    result = kind(1, len(values))
    for i, value in enumerate(values, 1):
        result.SetValue(i, value)
    return result


for frame in [gp_Ax3(gp_Pnt(), gp_Dir(1., 0., 0.)),
              gp_Ax3(gp_Pnt(3., 4., 5.), gp_Dir(1., 2., 3.))]:
    points, weights = Array2_gp_Pnt(1, 4, 1, 3), Array2_double(1, 4, 1, 3)
    u_weights, v_weights = [1., .8, .9, 1.], [1., math.sqrt(.5), 1.]
    for i in range(1, 5):
        for j in range(1, 4):
            p = frame.Location().Translated(gp_Vec(frame.XDirection()).Multiplied((i - 1) / 3))
            p.Translate(gp_Vec(frame.YDirection()).Multiplied((.2 if i in (2, 3) else 0.) - (3 - j) * .05))
            p.Translate(gp_Vec(frame.Direction()).Multiplied((3 - j) * .1))
            points.SetValue(i, j, p)
            weights.SetValue(i, j, u_weights[i - 1] * v_weights[j - 1])
    surface = Geom_BSplineSurface(points, weights,
        array([0., 1.], Array1_double), array([0., 1.], Array1_double),
        array([4, 4], Array1_int), array([3, 3], Array1_int), 3, 2)
    freeform = BRepBuilderAPI_MakeFace(surface, 1e-7).Face()
    plane_surface = Geom_Plane(frame)
    plane = BRepBuilderAPI_MakeFace(plane_surface, -2., 2., -2., 2., 1e-7).Face()
    guide = surface.VIso(1.)
    edge = BRepBuilderAPI_MakeEdge(guide).Edge()
    builder = BRep_Builder()
    builder.UpdateEdge(edge, 1e-5)
    bad = Geom2d_BSplineCurve(array([gp_Pnt2d(0., 1.), gp_Pnt2d(1 / 3, .99),
        gp_Pnt2d(2 / 3, .99), gp_Pnt2d(1., 1.)], Array1_gp_Pnt2d),
        array([0., 1.], Array1_double), array([4, 4], Array1_int), 3)
    plane_pc = GeomProjLib.Curve2d_s(guide, 0., 1., plane_surface, 1e-10)
    for face, pc in ((freeform, bad), (plane, plane_pc)):
        builder.UpdateEdge(edge, pc, face, 0.)
        builder.Range(edge, face, 0., 1.)
    builder.SameRange(edge, True)
    builder.SameParameter(edge, True)
    trims = [Trim.from_face(1, edge, freeform), Trim.from_face(2, edge, plane)]
    original_endpoints = [guide.Value(t).Coord() for t in (0., 1.)]
    prepared = terminal_isocurve_guide(edge, trims[0], 1, 1)
    assert prepared.source_interval == (0., 1.) and prepared.fixed_parameter == 1.
    assert [prepared.curve.Value(t).Coord() for t in (0., 1.)] == original_endpoints
    boundary, proof = fit_plane_terminal_boundary(edge, trims, BRep_Tool.Tolerance_s(edge))
    assert proof["sourceWholeIsocurvePlaneBoundMm"] < 1e-12
    assert all(result.distance < 1e-7 for result in boundary.trims)
    assert all(boundary.curve.Weight(i) > 0 for i in range(1, boundary.curve.NbPoles() + 1))
    assert [boundary.curve.Value(t).Coord() for t in (0., 1.)] == original_endpoints
    assert [BRep_Tool.Curve_s(edge, 0., 1.).Value(t).Coord() for t in (0., 1.)] == original_endpoints
    assert BRep_Tool.Tolerance_s(edge) == 1e-5
    assert fit_plane_terminal_boundary(edge, [replace(trims[0], protected=True), trims[1]], 1e-5) is None
print("PASS rational source isocurve, oblique plane, positive control hull, exact endpoints, native dual fit and protection")
