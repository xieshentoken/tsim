"""Prepare an approved support ribbon after a native solid Boolean fails."""

from reconstruction_exchange_chart import balance_bspline_chart
from reconstruction_natural import NaturalCut
from reconstruction_natural_progress import directional_progress
from reconstruction_natural_rays import verify_chart
from reconstruction_natural_recipe import ribbon_lineage
from reconstruction_natural_ribbon import assemble_natural_ribbon
from reconstruction_stock_point_corner import point_corners, rebuild_measured_point_corner
from worker_progress import progress


def verify_reconstructed_signed_rays(candidate, request, receipts):
    charts = request["charts"]
    total = sum(len(chart["rays"]) for chart in charts)
    report = directional_progress("verify-reconstructed-signed-rays", request["bodyIndices"])
    report(0, total)
    count, checks = 0, []
    for chart, source in zip(charts, receipts, strict=True):
        def report_chart(completed, _total):
            if completed:
                report(count + completed, total)

        checks.append(verify_chart(candidate, request, chart, source, report=report_chart))
        count += len(chart["rays"])
    return tuple(checks)


def recover_natural_ribbon(originals, staged, request, receipts, lineage, protected):
    """Use only scoped native faces and regenerate physical curves from source hints."""
    retained, trimmed = request["bodyIndices"]
    source_maps, generated_maps, effective_faces = lineage
    keep, trim = ribbon_lineage(request, source_maps, generated_maps, effective_faces)
    lineage_receipt = [{"sourceFaceIndices": recipe["sourceFaceIndices"], "nativeFaceIndex": index}
                       for recipe, index in zip(request["atlas"]["guides"], trim["guides"], strict=True)]
    progress("reconstruction-natural-interface", bodyIndices=request["bodyIndices"], method="signed-native-ribbon",
             matchedGuides=lineage_receipt)
    owner = staged[retained]
    trim_shape = staged[trimmed]
    corners = [item for item in point_corners(owner, protected)
               if item.face == keep["side"] and item.retained_face == keep["carrier"]]
    proof = {"guideLineage": lineage_receipt}
    if len(corners) > 1:
        raise ValueError("The natural ribbon's physical retained corner is ambiguous.")
    if corners:
        corner = corners[0]
        scoped = {corner.face, corner.retained_face, *corner.outside_faces}
        if not scoped <= effective_faces[retained]:
            raise ValueError("The physical retained corner involves an unapproved frozen support.")
        owner, corner_proof = rebuild_measured_point_corner(owner, corner)
        keep = {role: corner_proof["faceIndexMap"][i] for role, i in keep.items()}
        proof["retainedCorner"] = {key: value for key, value in corner_proof.items() if not key.endswith("IndexMap")}

    ribbon = assemble_natural_ribbon(owner, trim_shape, request, request["atlas"], keep, trim,
                                     frozen_trimming=originals[trimmed])
    repaired, balance = balance_bspline_chart(ribbon.trimmed, ribbon.balanced_face_index)
    candidate = staged.copy()
    candidate[retained], candidate[trimmed] = owner, repaired
    checks = verify_reconstructed_signed_rays(candidate, request, receipts)
    checked = NaturalCut(ribbon.duplicate, ribbon.patches, ribbon.removed_mm3, checks,
                         ribbon.selected_contour_domains, "signed-native-ribbon",
                         tuple(request["atlas"]["patchWitnessUv"]))
    proof.update(removedVolumeMm3=ribbon.removed_mm3, chartBalance=balance,
                 duplicateWitnesses=ribbon.physical_duplicate_rays, anchorCustody=ribbon.anchor_receipt,
                 contactFaceCount=len(ribbon.patches), retainedFaceLineage=keep,
                 trimmedFaceLineage={**trim, "allowed": sorted(trim["allowed"])}, signedSourceRays=checks)
    return owner, repaired, checked, proof
