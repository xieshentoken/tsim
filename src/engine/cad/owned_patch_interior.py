"""Independent material witnesses strictly inside a certified source overlap."""
from itertools import product


def source_shapes(original):
    from owned_patch_native import read, solids
    from local_junction_identity import native_signature
    pool = solids(read(original["file"]))
    signatures = [native_signature(shape) for shape in pool]
    ordered = []
    for signature in original["bindings"]:
        matches = [i for i, candidate in enumerate(signatures) if signature == candidate]
        if len(matches) != 1:
            raise ValueError("The actual source lost unique body identity before continuous graft proof recheck.")
        ordered.append(pool[matches[0]])
    return ordered


def overlap_centres(proof, bounds, indices, owner_index, original):
    """Use original trimmed face crossings, independent of the candidate Boolean."""
    from OCP.gp import gp_Pnt, gp_Dir, gp_Lin
    from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
    if proof["method"] == "native-four-half-prism-source-enclosure-v1":
        raise ValueError("Native enclosure v1 must be recomputed with complete source edge/vertex tolerance exclusion (v2).")
    if proof["method"] == "native-four-half-prism-source-enclosure-v2":
        from owned_box_enclosure import validate
        from OCP.BRepClass3d import BRepClass3d_SolidClassifier
        from OCP.TopAbs import TopAbs_IN
        validate(proof, indices, bounds)
        if owner_index not in indices:
            raise ValueError("The overlap owner does not belong to the verified native source pair.")
        bodies = source_shapes(original)
        classifiers = [BRepClass3d_SolidClassifier(bodies[index]) for index in indices]
        plane = proof["basePlane"]
        ref, sy, sz = plane["referencePointMm"], plane["slopeY"], plane["slopeZ"]
        points = []
        for a, b in product((.13, .37, .5, .63, .87), repeat=2):
            y = bounds[1]+a*(bounds[4]-bounds[1])
            z = bounds[2]+b*(bounds[5]-bounds[2])
            leaves = [leaf for leaf in proof["leaves"] if leaf["yzBoundsMm"][0] <= y <= leaf["yzBoundsMm"][2] and leaf["yzBoundsMm"][1] <= z <= leaf["yzBoundsMm"][3]]
            if not leaves:
                raise ValueError("An interior ownership probe lies outside the complete native enclosure tiling.")
            base = ref[0]+sy*(y-ref[1])+sz*(z-ref[2])
            # A shared subdivision edge belongs to each closed half-prism.
            # One complete certificate suffices; different valid interior
            # intervals need not have a common intersection.
            lo = base+leaves[0]["certificates"]["Uc"]["offsetMm"]
            hi = base+leaves[0]["certificates"]["Lh"]["offsetMm"]
            if not bounds[0] < lo < hi < bounds[3]:
                raise ValueError("The independent half-prism bounds have no strict interior overlap at this probe.")
            point = [(lo+hi)/2,y,z]
            for classifier in classifiers:
                classifier.Perform(gp_Pnt(*point), 1e-10)
                if classifier.State() != TopAbs_IN:
                    raise ValueError("An independent half-prism interior probe is not inside both original CAD materials.")
            points.append(point)
        return points
    if proof["method"] == "analytic-planar-source-boxes-v1":
        boxes = proof["sourceBoxesMm"]
        owner = indices.index(owner_index)
        interval = (boxes[1-owner][0], boxes[owner][3])
        faces = []
    else:
        from contact_curved_patch import face_at
        patch, = proof["patches"]
        bodies = source_shapes(original)
        faces = []
        for index, number in zip(indices, patch["faceIndices"], strict=True):
            hit = IntCurvesFace_ShapeIntersector()
            hit.Load(face_at(bodies[index], number), 1e-10)
            faces.append(hit)
    mid_x = (bounds[0]+bounds[3])/2
    points = []
    for a, b in product((.13, .37, .5, .63, .87), repeat=2):
        y, z = [bounds[k]+f*(bounds[k+3]-bounds[k]) for k, f in ((1, a), (2, b))]
        if faces:
            axis = gp_Lin(gp_Pnt(mid_x, y, z), gp_Dir(1, 0, 0))
            crossings = []
            for hit in faces:
                hit.Perform(axis, bounds[0]-mid_x, bounds[3]-mid_x)
                if not hit.IsDone() or hit.NbPnt() != 1:
                    raise ValueError("An interior ownership probe has no unique crossing on each proven source face.")
                crossings.append(hit.Pnt(1).X())
            # The curved proof establishes a positive-X outward normal for
            # the first source face and a negative-X normal for the second.
            interval = crossings[1], crossings[0]
        if not bounds[0] < interval[0] < interval[1] < bounds[3]:
            raise ValueError("An interior ownership probe does not cross the certified source overlap.")
        points.append([(interval[0]+interval[1])/2, y, z])
    return points
