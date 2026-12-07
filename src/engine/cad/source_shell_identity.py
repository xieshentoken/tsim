"""Read the full serialized vertex inventory when Gmsh omits internal vertices."""
import hashlib
from pathlib import Path
from local_junction_identity import native_signature


def serialized_signatures(gmsh, tags, folder):
    from OCP.BRep import BRep_Builder
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS_Shape
    visibility = [(entity, gmsh.model.getVisibility(*entity)) for entity in gmsh.model.getEntities()]
    option = gmsh.option.getNumber("Geometry.OCCExportOnlyVisible")
    result, proofs = {}, []
    try:
        gmsh.model.setVisibility([entity for entity, _ in visibility], 0, recursive=False)
        gmsh.option.setNumber("Geometry.OCCExportOnlyVisible", 1)
        for tag in tags:
            path = Path(folder) / f"imported-fragment-{tag}.brep"
            gmsh.model.setVisibility([(3, tag)], 1, recursive=False)
            try:
                gmsh.write(str(path))
            finally:
                gmsh.model.setVisibility([(3, tag)], 0, recursive=False)
            shape = TopoDS_Shape()
            if not BRepTools.Read_s(shape, str(path), BRep_Builder()):
                raise ValueError("Could not re-read the imported fragment identity snapshot.")
            iterator = TopExp_Explorer(shape, TopAbs_SOLID)
            bodies = []
            while iterator.More():
                bodies.append(iterator.Current())
                iterator.Next()
            if len(bodies) != 1:
                raise ValueError("An imported fragment identity snapshot contains more than one solid.")
            result[tag] = native_signature(bodies[0])
            with path.open("rb") as stream:
                proofs.append({"tag": tag, "file": str(path), "sha256": hashlib.file_digest(stream, "sha256").hexdigest(),
                               "vertexSignature": result[tag]})
    finally:
        for entity, value in visibility:
            gmsh.model.setVisibility([entity], value, recursive=False)
        gmsh.option.setNumber("Geometry.OCCExportOnlyVisible", option)
    return result, proofs


def readback_validity(path, expected_count):
    """Check topology and exact trimmed geometry on the serialized candidate."""
    from OCP.BRep import BRep_Builder
    from OCP.BRepCheck import BRepCheck_Analyzer
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_SOLID
    from OCP.TopExp import TopExp
    from OCP.TopoDS import TopoDS_Shape
    from OCP.collections import IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher

    shape = TopoDS_Shape()
    if not BRepTools.Read_s(shape, str(path), BRep_Builder()):
        return {"status":"blocked", "reason":"Could not read the saved partition BREP."}
    solids = IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher()
    TopExp.MapShapes_s(shape, TopAbs_SOLID, solids)
    topology = BRepCheck_Analyzer(shape, False).IsValid()
    exact = BRepCheck_Analyzer(shape, True, False, True)
    rejected = [i-1 for i in range(1, solids.Extent()+1) if not exact.IsValid(solids.FindKey(i))]
    passed = topology and exact.IsValid() and not rejected and solids.Extent() == expected_count
    return {"status":"passed" if passed else "blocked", "topologyValid":topology,
            "exactGeometryValid":exact.IsValid(), "readbackFragmentCount":solids.Extent(),
            "failedFragmentIndices0":rejected}
