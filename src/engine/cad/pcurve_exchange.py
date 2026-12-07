"""Strict, per-entity 3D geometry and tolerance verification across STEP exchange."""
import math

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Cylinder, GeomAbs_Line, GeomAbs_Plane
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
from OCP.TopoDS import TopoDS

from assembly_step import reconcile, subshapes

# Verification tolerances absorb floating-point reconstruction of analytic
# parameters. They are not passed to CAD operations or used to edit a tolerance.
_COORD_MM = 1e-11
_ANGLE = 1e-13
_TOL_ROUNDOFF_MM = 1e-12


def frame(position):
    return position.Location().Coord() + position.XDirection().Coord() + position.YDirection().Coord()


def face_signature(face):
    adaptor = BRepAdaptor_Surface(face, False)
    kind = adaptor.GetType()
    if kind == GeomAbs_Plane:
        return kind, frame(adaptor.Plane().Position())
    if kind == GeomAbs_Cylinder:
        cylinder = adaptor.Cylinder()
        return kind, (*frame(cylinder.Position()), cylinder.Radius())
    raise ValueError("Protected STEP exchange needs planar or cylindrical supports for per-entity verification.")


def edge_signature(edge):
    adaptor = BRepAdaptor_Curve(edge)
    kind = adaptor.GetType()
    if kind == GeomAbs_Line:
        # The line endpoints identify its entire finite 3D locus.
        return kind, adaptor.Value(adaptor.FirstParameter()).Coord() + adaptor.Value(adaptor.LastParameter()).Coord()
    if kind == GeomAbs_Circle:
        circle = adaptor.Circle()
        return kind, (*frame(circle.Position()), circle.Radius(), adaptor.FirstParameter(), adaptor.LastParameter())
    raise ValueError("Protected STEP exchange needs analytic line or circle edges for per-entity verification.")


def geometry_matches(a, b, angle_indices):
    kind, values = a
    other_kind, other_values = b
    return kind == other_kind and len(values) == len(other_values) and all(
        math.isclose(v, w, rel_tol=0., abs_tol=_ANGLE if i in angle_indices else _COORD_MM)
        for i, (v, w) in enumerate(zip(values, other_values)))


def verify_exchange(expected, actual, name):
    """Check each analytic support, 3D curve, vertex and associated native tolerance."""
    vertex = lambda v: (None, BRep_Tool.Pnt_s(v).Coord())
    for kind, cast, signature, angle_indices in (
        (TopAbs_VERTEX, TopoDS.Vertex, vertex, ()),
        (TopAbs_EDGE, TopoDS.Edge, edge_signature, range(3, 9)),
        (TopAbs_FACE, TopoDS.Face, face_signature, range(3, 9)),
    ):
        before, after = [[cast(element) for element in subshapes(solid, kind)] for solid in (expected, actual)]
        # A line has endpoint XYZ values throughout its signature.
        angles = lambda row: () if row[0] == GeomAbs_Line else angle_indices
        source = [signature(item) for item in before]
        revision = [signature(item) for item in after]
        order = reconcile(source, revision, lambda a, b: geometry_matches(a, b, angles(a)),
                          f"Protected STEP exchange of {name}")
        if any(BRep_Tool.Tolerance_s(after[k]) > BRep_Tool.Tolerance_s(before[n]) + _TOL_ROUNDOFF_MM
               for n, k in enumerate(order)):
            raise ValueError(f"STEP exchange increased an individually matched native tolerance of '{name}'.")
