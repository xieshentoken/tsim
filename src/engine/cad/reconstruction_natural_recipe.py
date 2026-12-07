"""Validate and resolve source-bound hints for a measured native ribbon."""

import math


def _vector(value, length):
    return (isinstance(value, list) and len(value) == length and
            all(type(n) in (int, float) and math.isfinite(n) for n in value))


def _guide(value, allowed):
    if not isinstance(value, dict) or not isinstance(value.get("sourceFaceIndices"), list):
        return False
    sources = value["sourceFaceIndices"]
    if (not 1 <= len(sources) <= 2 or any(type(i) is not int or i not in allowed for i in sources) or
            len(set(sources)) != len(sources)):
        return False
    if "stations" in value:
        if value.keys() != {"sourceFaceIndices", "fixedUvAxis", "stations"} or value["fixedUvAxis"] not in (0, 1):
            return False
        stations = value["stations"]
        return (isinstance(stations, list) and 3 <= len(stations) <= 4096 and
                all(_vector(row, 5) and row[1] < row[2] for row in stations) and
                all(a[0] < b[0] for a, b in zip(stations, stations[1:])))
    return (value.keys() == {"sourceFaceIndices", "endpoints", "scales"} and
            isinstance(value["endpoints"], list) and len(value["endpoints"]) == 2 and
            all(_vector(x, 4) for x in value["endpoints"]) and
            _vector(value["scales"], 2) and all(x > 0 for x in value["scales"]))


def validate_ribbon(request):
    value = request["atlas"]
    if (not isinstance(value, dict) or value.keys() != {"axis", "carrierFaceIndex", "sideFaceIndex", "cylinderFaceIndex",
                                                       "trimSideFaceIndex", "anchors", "patchWitnessUv", "guides", "rim"} or
            value["axis"] not in ("x", "y", "z")):
        raise ValueError("A natural atlas must define its source faces, chart guides and physical rim.")
    keep, trim = set(request["retainedFaceIndices"]), set(request["trimmedFaceIndices"])
    required = [value[key] for key in ("carrierFaceIndex", "sideFaceIndex", "cylinderFaceIndex", "trimSideFaceIndex")]
    if (any(type(i) is not int for i in required) or len(set(required[:3])) != 3 or not set(required[:3]) <= keep or
            required[3] not in trim):
        raise ValueError("The natural atlas refers to an unavailable or unapproved frozen support face.")
    anchors, witnesses, guides = value["anchors"], value["patchWitnessUv"], value["guides"]
    if (not isinstance(anchors, list) or not 3 <= len(anchors) <= 8 or not all(_vector(p, 3) for p in anchors) or
            len({tuple(p) for p in anchors}) != len(anchors) or not isinstance(witnesses, list) or
            len(witnesses) != 3 or not all(_vector(p, 2) for p in witnesses) or
            not isinstance(guides, list) or not 2 <= len(guides) <= 20 or not all(_guide(p, trim) for p in guides) or
            sum(len(entry.get("stations", ())) for entry in guides) > 8192 or
            len({tuple(sorted(row["sourceFaceIndices"])) for row in guides}) != len(guides)):
        raise ValueError("A natural atlas requires bounded distinct guide charts, physical anchors and interior patch witnesses.")
    rim = value["rim"]
    if (not isinstance(rim, dict) or rim.keys() != {"start", "stopBracket", "seedU"} or
            not _vector(rim["stopBracket"], 2) or not _vector([rim["start"], rim["seedU"]], 2) or
            not rim["start"] < rim["stopBracket"][0] < rim["stopBracket"][1]):
        raise ValueError("The actual cylindrical rim has no ordered, bounded native chart range.")


def ribbon_lineage(request, source_maps, generated_maps, effective_faces):
    keep, trim = request["bodyIndices"]
    atlas = request["atlas"]
    first, second = source_maps[keep], source_maps[trim]
    if any(len(recipe["sourceFaceIndices"]) == 2 for recipe in atlas["guides"]) and not generated_maps.get(trim):
        raise ValueError(f"Natural ribbon body {trim} has no generated face ancestry from native reference edits.")
    kept = {key: first[atlas[f"{key}FaceIndex"]] for key in ("carrier", "side", "cylinder")}
    guided = []
    for recipe in atlas["guides"]:
        ids = recipe["sourceFaceIndices"]
        if len(ids) == 1:
            guided.append(second[ids[0]])
        else:
            candidates = [index for index, parents in generated_maps[trim].items() if set(ids) == set(parents)]
            if not candidates:
                raise ValueError(f"Natural ribbon body {trim} has no generated face for approved source parents {ids}.")
            if len(candidates) > 1:
                raise ValueError(f"Natural ribbon body {trim} has ambiguous generated faces {sorted(candidates)} "
                                 f"for approved source parents {ids}.")
            guided.append(candidates[0])
    trim_side = second[atlas["trimSideFaceIndex"]]
    if (not set(kept.values()) <= effective_faces[keep] or not {trim_side, *guided} <= effective_faces[trim] or
            len(set(guided)) != len(guided)):
        raise ValueError("A natural atlas has no unambiguous current source-matched guide lineage.")
    return kept, {"side": trim_side, "guides": guided, "allowed": effective_faces[trim]}
