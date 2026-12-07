"""Display-only CAD tessellation, independent of finite-element meshing validity."""


def face_triangles(gmsh, tag):
    types, elements, _ = gmsh.model.mesh.getElements(2, tag)
    return sum(len(tags) * (2 if int(kind) == 3 else 1) for kind, tags in zip(types, elements) if int(kind) in (2, 3))


def tessellate(gmsh):
    """Use OCC's native display triangles and disclose incomplete face coverage."""
    warnings = []
    method = "cad"
    faces = gmsh.model.getEntities(2)
    native_available = False
    try:
        gmsh.model.mesh.importStl()
        native_available = any(face_triangles(gmsh, tag) for _, tag in faces)
    except Exception:
        pass
    if not native_available:
        # A build without native CAD facets retains the existing preview path.
        # Both paths are display surfaces, never a simulation mesh approval.
        gmsh.model.mesh.clear()
        gmsh.model.mesh.generate(2)
        method = "surface"
    missing = [tag for _, tag in faces if not face_triangles(gmsh, tag)]
    missing_area = sum(gmsh.model.occ.getMass(2, tag) for tag in missing) * 1e6
    if missing:
        shown = ", ".join(str(tag) for tag in missing[:12])
        warnings.append(f"Display tessellation is missing {len(missing)} CAD face(s), total area {missing_area:.3g} mm² (tags {shown}{', …' if len(missing) > 12 else ''}). The preview may have gaps; the original STEP is unchanged.")
    return {"tessellation": method, "previewWarnings": warnings, "faceCoverage": {"total": len(faces), "withTriangles": len(faces) - len(missing), "missingTags": missing, "missingAreaMm2": missing_area}}
