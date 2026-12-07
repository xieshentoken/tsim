"""Native complete-support joining: all source spans, air separation and readback."""
import os
import sys
import tempfile
from pathlib import Path

sys.path[:0] = [os.environ["THERMAL_OCP_PYTHON_DIR"],
               str(Path(__file__).resolve().parents[1] / "src/engine/cad")]

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_Sewing
from OCP.BRepTools import BRepTools
from OCP.Geom import Geom_BSplineSurface
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
from OCP.TopoDS import TopoDS, TopoDS_Shape
from OCP.collections import Array1_double, Array1_int, Array2_double, Array2_gp_Pnt
from OCP.gp import gp_Pnt

from cad_validity import indexed
from joined_spline_support import join_complete_supports, join_first_spans
from source_spline_rail import matching_spline_rail


def array(kind, values):
    result = kind(1, len(values))
    for i, value in enumerate(values, 1):
        result.SetValue(i, value)
    return result


def wing(sign, reverse=False):
    poles, weights = Array2_gp_Pnt(1, 4, 1, 3), Array2_double(1, 4, 1, 3)
    for i, x in enumerate((0., .2, .8, 1.), 1):
        for j in range(1, 4):
            source_j = 4 - j if reverse else j
            z = (source_j - 1) / 2
            poles.SetValue(i, j, gp_Pnt(sign * x, .2 * z * (1 - z) + x * x * .03, z))
            weights.SetValue(i, j, 1. + (source_j - 1) / 8 + (i - 1) / 16)
    surface = Geom_BSplineSurface(poles, weights,
        array(Array1_double, (0., .4, 1.)), array(Array1_double, (0., 1.)),
        array(Array1_int, (3, 1, 3)), array(Array1_int, (3, 3)), 2, 2)
    return BRepBuilderAPI_MakeFace(surface, 0., 1., 0., 1., 1e-9).Face()


for reverse in (False, True):
    sew = BRepBuilderAPI_Sewing(1e-8)
    sew.Add(wing(-1, reverse))
    sew.Add(wing(1))
    sew.Perform()
    faces = indexed(sew.SewedShape(), TopAbs_FACE)
    first, second = (TopoDS.Face(faces.FindKey(i)) for i in (1, 2))
    a, b = (indexed(f, TopAbs_EDGE) for f in (first, second))
    shared, = (TopoDS.Edge(a.FindKey(i)) for i in range(1, a.Extent() + 1)
               if b.Contains(a.FindKey(i)))
    direction = "reversed" if reverse else "same"
    assert matching_spline_rail(first, second, shared) == direction
    joined, bounds = join_complete_supports(first, second, shared, direction)
    assert bounds == [0., 0.]
    assert list(joined.UKnots()) == [-1., -.4, 0., .4, 1.]
    assert list(joined.UMultiplicities()) == [3, 1, 2, 1, 3]
    assert joined.NbUPoles() == 7
    assert join_first_spans(first, second, shared, direction)[0].NbUPoles() < joined.NbUPoles()
    originals = [BRep_Tool.Surface_s(f) for f in (first, second)]
    # Independent native evaluation includes outer U spans discarded previously.
    for side, original in enumerate(originals):
        for u in (0., .17, .4, .71, 1.):
            for v in (0., .23, .67, 1.):
                mapped_u = -u if side == 0 else u
                mapped_v = 1 - v if side == 0 and reverse else v
                assert joined.Value(mapped_u, mapped_v).Distance(original.Value(u, v)) < 1e-14
    # The actual native control net is a copied permutation, including weights.
    for side, original in enumerate(originals):
        for i in range(1, 5):
            for j in range(1, 4):
                ni = 5 - i if side == 0 else 3 + i
                nj = 4 - j if side == 0 and reverse else j
                assert joined.Pole(ni, nj).Coord() == original.Pole(i, j).Coord()
                assert joined.Weight(ni, nj) == original.Weight(i, j)
    face = BRepBuilderAPI_MakeFace(joined, -1., 1., 0., 1., 1e-9).Face()
    with tempfile.TemporaryDirectory(prefix="joined-support-") as folder:
        path = str(Path(folder) / "complete.brep")
        assert BRepTools.Write_s(face, path)
        fresh = TopoDS_Shape()
        assert BRepTools.Read_s(fresh, path, BRep_Builder())
        stored = BRep_Tool.Surface_s(TopoDS.Face(fresh))
        for u in (-1., -.63, 0., .63, 1.):
            assert stored.Value(u, .37).Distance(joined.Value(u, .37)) < 1e-13
    assert join_complete_supports(first, second, shared, "invalid") is None
    if reverse:
        assert join_complete_supports(first, second, shared, "same") is None
    # A tiny positive source separation must never be joined using edge tolerance.
    # Retain the actual shared edge/pcurves while separating the second support.
    # This is below the unchanged sewing tolerance and must still be rejected.
    support = BRep_Tool.Surface_s(second)
    for j in range(1, 4):
        p = support.Pole(1, j)
        support.SetPole(1, j, gp_Pnt(p.X() + 2e-10, p.Y(), p.Z()))
    assert indexed(second, TopAbs_EDGE).Contains(shared)
    assert join_complete_supports(first, second, shared, direction) is None

print("PASS: complete rational source supports, full-span native readback and positive-gap rejection")
