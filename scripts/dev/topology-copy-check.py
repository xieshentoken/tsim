"""Native copy accepts equivalent location encoding and rejects actual drift."""
from unittest.mock import patch

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.TopAbs import TopAbs_VERTEX
from OCP.TopLoc import TopLoc_Datum3D, TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt, gp_Trsf, gp_Vec

from assembly_step import bounds, mass_properties, subshapes
from cad_reconstruction import topology_copy
from cad_validity import analyzer
from reconstruction_curves import BoundaryError


def check_copy(source, expect_normalized=False):
    original_points = [BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord()
                       for v in subshapes(source, TopAbs_VERTEX)]
    copied, pairs = topology_copy(source)
    assert analyzer(source, True).IsValid() and analyzer(copied, True).IsValid()
    assert mass_properties(copied) == mass_properties(source)
    assert bounds(copied) == bounds(source)
    assert all(len(old) == len(new) for old, new in pairs)
    old, new = pairs[2]
    assert [BRep_Tool.Pnt_s(v).Coord() for v in new] == original_points
    assert [BRep_Tool.Pnt_s(v).Coord() for v in old] == original_points
    if expect_normalized:
        assert any(not a.Location().IsEqual(b.Location()) for a, b in zip(old, new))
    return source


check_copy(BRepPrimAPI_MakeBox(gp_Pnt(3., -2., 7.), 1., 2., 3.).Shape())
identity_datum = TopLoc_Location(TopLoc_Datum3D(gp_Trsf()))
assert not identity_datum.IsIdentity()
source = check_copy(BRepPrimAPI_MakeBox(1., 2., 3.).Shape().Located(identity_datum), True)
original_points = [BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord()
                   for v in subshapes(source, TopAbs_VERTEX)]


def rejects_native_copy_mutation(mutate):
    def altered_copy(*args):
        copied = BRepBuilderAPI_Copy(*args)
        mutate(copied)
        return copied

    with patch("cad_reconstruction.BRepBuilderAPI_Copy", altered_copy):
        try:
            topology_copy(source)
        except BoundaryError:
            pass
        else:
            raise AssertionError("A changed native copy must fail before reconstruction")
    assert [BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord()
            for v in subshapes(source, TopAbs_VERTEX)] == original_points


def moved_point(copied):
    vertex = TopoDS.Vertex(subshapes(copied.Shape(), TopAbs_VERTEX)[0])
    point = BRep_Tool.Pnt_s(vertex)
    BRep_Builder().UpdateVertex(vertex, point.Translated(gp_Vec(1e-12, 0., 0.)), 0.)


def increased_tolerance(copied):
    vertex = TopoDS.Vertex(subshapes(copied.Shape(), TopAbs_VERTEX)[0])
    BRep_Builder().UpdateVertex(vertex, BRep_Tool.Tolerance_s(vertex) * 2.)


rejects_native_copy_mutation(moved_point)
rejects_native_copy_mutation(increased_tolerance)


def misplaced_copy(*args):
    native = BRepBuilderAPI_Copy(*args)
    displacement = gp_Trsf()
    displacement.SetTranslation(gp_Vec(1e-12, 0., 0.))

    class Misplaced:
        def Shape(self):
            return native.Shape().Moved(TopLoc_Location(displacement))

        def ModifiedShape(self, old):
            return native.ModifiedShape(old)

    return Misplaced()


with patch("cad_reconstruction.BRepBuilderAPI_Copy", misplaced_copy):
    try:
        topology_copy(source)
    except BoundaryError:
        pass
    else:
        raise AssertionError("An actual placement change must fail even below native tolerance")
print("PASS canonical and explicit identity-datum native copy; exact points, incidence, tolerances; real drift rejected")
