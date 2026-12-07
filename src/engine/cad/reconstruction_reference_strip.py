"""Rebuild a bounded reference-gap strip on an explicitly approved solid face."""

from dataclasses import dataclass
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.BRepTools import BRepTools_WireExplorer
from OCP.Geom import Geom_BSplineSurface
from OCP.GeomAPI import GeomAPI_Interpolate, GeomAPI_ProjectPointOnCurve
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.IntCurveSurface import IntCurveSurface_In, IntCurveSurface_Out
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.Precision import Precision
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_IN, TopAbs_SHELL, TopAbs_VERTEX, TopAbs_WIRE
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Face, TopoDS_Shell, TopoDS_Solid, TopoDS_Vertex, TopoDS_Wire
from OCP.collections import Array1_double, Array1_int, Array2_gp_Pnt, HArray1_gp_Pnt, HArray1_gp_Pnt2d
from OCP.gp import gp_Dir, gp_Lin, gp_Pnt, gp_Pnt2d, gp_Vec

from assembly_step import bounds, subshapes
from cad_reconstruction import same_support, topology_copy
from cad_validity import analyzer, curve_deviation, indexed
from reconstruction_curves import BoundaryError, Trim
from reconstruction_curves import edge_range, interpolate, interval_samples
from reconstruction_isoparametric import trimming_line
from reconstruction_rays import AXES, RAY_ROUNDOFF_MM, physical_reference_events
from reconstruction_reference_gap import junction_samples


@dataclass(frozen=True)
class StripWindow:
    start: float
    reference_start: float
    reference_end: float
    end: float
    width_mm: float
    cover_offset_mm: float = 0.

    def weight(self, t):
        if self.reference_start <= t <= self.reference_end:
            return 1.
        if t < self.reference_start:
            s = (t - self.start) / (self.reference_start - self.start)
        else:
            s = (self.end - t) / (self.end - self.reference_end)
        return s**3 * (10. + s * (-15. + 6. * s))

    def intervals(self):
        gates = (self.start, self.reference_start, self.reference_end, self.end)
        return tuple(zip(gates, gates[1:]))


def require(condition, reason):
    if not condition:
        raise BoundaryError(reason)


def mix(a, b, fraction):
    return tuple((1. - fraction) * x + fraction * y for x, y in zip(a, b))


def project_transverse_section(support, target, seed, section):
    """Find the nearby native point with the two specified world coordinates."""
    u, v = seed
    p, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    for _ in range(24):
        support.D1(u, v, p, du, dv)
        errors = [p.Coord()[k] - target[k] for k in section]
        if max(map(abs, errors)) <= 2e-12:
            return p, (u, v)
        step_u, step_v = _solve(du.Coord(), dv.Coord(), errors, section)
        u, v = u - step_u, v - step_v
    raise BoundaryError("The reference strip does not have a unique nearby transverse section.")


def _onto_section(trim, target, seed, section):
    return project_transverse_section(trim.adaptor, target, seed, section)


def _solve(du, dv, values, axes):
    j, k = axes
    a, b, c, d = du[j], dv[j], du[k], dv[k]
    determinant = a * d - b * c
    require(math.isfinite(determinant) and abs(determinant) > 1e-15,
            "The reference strip support is tangent to its observation rays.")
    x, y = values
    return (d*x - b*y) / determinant, (a*y - c*x) / determinant


def _interpolate(parameters, points, uv=False):
    if uv:
        result = interpolate(parameters, [gp_Pnt2d(*value) for value in points],
                             HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
    else:
        result = interpolate(parameters, points, HArray1_gp_Pnt, GeomAPI_Interpolate)
    require(result is not None, "The bounded reference strip could not fit its shared boundary.")
    return result


def _native_array(values, kind):
    array = kind(1, len(values))
    for i, value in enumerate(values, 1):
        array.SetValue(i, value)
    return array


class ReferenceChart:
    """Track both original trim branches in sections parallel to the approved rays."""

    def __init__(self, trims, adaptor, axis, window):
        self.conflict, self.authority = trims
        self.adaptor = adaptor
        self.axis = axis
        self.section = tuple(i for i in range(3) if i != axis)
        self.window = window

    def section_point(self, trim, point, seed):
        return _onto_section(trim, point, seed, self.section)

    def rails(self, t):
        cu = self.conflict.pcurve.Value(t).Coord()
        au = self.authority.pcurve.Value(t).Coord()
        old = self.conflict.adaptor.Value(*cu).Coord()
        authoritative = self.authority.adaptor.Value(*au).Coord()
        source, tangent = gp_Pnt(), gp_Vec()
        self.adaptor.D1(t, source, tangent)
        j, k = self.section
        ty, tz = tangent.Coord()[j], tangent.Coord()[k]
        speed = math.hypot(ty, tz)
        require(speed > 1e-12, "The native reference edge reverses along the observation section.")
        normal = (-tz / speed, ty / speed)
        backing = []
        for side in (-1, 1):
            point = list(old)
            point[j] += side * self.window.width_mm * normal[0]
            point[k] += side * self.window.width_mm * normal[1]
            p, uv = self.section_point(self.conflict, point, cu)
            state = BRepClass_FaceClassifier(self.conflict.face, gp_Pnt2d(*uv), 1e-10).State()
            if state == TopAbs_IN:
                backing.append((p, uv, side))
        require(len(backing) == 1, "The reference strip cannot identify a unique retained backing side.")
        (outer, outer_uv, side), = backing
        guide_section = list(source.Coord())
        guide_section[j] += side * self.window.cover_offset_mm * normal[0]
        guide_section[k] += side * self.window.cover_offset_mm * normal[1]
        guide, _ = self.section_point(self.authority, guide_section, au)
        weight = self.window.weight(t)
        center = mix(old, guide.Coord(), weight)
        matching_point = mix(authoritative, guide.Coord(), weight)
        _, authority_uv = self.section_point(self.authority, matching_point, au)
        return center, authority_uv, outer.Coord(), outer_uv, cu, side

    def tensor_row(self, t):
        center, authority_uv, backing, uv, seed, side = self.rails(t)
        original, _ = self.section_point(self.conflict, center, seed)
        p, du, dv, duu, dvv, duv = gp_Pnt(), *(gp_Vec() for _ in range(5))
        self.conflict.adaptor.D2(*uv, p, du, dv, duu, dvv, duv)
        axis = self.axis
        direction = tuple(x - y for x, y in zip(backing, center))
        dp_u, dp_v = _solve(du.Coord(), dv.Coord(), [direction[i] for i in self.section], self.section)
        q = [a*dp_u**2 + 2*b*dp_u*dp_v + c*dp_v**2
             for a, b, c in zip(duu.Coord(), duv.Coord(), dvv.Coord())]
        d2p_u, d2p_v = _solve(du.Coord(), dv.Coord(), [-q[i] for i in self.section], self.section)
        slope = du.Coord()[axis]*dp_u + dv.Coord()[axis]*dp_v
        second = du.Coord()[axis]*d2p_u + dv.Coord()[axis]*d2p_v + q[axis]
        span, lift = backing[axis] - original.Coord()[axis], center[axis] - original.Coord()[axis]
        cubic = span - slope + .5 * second
        quadratic = .5 * second - 3. * cubic
        # Match the retained backing position and its first two derivatives.
        # The quintic weight vanishes with its first two derivatives there.
        power = (center[axis], span - quadratic - cubic, quadratic,
                 cubic - 10.*lift, 15.*lift, -6.*lift)
        poles = []
        for i in range(6):
            xyz = list(mix(center, backing, i/5.))
            xyz[axis] = math.fsum(math.comb(i, j) / math.comb(5, j) * power[j] for j in range(i + 1))
            poles.append(gp_Pnt(*xyz))
        return poles, authority_uv, uv, side


def _support(parameters, rows):
    curves = [_interpolate(parameters, column) for column in zip(*(row[0] for row in rows))]
    first = curves[0]
    knots = tuple(first.Knot(i) for i in range(1, first.NbKnots() + 1))
    mults = tuple(first.Multiplicity(i) for i in range(1, first.NbKnots() + 1))
    poles = Array2_gp_Pnt(1, first.NbPoles(), 1, len(curves))
    for j, curve in enumerate(curves, 1):
        require(curve.NbPoles() == first.NbPoles() and
                knots == tuple(curve.Knot(i) for i in range(1, curve.NbKnots() + 1)),
                "The reference strip rails do not share ordered spline knots.")
        for i in range(1, curve.NbPoles()+1):
            poles.SetValue(i, j, curve.Pole(i))
    return Geom_BSplineSurface(poles, _native_array(knots, Array1_double),
                               _native_array((0., 1.), Array1_double), _native_array(mults, Array1_int),
                               _native_array((6, 6), Array1_int), first.Degree(), 5)


def _window(edge, adaptor, first, last, row, axis):
    curve = BRep_Tool.Curve_s(edge, first, last)
    budget = BRep_Tool.Tolerance_s(edge)
    section = [i for i in range(3) if i != axis]
    stations = []
    for index, ray in enumerate([*row["rays"], *junction_samples(row)]):
        point = list(ray["pointMm"])
        point[axis] = ray["sourceCrossingsMm"]["authority"]
        projection = GeomAPI_ProjectPointOnCurve(gp_Pnt(*point), curve, first, last)
        require(projection.NbPoints() > 0 and projection.LowerDistance() <= budget,
                "An approved reference ray does not reach the common native edge.")
        station = projection.LowerDistanceParameter()
        target = [point[j] for j in section]
        for _ in range(16):
            sample, tangent = gp_Pnt(), gp_Vec()
            adaptor.D1(station, sample, tangent)
            error = [sample.Coord()[j]-a for a, j in zip(target, section)]
            velocity = [tangent.Coord()[j] for j in section]
            speed2 = math.fsum(v*v for v in velocity)
            require(speed2 > 1e-20, "An approved ray has an unresolved edge station.")
            advance = math.fsum(e*v for e, v in zip(error, velocity)) / speed2
            if abs(advance) <= 1e-14:
                break
            station = min(last, max(first, station-advance))
        transverse = math.hypot(*error)
        require(first < station < last and transverse <= budget,
                "An approved ray is outside the bounded native edge section.")
        stations.append((station, target, transverse, index < len(row["rays"])))
    require(len(stations) >= 2, "The reference strip needs two distinct approved stations.")
    stations.sort()
    offset = max(sample[2] for sample in stations)
    # A malformed edge can have distinct lifted trims in the transverse
    # section. Protect rays on both lifts with one bounded authoritative
    # support, and use independent stations along the edge to size its taper.
    cover = offset + 2 * Precision.Confusion_s() if offset > RAY_ROUNDOFF_MM else 0.
    grouped = []
    for sample in (row for row in stations if row[3]):
        if not grouped or math.dist(grouped[-1][0][1], sample[1]) > (2 * budget if cover else RAY_ROUNDOFF_MM):
            grouped.append([])
        grouped[-1].append(sample)
    require(len(grouped) >= 2, "The reference strip needs two distinct approved stations.")
    spacing = min(b[0][0] - a[-1][0] for a, b in zip(grouped, grouped[1:]))
    rail_spacing = min(math.dist(a[-1][1], b[0][1]) for a, b in zip(grouped, grouped[1:]))
    # Keep the approved sites isolated from the two taper transitions.
    # Limit each transition by local station spacing, and the cross-strip
    # extent by the independently measured source edge budget.
    lo, hi = stations[0][0] - .035*spacing, stations[-1][0] + .035*spacing
    start, end = lo - spacing/3., hi + spacing/3.
    require(first < start < lo < hi < end < last,
            "The reference corridor reaches an original vertex and cannot be patched without moving it.")
    width = min(budget, rail_spacing) if cover else min(budget * .93, rail_spacing * .03)
    require(width > max(10 * Precision.Confusion_s(), 3 * cover),
            "The reference corridor is too narrow for a physical strip.")
    return StripWindow(start, lo, hi, end, width, cover)


def _make_wire(builder, edges):
    wire = TopoDS_Wire()
    builder.MakeWire(wire)
    for edge in edges:
        builder.Add(wire, edge)
    wire.Closed(True)
    return wire


def _insert_chain(builder, face, old_edge, segments):
    forward = TopoDS.Face(face.Oriented(TopAbs_FORWARD))
    replacement = TopoDS.Face(forward.EmptyCopied())
    occurrences = 0
    for original in subshapes(forward, TopAbs_WIRE):
        explorer = BRepTools_WireExplorer(TopoDS.Wire(original), forward)
        chain = []
        while explorer.More():
            current = explorer.Current()
            if current.IsSame(old_edge):
                occurrences += 1
                chain.extend(segments if current.Orientation() == TopAbs_FORWARD else
                             tuple(item.Reversed() for item in reversed(segments)))
            else:
                chain.append(current)
            explorer.Next()
        builder.Add(replacement, _make_wire(builder, chain))
    require(occurrences == 1, "The reference strip edge does not have one trim in each incident face.")
    replacement.Orientation(face.Orientation())
    return replacement


fit_strip_support = _support
interpolate_strip_samples = _interpolate
make_strip_wire = _make_wire
replace_strip_boundary_chain = _insert_chain


class ReferenceSplice:
    """Replace the approved edge interval while preserving its two source anchors."""

    def __init__(self, chart, support, edge, parameters, rows):
        self.chart, self.support, self.edge = chart, support, edge
        self.parameters, self.rows = parameters, rows
        self.builder = BRep_Builder()
        self.location = TopLoc_Location()
        self.first, self.last = edge_range(edge)[1:]
        self.budget = BRep_Tool.Tolerance_s(edge)
        self.trims = (chart.conflict, chart.authority)

    def vertex(self, point, tolerance):
        vertex = TopoDS_Vertex()
        self.builder.MakeVertex(vertex, point, tolerance)
        return vertex

    def edge_on(self, curve, limits, bounds=None, tolerance=None):
        args = (*bounds, *limits) if bounds else limits
        maker = BRepBuilderAPI_MakeEdge(curve, *args)
        require(maker.IsDone(), "Could not construct a physical edge in the reference strip.")
        edge = maker.Edge()
        if tolerance is not None:
            require(tolerance <= self.budget, "A new reference strip entity exceeds its source edge tolerance.")
            self.builder.UpdateEdge(edge, tolerance)
        return edge

    def pcurve(self, edge, curve, support, limits):
        self.builder.UpdateEdge(edge, curve, support, self.location, 0.)
        self.builder.Range(edge, support, self.location, *limits)
        self.builder.SameParameter(edge, True)
        self.builder.SameRange(edge, True)

    def iso_edge(self, direction, coordinate, limits, vertices=None, tolerance=None):
        if direction == 0:
            curve, uv = self.support.VIso(coordinate), ((limits[0], coordinate), (limits[1], coordinate))
        else:
            curve, uv = self.support.UIso(coordinate), ((coordinate, limits[0]), (coordinate, limits[1]))
        edge = self.edge_on(curve, limits, vertices, tolerance)
        self.pcurve(edge, trimming_line(*limits, uv), self.support, limits)
        return edge

    def original_subedges(self, first_vertex, last_vertex):
        intervals = ((self.first, self.chart.window.start), (self.chart.window.end, self.last))
        vertices = ((TopExp.FirstVertex_s(self.edge), first_vertex), (last_vertex, TopExp.LastVertex_s(self.edge)))
        curve = BRep_Tool.Curve_s(self.edge, self.first, self.last)
        result = []
        for limits, ends in zip(intervals, vertices):
            edge = self.edge_on(curve, limits, ends, self.budget)
            for trim in self.trims:
                pcurve = BRep_Tool.CurveOnSurface_s(self.edge, trim.face, self.first, self.last)
                self.pcurve(edge, pcurve, trim.surface, limits)
            result.append(edge)
        return result

    def taper_edges(self, boundary, limits, vertices, pcurve):
        """Expose a true interior residual maximum to the default STEP receiver."""
        measured = curve_deviation(boundary, self.chart.authority.face)
        require(measured is not None, "The reference strip taper has no bounded native residual.")
        location, deviation = measured["parameter"], measured["maxDeviationMm"]
        lo, hi = limits
        endpoint_residuals = [self.chart.authority.adaptor.Value(*pcurve.Value(t).Coord()).Distance(
            self.support.Value(t, 0.)) for t in limits]
        if (lo + (hi-lo)*1e-6 < location < hi - (hi-lo)*1e-6
                and deviation - max(endpoint_residuals) > RAY_ROUNDOFF_MM):
            tolerance = max(Precision.Confusion_s(), deviation * 1.000001)
            require(tolerance <= self.budget, "The taper extremum exceeds its source vertex budget.")
            middle = self.vertex(self.support.Value(location, 0.), tolerance)
            segments = []
            for station_pair, ends in (((lo, location), (vertices[0], middle)),
                                       ((location, hi), (middle, vertices[1]))):
                edge = self.iso_edge(0, 0., station_pair, ends, self.budget)
                self.pcurve(edge, pcurve, self.chart.authority.surface, station_pair)
                segments.append(edge)
            return segments
        return [boundary]

    def circumscribe(self, intervals):
        w = self.chart.window
        boundaries = (w.start, w.reference_start, w.reference_end, w.end)
        vertices = []
        for i, t in enumerate(boundaries):
            point = self.support.Value(t, 0.)
            tolerance = Precision.Confusion_s()
            if i in (0, 3):
                original = self.chart.adaptor.Value(t)
                uv = self.chart.authority.pcurve.Value(t).Coord()
                other = self.chart.authority.adaptor.Value(*uv)
                tolerance = max(tolerance, 1.01 * max(point.Distance(original), point.Distance(other)))
            require(tolerance <= self.budget, "An interior strip station exceeds the original shared-edge budget.")
            vertices.append(self.vertex(point, tolerance))
        seam = []
        reference_edge = None
        for i, limits in enumerate(w.intervals()):
            boundary = self.iso_edge(0, 0., limits, vertices[i:i+2], self.budget if i != 1 else None)
            stations = intervals[i]
            fitted = _interpolate(stations, [self.chart.rails(t)[1] for t in stations], uv=True)
            self.pcurve(boundary, fitted, self.chart.authority.surface, limits)
            if i == 1:
                reference_edge = boundary
                seam.append(boundary)
            else:
                seam.extend(self.taper_edges(boundary, limits, vertices[i:i+2], fitted))
        back = self.iso_edge(0, 1., (w.start, w.end))
        self.pcurve(back, _interpolate(self.parameters, [r[2] for r in self.rows], uv=True),
                    self.chart.conflict.surface, (w.start, w.end))
        caps = []
        for t, v1, v2 in zip((w.start, w.end), (vertices[0], vertices[-1]),
                            (TopExp.FirstVertex_s(back), TopExp.LastVertex_s(back))):
            edge = self.iso_edge(1, t, (0., 1.), (v1, v2))
            samples = interval_samples(0., 1., 33)
            seed = self.chart.conflict.pcurve.Value(t).Coord()
            rails = [self.chart.section_point(self.chart.conflict, self.support.Value(t, r).Coord(), seed)[1]
                     for r in samples]
            self.pcurve(edge, _interpolate(samples, rails, uv=True), self.chart.conflict.surface, (0., 1.))
            caps.append(edge)
        lo, hi = self.original_subedges(vertices[0], vertices[-1])
        trimmed = [_insert_chain(self.builder, self.chart.conflict.face, self.edge,
                                 (lo, caps[0], back, caps[1].Reversed(), hi)),
                   _insert_chain(self.builder, self.chart.authority.face, self.edge, (lo, *seam, hi))]
        patch = TopoDS_Face()
        self.builder.MakeFace(patch, self.support, self.location, Precision.Confusion_s())
        self.builder.Add(patch, _make_wire(self.builder, (*seam, caps[1], back.Reversed(), caps[0].Reversed())))
        authority_use, = [item for item in subshapes(trimmed[1], TopAbs_EDGE) if item.IsSame(reference_edge)]
        if authority_use.Orientation() == TopAbs_FORWARD:
            patch.Reverse()
        return trimmed, patch, (lo, *seam, hi), (back, *caps), reference_edge


def verify_reference_strip_rays(shape, row):
    """Recheck the approved physical crossing on the edited material side."""
    axis = AXES[row["axis"]]
    receiver = IntCurvesFace_ShapeIntersector()
    receiver.Load(shape, RAY_ROUNDOFF_MM)
    direction = gp_Dir(*(int(i == axis) for i in range(3)))
    side = row["bodyIndices"].index(row["authorityBodyIndex"])
    transition = (IntCurveSurface_Out, IntCurveSurface_In)[side]
    drifts = []
    for ray in [*row["rays"], *junction_samples(row)]:
        xyz = ray["pointMm"]
        span = ray["halfLengthMm"]
        line = gp_Lin(gp_Pnt(*xyz), direction)
        receiver.Perform(line, -span, span)
        require(receiver.IsDone() and receiver.NbPnt() > 0,
                "The trial no longer crosses an approved reference ray.")
        actual = physical_reference_events(receiver, line, span)
        require(bool(actual), "The reference ray has no crossing in the reconstructed trim domain.")
        for event in actual:
            displacement = abs(xyz[axis] + receiver.WParameter(event) - ray["sourceCrossingsMm"]["authority"])
            require(receiver.Transition(event) == transition and displacement <= RAY_ROUNDOFF_MM,
                    f"The trial does not preserve one authoritative material boundary at {xyz}.")
            drifts.append(displacement)
    return max(drifts)


def _chart_custody(chart, support, row):
    start, end = chart.window.start, chart.window.end
    side = row["bodyIndices"].index(row["authorityBodyIndex"])
    outward = 1. if side == 1 else -1.
    maximum, minimum, backing = 0., 0., 0.
    area_samples, volume_samples = [], []
    j, k = chart.section
    chart_sign = None
    for t in interval_samples(start, end, 129):
        seed = chart.conflict.pcurve.Value(t).Coord()
        for r in interval_samples(0., 1., 17):
            point, along, across = gp_Pnt(), gp_Vec(), gp_Vec()
            support.D1(t, r, point, along, across)
            original, _ = chart.section_point(chart.conflict, point.Coord(), seed)
            delta = outward * (point.Coord()[chart.axis] - original.Coord()[chart.axis])
            maximum, minimum = max(maximum, delta), min(minimum, delta)
            det = along.Coord()[j]*across.Coord()[k] - along.Coord()[k]*across.Coord()[j]
            if chart_sign is None:
                chart_sign = math.copysign(1., det)
            require(chart_sign*det > 0., "The bounded native reference strip folds over in world space.")
            area_samples.append(abs(det))
            volume_samples.append(max(0., delta) * abs(det))
            if r == 1.:
                backing = max(backing, original.Distance(point))
    require(minimum >= -RAY_ROUNDOFF_MM and backing <= RAY_ROUNDOFF_MM,
            "The reference strip adds material or moves the original retained backing.")
    return {"sampledMaxRetractionMm": maximum, "sampledMinRetractionMm": minimum,
            "sampledBackingDisplacementMm": backing,
            "sampledAreaMm2": (end-start)*math.fsum(area_samples)/len(area_samples),
            "sampledRemovedVolumeMm3": (end-start)*math.fsum(volume_samples)/len(volume_samples)}


def reconstruct_reference_strip(solid, row, *, source=None, excluded_rays=()):
    """Fit the approved directional footprint on a private one-solid copy.

    This only verifies the edited solid. The two-body clearance, complete stock
    readback, and unrelated interface checks remain independent publication gates.
    """
    trial, _ = topology_copy(solid)
    indices = (row["conflictingFaceIndex"], row["authoritativeFaceIndex"])
    faces, edges, vertices = (indexed(trial, kind) for kind in (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX))
    require(all(1 <= i <= faces.Extent() for i in indices),
            "The source reference face is missing from the selected solid.")
    native_faces = [TopoDS.Face(faces.FindKey(i)) for i in indices]
    vertex_budgets = {i: (BRep_Tool.Pnt_s(TopoDS.Vertex(vertices.FindKey(i))).Coord(),
                          BRep_Tool.Tolerance_s(TopoDS.Vertex(vertices.FindKey(i))))
                      for i in range(1, vertices.Extent()+1)}
    face_budgets = [BRep_Tool.Tolerance_s(TopoDS.Face(faces.FindKey(i))) for i in range(1, faces.Extent()+1)]
    edge_budgets = [BRep_Tool.Tolerance_s(TopoDS.Edge(edges.FindKey(i))) for i in range(1, edges.Extent()+1)]
    if source is not None:
        original_faces = indexed(source, TopAbs_FACE)
        require(original_faces.Extent() == faces.Extent() and
                same_support(TopoDS.Face(original_faces.FindKey(indices[1])), native_faces[1]),
                "The approved authoritative support changed before reference strip reconstruction.")
    common = [e for e in subshapes(native_faces[0], TopAbs_EDGE)
              if any(e.IsSame(f) for f in subshapes(native_faces[1], TopAbs_EDGE))]
    require(len(common) == 1, "Reference faces must share exactly one native edge.")
    edge = TopoDS.Edge(common[0].Oriented(TopAbs_FORWARD))
    require(not BRep_Tool.Degenerated_s(edge) and BRep_Tool.SameParameter_s(edge)
            and BRep_Tool.SameRange_s(edge) and all(face.Location().IsIdentity() and
            not BRep_Tool.IsClosed_s(edge, face) for face in native_faces),
            "The reference strip requires a regular shared native boundary in world coordinates.")
    trims = [Trim.from_face(i, edge, face) for i, face in zip(indices, native_faces)]
    axis = AXES[row["axis"]]
    adaptor, first, last = edge_range(edge)
    window = _window(edge, adaptor, first, last, row, axis)
    chart = ReferenceChart(trims, adaptor, axis, window)
    intervals = [interval_samples(lo, hi, 65) for lo, hi in window.intervals()]
    parameters = sorted({t for times in intervals for t in times})
    rows = [chart.tensor_row(t) for t in parameters]
    require(len({r[3] for r in rows}) == 1, "The reference strip folds over its retained support.")
    support = _support(parameters, rows)
    splice = ReferenceSplice(chart, support, edge, parameters, rows)
    trimmed, patch, chain, collars, reference_edge = splice.circumscribe(intervals)
    shells = subshapes(trial, TopAbs_SHELL)
    require(len(shells) == 1, "A bounded reference strip requires one closed source shell.")
    shell, = shells
    new_shell = TopoDS_Shell()
    splice.builder.MakeShell(new_shell)
    for face in subshapes(shell, TopAbs_FACE):
        if face.IsSame(native_faces[0]):
            splice.builder.Add(new_shell, trimmed[0])
            splice.builder.Add(new_shell, patch)
        elif face.IsSame(native_faces[1]):
            splice.builder.Add(new_shell, trimmed[1])
        else:
            splice.builder.Add(new_shell, face)
    new_shell.Closed(True)
    replacement = TopoDS_Solid()
    splice.builder.MakeSolid(replacement)
    splice.builder.Add(replacement, new_shell)
    require(all(analyzer(replacement, exact).IsValid() for exact in (False, True)),
            "The reference strip did not produce a closed ordinary- and exact-valid solid.")
    seen = indexed(replacement, TopAbs_VERTEX)
    require(seen.Extent() == vertices.Extent() + len(chain) + 1 and all(seen.Contains(vertices.FindKey(i))
            for i in vertex_budgets), "A reference strip lost an original vertex anchor.")
    for i, (point, tolerance) in vertex_budgets.items():
        kept = TopoDS.Vertex(vertices.FindKey(i))
        require(BRep_Tool.Pnt_s(kept).Coord() == point and BRep_Tool.Tolerance_s(kept) == tolerance,
                "A reference strip moved an original vertex or increased its tolerance.")
    require(all(same_support(old, new) for old, new in zip(native_faces, trimmed)),
            "A retained face support changed during the reference strip splice.")
    patch_bounds = bounds(patch)
    for ray in excluded_rays:
        point = ray["pointMm"]
        check_axis = AXES[ray["axis"]] if "axis" in ray else axis
        section = [i for i in range(3) if i != check_axis]
        require(not all(patch_bounds[k] <= point[k] <= patch_bounds[k+3] for k in section),
                "The reference strip overlaps the footprint of another approved observation.")
    custody = _chart_custody(chart, support, row)
    authority_drift = verify_reference_strip_rays(replacement, row)
    f, e = indexed(replacement, TopAbs_FACE), indexed(replacement, TopAbs_EDGE)
    face_ids = {i: f.FindIndex(faces.FindKey(i)) for i in range(1, faces.Extent()+1)}
    for idx, shape in zip(indices, trimmed):
        face_ids[idx] = f.FindIndex(shape)
    edge_index = edges.FindIndex(edge)
    edge_ids = {i: e.FindIndex(edges.FindKey(i)) for i in range(1, edges.Extent()+1) if i != edge_index}
    require(all(face_ids.values()) and all(edge_ids.values()), "The reference strip lost native topology provenance.")
    require(all(BRep_Tool.Tolerance_s(TopoDS.Face(f.FindKey(j))) <= face_budgets[i-1] for i, j in face_ids.items())
            and all(BRep_Tool.Tolerance_s(TopoDS.Edge(e.FindKey(j))) <= edge_budgets[i-1] for i, j in edge_ids.items())
            and all(BRep_Tool.Tolerance_s(item) <= splice.budget for item in (*chain, *collars)),
            "The reference strip increased an original native entity tolerance.")
    return replacement, {
        "method": "bounded-directional-reference-strip", "sourceFaceIndices": indices,
        "affectedFaceIndicesBefore": indices, "sourceEdgeIndex": edge_index, "sourceEdgeToleranceMm": splice.budget,
        "faceIndexMap": face_ids, "edgeIndexMap": edge_ids, "referencePatchFaceIndex": f.FindIndex(patch),
        "edgeDescendants": {edge_index: [e.FindIndex(item) for item in chain]},
        "newCollarEdgeIndices": [e.FindIndex(item) for item in collars],
        "solidReferenceCrossingDriftMm": authority_drift, "allSourceVerticesKept": vertices.Extent(),
        "boundsMm": patch_bounds, "sampleCount": len(row["rays"]), "widthMm": window.width_mm,
        "authorityCoverOffsetMm": window.cover_offset_mm,
        "referenceParameters": (window.reference_start, window.reference_end),
        "edgeParameters": (window.start, window.end),
        "centralNativeResidualMm": [curve_deviation(reference_edge, face)["maxDeviationMm"] for face in (patch, trimmed[1])],
        "referenceEdgeIndex": e.FindIndex(reference_edge),
        "guardedOtherRays": len(excluded_rays),
        **custody,
    }
