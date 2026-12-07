"""Measure a plate-aligned pin array and prove coverage on its original bottom face."""
from dataclasses import dataclass
import math

from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
from OCP.BRepTools import BRepTools
from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_SurfaceOfExtrusion
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_WIRE
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt

from assembly_step import (LENGTH_MM, bounds, gmsh_inventory, inventory, metrics, read_step,
                           same_metrics, subshapes, surface_area)
from cad_validity import indexed
from geometry_diagnostics import source_info
from worker_progress import progress


def near(a, b):
    return abs(a - b) <= LENGTH_MM


def same_area(a, b):
    return abs(a - b) <= max(1e-6, b * 1e-7)


@dataclass(frozen=True)
class Face:
    index: int
    shape: object
    box: tuple
    support: object

    def level(self, z):
        return self.support.GetType() == GeomAbs_Plane and near(self.box[2], z) and near(self.box[5], z)

    def xy(self):
        return self.box[0], self.box[1], self.box[3], self.box[4]


def faces(instance):
    result = []
    for index, raw in enumerate(subshapes(instance.shape, TopAbs_FACE), 1):
        face = TopoDS.Face(raw)
        result.append(Face(index, face, bounds(face), BRepAdaptor_Surface(face)))
    return result


def location(instance, face):
    return f"{' / '.join(instance.path)} F{face.index}, bounds {tuple(round(v, 6) for v in face.box)} mm"


def aligned_rectangle(face):
    outer = BRepTools.OuterWire_s(face.shape)
    if outer.IsNull():
        return False
    edges = [bounds(edge) for edge in subshapes(outer, TopAbs_EDGE)]
    # The four sides establish world X/Y as the plate's in-plane axes. Other
    # edges may trim the corners, and inner wires can represent mounting holes.
    return all(any(near(edge[axis], face.box[side]) and near(edge[axis + 3], face.box[side])
                   and edge[4 - axis] - edge[1 - axis] > LENGTH_MM for edge in edges)
               for side in (0, 1, 3, 4) for axis in (side % 3,))


def vertical(support):
    kind = support.GetType()
    if kind == GeomAbs_Plane:
        return near(support.Plane().Axis().Direction().Z(), 0)
    if kind == GeomAbs_Cylinder:
        return near(abs(support.Cylinder().Axis().Direction().Z()), 1)
    if kind == GeomAbs_SurfaceOfExtrusion:
        return near(abs(support.Direction().Z()), 1)
    return False


def intersection_area(left, right):
    result = BRepAlgoAPI_Common(left, right)
    if not result.IsDone():
        raise ValueError("The native surface intersection could not be measured.")
    if result.Shape().IsNull():
        return 0.0
    return surface_area(result.Shape())


def prismatic_tips(instance, rows, root, floor_z, tip_z):
    tips = [row for row in rows if row.level(tip_z)]
    if not tips:
        raise ValueError(f"{' / '.join(instance.path)} has no planar pin tip at Z={tip_z:.6f} mm.")
    edge_index = indexed(instance.shape, TopAbs_EDGE)

    def edge_ids(face):
        return [edge_index.FindIndex(edge) for edge in subshapes(face.shape, TopAbs_EDGE)]

    roots = set(edge_ids(root))
    tip_edges = {}
    for tip in tips:
        if len(subshapes(tip.shape, TopAbs_WIRE)) != 1:
            raise ValueError(f"Pin tips must have one closed outline. Review {location(instance, tip)}.")
        for edge in edge_ids(tip):
            if edge in tip_edges:
                raise ValueError(f"Two pin caps share a boundary at {location(instance, tip)}.")
            tip_edges[edge] = tip.index

    observed = set()
    tip_ids = {tip.index for tip in tips}
    for wall in rows:
        if wall.index in tip_ids:
            continue
        edges = edge_ids(wall)
        attached = {tip_edges[edge] for edge in edges if edge in tip_edges}
        if not (near(wall.box[2], floor_z) and near(wall.box[5], tip_z) and vertical(wall.support)
                and len(attached) == 1 and roots.intersection(edges)):
            raise ValueError(f"Expected a vertical wall joining the floor to one pin tip. Review {location(instance, wall)}.")
        for edge in edges:
            if edge in roots or edge in tip_edges:
                continue
            low_x, low_y, low_z, high_x, high_y, high_z = bounds(edge_index.FindKey(edge))
            if not (near(low_x, high_x) and near(low_y, high_y) and near(low_z, floor_z) and near(high_z, tip_z)):
                raise ValueError(f"A pin trim varies through the layer at {location(instance, wall)}, edge E{edge}.")
        observed.update(edge for edge in edges if edge in tip_edges)
    if observed != tip_edges.keys():
        raise ValueError(f"Some pin tips on {' / '.join(instance.path)} are missing a proven wall to Z={floor_z:.6f} mm.")
    return tips


def read_source(job, length_unit):
    source = source_info(job["file"], length_unit)
    if source["sha256"] != job["sourceSha256"]:
        raise ValueError("The STEP changed since the measurement was requested. Measure the current STEP again.")
    if source["lengthUnit"] != "mm":
        raise ValueError("Plate measurement requires a STEP with millimetre length units.")
    return source


def measure(job, gmsh, load, length_unit):
    source = read_source(job, length_unit)
    margin = job["marginMm"]
    if not math.isfinite(margin) or margin < 0:
        raise ValueError("The requested margin must be a finite non-negative number of millimetres.")
    progress("pin-envelope-read")
    doc = read_step(job["file"])
    _, occurrences, _ = inventory(doc)
    rows = [(item, bounds(item.shape)) for item in occurrences]
    if not rows:
        raise ValueError("The STEP has no solid plate body.")
    bottom_z = min(box[2] for _, box in rows)
    tip_z = max(box[5] for _, box in rows)
    bases = [item for item, box in rows if near(box[2], bottom_z)]
    if len(bases) != 1:
        raise ValueError(f"Found {len(bases)} solids at the lowest plane Z={bottom_z:.6f} mm; the bottom plate is ambiguous.")
    plate, = bases
    plate_faces = faces(plate)
    bottoms = [face for face in plate_faces if face.level(bottom_z)]
    if len(bottoms) != 1 or not aligned_rectangle(bottoms[0]):
        raise ValueError(f"Expected one planar bottom with sides aligned with X/Y at Z={bottom_z:.6f} mm on {' / '.join(plate.path)}.")
    bottom, = bottoms
    floors = [face for face in plate_faces if bottom_z + LENGTH_MM < face.box[2] < tip_z - LENGTH_MM
              and face.level(face.box[2]) and all(near(a, b) for a, b in zip(face.xy(), bottom.xy()))]
    if len(floors) != 1:
        raise ValueError(f"Could not uniquely locate the planar pin floor on {' / '.join(plate.path)} above F{bottom.index}.")
    floor, = floors
    floor_z = floor.box[2]
    progress("pin-envelope-topology", floorZMm=floor_z, tipZMm=tip_z)
    fused = [face for face in plate_faces if face.box[5] > floor_z + LENGTH_MM]
    pins = [(plate, tip) for tip in prismatic_tips(plate, fused, floor, floor_z, tip_z)] if fused else []
    separate = []
    for item, box in rows:
        if item is plate:
            continue
        body_faces = faces(item)
        roots = [face for face in body_faces if face.level(floor_z)]
        if not (near(box[2], floor_z) and near(box[5], tip_z) and len(roots) == 1):
            raise ValueError(f"Solid {' / '.join(item.path)} has no unique pin root at Z={floor_z:.6f} mm or does not reach Z={tip_z:.6f} mm. Bounds {box} mm.")
        root, = roots
        top = prismatic_tips(item, [face for face in body_faces if face is not root], root, floor_z, tip_z)
        if len(top) != 1 or not same_area(intersection_area(root.shape, floor.shape), surface_area(root.shape)):
            raise ValueError(f"A separate pin is not fully seated on the exposed floor. Review {location(item, root)}.")
        separate.append((item, top[0]))
    # Separate parts can have overlapping caps, even if each is seated on the floor.
    active = []
    for item, tip in sorted(separate, key=lambda row: row[1].box[0]):
        active = [face for face in active if face.box[3] > tip.box[0]]
        if any(other.box[4] > tip.box[1] and tip.box[4] > other.box[1]
               and intersection_area(tip.shape, other.shape) > 1e-6 for other in active):
            raise ValueError(f"Separate pins overlap at {location(item, tip)}.")
        active.append(tip)
    pins.extend(separate)
    if not pins:
        raise ValueError("No complete prismatic pins were found above the floor.")

    progress("pin-envelope-bind-plate", pinCount=len(pins))
    names, gmsh_bodies = gmsh_inventory(gmsh, job["file"], load)
    if len(gmsh_bodies) != len(occurrences):
        raise ValueError("Native STEP and mesh importer disagree on the source solid count.")
    native = metrics(plate.shape)
    matches = [i for i, body in enumerate(gmsh_bodies) if same_metrics(native, body, gmsh=True)]
    if len(matches) != 1:
        raise ValueError("Could not bind the measured bottom plate uniquely to the mesh import.")
    index, = matches
    pins_by_side = [(axis, fun(pins, key=lambda pin: pin[1].box[axis]))
                    for axis, fun in ((0, min), (1, min), (3, max), (4, max))]
    limits = [tip.box[axis] for axis, (_, tip) in pins_by_side]
    lo = [value - margin for value in limits[:2]]
    hi = [value + margin for value in limits[2:]]
    width, depth = (hi[i] - lo[i] for i in range(2))
    read_source(job, length_unit)
    return {"schemaVersion": 1, "source": source,
            "plate": {"bodyIndex": index, "cadName": names[index], "instancePath": plate.path,
                      "bottomFaceIndex": bottom.index, "bottomZMm": bottom_z},
            "pinBoundsMm": {"min": limits[:2], "max": limits[2:]}, "expandedBoundsMm": {"min": lo, "max": hi},
            "pinCount": len(pins), "floorZMm": floor_z, "tipZMm": tip_z, "marginMm": margin,
            "widthMm": width, "depthMm": depth, "areaMm2": width * depth,
            "witness": {side: {"instancePath": item.path, "tipFaceIndex": tip.index, "coordinateMm": tip.box[axis]}
                        for side, (axis, (item, tip)) in zip(("xMin", "yMin", "xMax", "yMax"), pins_by_side)}}


def preview(job, _gmsh, _load, length_unit):
    source = read_source(job, length_unit)
    plate = job["plate"]
    progress("surface-patch-intersection", faceIndex=plate["bottomFaceIndex"])
    doc = read_step(job["file"])
    _, occurrences, _ = inventory(doc)
    matches = [item for item in occurrences if list(item.path) == plate["instancePath"]]
    if len(matches) != 1:
        raise ValueError("The saved bottom plate occurrence could not be found in the original STEP.")
    plate_faces = subshapes(matches[0].shape, TopAbs_FACE)
    index = plate["bottomFaceIndex"]
    if not 1 <= index <= len(plate_faces):
        raise ValueError("The saved bottom face is outside its original plate occurrence.")
    z = plate["bottomZMm"]
    face = TopoDS.Face(plate_faces[index - 1])
    if not Face(index, face, bounds(face), BRepAdaptor_Surface(face)).level(z) or not near(z, bounds(matches[0].shape)[2]):
        raise ValueError("The saved surface is not at the exterior bottom of its plate.")
    box = job["boundsMm"]
    x0, y0 = box["min"]
    x1, y1 = box["max"]
    polygon = BRepBuilderAPI_MakePolygon()
    for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1)):
        polygon.Add(gp_Pnt(x, y, z))
    polygon.Close()
    rectangle = BRepBuilderAPI_MakeFace(polygon.Wire()).Face()
    area = intersection_area(rectangle, face)
    nominal = (x1 - x0) * (y1 - y0)
    read_source(job, length_unit)
    return {"schemaVersion": 1, "source": source, "plate": plate, "boundsMm": box,
            "areaMm2": area, "nominalAreaMm2": nominal, "eligible": area > 0 and same_area(area, nominal)}
