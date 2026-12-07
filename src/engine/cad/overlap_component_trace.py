"""Prove a positive-volume overlap path across two bounded source windows.

Each window is freshly certified on the hashed original BREP. A common native
face pair, exact shared YZ area and one-to-one union charts establish an actual
overlap intersection. Neither face adjacency nor two sampled IN points alone
establishes this connection. Component closure is never inferred here.
"""
import hashlib
import math
from pathlib import Path
import re
from collections.abc import Mapping


def _sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def prove_window_link(source_brep, first, second, *, source_step):
    """Recheck two exact source-patch documents and return a bounded connection.

    Documents have the existing exact-rational curved-source-patch contract
    and exactly one patch each. Distinct support pairs require an additional
    shared-boundary proof and are deliberately rejected by this finite method.
    """
    from contact_bernstein import rational, outward, projected_graph_bounds
    from contact_curved_patch import certify_patch, face_at
    from contact_source_surface import source_surface
    from owned_patch_native import read, solids

    path = Path(source_brep)
    step = Path(source_step)
    before = _sha(path)
    documents = (first, second)
    if (any(not isinstance(doc, Mapping) for doc in documents)
            or any(not isinstance(doc.get("sourceSha256"), str)
                   or re.fullmatch(r"[a-f0-9]{64}", doc["sourceSha256"]) is None for doc in documents)):
        raise ValueError("Overlap windows need explicit original source identities.")
    if (any(doc.get("method") != "exact-rational-bernstein-curved-source-patch-v1"
            or doc.get("sourceBrepSha256") != before or len(doc.get("patches", [])) != 1
            for doc in documents)
            or first.get("sourceSha256") != second.get("sourceSha256")):
        raise ValueError("Overlap windows need the same actual source BREP and STEP identities.")
    if _sha(step) != first["sourceSha256"]:
        raise ValueError("The actual original STEP differs from the overlap source certificates.")
    requested = [doc["patches"][0] for doc in documents]
    indices, face_indices = requested[0]["bodyIndices"], requested[0]["faceIndices"]
    if (len(indices) != 2 or len(set(indices)) != 2 or len(face_indices) != 2
            or any(p.get("bodyIndices") != indices or p.get("faceIndices") != face_indices for p in requested)):
        raise ValueError("A connection across distinct native support pairs needs a separately proved boundary transition.")
    pool = solids(read(path))
    if any(type(i) is not int or not 0 <= i < len(pool) for i in indices):
        raise ValueError("Overlap source body indices leave the bound original assembly.")
    fresh = []
    for patch in requested:
        square = patch.get("requestedYzSquare", {})
        side = square.get("sideMm")
        caps = patch.get("twoOwnerUnionCoversRequestedBox", {}).get("halfWidthsMm", [])
        rectangles = patch.get("chartUvRectangles", [])
        center = patch.get("centreMm", [])
        if (type(side) not in (int, float) or not math.isfinite(side) or not 0 < side <= 50
                or len(caps) != 3 or len(rectangles) != 2 or len(center) != 3
                or any(type(v) not in (int, float) or not math.isfinite(v) for v in center)
                or any(not isinstance(rect, (list, tuple)) or len(rect) != 4
                       or any(type(v) not in (int, float) or not math.isfinite(v) for v in rect)
                       or rect[0] >= rect[1] or rect[2] >= rect[3] for rect in rectangles)
                or any(type(v) not in (int, float) or not math.isfinite(v) or v <= 0 for v in caps)):
            raise ValueError("An overlap window lacks its bounded physical scope and source chart seeds.")
        site = {"label": patch.get("label"), "bodyIndices": indices, "faceIndices": face_indices,
                "centreMm": center, "sideMm": side, "yzSquareSideMm": side,
                "projectionAxis": "x", "geometryMode": "overlap", "divisions": 8,
                "xBoxHalfWidthMm": caps[0],
                "uvSeeds": [[(r[0] + r[1]) / 2, (r[2] + r[3]) / 2] for r in rectangles]}
        certificate = certify_patch(pool, site)
        if (certificate.get("status") != "certified-negative-source-patch"
                or len(certificate.get("trimCertificates", [])) != 2
                or any(t.get("passed") is not True for t in certificate["trimCertificates"])):
            raise ValueError("An overlap window failed fresh source certification: " + str(certificate.get("reason")))
        fresh.append(certificate)
    footprint = []
    for coordinate in (1, 2):
        lo = max(rational(p["centreMm"][coordinate]) - rational(p["requestedYzSquare"]["sideMm"]) / 2 for p in fresh)
        hi = min(rational(p["centreMm"][coordinate]) + rational(p["requestedYzSquare"]["sideMm"]) / 2 for p in fresh)
        if lo >= hi:
            raise ValueError("Certified overlap windows do not share a positive projected area.")
        footprint.append((lo, hi))
    union_charts = []
    for position, (body, ordinal) in enumerate(zip(indices, face_indices)):
        native = face_at(pool[body], ordinal)
        surface = source_surface(native)
        rectangles = [p["chartUvRectangles"][position] for p in fresh]
        rectangle = [min(r[0] for r in rectangles), max(r[1] for r in rectangles),
                     min(r[2] for r in rectangles), max(r[3] for r in rectangles)]
        _, derivatives = surface.derivatives((rational(rectangle[0]) + rational(rectangle[1])) / 2,
                                             (rational(rectangle[2]) + rational(rectangle[3])) / 2)
        jac = [[d[axis] for d in derivatives] for axis in (1, 2)]
        order = (0, 1) if abs(jac[0][0] * jac[1][1]) >= abs(jac[0][1] * jac[1][0]) else (1, 0)
        flips = (jac[0][order[0]] < 0, jac[1][order[1]] < 0)
        bounds = projected_graph_bounds(surface, rectangle, (0, 0, 0), (0, 0), order, flips)
        union_charts.append({"sourceBodyIndex": body, "sourceFaceIndex": ordinal,
                             "uvRectangle": rectangle,
                             "projectionDomain": "untrimmed-source-support-uv-hull",
                             "trimScope": "Both physical windows are independently trim-certified; the support hull supplies only global projection injectivity.",
                             "jacobianMinima": [outward(v) for v in bounds["jacobianMinima"]],
                             "method": "piecewise-strong-monotonicity" if bounds.get("nonC1StrongMonotonicityMinima") else "C1-P-matrix-global-univalence"})
    # Bounds on each full footprint also bound their intersection. Projection
    # univalence on the union ensures that both certificates describe the same
    # two physical X graphs there, rather than disconnected folded sheets.
    thickness = min(-rational(p["integral"]["directedGapBoundsMm"][1]) for p in fresh)
    if thickness <= 0:
        raise ValueError("The shared footprint has no proved strict overlap thickness.")
    area = math.prod(hi - lo for lo, hi in footprint)
    if _sha(path) != before or _sha(step) != first["sourceSha256"]:
        raise ValueError("The original source BREP or STEP changed during overlap tracing.")
    return {"schemaVersion": 1, "sourceSha256": first["sourceSha256"], "sourceBrepSha256": before,
            "sourceStepFile": str(step), "sourceStepIndependentlyHashed": True,
            "bodyIndices": indices, "faceIndices": face_indices,
            "connectedWithinCertifiedUnion": True, "componentEnclosed": False,
            "sharedYzFootprintMm": [[outward(lo), outward(hi, True)] for lo, hi in footprint],
            "sharedProjectedAreaLowerMm2": outward(area),
            "overlapThicknessLowerMm": outward(thickness),
            "sharedOverlapVolumeLowerMm3": outward(area * thickness),
            "unionProjectionCertificates": union_charts, "revalidatedPatches": fresh,
            "scope": "Positive-volume source overlap connection between these two windows only; every unexamined continuation and whole-component closure remain unresolved.",
            "candidateAdopted": False, "engineeringAccepted": False}
