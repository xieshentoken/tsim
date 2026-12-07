"""Native finite-box cover replacement, leaving the original owner untouched."""
import json
import math
from pathlib import Path


def solids(shape):
    from OCP.TopAbs import TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer
    iterator, result = TopExp_Explorer(shape, TopAbs_SOLID), []
    while iterator.More():
        current = iterator.Current()
        if not any(current.IsSame(previous) for previous in result):
            result.append(current)
        iterator.Next()
    return result


def read(path):
    from OCP.BRep import BRep_Builder
    from OCP.BRepTools import BRepTools
    from OCP.TopoDS import TopoDS_Shape
    shape = TopoDS_Shape()
    if not BRepTools.Read_s(shape, str(path), BRep_Builder()):
        raise ValueError("Could not read the source-bound native ownership geometry.")
    return shape


def volume(shape):
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps
    prop = GProp_GProps()
    error = BRepGProp.VolumePropertiesGK_s(shape, prop, 1e-8, True, True, False, False, False)
    if error < 0 or not math.isfinite(prop.Mass()) or prop.Mass() <= 0:
        raise ValueError("The full native source volume could not be measured.")
    return prop.Mass()


def original_volumes(snapshot, signatures, indices):
    from local_junction_identity import native_signature
    pool = solids(read(snapshot))
    identities = [native_signature(shape) for shape in pool]
    result = {}
    for index in indices:
        matches = [i for i, identity in enumerate(identities) if identity == signatures[index]]
        if len(matches) != 1:
            raise ValueError("The original native volume lost its strict source body identity.")
        result[index] = volume(pool[matches[0]])
    return result


def third_body_clearance(solid, bounds):
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.ShapeAnalysis import ShapeAnalysis_ShapeTolerance
    from OCP.TopAbs import TopAbs_SHAPE
    from OCP.gp import gp_Pnt
    box = BRepPrimAPI_MakeBox(gp_Pnt(*bounds[:3]), gp_Pnt(*bounds[3:])).Shape()
    distance = BRepExtrema_DistShapeShape(solid, box)
    tolerance = max(1e-7, ShapeAnalysis_ShapeTolerance().Tolerance(solid, 1, TopAbs_SHAPE))
    if not distance.IsDone() or distance.NbSolution() <= 0:
        return {"clear": False, "nativeToleranceMm": tolerance}
    measured = distance.Value()
    contains = distance.InnerSolution()
    return {"clear": not contains and math.isfinite(measured) and measured > tolerance,
            "distanceMm": measured if math.isfinite(measured) else None,
            "nativeToleranceMm": tolerance, "innerSolution": contains}


def replace_cover(gmsh, tag, patch_file, region_map, region, origin, bounds, folder):
    from source_shell_identity import serialized_signatures
    from OCP.BRepTools import BRepTools
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.BOPAlgo import BOPAlgo_BOP, BOPAlgo_CUT, BOPAlgo_FUSE
    from OCP.gp import gp_Pnt, gp_Trsf, gp_Vec
    source_folder = folder/"current-cover-identity"
    source_folder.mkdir()
    _, proofs = serialized_signatures(gmsh, [tag], source_folder)
    current = read(proofs[0]["file"])
    native = solids(read(patch_file))
    target = [row for row in region_map["volumes"] if row["region"] == region]
    if len(target) != 1:
        raise ValueError("The finite ownership material map must uniquely identify the nonowner solid.")
    matches = []
    for shape in native:
        prop = GProp_GProps()
        BRepGProp.VolumeProperties_s(shape, prop)
        if math.isclose(prop.Mass(), target[0]["volumeMm3"], rel_tol=1e-7, abs_tol=1e-10) and math.dist(prop.CentreOfMass().Coord(), target[0]["centerMm"]) < 1e-7:
            matches.append(shape)
    if len(matches) != 1:
        raise ValueError("The native patch nonowner does not match its frozen material identity.")
    transform = gp_Trsf()
    transform.SetTranslation(gp_Vec(*origin))
    piece = BRepBuilderAPI_Transform(matches[0], transform, True).Shape()

    def boolean(a, b, operation):
        tool = BOPAlgo_BOP()
        tool.SetOperation(operation)
        tool.AddArgument(a)
        tool.AddTool(b)
        tool.SetNonDestructive(True)
        tool.SetUseOBB(True)
        tool.Perform()
        if tool.HasErrors():
            raise ValueError("The bounded native full-cover replacement failed.")
        return tool.Shape()

    box = BRepPrimAPI_MakeBox(gp_Pnt(*bounds[:3]), *[bounds[k+3]-bounds[k] for k in range(3)]).Shape()
    outside = boolean(current, box, BOPAlgo_CUT)
    rebuilt = boolean(outside, piece, BOPAlgo_FUSE) if solids(outside) else piece
    path = folder/"native-rebuilt-cover.brep"
    BRepTools.Write_s(rebuilt, str(path))
    return {"path": str(path), "solids": len(solids(rebuilt)), "beforeVolumeMm3": volume(current),
            "afterVolumeMm3": volume(rebuilt), "sourceSnapshot": proofs[0],
            "volumeMeasurement": "occt-adaptive-gauss-kronrod-with-bspline-spans-eps-1e-8"}
