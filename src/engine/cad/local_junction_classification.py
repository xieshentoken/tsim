"""Cache native point classifiers instead of rebuilding one for every sample."""
import math
import os
import sys
from local_junction_identity import gmsh_signature, native_signature


def classifier(gmsh, volumes, snapshot, *, original=False):
    runtime = os.environ.get('THERMAL_OCP_PYTHON_DIR')
    if not runtime:
        def fallback(point):
            inside = []
            for entity, name in volumes.items():
                count = gmsh.model.isInside(*entity, point)
                if count not in (0, 1):
                    raise ValueError(f'Unresolved native classification for {name} at {list(point)}.')
                if count:
                    if name in inside:
                        raise ValueError(f'Multiple native fragments of {name} occupy point {list(point)}.')
                    inside.append(name)
            return {'inside': sorted(inside), 'boundary': []}
        return fallback
    sys.path.insert(0, runtime)
    from OCP.BRep import BRep_Builder
    from OCP.BRepBndLib import BRepBndLib
    from OCP.Bnd import Bnd_Box
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.BRepGProp import BRepGProp
    from OCP.BRepTools import BRepTools
    from OCP.GProp import GProp_GProps
    from OCP.TopAbs import TopAbs_SOLID, TopAbs_IN, TopAbs_ON, TopAbs_OUT
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS_Shape
    from OCP.gp import gp_Pnt
    gmsh.write(str(snapshot))
    root = TopoDS_Shape()
    if not BRepTools.Read_s(root, str(snapshot), BRep_Builder()):
        raise ValueError('The native occupancy snapshot could not be read.')
    explorer = TopExp_Explorer(root, TopAbs_SOLID)
    shapes = []
    while explorer.More():
        shape = explorer.Current()
        if original:
            box = Bnd_Box()
            BRepBndLib.Add_s(shape, box, False)
            shapes.append((shape, 0, [*box.CornerMin().Coord(), *box.CornerMax().Coord()], native_signature(shape)))
        else:
            prop = GProp_GProps()
            BRepGProp.VolumeProperties_s(shape, prop)
            shapes.append((shape, prop.Mass(), prop.CentreOfMass().Coord(), None))
        explorer.Next()
    prepared = []
    used = set()
    for entity, name in volumes.items():
        if original:
            # Native vertex coordinates survive serialization while Gmsh/OCP
            # bounding-box inflation can differ. Ambiguous signatures fail.
            signature = gmsh_signature(gmsh, entity)
            if signature is not None:
                matches = [i for i, (_, _, _, native) in enumerate(shapes) if i not in used and native == signature]
            else:
                bounds = gmsh.model.getBoundingBox(*entity)
                matches = [i for i, (_, _, box, _) in enumerate(shapes) if i not in used
                           and max(abs(a-b) for a, b in zip(bounds, box)) < .01]
        else:
            volume = gmsh.model.occ.getMass(*entity)
            center = gmsh.model.occ.getCenterOfMass(*entity)
            matches = [i for i, (_, mass, c, _) in enumerate(shapes) if i not in used
                       and math.isclose(mass, volume, rel_tol=1e-4, abs_tol=1e-7) and math.dist(center, c) < 1e-4]
        if len(matches) != 1:
            raise ValueError('The native occupancy snapshot did not uniquely match an inspected body.')
        index, = matches
        used.add(index)
        box = Bnd_Box()
        BRepBndLib.Add_s(shapes[index][0], box, False)
        if box.IsVoid() or box.IsOpen():
            raise ValueError('The native source classifier requires finite conservative bounds.')
        bounds = (*box.CornerMin().Coord(), *box.CornerMax().Coord())
        prepared.append((BRepClass3d_SolidClassifier(shapes[index][0]), name, bounds))

    def classify(point):
        inside, boundary = [], []
        for native, name, bounds in prepared:
            # Add_s includes native geometric tolerances. Expand again by the
            # Perform tolerance, so only definitely exterior points are skipped.
            if any(point[i] < bounds[i]-1e-8 or point[i] > bounds[i+3]+1e-8 for i in range(3)):
                continue
            native.Perform(gp_Pnt(*point), 1e-8)
            state = native.State()
            if state == TopAbs_IN:
                if name in inside:
                    raise ValueError(f'Multiple native fragments of {name} occupy point {list(point)}.')
                inside.append(name)
            elif state == TopAbs_ON:
                boundary.append(name)
            elif state != TopAbs_OUT:
                raise ValueError(f'Unresolved native classification {state.name} for {name} at {list(point)}.')
        return {'inside': sorted(inside), 'boundary': sorted(boundary)}
    return classify
