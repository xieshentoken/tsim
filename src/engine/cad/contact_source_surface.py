"""Exact persisted affine planes and nonperiodic rational B-spline supports."""
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAbs import GeomAbs_Plane,GeomAbs_BSplineSurface
from OCP.BRep import BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
from OCP.BRepCheck import BRepCheck_Analyzer
from contact_bernstein import RationalSurface,rational,Q


def source_native_exact(face):
    # Exact must be selected at construction; changing a populated analyzer's
    # flag does not recompute its cached subshape results.
    return BRepCheck_Analyzer(face,True,False,True).IsValid()


def finite_native_exact(face,rectangle):
    patch=BRepBuilderAPI_MakeFace(BRep_Tool.Surface_s(face),*map(float,rectangle),1e-10)
    return patch.IsDone() and source_native_exact(patch.Face())


def source_surface(face):
    adaptor=BRepAdaptor_Surface(face)
    if adaptor.GetType()==GeomAbs_BSplineSurface:return RationalSurface(adaptor.BSpline())
    if adaptor.GetType()!=GeomAbs_Plane:raise ValueError('Unsupported source surface type: '+str(adaptor.GetType()))
    plane=adaptor.Plane();origin=tuple(map(rational,plane.Location().Coord()));axes=[tuple(map(rational,d.Coord())) for d in (plane.XAxis().Direction(),plane.YAxis().Direction())]
    u0,u1,v0,v1=map(rational,(adaptor.FirstUParameter(),adaptor.LastUParameter(),adaptor.FirstVParameter(),adaptor.LastVParameter()))
    u0,u1,v0,v1=u0-1,u1+1,v0-1,v1+1
    surface=RationalSurface.__new__(RationalSurface);surface.degree=(1,1);surface.count=(2,2);surface.knots=((u0,u0,u1,u1),(v0,v0,v1,v1))
    surface.poles=[[tuple(origin[d]+u*axes[0][d]+v*axes[1][d] for d in range(3))+(Q(1),) for v in (v0,v1)] for u in (u0,u1)]
    return surface
