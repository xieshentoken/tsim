"""Source-bound contact, directional clearance and material ownership checks."""

from dataclasses import dataclass
import math

from OCP.BOPAlgo import BOPAlgo_COMMON, BOPAlgo_CUT
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.GeomAbs import GeomAbs_Plane
from OCP.Precision import Precision
from OCP.gp import gp_Pnt
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopoDS import TopoDS

from assembly_repair import solid_mass, tolerance_limit, valid, verify_ownership
from assembly_step import AREA_MM2, bounds, overlaps_bounds, subshapes, surface_area
from cad_validity import indexed
from reconstruction_natural_rays import overlap_contains, reference_approach_matches, validate_natural
from reconstruction_rays import AXES, RAY_ROUNDOFF_MM, STATES, classifiers, measure_rays, states_at


CONTACT_ROUNDOFF_MM = 1e-8
TOLERANCE_ROUNDOFF_MM = 1e-12


@dataclass
class ContactPatch:
    bounds: tuple
    area: float
    face: object


class LocalToleranceError(ValueError):
    pass


def number(value, label, *, positive=False):
    if type(value) not in (int, float) or not math.isfinite(value) or positive and value <= 0:
        raise ValueError(f"{label} requires a finite {'positive ' if positive else ''}number.")
    return value


def point(values):
    if not isinstance(values, list) or len(values) != 3:
        raise ValueError("A protection coordinate must contain three values in mm.")
    return tuple(number(v, "Protection coordinate") for v in values)


def window(b):
    lo, hi = point(b["min"]), point(b["max"])
    if any(a >= b for a, b in zip(lo, hi)):
        raise ValueError("An approved overlap window requires ordered bounds.")
    return lo, hi


def bounded(rows, limit, label):
    if not isinstance(rows, list) or len(rows) > limit:
        raise ValueError(f"Expected at most {limit} {label}.")
    return rows


def ordered_interval(row, low, high):
    lower, upper = number(row[low], low, positive=True), number(row[high], high, positive=True)
    if lower > upper:
        raise ValueError(f"{low} cannot exceed {high}.")
    return lower, upper


def pair(row, count, indices):
    values = row["bodyIndices"]
    if (not isinstance(values, list) or len(values) != 2 or
            any(type(i) is not int or not 0 <= i < count for i in values) or
            values[0] == values[1] or not set(values).intersection(indices)):
        raise ValueError("A protection must name distinct existing bodies and include a selected body.")
    return tuple(values)


def _referenced_separation(row, ray):
    if ray.keys() != {"pointMm", "halfLengthMm", "sourceCrossingsMm"}:
        raise ValueError("Unexpected fields in a referenced clearance sample.")
    coordinate = point(ray["pointMm"])[AXES[row["axis"]]]
    span = number(ray["halfLengthMm"], "Directional ray half-length", positive=True)
    crossings = ray["sourceCrossingsMm"]
    if not isinstance(crossings, dict) or crossings.keys() != {"other", "authority", "conflict"}:
        raise ValueError("A referenced clearance requires three bound source crossings.")
    if any(abs(number(value, "Referenced source crossing") - coordinate) >= span for value in crossings.values()):
        raise ValueError("A referenced crossing must lie inside its sample segment.")
    if abs(crossings["authority"] - crossings["conflict"]) <= RAY_ROUNDOFF_MM:
        raise ValueError("A referenced clearance requires distinct approved source-face crossings.")
    difference = crossings["authority"] - crossings["other"]
    return difference if row["bodyIndices"][1] == row["authorityBodyIndex"] else -difference


def _reference_junction(row):
    junction = row["junction"]
    if not isinstance(junction, dict) or junction.keys() - {"nearZero"} != {"approach", "zero", "departure"}:
        raise ValueError("A referenced junction requires an approach, zero and departure station.")
    approaching, zero, departing = (_referenced_separation(row, junction[k]) for k in ("approach", "zero", "departure"))
    if not (approaching < -RAY_ROUNDOFF_MM and abs(zero) <= RAY_ROUNDOFF_MM and departing > RAY_ROUNDOFF_MM):
        raise ValueError("The bound reference junction must bracket a measured geometric zero.")
    if "nearZero" in junction and abs(_referenced_separation(row, junction["nearZero"])) > Precision.Confusion_s():
        raise ValueError("The additional reference junction sample is outside native near-zero resolution.")


def validate(protection, count, indices):
    if (not isinstance(protection, dict) or
            protection.keys() - {"contacts", "gaps", "referenceGaps", "occupancy", "overlapWindows", "naturalInterfaces"}):
        raise ValueError("Invalid reconstruction protection request.")
    adjacent = set()
    ownership_changes = []
    for key, limit in (("contacts", 64), ("gaps", 32), ("referenceGaps", 32),
                       ("occupancy", 512), ("overlapWindows", 8), ("naturalInterfaces", 8)):
        for row in bounded(protection.get(key, []), limit, key):
            ids = pair(row, count, indices)
            if key == "occupancy":
                point(row["pointMm"])
                if (not isinstance(row["states"], list) or len(row["states"]) != 2 or
                        any(state not in STATES.values() for state in row["states"])):
                    raise ValueError("Material probes require two resolved inside/outside states.")
                if "candidateStates" in row and row["candidateStates"] != row["states"]:
                    ownership_changes.append(row)
                continue
            adjacent.add(frozenset(ids))
            if key == "naturalInterfaces":
                validate_natural(row, ids, indices)
                for approach in row.get("referenceApproaches", []):
                    single = {**row, "referenceApproaches": [approach]}
                    if sum(reference_approach_matches(single, reference) for reference in protection.get("referenceGaps", [])) != 1:
                        raise ValueError("A natural contour approach does not identify one approved signed reference junction.")
                continue
            if key == "contacts":
                if "axis" in row or "positionMm" in row:
                    if row.get("axis") not in AXES:
                        raise ValueError("A planar contact axis must be x, y, or z.")
                    number(row["positionMm"], "Protected contact position")
                if "expectedFaceCount" in row and (type(row["expectedFaceCount"]) is not int or row["expectedFaceCount"] < 1):
                    raise ValueError("A protected contact count must be a positive integer.")
                if "expectedAreaMm2" in row:
                    number(row["expectedAreaMm2"], "Protected contact area", positive=True)
                continue
            if row["axis"] not in AXES or not bounded(row["rays"], 128, "directional ray samples"):
                raise ValueError("Directional preservation requires an axis and at least one ray.")
            if key in ("gaps", "referenceGaps"):
                ordered_interval(row, "minSeparationMm", "maxSeparationMm")
                lo = hi = None
                if key == "referenceGaps":
                    if row.keys() - {"junction"} != {"bodyIndices", "axis", "rays", "minSeparationMm", "maxSeparationMm",
                                                    "authorityBodyIndex", "authoritativeFaceIndex", "conflictingFaceIndex"}:
                        raise ValueError("Unexpected fields in a referenced clearance.")
                    authority = row["authorityBodyIndex"]
                    faces = (row["authoritativeFaceIndex"], row["conflictingFaceIndex"])
                    if (type(authority) is not int or authority not in ids or authority not in indices or
                            any(type(face) is not int or face < 1 for face in faces) or faces[0] == faces[1]):
                        raise ValueError("A referenced clearance must name distinct source faces on a selected owner.")
                    if "junction" in row:
                        _reference_junction(row)
            else:
                if not set(ids).issubset(indices):
                    raise ValueError("Both owners of a local overlap must be included in the selected bodies.")
                ordered_interval(row, "minPenetrationMm", "maxPenetrationMm")
                if "rayBodyIndices" in row and set(pair({"bodyIndices": row["rayBodyIndices"]}, count, indices)) != set(ids):
                    raise ValueError("The directed overlap ray requires the same two material owners.")
                lo, hi = window(row["boundsMm"])
            for ray in row["rays"]:
                coordinate = point(ray["pointMm"])
                number(ray["halfLengthMm"], "Directional ray half-length", positive=True)
                if key == "referenceGaps":
                    clearance = _referenced_separation(row, ray)
                    if (clearance <= 0 or
                            not row["minSeparationMm"] - RAY_ROUNDOFF_MM <= clearance <= row["maxSeparationMm"] + RAY_ROUNDOFF_MM):
                        raise ValueError("The authoritative source crossing must define an approved positive clearance.")
                if lo and any(not a < p < b for a, p, b in zip(lo, coordinate, hi)):
                    raise ValueError("An overlap ray origin must lie inside its approved window.")
    for row in ownership_changes:
        owners = row["bodyIndices"]
        if row["states"] != ["inside", "inside"] or row["candidateStates"] not in (
                ["inside", "outside"], ["outside", "inside"]):
            raise ValueError("An overlap transition must remove exactly one of two measured material owners.")
        if row["candidateStates"][0] == "outside":
            owners = owners[::-1]
        in_window = any(trim["bodyIndices"] == owners and inside_window(row["pointMm"], trim["boundsMm"])
                        for trim in protection.get("overlapWindows", []))
        in_contour = any(trim["bodyIndices"] == owners and overlap_contains(trim, row["pointMm"])
                         for trim in protection.get("naturalInterfaces", []))
        if not in_window and not in_contour:
            raise ValueError("A changed occupancy probe must lie in an approved ownership window or measured natural overlap.")
    return adjacent


def inside_window(coordinate, limits):
    lo, hi = window(limits)
    return all(a < p < b for a, p, b in zip(lo, coordinate, hi))


def face_candidates(shape, row):
    axis = AXES[row["axis"]] if "axis" in row else None
    faces = []
    for i, item in enumerate(subshapes(shape, TopAbs_FACE), 1):
        if axis is not None:
            support = BRepAdaptor_Surface(TopoDS.Face(item), False)
            if support.GetType() != GeomAbs_Plane:
                continue
            plane = support.Plane()
            if (abs(abs(plane.Axis().Direction().Coord()[axis]) - 1) > 1e-12 or
                    abs(plane.Location().Coord()[axis] - row["positionMm"]) > CONTACT_ROUNDOFF_MM):
                continue
        faces.append((i, item, bounds(item)))
    return faces


def contact_patches(first, second, row, boolean, clip=None):
    left, right = [face_candidates(shape, row) for shape in (first, second)]
    if clip is not None:
        box = bounds(clip)
        left, right = [[record for record in side if overlaps_bounds(record[2], box)] for side in (left, right)]
    indices = set(), set()
    measured = []
    for i, f, fb in left:
        for j, g, gb in right:
            if not overlaps_bounds(fb, gb, CONTACT_ROUNDOFF_MM):
                continue
            common = boolean(BOPAlgo_COMMON, f, g, f"Protected contact F{i}/F{j}")
            for patch in subshapes(common, TopAbs_FACE):
                if clip is not None:
                    pieces = subshapes(boolean(BOPAlgo_COMMON, patch, clip, "Local contact clip"), TopAbs_FACE)
                else:
                    pieces = (patch,)
                for piece in pieces:
                    area = surface_area(piece)
                    if not math.isfinite(area) or area <= 0:
                        raise ValueError("A contact verification returned invalid patch area.")
                    measured.append(ContactPatch(bounds(piece), area, piece))
                    indices[0].add(i)
                    indices[1].add(j)
    return measured, indices


def required_contact(shapes, row, boolean):
    patches, indices = contact_patches(*(shapes[i] for i in row["bodyIndices"]), row, boolean)
    area = math.fsum(patch.area for patch in patches)
    if (not patches or "expectedFaceCount" in row and len(patches) != row["expectedFaceCount"] or
            "expectedAreaMm2" in row and not math.isclose(area, row["expectedAreaMm2"], abs_tol=AREA_MM2, rel_tol=0)):
        raise ValueError(f"Protected contact {row['bodyIndices']} does not match the approved patch measurements.")
    return patches, indices


def equivalent_patches(before, after, boolean):
    remaining = list(after)
    for patch in before:
        options = [n for n, other in enumerate(remaining) if abs(other.area - patch.area) <= AREA_MM2
                   and all(abs(a - b) <= CONTACT_ROUNDOFF_MM for a, b in zip(patch.bounds, other.bounds))]
        if len(options) != 1:
            return False
        other = remaining.pop(options[0])
        common = boolean(BOPAlgo_COMMON, patch.face, other.face, "Protected contact coverage")
        area = math.fsum(surface_area(f) for f in subshapes(common, TopAbs_FACE))
        if not math.isfinite(area) or any(abs(p.area - area) > AREA_MM2 for p in (patch, other)):
            return False
    return not remaining


def require_unbroken_gaps(source, candidate, row, face_coverage=None):
    before = measure_rays(source, row, face_coverage)
    after = before if source is candidate else measure_rays(candidate, row)
    expected = ordered_interval(row, "minSeparationMm", "maxSeparationMm")
    for original, revised in zip(before, after):
        amount, original_state, original_hits = original
        current, revised_state, revised_hits = revised
        if (original_state != ["outside", "outside"] or revised_state != original_state or
                not expected[0] - RAY_ROUNDOFF_MM <= amount <= expected[1] + RAY_ROUNDOFF_MM or
                current <= 0 or abs(current - amount) > RAY_ROUNDOFF_MM or
                any(abs(a - b) > RAY_ROUNDOFF_MM for a, b in zip(original_hits, revised_hits))):
            raise ValueError(f"A preserved clearance in {row['bodyIndices']} moved, closed, or is unresolved.")
    return {"bodyIndices": row["bodyIndices"], "sampleCount": len(before),
            "beforeMinMm": min(r[0] for r in before), "beforeMaxMm": max(r[0] for r in before),
            "afterMinMm": min(r[0] for r in after), "afterMaxMm": max(r[0] for r in after)}


def verify_occupancy(source, candidate, rows):
    checks = {}
    for row in rows:
        ids = tuple(row["bodyIndices"])
        if ids not in checks:
            checks[ids] = classifiers(source, ids), classifiers(candidate, ids)
        source_calc, next_calc = checks[ids]
        if (states_at(source_calc, row["pointMm"]) != row["states"] or
                source is not candidate and
                states_at(next_calc, row["pointMm"]) != row.get("candidateStates", row["states"])):
            raise ValueError(f"The material occupancy probe at {row['pointMm']} does not retain its approved owners.")
    return len(rows)


def enforce_cut_tolerances(operation, inputs, result, *, transformed_caps=()):
    kinds = ((TopAbs_FACE, TopoDS.Face), (TopAbs_EDGE, TopoDS.Edge), (TopAbs_VERTEX, TopoDS.Vertex))
    locations = {kind: indexed(result, kind) for kind, _ in kinds}
    casts = dict(kinds)
    factory_tolerance = Precision.Confusion_s()
    inherited, generated = {}, {}
    for ancestor in inputs:
        for kind, cast in kinds:
            for raw in subshapes(ancestor, kind):
                item = cast(raw)
                limit = BRep_Tool.Tolerance_s(item)
                mapped_caps = (get_cap(item) for get_cap in transformed_caps)
                for counterpart in (item, *operation.Modified(item), *mapped_caps):
                    if counterpart.IsNull() or counterpart.ShapeType() != kind:
                        continue
                    position = locations[kind].FindIndex(counterpart)
                    if position:
                        key = kind, position
                        inherited[key] = min(inherited.get(key, limit), limit)
                for produced in operation.Generated(item):
                    child_kind = produced.ShapeType()
                    position = locations[child_kind].FindIndex(produced) if child_kind in locations else 0
                    if position:
                        key = child_kind, position
                        generated[key] = max(generated.get(key, factory_tolerance), limit)
    count = 0
    increases = []
    for kind, found in locations.items():
        for position in range(1, found.Size() + 1):
            key = kind, position
            limit = inherited.get(key, generated.get(key, factory_tolerance))
            shape = casts[kind](found.FindKey(position))
            observed = BRep_Tool.Tolerance_s(shape)
            if observed > limit + TOLERANCE_ROUNDOFF_MM:
                increases.append((shape, limit))
            count += 1
    if increases:
        # OCCT may add a Boolean robustness margin when constructing an otherwise
        # exact boundary. Reimpose the traced budget on a private topology copy.
        copy = BRepBuilderAPI_Copy(result, False, False)
        for original, limit in increases:
            revision = copy.ModifiedShape(original)
            if revision.IsNull() or revision.IsSame(original) or revision.ShapeType() != original.ShapeType():
                raise ValueError("The local Boolean tolerance could not be reset on independent topology.")
            revision.TShape().Tolerance(limit)
            if BRep_Tool.Tolerance_s(casts[revision.ShapeType()](revision)) > limit + TOLERANCE_ROUNDOFF_MM:
                raise ValueError("A local Boolean boundary does not retain its traced tolerance.")
        result = copy.Shape()
        if not all(valid(result)):
            raise LocalToleranceError("The local Boolean cannot pass exact validity at its traced tolerance budget.")
    return result, count, len(increases)


def _cut_owned(shape, owner, lower, upper, boolean):
    op = boolean(BOPAlgo_CUT, shape, owner, "Approved ownership cut", with_history=True)
    solids = subshapes(op.Shape(), TopAbs_SOLID)
    if len(solids) != 1 or not all(valid(solids[0])):
        raise ValueError("The selected ownership cut did not retain one valid solid.")
    result, checked, restored = enforce_cut_tolerances(op, (shape, owner), solids[0])
    if any(n > o + TOLERANCE_ROUNDOFF_MM for o, n in zip(tolerance_limit(shape), tolerance_limit(result))):
        raise ValueError("The local ownership cut increased a native tolerance budget.")
    changed = [f for f in subshapes(shape, TopAbs_FACE) if op.IsDeleted(f) or not op.Modified(f).IsEmpty()]
    if not changed or any(not overlaps_bounds(bounds(f), (*lower, *upper)) for f in changed):
        raise ValueError("The local cut affects a face outside the approved overlap window.")
    return result, len(changed), checked, restored


def approved_overlap(source, row):
    before = measure_rays(source, row)
    expected = ordered_interval(row, "minPenetrationMm", "maxPenetrationMm")
    for gap, states, _ in before:
        if not expected[0] - RAY_ROUNDOFF_MM <= -gap <= expected[1] + RAY_ROUNDOFF_MM or states != ["inside", "inside"]:
            raise ValueError("The frozen STEP does not match the approved penetration measurements.")
    return before


def check_removed_overlap(candidate, row):
    after = measure_rays(candidate, row)
    for gap, _, _ in after:
        if abs(gap) > RAY_ROUNDOFF_MM:
            raise ValueError("The overlap repair did not retain a coincident shared material boundary on every approved ray.")
    return after


def trim_overlap(current, row, boolean):
    first, second = row["bodyIndices"]
    retain, trim = current[first], current[second]
    lower, upper = window(row["boundsMm"])
    clip = BRepPrimAPI_MakeBox(gp_Pnt(*lower), gp_Pnt(*upper)).Shape()
    owner_op = boolean(BOPAlgo_COMMON, retain, clip, "Retained material inside approved window", with_history=True)
    owner, owner_checked, owner_restored = enforce_cut_tolerances(owner_op, (retain, clip), owner_op.Shape())
    local_trim = boolean(BOPAlgo_COMMON, trim, clip, "Trimmed material inside approved window")
    removed = boolean(BOPAlgo_COMMON, local_trim, owner, "Signed penetration in approved window")
    volume = solid_mass(removed, "Signed penetration in approved window")
    if volume <= 0:
        raise ValueError("The approved overlap window has no positive signed material penetration.")
    repaired, modified, checked, restored = _cut_owned(trim, owner, lower, upper, boolean)
    verify_ownership(trim, repaired, owner, clip, boolean, volume)
    return repaired, {"removedVolumeMm3": volume, "modifiedSourceFaceCount": modified,
                      "checkedLocalToleranceEntities": checked + owner_checked,
                      "resetBooleanToleranceEntities": restored + owner_restored}


def verify_trim(source, candidate, row, record, boolean):
    before = approved_overlap(source, row)
    after = check_removed_overlap(candidate, row)
    lower, upper = window(row["boundsMm"])
    clip = BRepPrimAPI_MakeBox(gp_Pnt(*lower), gp_Pnt(*upper)).Shape()
    first, second = row["bodyIndices"]
    patches, _ = contact_patches(candidate[first], candidate[second], {}, boolean, clip=clip)
    if not patches:
        raise ValueError("STEP readback did not retain a shared face inside the approved overlap window.")
    return {**record, "bodyIndices": row["bodyIndices"], "boundsMm": row["boundsMm"], "sampleCount": len(before),
            "beforeMinPenetrationMm": min(-r[0] for r in before), "beforeMaxPenetrationMm": max(-r[0] for r in before),
            "afterMaxSeparationMm": max(abs(r[0]) for r in after), "afterFaceCount": len(patches),
            "afterAreaMm2": math.fsum(p.area for p in patches)}
