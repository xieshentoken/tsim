"""Directional boundary observations of native world-space solids."""

from dataclasses import dataclass
import math

from OCP.BRep import BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.IntCurvesFace import IntCurvesFace_Intersector, IntCurvesFace_ShapeIntersector
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_IN, TopAbs_ON, TopAbs_OUT
from OCP.gp import gp_Dir, gp_Lin, gp_Pnt, gp_Pnt2d

from assembly_step import subshapes
from cad_validity import indexed
from reconstruction_trim_domain import proven_outside_trim


AXES = {letter: i for i, letter in enumerate("xyz")}
RAY_ROUNDOFF_MM = 1e-9
STATES = {TopAbs_IN: "inside", TopAbs_OUT: "outside"}


@dataclass(frozen=True)
class Crossing:
    offset: float
    face: int | None
    transition: object


def classifiers(shapes, ids):
    return [BRepClass3d_SolidClassifier(shapes[i]) for i in ids]


def states_at(checks, coords):
    location = gp_Pnt(*coords)
    for classifier in checks:
        classifier.Perform(location, RAY_ROUNDOFF_MM)
    return [STATES.get(classifier.State(), "unresolved") for classifier in checks]


def _edge_padding_only(cut, event, ray, span, *, verify_winding=False):
    """Corroborate a padded face-ON event against its physical trimmed domain."""
    if cut.State(event) != TopAbs_ON:
        return False
    face = cut.Face(event)
    uv = gp_Pnt2d(cut.UParameter(event), cut.VParameter(event))
    state = BRepClass_FaceClassifier(face, uv, 1e-11).State()
    signed_exterior = verify_winding and state == TopAbs_ON and proven_outside_trim(face, uv)
    if state != TopAbs_OUT and not signed_exterior:
        return False
    try:
        # Keep the normal shape-reader and stored tolerances. This additional
        # face query distinguishes the support intersection from its trim.
        trimmed = IntCurvesFace_Intersector(face, RAY_ROUNDOFF_MM, True, False)
        trimmed.Perform(ray, -span, span)
        if not trimmed.IsDone():
            return False
        if trimmed.NbPnt() and (not signed_exterior or any(
                trimmed.State(j) != TopAbs_ON or abs(trimmed.WParameter(j) - cut.WParameter(event)) > RAY_ROUNDOFF_MM
                for j in range(1, trimmed.NbPnt() + 1))):
            return False
        anchor = BRepBuilderAPI_MakeVertex(cut.Pnt(event)).Shape()
        perimeter = subshapes(face, TopAbs_EDGE)
        face_tolerance = BRep_Tool.Tolerance_s(face)
        for edge in perimeter:
            distance = BRepExtrema_DistShapeShape(anchor, edge, RAY_ROUNDOFF_MM / 10)
            if not distance.IsDone() or distance.Value() <= face_tolerance:
                return False
        return bool(perimeter)
    except (RuntimeError, Standard_Failure):
        return False


def physical_reference_events(cut, ray, span, *, verify_winding=False):
    """Keep every crossing except independently confirmed trim padding."""
    return [j for j in range(1, cut.NbPnt() + 1)
            if not _edge_padding_only(cut, j, ray, span, verify_winding=verify_winding)]


class DirectionalRays:
    def __init__(self, shapes, row, *, identify_faces=False, confirm_reference_domain=False):
        self.ids = row["rayBodyIndices"] if "rayBodyIndices" in row else row["bodyIndices"]
        self.axis = AXES[row["axis"]]
        self.direction = gp_Dir(*(1 if j == self.axis else 0 for j in range(3)))
        self.checks = classifiers(shapes, self.ids)
        self.cuts = [IntCurvesFace_ShapeIntersector() for _ in self.ids]
        for index, cut in zip(self.ids, self.cuts):
            cut.Load(shapes[index], RAY_ROUNDOFF_MM)
        self.maps = ([indexed(shapes[i], TopAbs_FACE) for i in self.ids] if identify_faces
                     else [None] * len(self.ids))
        self.confirm_reference_domain = confirm_reference_domain
        self.confirmed_padding_events = 0

    def point_at(self, origin, offset):
        return [v + offset if i == self.axis else v for i, v in enumerate(origin)]

    def states(self, origin, offset):
        return states_at(self.checks, self.point_at(origin, offset))

    def crossings(self, origin, span, *, verify_winding=False):
        ray = gp_Lin(gp_Pnt(*origin), self.direction)
        observations = []
        for cut, mapping in zip(self.cuts, self.maps):
            cut.Perform(ray, -span, span)
            if not cut.IsDone():
                raise ValueError(f"Native boundary intersection failed on protected ray at {origin}.")
            measured = []
            events = (physical_reference_events(cut, ray, span, verify_winding=verify_winding) if self.confirm_reference_domain
                      else range(1, cut.NbPnt() + 1))
            self.confirmed_padding_events += cut.NbPnt() - len(events)
            for j in events:
                face = None if mapping is None else mapping.FindIndex(cut.Face(j))
                if face == 0:
                    raise ValueError("A measured gap face is missing from the current occurrence topology.")
                offset = cut.WParameter(j)
                if not math.isfinite(offset):
                    raise ValueError(f"A boundary crossing is unresolved on protected ray at {origin}.")
                measured.append(Crossing(offset, face, cut.Transition(j)))
            observations.append(measured)
        if ([self.states(origin, -span), self.states(origin, span)]
                != [["inside", "outside"], ["outside", "inside"]]):
            raise ValueError(f"The two material owners are not isolated on protected ray at {origin}.")
        return observations


def measure_rays(shapes, row, face_coverage=None):
    sensor = DirectionalRays(shapes, row, identify_faces=face_coverage is not None)
    result = []
    for sample in row["rays"]:
        xyz, span = sample["pointMm"], sample["halfLengthMm"]
        hits = []
        for body, crossings in zip(sensor.ids, sensor.crossings(xyz, span)):
            parameters = sorted(crossing.offset for crossing in crossings)
            unique = [value for i, value in enumerate(parameters)
                      if not i or value - parameters[i - 1] > RAY_ROUNDOFF_MM]
            if len(unique) != 1:
                raise ValueError(f"Expected one boundary crossing per owner on protected ray at {xyz}.")
            hits.append(unique[0])
            if face_coverage is not None:
                face_coverage[body].update(crossing.face for crossing in crossings)
        midpoint = sensor.states(xyz, math.fsum(hits) / 2)
        result.append((hits[1] - hits[0], midpoint, tuple(hits)))
    return result
