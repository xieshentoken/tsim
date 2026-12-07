"""Recheck the reviewed common material and source protections at STEP readback."""
from OCP.BOPAlgo import BOPAlgo_COMMON
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE

from assembly_repair import solid_mass
from assembly_step import AREA_MM2, LENGTH_MM, VOLUME_MM3, bounds, near, overlaps_bounds, subshapes, surface_area, vectors_near
from local_overlap import common_components, nearby_entities
from reconstruction_planar_contact import require_planar_contact_supports, verify_approved_contact
from reconstruction_protection import required_contact, require_unbroken_gaps, validate, verify_occupancy
from reconstruction_reference_gap import measure_reference_source, verify_reference_gap


def _extent(component):
    box = component["boundsMm"]
    return (*box["min"], *box["max"])


def _length(shape):
    properties = GProp_GProps()
    BRepGProp.LinearProperties_s(shape, properties)
    return properties.Mass()


def _locked_entities(trim, manifest):
    locks = manifest["protectedTrim"]
    for key, kind, measure, tol in (("faceIndices", TopAbs_FACE, surface_area, AREA_MM2),
                                    ("edgeIndices", TopAbs_EDGE, _length, LENGTH_MM)):
        if not locks[key]:
            continue
        items = subshapes(trim, kind)
        for index in locks[key]:
            if not 1 <= index <= len(items):
                raise ValueError(f"The reviewed protected {key} index {index} is absent on the source solid.")
            yield key, index, kind, items[index - 1], measure, tol


def prepare(manifest, originals, indices, full, removed, boolean):
    pending = common_components(full)
    if not near(removed, manifest["volumeMm3"], VOLUME_MM3):
        raise ValueError("The native common volume differs from the reviewed measurement.")
    for before in manifest["components"]:
        matches = [i for i, after in enumerate(pending)
                   if near(before["volumeMm3"], after["volumeMm3"], VOLUME_MM3)
                   and vectors_near(_extent(before), _extent(after), LENGTH_MM)]
        if len(matches) != 1:
            raise ValueError("The native common components differ from the reviewed locations or volumes.")
        pending.pop(matches[0])
    if pending:
        raise ValueError("The native result includes unreviewed common components.")

    trim_index = indices[1]
    trim = originals[trim_index]
    nearby = nearby_entities(trim, manifest["components"])
    locks = list(_locked_entities(trim, manifest))
    for key, index, *_ in locks:
        if index in nearby[key]:
            raise ValueError(f"The measured cut reaches protected {key} index {index} of body {trim_index}.")
    extents = [_extent(component) for component in manifest["components"]]
    for i, shape in enumerate(originals):
        if i in indices or not any(overlaps_bounds(extent, bounds(shape)) for extent in extents):
            continue
        shared = boolean(BOPAlgo_COMMON, full, shape, "Third-body material protection")
        if solid_mass(shared, "Third-body material protection") > 0:
            raise ValueError(f"The measured removal contains material also occupied by body {i}.")

    obs = manifest["observations"]
    validate(obs, len(originals), indices)
    contacts = []
    for row in obs.get("contacts", []):
        patches, faces = required_contact(originals, row, boolean)
        require_planar_contact_supports(originals, row, faces)
        contacts.append((row, patches))
    references = [(row, measure_reference_source(originals, row)) for row in obs.get("referenceGaps", [])]
    return locks, contacts, references


def verify(manifest, prepared, originals, current, trim_index, boolean):
    locks, contacts, references = prepared
    faces_and_edges = {}
    for key, index, kind, original, measure, tol in locks:
        if kind not in faces_and_edges:
            faces_and_edges[kind] = [(item, bounds(item)) for item in subshapes(current[trim_index], kind)]
        extent, size = bounds(original), measure(original)
        matches = 0
        for item, box in faces_and_edges[kind]:
            if not vectors_near(extent, box, LENGTH_MM) or not near(size, measure(item), tol):
                continue
            common = boolean(BOPAlgo_COMMON, original, item, "Protected native boundary readback")
            if near(size, measure(common), tol):
                matches += 1
        if matches != 1:
            raise ValueError(f"STEP readback did not uniquely preserve {key} index {index} of body {trim_index}.")
    for row, patches in contacts:
        verify_approved_contact(current, row, patches, boolean)
    for row, source in references:
        verify_reference_gap(current, row, source)
    obs = manifest["observations"]
    for row in obs.get("gaps", []):
        require_unbroken_gaps(originals, current, row)
    verify_occupancy(originals, current, obs.get("occupancy", []))
