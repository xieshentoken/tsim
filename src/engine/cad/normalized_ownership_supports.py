"""Condition two certified source B-spline graphs for a finite native Boolean."""
import math


def _normalized_knots(values):
    knots = type(values)(1, values.Length())
    lo, hi = values.Value(1), values.Value(values.Length())
    for i in range(1, values.Length()+1):
        knots.SetValue(i, (values.Value(i)-lo)/(hi-lo))
    return knots


def _tool_face(face, rect, origin, scale):
    from OCP.BRep import BRep_Tool
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
    from OCP.Geom import Geom_BSplineSurface
    from OCP.gp import gp_Pnt
    source = BRep_Tool.Surface_s(face).Copy()
    if not isinstance(source, Geom_BSplineSurface):
        raise ValueError("The normalized source splitter requires certified B-spline support on both faces.")
    source.Segment(*rect, 1e-14, 1e-14)
    net = source.Poles()
    for i in range(1, source.NbUPoles()+1):
        for j in range(1, source.NbVPoles()+1):
            net.SetValue(i, j, gp_Pnt(*[(v-o)*scale for v, o in zip(source.Pole(i,j).Coord(), origin)]))
    weights = [source.Weights()] if source.Weights() is not None else []
    normalized = Geom_BSplineSurface(net, *weights, _normalized_knots(source.UKnots()), _normalized_knots(source.VKnots()),
                                     source.UMultiplicities(), source.VMultiplicities(), source.UDegree(), source.VDegree())
    face_tool = BRepBuilderAPI_MakeFace(normalized, 0., 1., 0., 1., 1e-9)
    if not face_tool.IsDone():
        raise ValueError("The native normalized source face could not be built.")
    return face_tool.Face()


def split_verified_supports(shapes, bounds, owner_index, proof, interval):
    from OCP.BOPAlgo import BOPAlgo_Splitter
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.TopAbs import TopAbs_IN, TopAbs_OUT
    from OCP.gp import gp_Pnt
    from cad_validity import analyzer
    from contact_curved_patch import face_at
    from owned_box_volume import mass_with_error, removal_matches
    from owned_patch_native import solids
    patch, = proof["patches"]
    origin = patch["centreMm"]
    widths = [bounds[k+3]-bounds[k] for k in range(3)]
    scale = 10.0**math.ceil(-math.log10(min(widths)))
    lo, hi = [[(v-o)*scale for v,o in zip(cap, origin)] for cap in (bounds[:3], bounds[3:])]
    box = BRepPrimAPI_MakeBox(gp_Pnt(*lo), gp_Pnt(*hi)).Shape()
    lower_support = (patch["requestedYzSquare"]["xSupportBoundsMm"][0]-origin[0])*scale
    seed = gp_Pnt((lo[0]+lower_support)/2, 0., 0.)
    by_side = []
    expected_volume = math.prod(widths)
    for body, number, uv in zip(shapes, patch["faceIndices"], patch["chartUvRectangles"], strict=True):
        splitter = BOPAlgo_Splitter()
        splitter.SetNonDestructive(True)
        splitter.AddArgument(box)
        splitter.AddTool(_tool_face(face_at(body, number), uv, origin, scale))
        splitter.Perform()
        if splitter.HasErrors():
            raise ValueError("The conditioned native patch split failed.")
        chunks = solids(splitter.Shape())
        if len(chunks) != 2 or not all(analyzer(s, True).IsValid() for s in chunks):
            raise ValueError("The certified graph must split the box into two exact native solids.")
        states = [BRepClass3d_SolidClassifier(s, seed, 1e-8).State() for s in chunks]
        if set(states) != {TopAbs_IN, TopAbs_OUT}:
            raise ValueError("The native graph split does not uniquely locate the lower X material.")
        parts = [chunks[states.index(state)] for state in (TopAbs_IN, TopAbs_OUT)]
        measured = [mass_with_error(s) for s in parts]
        residual = abs(math.fsum(m for m,e in measured)/scale**3 - expected_volume)
        if residual + math.fsum(e for m,e in measured)/scale**3 > expected_volume*1e-6:
            raise ValueError("The conditioned source halves do not independently fill the physical box.")
        by_side.append(parts)
    # The first certified source bounds material below its X graph, the second above.
    trimmed = 1-owner_index
    before, before_error = mass_with_error(by_side[trimmed][trimmed])
    after, after_error = mass_with_error(by_side[owner_index][trimmed])
    removed = (before-after)/scale**3
    error = (before_error+after_error)/scale**3
    if not removal_matches(removed, interval, 0, error) or error >= interval[0]:
        raise ValueError("The conditioned removal is unresolved or falls outside the independent source integral.")
    return by_side[owner_index], scale, removed, {
        "construction":"normalized-certified-source-graphs","boundMm3":interval,
        "sourceNonOwnerMm3":before/scale**3,"complementRemovedMm3":removed,
        "integrationResolutionMm3":error,"kernelUnitsPerMm":scale,
    }
