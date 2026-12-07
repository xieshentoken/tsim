"""Shared native OCC thermal-domain partition for preview and volume meshing.

All coordinates in this module are millimetres. Display tessellation never
calls mesh.generate(3) and reuses the identical partition and patch ownership.
"""
import math


def partition(gmsh, job, api, track_boundaries=False):
    progress = api["progress"]
    load = api["load"]
    require_patch_source = api["require_patch_source"]
    volume_sources = api["volume_sources"]
    volume_source = api["volume_source"]
    layer_bounds = api["layer_bounds"]
    rectangle_tools = api["rectangle_tools"]
    extract_channels = api["extract_channels"]
    assign_volume_fragments = api["assign_volume_fragments"]
    bind_rectangles = api["bind_rectangles"]
    faces_rule_matches = api["faces_rule_matches"]
    rule_matches = api["rule_matches"]
    CACHE = api["CACHE"]
    progress("geometry-input")
    volumes, names = load(job["file"], target_unit="MM")
    remesh = job.get("cadBoundaryRefinement")
    if remesh and remesh.get("sourceSha256") != CACHE["input_identity"].get("inputSha256"):
        raise ValueError("The STEP changed after CAD boundary refinement was selected.")
    if remesh and remesh.get("partitionMethod") == "source-shells" and (
            not job.get("enclosure") or job.get("channels") or job.get("ports") or job.get("surfacePatches")):
        raise ValueError("Source-shell partition currently requires a plain enclosure without channel, port or surface-patch imprint tools.")
    surface_patches = job["surfacePatches"]
    require_patch_source(surface_patches, CACHE["input_identity"])
    bodies = job["bodies"]
    solids = [(3, volumes[b["index"]]) for b in bodies]
    sources = volume_sources(gmsh.model, [
        (tag, names[body["index"]], body["region"], body["index"])
        for (_, tag), body in zip(solids, bodies)
    ], volume_to_mm3=1)
    original_bounds = {}
    for b in bodies:
        lo, hi = layer_bounds(volumes[b["index"]])
        if b["region"] in original_bounds:
            olo, ohi = original_bounds[b["region"]]
            lo, hi = [min(lo[k], olo[k]) for k in range(3)], [max(hi[k], ohi[k]) for k in range(3)]
        original_bounds[b["region"]] = (lo, hi)
    junction_grafts = []
    repaired_assembly = None
    witness_source = None
    if job.get("pairedReplacement"):
        from paired_replacement_consumer import apply
        progress("paired-source-replacement", status="independent-partition-readback")
        volumes, sources = apply(gmsh, job, volumes, sources, CACHE["input_identity"]["inputSha256"])
        solids = [(3, volumes[b["index"]]) for b in bodies]
    if job.get("junctionGrafts") and remesh and remesh.get("partitionWitnesses"):
        from pathlib import Path
        from local_junction_identity import gmsh_signature
        snapshot = Path(job["out"]).parent / "pre-graft-witness-source-mm.brep"
        witness_source = {"file": str(snapshot), "bodies": [
            {"region": source.region, "signature": gmsh_signature(gmsh, entity)}
            for source, entity in zip(sources, solids)]}
        gmsh.write(str(snapshot))
    if job.get("junctionGrafts"):
        from cad_junction_graft import graft
        progress("junction-graft", count=len(job["junctionGrafts"]))
        volumes, sources, junction_grafts, repaired_assembly = graft(gmsh, job, volumes, sources, CACHE["input_identity"]["inputSha256"])
        solids = [(3, volumes[b["index"]]) for b in bodies]
    unused = [(3, t) for i, t in enumerate(volumes) if i not in {b["index"] for b in bodies}]
    if unused:
        gmsh.model.occ.remove(unused, recursive=True)

    progress("mesh-partition", bodies=len(solids))
    enclosure = job.get("enclosure")
    rectangle_surfaces = rectangle_tools(gmsh.model, surface_patches)
    disks = []
    lead = 0  # fluid sources placed before the solids in the fragment
    channel_notes = []
    native_masses = None
    source_shell_report = None
    if job.get("channels"):
        ch = job["channels"]
        hosts = [(3, volumes[i]) for i in ch["hostIndices"]]
        channels, channel_notes = extract_channels(hosts, ch["ports"])
        for k, t in enumerate(channels):
            sources.insert(k, volume_source(gmsh.model, t, f"coolant channel {k + 1}", job["fluidRegion"], volume_to_mm3=1))
        fluid_sources = [(3, t) for t in channels]
        if job.get("exteriorAir"):
            air = job["exteriorAir"]
            lo, hi = air["enclosure"]["min"], air["enclosure"]["max"]
            box = gmsh.model.occ.addBox(*lo, *[hi[k] - lo[k] for k in range(3)])
            length = 2 * math.dist(lo, hi)
            access = []
            for port in ch["ports"]:
                c, n = port["center"], port["normal"]
                access.append((3, gmsh.model.occ.addCylinder(*c, *[v * length for v in n], port["diameter"] / 2)))
            pieces, _ = gmsh.model.occ.cut([(3, box)], solids + fluid_sources + access,
                                            removeObject=True, removeTool=False)
            gmsh.model.occ.remove(access, recursive=True)
            gmsh.model.occ.synchronize()
            for dim, tag in pieces:
                if dim == 3:
                    sources.insert(len(fluid_sources), volume_source(gmsh.model, tag, "external air", air["region"], volume_to_mm3=1))
                    fluid_sources.append((3, tag))
            channel_notes.append("External air excludes the inlet/outlet access cylinders through the enclosure; these represent supply/exhaust passages and remain insulated boundaries.")
        lead = len(fluid_sources)
        _, mapping = gmsh.model.occ.fragment(fluid_sources, solids + rectangle_surfaces)
    elif remesh and remesh.get("partitionMethod") == "source-shells":
        from source_shell_partition import build
        lead = 1
        sources, mapping, native_masses, source_shell_report = build(gmsh, job, sources, solids, progress,
                                                                    witness_source=witness_source, repaired_assembly=repaired_assembly)
    elif enclosure:
        lead = 1
        lo, hi = enclosure["min"], enclosure["max"]
        box = gmsh.model.occ.addBox(lo[0], lo[1], lo[2], hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])
        # Cover-plate ports: discs on the top face, so the opening is a face of its own.
        disks = [(2, gmsh.model.occ.addDisk(p["center"][0], p["center"][1], hi[2], p["diameter"] / 2, p["diameter"] / 2)) for p in job.get("ports") or []]
        sources.insert(0, volume_source(gmsh.model, box, "fluid enclosure", job["fluidRegion"], enclosure=True, volume_to_mm3=1))
        _, mapping = gmsh.model.occ.fragment([(3, box)], solids + disks + rectangle_surfaces)
    else:
        _, mapping = gmsh.model.occ.fragment(solids, rectangle_surfaces) if len(solids) > 1 or rectangle_surfaces else (None, [[s] for s in solids])
    gmsh.model.occ.synchronize()
    progress("mesh-region-mapping")
    region_of = assign_volume_fragments(gmsh.model, sources, mapping[:len(sources)], volume_to_mm3=1,
                                       **({"measured_masses": native_masses} if native_masses is not None else {}))
    original_volumes = {body["index"]: {tag for dim, tag in row if dim == 3}
                        for body, row in zip(bodies, mapping[lead:len(sources)])} if surface_patches else {}
    heating_faces = bind_rectangles(gmsh.model, surface_patches, mapping[len(sources) + len(disks):],
                                    original_volumes, region_of)
    # Do not refuse here: a cut closed surface meshes once curvature sizing is off (see the retry
    # below), so the bodies are only named when every attempt has failed.
    regions = sorted(set(region_of.values()), key=list(region_of.values()).index)
    for r in regions:
        gmsh.model.addPhysicalGroup(3, [t for t, rr in region_of.items() if rr == r], name=r)

    progress("mesh-interfaces")
    # Patches: first matching rule wins; unmatched outer faces go to "exterior".
    patches, interfaces = {}, {}
    face_rules = [r for r in job["patches"] if r["kind"] == "faces"]
    covered = {r["name"]: 0.0 for r in face_rules}  # face-group area that touches another part
    boundary_by_volume = {volume: [] for volume in region_of} if track_boundaries else None
    for _, s in gmsh.model.getEntities(2):
        up, _ = gmsh.model.getAdjacencies(2, s)
        owners = [v for v in up if v in region_of]
        if len(owners) == 2:
            a, b = region_of[owners[0]], region_of[owners[1]]
            for rule in face_rules:
                if (a in rule["regions"] or b in rule["regions"]) and faces_rule_matches(rule, s, 1):
                    covered[rule["name"]] += gmsh.model.occ.getMass(2, s)
            if a != b:
                if job.get("exteriorAir") and set((a, b)) == {job["fluidRegion"], job["exteriorAir"]["region"]}:
                    raise ValueError("Coolant touches external air: the channel is not separated by solid walls.")
                interfaces.setdefault(tuple(sorted((a, b))), []).append(s)
                if boundary_by_volume is not None:
                    for volume in owners:
                        boundary_by_volume[volume].append(s)
            continue
        if len(owners) > 2:
            raise ValueError(f"Mesh partition: surface {s} has {len(owners)} adjacent volumes.")
        if len(owners) != 1:
            continue
        owner = owners[0]
        if source_shell_report:
            bounds = gmsh.model.getBoundingBox(2, s)
            on_enclosure = any(all(abs(bounds[k + offset] - enclosure[side][k]) <= 1e-6
                                   for offset in (0, 3)) for k in range(3) for side in ("min", "max"))
            if not on_enclosure:
                raise ValueError(f"Source-shell partition has an unshared internal CAD surface {s}; conformal material interfaces are required.")
        if boundary_by_volume is not None:
            boundary_by_volume[owner].append(s)
        region = region_of[owner]
        name = heating_faces.get(s) or next((rule["name"] for rule in job["patches"]
                                             if rule_matches(rule, s, owner, region, enclosure, original_bounds,
                                                             job.get("fluidRegion"), units_per_metre=1000, exterior_air=job.get("exteriorAir"))), "exterior")
        patches.setdefault(name, {"surfaces": [], "regions": set()})
        patches[name]["surfaces"].append(s)
        patches[name]["regions"].add(region)
    for name, p in patches.items():
        gmsh.model.addPhysicalGroup(2, p["surfaces"], name=name)

    return {"region_of": region_of, "regions": regions, "patches": patches, "interfaces": interfaces,
            "covered": covered, "boundary_by_volume": boundary_by_volume, "channel_notes": channel_notes,
            "enclosure": enclosure, "original_bounds": original_bounds, "sources": sources, "junction_grafts": junction_grafts,
            "native_masses": native_masses, "source_shell_partition": source_shell_report}


def preview(gmsh, job, api):
    """Tessellate the actual thermal partition; no volume elements are generated."""
    domain = partition(gmsh, job, api)
    region_of = domain["region_of"]
    extent = max(max(gmsh.model.getBoundingBox(3, t)[k + 3] for t in region_of)
                 - min(gmsh.model.getBoundingBox(3, t)[k] for t in region_of) for k in range(3))
    gmsh.option.setNumber("Mesh.StlLinearDeflection", 0.01)
    gmsh.option.setNumber("Mesh.StlAngularDeflection", 0.25)
    gmsh.option.setNumber("Mesh.MeshSizeMax", extent / 25)
    gmsh.option.setNumber("Mesh.MeshSizeMin", extent / 250)
    gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", 18)
    tessellation = api["preview_tessellate"](gmsh)
    # tessellate's legacy missing-area scale assumes metres. Our partition is mm.
    coverage = tessellation.get("faceCoverage", {})
    warnings = list(domain["channel_notes"])
    if coverage.get("missingTags"):
        missing = coverage["missingTags"]
        area = sum(gmsh.model.occ.getMass(2, s) for s in missing)
        warnings.append(f"Display tessellation misses {len(missing)} native CAD faces ({area:.6g} mm²); review is incomplete.")
    tags, coords, _ = gmsh.model.mesh.getNodes()
    xyz = {int(tag): tuple(float(v) for v in coords[3 * i:3 * i + 3]) for i, tag in enumerate(tags)}
    regions = []
    for region in domain["regions"]:
        volumes = [tag for tag, owner in region_of.items() if owner == region]
        bounds = [gmsh.model.getBoundingBox(3, tag) for tag in volumes]
        regions.append({"id": region, "sourceBodyIndices": sorted({source.index for source in domain["sources"] if source.region == region and source.index is not None}),
                        "volumeMm3": sum(domain["native_masses"][tag] if domain.get("native_masses") is not None
                                         else gmsh.model.occ.getMass(3, tag) for tag in volumes),
                        "boundsMm": [min(b[k] for b in bounds) for k in range(3)] + [max(b[k + 3] for b in bounds) for k in range(3)]})
    patches, faces, interfaces = [], [], []

    def append_face(surface, region, patch, neighbor=None):
        up, _ = gmsh.model.getAdjacencies(2, surface)
        owner = next(v for v in up if region_of.get(v) == region)
        normal_origin, normal = api["outward_normal"](surface, owner)
        face_id = f"{region}:face:{surface}"
        record = {"id": face_id, "regionId": region, "patchId": patch,
                  "role": "interface" if neighbor else "boundary", "areaMm2": gmsh.model.occ.getMass(2, surface),
                  "centerMm": list(gmsh.model.occ.getCenterOfMass(2, surface)), "normalOriginMm": [float(v) for v in normal_origin], "normal": [float(v) for v in normal], "faceTags": [surface]}
        if neighbor:
            record["neighborRegionId"] = neighbor
        faces.append(record)
        triangles = api["surface_mesh"]([(2, surface)], xyz)
        patches.append({"name": face_id, "region": region, "patch": patch, **({"neighbor": neighbor} if neighbor else {}),
                        **api["patch_payload"](xyz, triangles)})
        return face_id

    for patch, values in domain["patches"].items():
        for surface in values["surfaces"]:
            up, _ = gmsh.model.getAdjacencies(2, surface)
            region = next(region_of[v] for v in up if v in region_of)
            append_face(surface, region, patch)
    for pair, surfaces in domain["interfaces"].items():
        a, b = pair
        ids = [append_face(surface, region, f"{region}_to_{neighbor}", neighbor)
               for surface in surfaces for region, neighbor in ((a, b), (b, a))]
        interfaces.append({"id": f"interface:{a}:{b}", "regions": list(pair), "faceIds": ids,
                           "areaMm2": sum(gmsh.model.occ.getMass(2, surface) for surface in surfaces)})
    _, volume_elements, _ = gmsh.model.mesh.getElements(3)
    if any(len(batch) for batch in volume_elements):
        raise ValueError("Thermal-domain preview unexpectedly contains volume elements.")
    return {"regions": regions, "patches": patches, "faces": faces, "interfaces": interfaces, "warnings": warnings}
