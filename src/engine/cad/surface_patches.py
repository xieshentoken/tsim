"""Map fragments of a previewed bottom rectangle to a single original solid."""
import math


def patches_in_mm(patches):
    return [{**patch, "min": [v * 1000 for v in patch["min"]], "max": [v * 1000 for v in patch["max"]],
             "z": patch["z"] * 1000, "area": patch["area"] * 1e6} for patch in patches]


def require_patch_source(patches, source):
    if any(patch["sourceSha256"] != source.get("inputSha256") for patch in patches):
        raise ValueError("The mesher opened a STEP that does not match the saved heating patch.")


def rectangle_tools(model, patches):
    tools = []
    for patch in patches:
        x0, y0 = patch["min"]
        x1, y1 = patch["max"]
        tools.append((2, model.occ.addRectangle(x0, y0, patch["z"], x1 - x0, y1 - y0)))
    return tools


def bind_rectangles(model, patches, fragments, original_volumes, regions):
    if len(patches) != len(fragments):
        raise ValueError("Mesh partition did not return a mapping for every heating rectangle.")
    matched = {}
    for patch, faces in zip(patches, fragments):
        name = patch["name"]
        expected = patch["area"]
        owners = original_volumes.get(patch["bodyIndex"], set())
        selected = {tag for dim, tag in faces if dim == 2}
        if not selected or not owners:
            raise ValueError(f"Heating patch '{name}' lost its lower face or original solid in mesh partition.")
        area = 0.0
        for face in selected:
            adjacent, _ = model.getAdjacencies(2, face)
            if len(adjacent) != 1 or adjacent[0] not in owners or regions.get(adjacent[0]) != patch["region"]:
                raise ValueError(f"Heating patch '{name}' on region '{patch['region']}' is not an exposed face of its original solid (surface {face}).")
            if face in matched:
                raise ValueError(f"Heating patches '{name}' and '{matched[face]}' overlap (surface {face}).")
            matched[face] = name
            area += model.occ.getMass(2, face)
        if not math.isfinite(area) or area <= 0 or abs(area - expected) > max(1e-6, expected * 1e-7):
            raise ValueError(f"Heating patch '{name}' has {area:.9g} mm² after partition, expected {expected:.9g} mm² from the CAD preview.")
    return matched
