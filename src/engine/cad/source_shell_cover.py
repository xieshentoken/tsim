"""Recover a unique set of partition cells when OCCT also returns enclosing fluid envelopes.

Solid owners and the box wall are fixed. No face is split, displaced or added.
The caller must still check volume, native validity and original material witnesses.
"""
from collections import defaultdict
import math

from OCP.BRep import BRep_Builder
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepGProp import BRepGProp
from OCP.GeomAbs import GeomAbs_Plane
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_FACE, TopAbs_FORWARD, TopAbs_INTERNAL, TopAbs_REVERSED, TopAbs_SHELL
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS, TopoDS_Compound, TopoDS_Iterator, TopoDS_Solid


def children(shape):
    iterator = TopoDS_Iterator(shape)
    while iterator.More():
        yield iterator.Value()
        iterator.Next()


def faces(shape):
    explorer = TopExp_Explorer(shape, TopAbs_FACE)
    while explorer.More():
        yield TopoDS.Face(explorer.Current())
        explorer.Next()


def box_side(face, low, high):
    surface = BRepAdaptor_Surface(face)
    if surface.GetType() != GeomAbs_Plane:
        return None
    plane = surface.Plane()
    origin, normal = plane.Location().Coord(), plane.Axis().Direction().Coord()
    sign = -1 if face.Orientation() == TopAbs_REVERSED else 1
    for axis in range(3):
        for side, coordinate in enumerate((low[axis], high[axis])):
            margin = 1e-9 + 64 * math.ulp(max(abs(coordinate), 1.))
            if (abs(normal[axis] * sign - (2*side-1)) <= 1e-12
                    and all(abs(normal[k]) <= 1e-12 for k in range(3) if k != axis)
                    and abs(origin[axis]-coordinate) <= margin):
                return axis, side
    return None


def reconcile(fragments, mapped, low, high, volume_tolerance):
    """Return retained native solids and original indices only for a complete, unambiguous cover."""
    membership = defaultdict(list)
    representations = {}
    per_cell = []
    for index, shape in enumerate(fragments):
        keys = set()
        for face in faces(shape):
            key = hash(face.Oriented(TopAbs_FORWARD))
            if key in representations and not representations[key].IsSame(face):
                return None, "Native face identity collision."
            representations[key] = face
            keys.add(key)
            membership[key].append((index, face.Orientation()))
        per_cell.append(keys)
    solids = {i for indices in mapped for i in indices}
    exterior = set()
    wall_areas = defaultdict(list)
    for key, members in membership.items():
        if len(members) != 1:
            continue
        face = representations[key]
        side = box_side(face, low, high)
        if side is None or members[0][1] not in (TopAbs_FORWARD, TopAbs_REVERSED):
            return None, "A singly incident face does not belong to the oriented enclosure wall."
        exterior.add(members[0][0])
        properties = GProp_GProps()
        BRepGProp.SurfaceProperties_s(face, properties)
        wall_areas[side].append(properties.Mass())
    for axis in range(3):
        target = math.prod(high[k]-low[k] for k in range(3) if k != axis)
        for side in (0, 1):
            if not math.isclose(math.fsum(wall_areas[axis, side]), target, rel_tol=volume_tolerance):
                return None, "The six complete enclosure walls cannot be identified."

    required = solids | exterior
    orientations = {TopAbs_FORWARD, TopAbs_REVERSED}
    while True:
        count = len(required)
        for members in membership.values():
            for normal, opposite in ((TopAbs_FORWARD,TopAbs_REVERSED), (TopAbs_REVERSED,TopAbs_FORWARD)):
                if any(i in required and direction == normal for i, direction in members):
                    partners = {i for i, direction in members if direction == opposite}
                    if len(partners) == 1:
                        required.update(partners)
        if len(required) == count:
            break
    redundant = sorted(set(range(len(fragments)))-required)
    if not redundant:
        return None, "No redundant fluid envelope has a unique native incidence proof."
    for index in redundant:
        if not per_cell[index] or any(
                not orientations.issubset({o for i, o in membership[k] if i in required})
                for k in per_cell[index]):
            return None, "An optional fluid fragment has a face without two required opposite owners."

    embedded = defaultdict(set)
    for key, members in membership.items():
        if len(members) == 1:
            continue
        boundary = [(i,o) for i,o in members if i in required and o in orientations]
        if len(boundary) != 2 or {o for _,o in boundary} != orientations or boundary[0][0] == boundary[1][0]:
            return None, "The retained interior faces do not have exactly two distinct, opposite owners."
        for index, orientation in members:
            if index not in required or orientation in orientations:
                continue
            if index not in exterior-solids or orientation != TopAbs_INTERNAL or any(i not in solids for i,_ in boundary):
                return None, "A remaining embedded face is not a proved solid-to-solid interface inside fluid."
            embedded[index].add(key)
    builder = BRep_Builder()
    compound = TopoDS_Compound()
    builder.MakeCompound(compound)
    retained = sorted(required)
    updated = []
    for index in retained:
        shape = fragments[index]
        if index in embedded:
            new = TopoDS_Solid()
            builder.MakeSolid(new)
            removed = set()
            for shell in children(shape):
                keys = {hash(f.Oriented(TopAbs_FORWARD)) for f in faces(shell)}
                if not keys.intersection(embedded[index]):
                    builder.Add(new, shell)
                elif shell.ShapeType() == TopAbs_SHELL and keys.issubset(embedded[index]):
                    removed.update(keys)
                else:
                    return None, "The embedded faces cannot be separated as whole existing shells."
            if removed != embedded[index]:
                return None, "The candidate would change an unverified embedded face."
            shape = new
        updated.append(shape)
        builder.Add(compound, shape)
    proof = {"removedFluidFragmentIndices0": redundant,
             "removedInternalFaceCount": sum(map(len, embedded.values())),
             "reconstructedFluidIndices0": sorted(embedded),
             "retainedFragmentIndices0": retained, "interiorFaceCount": sum(
                 len(members)>1 for members in membership.values())}
    return (compound, updated, proof), None
