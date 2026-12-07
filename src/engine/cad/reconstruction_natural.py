"""Cut only an approved, measured connected material overlap on native supports."""

from dataclasses import dataclass
import math

from OCP.BOPAlgo import BOPAlgo_COMMON, BOPAlgo_CUT
from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID

from assembly_repair import VOLUME_MM3, solid_mass, tolerance_limit, valid
from assembly_step import AREA_MM2, subshapes, surface_area
from reconstruction_natural_contact import readback_ribbon_patches
from reconstruction_natural_rays import verify_chart
from reconstruction_protection import (
    TOLERANCE_ROUNDOFF_MM, contact_patches, enforce_cut_tolerances, equivalent_patches,
)
from reconstruction_rays import AXES, classifiers, states_at


@dataclass(frozen=True)
class NaturalCut:
    component: object
    patches: tuple
    volume: float
    native_checks: tuple
    changed_faces: tuple
    method: str = "connected-native-common"
    patch_witnesses: tuple = ()


def _overlap_witnesses(request):
    points = []
    for chart in request["charts"]:
        axis = AXES[chart["axis"]]
        for ray in chart["rays"]:
            if ray["sign"] == "overlap":
                xyz = list(ray["pointMm"])
                xyz[axis] = math.fsum(ray["sourceCrossingsMm"]) / 2
                points.append(xyz)
    return points


def _unique_component(overlap, request, approaches):
    pieces = subshapes(overlap, TopAbs_SOLID)
    targets = classifiers(pieces, range(len(pieces)))
    points = [*_overlap_witnesses(request), *approaches]
    if not pieces or not points:
        raise ValueError("The approved natural contour has no exact positive material component.")
    locations = []
    for xyz in points:
        states = states_at(targets, xyz)
        if states.count("inside") != 1 or "unresolved" in states:
            raise ValueError("A measured original penetration does not identify one exact natural overlap.")
        locations.append(states.index("inside"))
    if len(set(locations)) != 1:
        raise ValueError("The approved natural contour does not identify one connected material component.")
    return pieces[locations[0]]


def apply_natural_interface(staged, request, sources, face_lineage, boolean, *, approaches=()):
    """Recover the true natural boundary from the selected solids. No clipping box is used."""
    keep, trim = request["bodyIndices"]
    owner, original = staged[keep], staged[trim]
    common = boolean(BOPAlgo_COMMON, owner, original, "Source-bound natural contour", with_history=True)
    component = _unique_component(common.Shape(), request, approaches)
    if not all(valid(component)):
        raise ValueError("The measured natural overlap is not one exact closed solid.")
    component, common_checked, common_restored = enforce_cut_tolerances(common, (owner, original), component)
    volume = solid_mass(component, "Source-bound natural overlap")
    if volume <= 0:
        raise ValueError("The measured natural overlap has no positive material volume.")

    op = boolean(BOPAlgo_CUT, original, component, "Authorized natural contour cut", with_history=True)
    pieces = subshapes(op.Shape(), TopAbs_SOLID)
    if len(pieces) != 1 or not all(valid(pieces[0])):
        raise ValueError("The approved natural contour did not leave one exact solid.")
    changed = tuple(i for i, face in enumerate(subshapes(original, TopAbs_FACE), 1)
                    if op.IsDeleted(face) or not op.Modified(face).IsEmpty())
    if not changed or not set(changed) <= set(face_lineage[trim]):
        raise ValueError("The actual connected contour intersects an unapproved trimmed source face.")
    repaired, checked, restored = enforce_cut_tolerances(op, (original, component), pieces[0])
    if any(a > b + TOLERANCE_ROUNDOFF_MM for a, b in zip(tolerance_limit(repaired), tolerance_limit(original))):
        raise ValueError("The approved natural contour increases the trimmed occurrence's native limits.")

    removed = solid_mass(boolean(BOPAlgo_CUT, original, repaired, "Measured natural material loss"), "Measured natural material loss")
    additional = solid_mass(boolean(BOPAlgo_CUT, repaired, original, "Natural contour material addition"), "Natural contour material addition")
    outside = solid_mass(boolean(BOPAlgo_CUT, component, owner, "Natural contour outside its retained owner"),
                         "Natural contour outside its retained owner")
    if abs(removed - volume) > VOLUME_MM3 or additional or outside:
        raise ValueError("The natural cut could not prove removal of just the bounded duplicate material.")

    patches, _ = contact_patches(component, repaired, {}, boolean)
    if not patches:
        raise ValueError("The actual natural overlap did not leave a positive shared native boundary.")
    for patch in patches:
        _verify_retained_face(patch, owner, face_lineage[keep], boolean)
    trial = staged.copy()
    trial[trim] = repaired
    native_checks = tuple(verify_chart(trial, request, chart, receipt)
                          for chart, receipt in zip(request["charts"], sources, strict=True))
    return repaired, NaturalCut(component, tuple(patches), removed, native_checks,
                                (changed, common_checked + checked, common_restored + restored))


def _verify_retained_face(patch, owner, face_indices, boolean):
    # The patch is computed from the measured positive component. Confirm its
    # actual support belongs to allowed retained faces, including subdivisions.
    matches = []
    for i, face in enumerate(subshapes(owner, TopAbs_FACE), 1):
        if i in face_indices:
            section = boolean(BOPAlgo_COMMON, patch.face, face, "Natural retained support ancestry")
            matches.append(surface_area(section))
    if not matches or abs(math.fsum(matches) - patch.area) > AREA_MM2 * len(matches):
        raise ValueError("The positive new interface is outside the approved retained source supports.")


def verify_natural_interface(current, request, sources, cut, boolean):
    _, trim = request["bodyIndices"]
    if cut.method == "signed-native-ribbon":
        # Complete exact BRep exchange, native edge correspondence and tolerance
        # checks have already passed on both finished solids. Confirm that each
        # certified atlas face has a unique physical match in the normal reader.
        patches = readback_ribbon_patches(current[trim], cut.patches, cut.patch_witnesses)
    else:
        patches, _ = contact_patches(cut.component, current[trim], {}, boolean)
        if not equivalent_patches(cut.patches, patches, boolean):
            raise ValueError("Fresh STEP changed the source-bound natural contact.")
        if solid_mass(boolean(BOPAlgo_COMMON, cut.component, current[trim], "Fresh natural overlap removal"),
                      "Fresh natural overlap removal"):
            raise ValueError("Fresh STEP reintroduced overlap in the approved natural component.")
    charts = [verify_chart(current, request, chart, receipt)
              for chart, receipt in zip(request["charts"], sources, strict=True)]
    return {"bodyIndices": request["bodyIndices"], "removedVolumeMm3": cut.volume,
            "afterFaceCount": len(patches), "afterAreaMm2": math.fsum(p.area for p in patches),
            "charts": charts, "method": cut.method}

