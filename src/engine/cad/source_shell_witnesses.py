"""Strict finite-point evidence for a constructed native material partition."""
import math


def verify(source_shapes, source_regions, fragments, fragment_regions, witnesses):
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.Bnd import Bnd_Box
    from OCP.gp import gp_Pnt
    from OCP.TopAbs import TopAbs_IN, TopAbs_ON, TopAbs_OUT

    def prepare(shapes, regions):
        result = []
        if len(shapes) != len(regions):
            raise ValueError("Native witness shape and material inventories must match exactly.")
        for index, (shape, names) in enumerate(zip(shapes, regions)):
            box = Bnd_Box()
            BRepBndLib.Add_s(shape, box, False)
            if box.IsVoid() or box.IsOpen():
                raise ValueError("Native material witnesses require finite conservative CAD bounds.")
            result.append((index, BRepClass3d_SolidClassifier(shape), names,
                           box.CornerMin().Coord(), box.CornerMax().Coord()))
        return result

    source = prepare(source_shapes, [[region] for region in source_regions])
    candidate = prepare(fragments, fragment_regions)
    conflicts = [{"group": group, "fragmentIndex": index, "regions": names}
                 for group, regions in (("source", [[region] for region in source_regions]), ("candidate", fragment_regions))
                 for index, names in enumerate(regions)
                 if len(names) != 1 or any(not isinstance(name, str) or not name for name in names)]

    def classify(prepared, point):
        inside, boundary = set(), set()
        inside_fragments, boundary_fragments, unknown_fragments = [], [], []
        for index, classifier, names, low, high in prepared:
            if any(v < lo-1e-8 or v > hi+1e-8 for v, lo, hi in zip(point, low, high)):
                continue
            try:
                classifier.Perform(gp_Pnt(*point), 1e-8)
                state = classifier.State()
            except Exception as error:
                unknown_fragments.append({"fragmentIndex": index, "regions": names, "reason": f"{type(error).__name__}: {error}"})
                continue
            if state == TopAbs_IN:
                inside.update(names)
                inside_fragments.append({"fragmentIndex": index, "regions": names})
            elif state == TopAbs_ON:
                boundary.update(names)
                boundary_fragments.append({"fragmentIndex": index, "regions": names})
            elif state != TopAbs_OUT:
                unknown_fragments.append({"fragmentIndex": index, "regions": names, "state": str(state)})
        return {"inside": sorted(inside), "boundary": sorted(boundary),
                "insideFragmentCount": len(inside_fragments), "insideFragments": inside_fragments,
                "boundaryFragmentCount": len(boundary_fragments), "boundaryFragments": boundary_fragments,
                "unknownFragmentCount": len(unknown_fragments), "unknownFragments": unknown_fragments}

    rows = []
    for witness in witnesses:
        point = witness["point"]
        if len(point) != 3 or any(isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x) for x in point):
            raise ValueError("Partition material witnesses require three finite coordinates in millimetres.")
        original, actual = classify(source, point), classify(candidate, point)
        passed = (not conflicts and not original["unknownFragments"] and not actual["unknownFragments"] and
                  not original["boundary"] and not actual["boundary"] and
                  original["inside"] == sorted(witness["sourceRegions"]) and
                  original["insideFragmentCount"] == len(witness["sourceRegions"]) and
                  actual["insideFragmentCount"] == 1 and
                  actual["inside"] == [witness["expectedRegion"]])
        rows.append({"label": witness["label"], "pointMm": point, "source": original,
                     "candidate": actual, "expectedRegion": witness["expectedRegion"],
                     "expectedSourceRegions": sorted(witness["sourceRegions"]), "passed": passed})
    return {"method": "occt-native-IN-ON-OUT", "classificationToleranceMm": 1e-8,
            "checkedPoints": len(rows), "mappingConflicts": conflicts,
            "passed": not conflicts and all(row["passed"] for row in rows), "rows": rows,
            "coverage": "Explicit finite witnesses only; not a whole-volume or whole-interface exclusivity proof."}
