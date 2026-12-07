"""Exercise a shared conic cut on two finite original supports with OCP."""

import math

from OCP.BRep import BRep_Builder
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace
from OCP.Geom import Geom_Circle, Geom_ConicalSurface, Geom_Plane, Geom_RectangularTrimmedSurface
from OCP.Geom2d import Geom2d_Line
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.GeomConvert import GeomConvert
from OCP.ShapeAnalysis import ShapeAnalysis_Surface
from OCP.collections import HArray1_gp_Pnt2d
from OCP.gp import gp_Ax2, gp_Ax2d, gp_Ax3, gp_Dir, gp_Dir2d, gp_Pnt, gp_Pnt2d

from reconstruction_conic_shared_edge import trace_shared_conic_guide
from reconstruction_curves import interval_samples, interpolate


frame = gp_Ax3(gp_Pnt(), gp_Dir(0., 0., 1.))
angle, radius, height = .24, 2., .3
cone = Geom_ConicalSurface(frame, angle, radius)
base = Geom_Plane(gp_Pnt(0., 0., height), gp_Dir(0., 0., 1.))
plane = GeomConvert.SurfaceToBSplineSurface_s(Geom_RectangularTrimmedSurface(base, -3., 3., -3., 3.))
v = height / math.cos(angle)
u0, u1 = .27, .63
circle = Geom_Circle(gp_Ax2(gp_Pnt(0., 0., height), frame.Direction(), frame.XDirection()),
                     radius + v * math.sin(angle))
edge = BRepBuilderAPI_MakeEdge(circle, u0, u1).Edge()
cone_face = BRepBuilderAPI_MakeFace(cone, .2, .7, .1, .6, 1e-7).Face()
spline_face = BRepBuilderAPI_MakeFace(plane, 1e-7).Face()
cone_trim = Geom2d_Line(gp_Ax2d(gp_Pnt2d(0., v), gp_Dir2d(1., 0.)))
project = ShapeAnalysis_Surface(plane)
parameters = interval_samples(u0, u1, 129)
spline_trim = interpolate(parameters, [project.ValueOfUV(circle.Value(t), 1e-12) for t in parameters],
                          HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
builder = BRep_Builder()
for face, trim in ((cone_face, cone_trim), (spline_face, spline_trim)):
    builder.UpdateEdge(edge, trim, face, 0.)
    builder.Range(edge, face, u0, u1)
builder.SameRange(edge, True)
builder.SameParameter(edge, True)

result = trace_shared_conic_guide(edge, cone_face, spline_face)
assert max(result.residuals_mm) < 4e-8
assert result.curve.Value(u0).Distance(circle.Value(u0)) < 1e-9
assert result.curve.Value(u1).Distance(circle.Value(u1)) < 1e-9
try:
    trace_shared_conic_guide(edge, spline_face, cone_face)
except ValueError:
    pass
else:
    raise AssertionError("The conic solver accepted reversed source support roles.")

print("PASS finite shared cone/spline root and native trim residuals")
