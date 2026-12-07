"""Read finite ownership in the same frame as the normalized CAD construction."""
import hashlib
import math


def conditioned_classifier(kernel_file, kernel_sha, physical_sha, scale, origin, region_map, folder):
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.BRepGProp import BRepGProp
    from OCP.BRepTools import BRepTools
    from OCP.GProp import GProp_GProps
    from OCP.gp import gp_Pnt, gp_Trsf
    from owned_patch_native import read, solids

    def digest(path):
        with open(path, "rb") as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()

    if not math.isfinite(scale) or scale <= 1 or digest(kernel_file) != kernel_sha:
        raise ValueError("The frozen normalized ownership geometry or its scale has changed.")
    kernel = read(kernel_file)
    restore = gp_Trsf()
    restore.SetScale(gp_Pnt(0, 0, 0), 1/scale)
    checked = folder/"reproduced-physical.brep"
    if not BRepTools.Write_s(BRepBuilderAPI_Transform(kernel, restore, True).Shape(), str(checked)) or digest(checked) != physical_sha:
        raise ValueError("The normalized kernel does not reproduce the verified physical-millimetre BREP.")

    rows = region_map["volumes"]
    if len(rows) != 2 or len({row["region"] for row in rows}) != 2 or region_map["originMm"] != origin:
        raise ValueError("The normalized kernel needs the two frozen material identities and their origin.")
    classifiers = {}
    pieces = solids(kernel)
    if len(pieces) != len(rows):
        raise ValueError("The normalized ownership BREP has an unexpected number of solids.")
    for piece in pieces:
        properties = GProp_GProps()
        BRepGProp.VolumeProperties_s(piece, properties)
        mass = properties.Mass()
        centre = properties.CentreOfMass().Coord()
        matches = [row["region"] for row in rows
                   if math.isclose(row["volumeMm3"]*scale**3, mass, rel_tol=1e-7)
                   and math.dist(centre, [v*scale for v in row["centerMm"]]) <= math.cbrt(abs(mass))*1e-7]
        if len(matches) != 1 or matches[0] in classifiers:
            raise ValueError("The normalized ownership solids have ambiguous frozen material identities.")
        classifiers[matches[0]] = BRepClass3d_SolidClassifier(piece)

    def classify(point):
        local = gp_Pnt(*[(v-o)*scale for v,o in zip(point, origin, strict=True)])
        inside, boundary = [], []
        for name, classifier in classifiers.items():
            classifier.Perform(local, 1e-8)
            state = classifier.State().name
            if state == "TopAbs_IN":
                inside.append(name)
            elif state == "TopAbs_ON":
                boundary.append(name)
            elif state != "TopAbs_OUT":
                raise ValueError(f"The normalized native classifier could not locate {point} in {name}.")
        return {"inside": sorted(inside), "boundary": sorted(boundary)}

    return classify
