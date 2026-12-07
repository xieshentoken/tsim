"""Check that one native 3D section lives on both unmodified source supports."""
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace
from OCP.ElSLib import ElSLib
from OCP.GCPnts import GCPnts_AbscissaPoint
from OCP.Geom import Geom_CylindricalSurface, Geom_Plane, Geom_RectangularTrimmedSurface
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAPI import GeomAPI_Interpolate
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.GeomConvert import GeomConvert
from OCP.Precision import Precision
from OCP.TopExp import TopExp
from OCP.collections import HArray1_gp_Pnt, HArray1_gp_Pnt2d
from OCP.gp import gp_Ax3, gp_Dir, gp_Pnt, gp_Pnt2d, gp_Pln

from reconstruction_curves import BoundaryError, Trim, deviation, edge_range, interpolate, interval_samples
from reconstruction_cylinder_sections import (
    fit_cylinder_sections, fit_existing_cylinder_boundary, fit_seeded_cylinder_continuation,
)
from reconstruction_support_domain import continue_finite_support


def check_existing_boundary():
    radius_small, radius_large = 2., 4.
    surfaces = [Geom_CylindricalSurface(gp_Ax3(gp_Pnt(), gp_Dir(*axis)), r)
                for axis, r in (((1., 0., 0.), radius_small), ((0., 0., 1.), radius_large))]
    faces = [BRepBuilderAPI_MakeFace(s, 0., math.tau, -5., 5., 1e-7).Face() for s in surfaces]
    first, last = .30, 1.1
    params = interval_samples(first, last, 257)
    desired = [gp_Pnt(math.sqrt(radius_large ** 2 - y ** 2), y, radius_small * math.sin(t))
               for t, y in ((t, radius_small * math.cos(t)) for t in params)]
    damaged = [gp_Pnt(p.X() + 3e-4 * math.sin(math.pi * (t - first) / (last - first)), p.Y(), p.Z())
               for t, p in zip(params, desired)]
    guide = interpolate(params, damaged, HArray1_gp_Pnt, GeomAPI_Interpolate)
    source = BRepBuilderAPI_MakeEdge(guide, first, last).Edge()
    builder = BRep_Builder()
    for face, surface in zip(faces, surfaces):
        pc = interpolate(params, [gp_Pnt2d(*ElSLib.Parameters_s(surface.Cylinder(), p)) for p in desired],
                         HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
        builder.UpdateEdge(source, pc, face, 0.)
        builder.Range(source, face, first, last)
    trims = [Trim.from_face(i, source, face) for i, face in enumerate(faces, 1)]
    tolerance = BRep_Tool.Tolerance_s(source)
    result = fit_existing_cylinder_boundary(source, guide, trims, first, last, 8e-8, 1e-3)
    assert result.method == "analytical-cylinder-intersection"
    assert 2e-4 < result.sampled_displacement < 4e-4
    boundaries = (TopExp.FirstVertex_s(source), TopExp.LastVertex_s(source))
    assert all(result.curve.Value(t).Distance(BRep_Tool.Pnt_s(v)) < 1e-12
               for t, v in zip((first, last), boundaries))
    for fit, trim, face, surface in zip(result.trims, trims, faces, surfaces):
        assert BRep_Tool.Surface_s(face) is surface
        assert deviation(GeomAdaptor_Curve(result.curve, first, last),
                         Geom2dAdaptor_Curve(fit.curve, first, last), trim.adaptor) < 8e-8
    assert BRep_Tool.Tolerance_s(source) == tolerance
    try:
        fit_existing_cylinder_boundary(source, guide, trims, first, last, 8e-8, 1e-5)
    except BoundaryError:
        pass
    else:
        raise AssertionError("The fitted cylinder intersection exceeded its local physical search radius.")


def check_seeded_radial_continuation():
    start, finish = -.25, .25
    offset = 1e-4
    side = Geom_Plane(gp_Pln(gp_Ax3(gp_Pnt(1. + offset, 0., 0.),
                                     gp_Dir(0., -1., 0.), gp_Dir(1., 0., 0.))))
    spline = GeomConvert.SurfaceToBSplineSurface_s(Geom_RectangularTrimmedSurface(side, 0., 1., start, finish))
    cylinder = Geom_CylindricalSurface(gp_Ax3(gp_Pnt(), gp_Dir(0., 0., 1.)), 1.)
    faces = (BRepBuilderAPI_MakeFace(spline, 1e-7).Face(),
             BRepBuilderAPI_MakeFace(cylinder, 0., math.tau, start, finish, 1e-7).Face())
    parameters = interval_samples(start, finish, 65)
    perturbed = [8e-5 * math.sin(math.pi * (t - start) / (finish - start)) for t in parameters]
    old = interpolate(parameters, [gp_Pnt(1. + dx, 0., t) for dx, t in zip(perturbed, parameters)],
                      HArray1_gp_Pnt, GeomAPI_Interpolate)
    edge = BRepBuilderAPI_MakeEdge(old, start, finish).Edge()
    builder = BRep_Builder()
    builder.UpdateEdge(edge, 1e-4)
    for face, uv in zip(faces, ([gp_Pnt2d(dx - offset, t) for dx, t in zip(perturbed, parameters)],
                               [gp_Pnt2d(0., t) for t in parameters])):
        pc = interpolate(parameters, uv, HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
        builder.UpdateEdge(edge, pc, face, 0.)
        builder.Range(edge, face, start, finish)
    trims = [Trim.from_face(i, edge, f) for i, f in enumerate(faces, 1)]
    joint, (_, domain), evidence = fit_seeded_cylinder_continuation(
        edge, trims, 5e-8, {1: (-.001, 1., start, finish)}, continue_finite_support, 4e-4)
    assert domain[0] < -offset and domain[1:] == [1., start, finish]
    assert evidence["retainedParameter"] == "v" and evidence["maxCurveOnSurfaceMm"] < 5e-8
    assert evidence["maxVertexDeviationMm"] < 1e-10
    assert all(abs(joint.curve.Value(t).X() - 1.) < 1e-10 for t in parameters)
    assert spline.Bounds() == (0., 1., start, finish) and BRep_Tool.Tolerance_s(edge) == 1e-4


def main():
    precision = Precision.Confusion_s()
    axis = gp_Ax3(gp_Pnt(), gp_Dir(0., 0., 1.))
    plane = Geom_Plane(gp_Pln(axis))
    converted = GeomConvert.SurfaceToBSplineSurface_s(Geom_RectangularTrimmedSurface(plane, -2., 2., -2., 2.))
    curvature = Geom_CylindricalSurface(axis, 1.)
    sources = (BRepBuilderAPI_MakeFace(converted, precision).Face(),
               BRepBuilderAPI_MakeFace(curvature, 0., math.tau, -1., 1., precision).Face())
    supports = tuple(BRep_Tool.Surface_s(face) for face in sources)
    sections = fit_cylinder_sections(*sources, limit_mm=8e-8, max_seed_correction_mm=1e-4)
    circumference = 0.
    for section in sections:
        edge = section.edge
        curve, start, finish = edge_range(edge)
        circumference += GCPnts_AbscissaPoint.Length_s(curve, start, finish)
        assert BRep_Tool.SameParameter_s(edge) and BRep_Tool.SameRange_s(edge)
        assert BRep_Tool.Tolerance_s(edge) <= precision
        assert all(abs(math.hypot(p.X(), p.Y()) - 1.) < 8e-8 and abs(p.Z()) < 8e-8
                   for p in (curve.Value(t) for t in interval_samples(start, finish, 17)))
        for i, (face, original) in enumerate(zip(sources, supports), 1):
            assert BRep_Tool.Surface_s(face) is original
            trim = Trim.from_face(i, edge, face)
            assert deviation(curve, trim.pcurve, trim.adaptor) < 8e-8
    assert abs(circumference - math.tau) < 1e-6
    check_existing_boundary()
    check_seeded_radial_continuation()
    print("Native dual-support cylinder section check passed.")


if __name__ == "__main__":
    main()
