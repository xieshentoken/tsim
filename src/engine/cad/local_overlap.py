"""Read-only, source-bound measurement of two solids inside one CAD window."""

import math
from time import monotonic

from OCP.BOPAlgo import BOPAlgo_COMMON
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.Message import Message_Fail, Message_Warning
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopoDS import TopoDS_AlertWithShape, TopoDS_Iterator
from OCP.gp import gp_Pnt

from assembly_repair import LocalBooleanError, LocalBooleans, solid_mass, valid
from assembly_step import LENGTH_MM, VOLUME_MM3, bounds, gmsh_inventory, inventory, metrics, overlaps_bounds, read_step, subshapes
from cad_validity import analyzer, indexed, relation, require_source, selected_occurrences
from worker_progress import progress


KINDS = {TopAbs_FACE: "face", TopAbs_EDGE: "edge", TopAbs_VERTEX: "vertex", TopAbs_SOLID: "solid"}


def as_window(extent):
    return {"min": list(extent[:3]), "max": list(extent[3:])}


def strictly_within(extent, window):
    return all(window["min"][i] + LENGTH_MM < extent[i] and
               extent[i + 3] < window["max"][i] - LENGTH_MM for i in range(3))


def _alert_entities(shape):
    if shape.IsNull():
        return
    if shape.ShapeType() in KINDS:
        yield shape
        return
    children = TopoDS_Iterator(shape)
    while children.More():
        yield from _alert_entities(children.Value())
        children.Next()


def _located_entity(entity, source_maps):
    kind = entity.ShapeType()
    origins = []
    for index, mapping in source_maps(kind).items():
        match = mapping.FindIndex(entity)
        if match > 0:
            origins.append({"bodyIndex": index, "index": match})
    try:
        extent = as_window(bounds(entity))
    except (ValueError, RuntimeError, Standard_Failure):
        extent = None
    return {"kind": KINDS[kind], "sourceEntities": origins, **({"boundsMm": extent} if extent else {})}


def _source_entity_maps(source_shapes):
    maps = {}

    def for_kind(kind):
        if kind not in maps:
            maps[kind] = {i: indexed(shape, kind) for i, shape in source_shapes.items()}
        return maps[kind]

    return for_kind


def _alert_locations(error, source_shapes):
    alerts = []
    maps = _source_entity_maps(source_shapes)
    for severity in (Message_Fail, Message_Warning):
        for alert in error.operation.GetReport().GetAlerts(severity):
            entities = []
            if isinstance(alert, TopoDS_AlertWithShape):
                for entity in _alert_entities(alert.GetShape()):
                    if len(entities) >= 16:
                        break
                    entities.append(_located_entity(entity, maps))
            alerts.append({"code": alert.GetMessageKey(), "entities": entities})
            if len(alerts) >= 16:
                return alerts
    return alerts


def invalid_clip_locations(clipped, source_index, source_shape):
    """Give the original kernel's invalid faces and edge relations a location."""
    from OCP.TopAbs import TopAbs_FORWARD
    from OCP.TopoDS import TopoDS

    standard, exact = analyzer(clipped, False), analyzer(clipped, True)
    maps = _source_entity_maps({source_index: source_shape})
    bad_faces, bad_edges = [], []
    for item in subshapes(clipped, TopAbs_FACE):
        if standard.IsValid(item) and exact.IsValid(item):
            continue
        face = TopoDS.Face(item)
        bad_faces.append(_located_entity(face, maps))
        for child in subshapes(face, TopAbs_EDGE):
            if len(bad_edges) >= 12:
                break
            edge = TopoDS.Edge(child.Oriented(TopAbs_FORWARD))
            codes, *_ = relation(edge, face, False)
            if codes:
                bad_edges.append(_located_entity(edge, maps))
        if len(bad_faces) >= 12:
            break
    return [{"code": code, "entities": entities} for code, entities in
            (("ThermalSim_InvalidClippedEdge", bad_edges), ("ThermalSim_InvalidClippedFace", bad_faces)) if entities]


def common_components(shape):
    if not all(valid(shape)):
        raise ValueError("The Boolean output failed the native exact validity check.")
    result = []
    for solid in subshapes(shape, TopAbs_SOLID):
        volume = solid_mass(solid, "Common component")
        result.append({"boundsMm": as_window(bounds(solid)), "volumeMm3": volume})
    return result


def nearby_entities(shape, components):
    extents = [(*row["boundsMm"]["min"], *row["boundsMm"]["max"]) for row in components]
    return {name: [index for index, item in enumerate(subshapes(shape, kind), 1)
                   if any(overlaps_bounds(bounds(item), extent) for extent in extents)]
            for name, kind in (("faceIndices", TopAbs_FACE), ("edgeIndices", TopAbs_EDGE))}


def _intersection(boolean, first, second, phase, shapes, blockers, **context):
    progress(phase, **context)
    try:
        return boolean(BOPAlgo_COMMON, first, second, phase)
    except LocalBooleanError as error:
        blockers.append({"phase": phase, "reason": str(error), "alerts": _alert_locations(error, shapes), **context})
    except (ValueError, RuntimeError, Standard_Failure) as error:
        blockers.append({"phase": phase, "reason": str(error) or type(error).__name__, **context})
    return None


def _measure(shapes, selected, window):
    blockers = [{"phase": "local-overlap-source-validity", "bodyIndex": row["bodyIndex"],
                 "reason": "The source solid failed exact CAD validity."} for row in selected if not row["exact"] or not row["standard"]]
    boolean = LocalBooleans()
    first, second = shapes.values()
    box = BRepPrimAPI_MakeBox(gp_Pnt(*window["min"]), gp_Pnt(*window["max"])).Shape()

    def components(shape, phase):
        if shape is None:
            return None
        try:
            return common_components(shape)
        except (ValueError, RuntimeError, Standard_Failure) as error:
            blockers.append({"phase": phase, "reason": str(error) or type(error).__name__})
            return None

    whole_phase = "local-overlap-pair-common"
    whole = _intersection(boolean, first, second, whole_phase, shapes, blockers)
    pair = components(whole, whole_phase)
    covered = pair is not None and not blockers and all(
        strictly_within((*row["boundsMm"]["min"], *row["boundsMm"]["max"]), window) for row in pair)
    local_phase = "local-overlap-window-common"
    if covered:
        local = pair
    elif pair is not None and not blockers:
        local = components(_intersection(boolean, whole, box, local_phase, shapes, blockers), local_phase)
    else:
        clips = []
        clip_phase = "local-overlap-clip-body"
        for index, shape in shapes.items():
            clipped = _intersection(boolean, shape, box, clip_phase, shapes, blockers, bodyIndex=index)
            if clipped is not None and not all(valid(clipped)):
                blockers.append({"phase": clip_phase, "bodyIndex": index,
                                 "reason": "The solid clipped to the requested window failed exact CAD validity."})
                clipped = None
            clips.append(clipped)
        local = components(_intersection(boolean, *clips, local_phase, shapes, blockers), local_phase) if all(c is not None for c in clips) else None
    if local is None:
        return {"status": "blocked", "blockers": blockers, "repairEligible": False}
    volume = math.fsum(row["volumeMm3"] for row in local)
    eligible = covered and volume > VOLUME_MM3 and all(row["identity"] == "geometry" for row in selected)
    return {"status": "measured", "blockers": blockers, "repairEligible": eligible,
            "measurement": {"volumeMm3": volume, "components": local, "wholePairCovered": covered},
            **({"nearbyEntities": [{"bodyIndex": index, **nearby_entities(shape, local)}
                                  for index, shape in shapes.items()]} if eligible else {})}


def measure(job, gmsh, load, length_unit):
    deadline = monotonic() + 450
    path = job["file"]
    source = require_source(path, job["sourceSha256"], length_unit)
    indices, window = job["bodyIndices"], job["boundsMm"]
    gmsh.option.setNumber("General.NumThreads", 1)
    progress("local-overlap-source", bodyIndices=indices)
    names, formal = gmsh_inventory(gmsh, path, load)
    if max(indices) >= len(formal):
        raise ValueError("A selected index is outside the imported STEP.")
    _, instances, _ = inventory(read_step(path))
    selected = selected_occurrences(formal, names, instances, [metrics(i.shape) for i in instances], indices)
    shapes, occurrences = {}, []
    for index, (match, identity) in zip(indices, selected, strict=True):
        instance = instances[match]
        shapes[index] = instance.shape
        standard, exact = valid(instance.shape)
        occurrences.append({"bodyIndex": index, "cadName": names[index], "instancePath": list(instance.path),
                            "identity": identity, "standard": standard, "exact": exact})
    if job.get("coverage") == "whole-pair":
        from local_overlap_partition import measure_partitioned
        result = measure_partitioned(
            shapes, occurrences, deadline_seconds=max(1.0, deadline - monotonic()),
            overlap_witnesses=job.get("overlapWitnesses", ()), scope_controls=job.get("scopeControls", ()),
        )
    elif job.get("coverage") == "location-window":
        from local_overlap_partition import measure_location_window
        result = measure_location_window(shapes, window)
    else:
        result = _measure(shapes, occurrences, window)
    if require_source(path, job["sourceSha256"], length_unit) != source:
        raise ValueError("The STEP changed during local overlap measurement.")
    return {"schemaVersion": 1, "source": source, "bodyIndices": indices, "boundsMm": window,
            "occurrences": occurrences, **result}
