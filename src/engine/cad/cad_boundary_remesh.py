"""Local CAD surface sizing and material measurements for native tetrahedral meshes.

Sizing acts on the shared OCC surfaces, before their triangles and adjacent
volume cells are generated. It never relabels a sampled or inherited cell.
All lengths and measurements in this module are millimetres.
"""
import math


def _positive(value, label):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        raise ValueError(f"CAD boundary remesh requires positive finite {label}.")
    return float(value)


def apply_local_fields(gmsh, region_of, scopes, background_field, coarse_size):
    """Combine the existing size field with continuous, bounded interface bands."""
    if not isinstance(scopes, list) or not 1 <= len(scopes) <= 64:
        raise ValueError("CAD boundary remesh requires 1–64 local scopes.")
    available = set(region_of.values())
    planned = []
    for scope in scopes:
        names = scope.get("regions")
        if (not isinstance(names, list) or len(names) != 2 or
                any(not isinstance(name, str) or name not in available for name in names) or len(set(names)) != 2):
            raise ValueError("CAD boundary remesh requires two distinct existing material regions.")
        size = _positive(scope.get("size"), "size")
        thickness = _positive(scope.get("thickness"), "transition thickness")
        if size >= coarse_size:
            raise ValueError("CAD boundary remesh needs a size finer than the existing background size.")
        low, high = scope.get("min"), scope.get("max")
        if (not isinstance(low, list) or not isinstance(high, list) or len(low) != 3 or len(high) != 3 or
                any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in low + high) or
                any(a >= b for a, b in zip(low, high))):
            raise ValueError("CAD boundary remesh requires ordered finite local bounds.")
        surfaces = []
        for _, surface in gmsh.model.getEntities(2):
            up, _ = gmsh.model.getAdjacencies(2, surface)
            owners = {region_of[int(volume)] for volume in up if int(volume) in region_of}
            bounds = gmsh.model.getBoundingBox(2, surface)
            if owners == set(names) and all(bounds[k] <= high[k] and bounds[k + 3] >= low[k] for k in range(3)):
                surfaces.append(surface)
        if not surfaces:
            raise ValueError(f"CAD boundary remesh found no shared CAD surface for {names} inside the selected bounds.")
        planned.append((scope, surfaces, size, thickness))
    fields = gmsh.model.mesh.field
    local = []
    report = []
    for scope, surfaces, size, thickness in planned:
        distance = fields.add("Distance")
        fields.setNumbers(distance, "SurfacesList", surfaces)
        fields.setNumber(distance, "Sampling", 100)
        threshold = fields.add("Threshold")
        for key, value in {"InField": distance, "SizeMin": size, "SizeMax": coarse_size,
                           "DistMin": 0, "DistMax": thickness}.items():
            fields.setNumber(threshold, key, value)
        box = fields.add("Box")
        fields.setNumber(box, "VIn", size)
        fields.setNumber(box, "VOut", coarse_size)
        fields.setNumber(box, "Thickness", thickness)
        for axis, lo, hi in zip("XYZ", scope["min"], scope["max"]):
            fields.setNumber(box, axis + "Min", lo)
            fields.setNumber(box, axis + "Max", hi)
        bounded = fields.add("Max")
        fields.setNumbers(bounded, "FieldsList", [threshold, box])
        local.append(bounded)
        report.append({"regions": sorted(scope["regions"]), "surfaceTags": sorted(surfaces),
                       "minMm": scope["min"], "maxMm": scope["max"],
                       "sizeMm": size, "transitionMm": thickness,
                       "sizeGrowthPerDistance": (coarse_size - size) / thickness})
    combined = fields.add("Min")
    fields.setNumbers(combined, "FieldsList", [background_field, *local])
    fields.setAsBackgroundMesh(combined)
    return report


def measure_material_mesh(model, domain, source_sha256):
    """Measure actual tagged tets and shared triangles, without changing ownership."""
    from tet_boundary_refinement import determinant
    node_tags, coordinates, _ = model.mesh.getNodes()
    xyz = {int(tag): tuple(float(v) for v in coordinates[3*i:3*i+3]) for i, tag in enumerate(node_tags)}
    regions = []
    region_of = domain["region_of"]
    for region in sorted(set(region_of.values())):
        volumes = sorted(tag for tag, owner in region_of.items() if owner == region)
        measures = []
        count = 0
        for volume in volumes:
            types, elements, nodes = model.mesh.getElements(3, volume)
            if list(types) != [4] or not len(elements[0]):
                raise ValueError(f"CAD material mesh: {region}/{volume} must have linear tetrahedra.")
            for i in range(len(elements[0])):
                value = determinant(tuple(xyz[int(tag)] for tag in nodes[0][4*i:4*i+4])) / 6
                if not math.isfinite(value) or value <= 0:
                    raise ValueError(f"CAD material mesh: {region}/{volume} has a nonpositive cell.")
                measures.append(value)
            count += len(elements[0])
        measured = domain.get("native_masses")
        cad = math.fsum(measured[tag] if measured is not None else model.occ.getMass(3, tag) for tag in volumes)
        mesh = math.fsum(measures)
        sources = [source for source in domain["sources"] if source.region == region and not source.enclosure]
        source_volume = math.fsum(source.volume for source in sources) if sources else None
        regions.append({"region": region, "sourceBodyIndices": sorted(source.index for source in sources if source.index is not None),
                        "volumeTags": volumes, "cells": count, "sourceVolumeMm3": source_volume,
                        "cadVolumeMm3": cad, "meshVolumeMm3": mesh,
                        "relativeVolumeError": mesh / (source_volume or cad) - 1})
    # Compare final cells to the source plus only the verified cumulative
    # ownership transfers. A reconstruction's measured drift is still error.
    native_repair = (domain.get("source_shell_partition") or {}).get("nativeSolidRepair")
    originals = {s.index: s.volume for s in domain["sources"] if s.index is not None}
    if native_repair:
        originals.update({b["sourceIndex"]: b["originalVolumeMm3"] for b in native_repair["bodies"]})
    adjustments = {}
    for graft in domain.get("junction_grafts", []):
        for change in graft["volumeAdjustments"]:
            idx = change["sourceBodyIndex"]
            originals[idx] = change["originalSourceVolumeMm3"]
            adjustments[idx] = change["approvedVolumeAdjustmentMm3"]
    for row in regions:
        indices = row["sourceBodyIndices"]
        if not indices or not (native_repair or any(i in adjustments for i in indices)):
            continue
        original = math.fsum(originals[i] for i in indices)
        delta = math.fsum(adjustments.get(i, 0) for i in indices)
        row["sourceVolumeMm3"] = original + delta
        row["relativeVolumeError"] = row["meshVolumeMm3"] / row["sourceVolumeMm3"] - 1
        if any(i in adjustments for i in indices):
            row.update(originalSourceVolumeMm3=original, approvedVolumeAdjustmentMm3=delta)
    interfaces = []
    for pair, surfaces in sorted(domain["interfaces"].items()):
        areas = []
        triangles = 0
        for surface in surfaces:
            up, _ = model.getAdjacencies(2, surface)
            if {region_of[int(tag)] for tag in up} != set(pair):
                raise ValueError("CAD material mesh: changed shared surface ownership.")
            types, elements, nodes = model.mesh.getElements(2, surface)
            if list(types) != [2] or not len(elements[0]):
                raise ValueError(f"CAD material mesh: shared surface {surface} has no linear triangles.")
            for i in range(len(elements[0])):
                a, b, c = (xyz[int(tag)] for tag in nodes[0][3*i:3*i+3])
                u, v = ([p[k] - a[k] for k in range(3)] for p in (b, c))
                area = math.sqrt(math.fsum((u[(k+1) % 3]*v[(k+2) % 3] - u[(k+2) % 3]*v[(k+1) % 3])**2 for k in range(3))) / 2
                if not math.isfinite(area) or area <= 0:
                    raise ValueError(f"CAD material mesh: degenerate shared triangle on {surface}.")
                areas.append(area)
            triangles += len(elements[0])
        cad = math.fsum(model.occ.getMass(2, tag) for tag in surfaces)
        mesh = math.fsum(areas)
        interfaces.append({"regions": list(pair), "surfaceTags": sorted(surfaces), "triangles": triangles,
                           "cadAreaMm2": cad, "meshAreaMm2": mesh, "relativeAreaError": mesh / cad - 1})
    return {"schemaVersion": 1, "method": "cad-shared-surface-tetrahedra", "sourceSha256": source_sha256,
            "regions": regions, "interfaces": interfaces, "junctionGrafts": domain.get("junction_grafts", []),
            "sourceShellPartition": domain.get("source_shell_partition")}
