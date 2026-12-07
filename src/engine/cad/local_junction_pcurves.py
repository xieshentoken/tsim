"""Candidate-only shared-edge pcurve reprojection with frozen 3D geometry.

Only nonperiodic, non-seam relationships exceeding their existing tolerance
qualify. No tolerance, 3D guide, support, vertex, or topology is changed.
"""
import hashlib
import json
import math
from pathlib import Path

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepTools import BRepTools
from OCP.GeomProjLib import GeomProjLib
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopoDS import TopoDS, TopoDS_Shape

from assembly_step import subshapes
from cad_validity import curve_deviation
from local_junction_contract import digest


def _hash(value):
    return hashlib.sha256(json.dumps(value, separators=(',', ':'), allow_nan=False).encode()).hexdigest()


def _position(position):
    return [position.Location().Coord(), position.Direction().Coord(), position.XDirection().Coord(), position.YDirection().Coord()]


def geometry_fingerprint(shape):
    """All stored poles/weights/knots, analytic parameters, ranges and tolerances."""
    vertices, edges, faces = [], [], []
    for raw in subshapes(shape, TopAbs_VERTEX):
        vertex = TopoDS.Vertex(raw)
        vertices.append(_hash([BRep_Tool.Pnt_s(vertex).Coord(), BRep_Tool.Tolerance_s(vertex)]))
    for raw in subshapes(shape, TopAbs_EDGE):
        edge = TopoDS.Edge(raw)
        curve = BRepAdaptor_Curve(edge)
        kind = curve.GetType().name
        if kind == 'GeomAbs_Line':
            line = curve.Line()
            data = [line.Location().Coord(), line.Direction().Coord()]
        elif kind == 'GeomAbs_Circle':
            circle = curve.Circle()
            data = [_position(circle.Position()), circle.Radius()]
        elif kind == 'GeomAbs_BSplineCurve':
            bs = curve.BSpline()
            data = [bs.Degree(), bs.IsPeriodic(),
                    [bs.Pole(i).Coord() for i in range(1, bs.NbPoles()+1)],
                    [bs.Weight(i) for i in range(1, bs.NbPoles()+1)],
                    [(bs.Knot(i), bs.Multiplicity(i)) for i in range(1, bs.NbKnots()+1)]]
        else:
            raise ValueError(f'Uncertified 3D guide type for pcurve-only repair: {kind}.')
        edges.append(_hash([kind, data, BRep_Tool.Range_s(edge), BRep_Tool.Tolerance_s(edge),
                            BRep_Tool.Degenerated_s(edge), BRep_Tool.SameRange_s(edge), BRep_Tool.SameParameter_s(edge)]))
    for raw in subshapes(shape, TopAbs_FACE):
        face = TopoDS.Face(raw)
        surface = BRepAdaptor_Surface(face, False)
        kind = surface.GetType().name
        if kind == 'GeomAbs_Plane':
            data = _position(surface.Plane().Position())
        elif kind == 'GeomAbs_BSplineSurface':
            bs = surface.BSpline()
            data = [bs.UDegree(), bs.VDegree(), bs.IsUPeriodic(), bs.IsVPeriodic(),
                    [[bs.Pole(i, j).Coord() for j in range(1, bs.NbVPoles()+1)] for i in range(1, bs.NbUPoles()+1)],
                    [[bs.Weight(i, j) for j in range(1, bs.NbVPoles()+1)] for i in range(1, bs.NbUPoles()+1)],
                    [(bs.UKnot(i), bs.UMultiplicity(i)) for i in range(1, bs.NbUKnots()+1)],
                    [(bs.VKnot(i), bs.VMultiplicity(i)) for i in range(1, bs.NbVKnots()+1)]]
        else:
            raise ValueError(f'Uncertified support type for pcurve-only repair: {kind}.')
        faces.append(_hash([kind, data, BRep_Tool.Tolerance_s(face)]))
    return {'vertices': _hash(sorted(vertices)), 'guides3d': _hash(sorted(edges)),
            'supports': _hash(sorted(faces)), 'counts': [len(vertices), len(edges), len(faces), len(subshapes(shape, TopAbs_SOLID))]}


def repair_file(source, destination, maximum_relations=8):
    source, destination = Path(source), Path(destination)
    if destination.exists() or source.resolve() == destination.resolve():
        raise ValueError('Pcurve repair requires a new isolated BREP destination.')
    root = TopoDS_Shape()
    if not BRepTools.Read_s(root, str(source), BRep_Builder()):
        raise ValueError('Could not read the local candidate for pcurve repair.')
    standard = BRepCheck_Analyzer(root, False).IsValid()
    exact = BRepCheck_Analyzer(root, True, False, True)
    result = {'method': 'shared-edge-pcurve-reprojection', 'inputSha256': digest(source),
              'status': 'blocked', 'topologyBefore': standard, 'exactBefore': exact.IsValid(), 'relations': []}
    if not standard or exact.IsValid():
        result['reason'] = 'Repair requires valid topology and an exact geometric failure.'
        return result
    faces = subshapes(root, TopAbs_FACE)
    if len(faces) > 128:
        result['reason'] = 'Only a bounded local partition of at most 128 faces is supported.'
        return result
    selected = []
    for face_index, raw in enumerate(faces):
        if exact.IsValid(raw):
            continue
        face = TopoDS.Face(raw)
        support = BRepAdaptor_Surface(face, False)
        if support.IsUPeriodic() or support.IsVPeriodic():
            result['reason'] = 'A periodic support requires explicit branch approval.'
            return result
        for edge_index, raw_edge in enumerate(subshapes(face, TopAbs_EDGE)):
            edge = TopoDS.Edge(raw_edge.Oriented(TopAbs_FORWARD))
            measured = curve_deviation(edge, face)
            tolerance = BRep_Tool.Tolerance_s(edge)
            if measured and measured['maxDeviationMm'] > tolerance:
                if BRep_Tool.IsClosed_s(edge, face) or BRep_Tool.Degenerated_s(edge):
                    result['reason'] = 'A seam or degenerate edge cannot use the bounded projection path.'
                    return result
                selected.append((face_index, edge_index, face, edge, measured, tolerance))
    if not 0 < len(selected) <= maximum_relations:
        result['reason'] = 'The exact failure is not a bounded curve-on-surface mismatch.'
        return result
    before = geometry_fingerprint(root)
    copied = BRepBuilderAPI_Copy(root, True, False)
    candidate = copied.Shape()
    builder = BRep_Builder()
    for face_index, edge_index, face, edge, measured, tolerance in selected:
        a, b = BRep_Tool.Range_s(edge)
        curve = BRep_Tool.Curve_s(edge, a, b)
        precision = min(tolerance/64, 1e-10)
        projected = GeomProjLib.Curve2d_s(curve, a, b, BRep_Tool.Surface_s(face), precision)
        if projected is None:
            raise ValueError('Projection could not retain the original finite 3D guide.')
        new_face = TopoDS.Face(copied.ModifiedShape(face))
        new_edge = TopoDS.Edge(copied.ModifiedShape(edge).Oriented(TopAbs_FORWARD))
        builder.UpdateEdge(new_edge, projected, new_face, 0.)
        builder.Range(new_edge, new_face, a, b)
        after = curve_deviation(new_edge, new_face)
        if after is None or after['maxDeviationMm'] > tolerance or BRep_Tool.Tolerance_s(new_edge) != tolerance:
            raise ValueError('The projected pcurve did not meet the unchanged native edge tolerance.')
        result['relations'].append({'faceIndex0': face_index, 'edgeIndex0': edge_index,
            'toleranceMm': tolerance, 'deviationBeforeMm': measured['maxDeviationMm'],
            'deviationAfterMm': after['maxDeviationMm'], 'projectionPrecisionMm': precision})
    after = geometry_fingerprint(candidate)
    result['frozenGeometryBefore'] = before
    result['frozenGeometryAfter'] = after
    if before != after:
        raise ValueError('Pcurve projection changed a 3D guide, support, vertex, tolerance, or topology count.')
    if not BRepCheck_Analyzer(candidate, True, False, True).IsValid():
        result['reason'] = 'Projection did not resolve every exact local geometry failure.'
        return result
    if not BRepTools.Write_s(candidate, str(destination)):
        raise ValueError('Could not save the independently repaired local BREP.')
    readback = TopoDS_Shape()
    if not BRepTools.Read_s(readback, str(destination), BRep_Builder()):
        raise ValueError('Could not read back the repaired local BREP.')
    # OCCT normalizes some analytic curve directions when reading its own BREP.
    # Compare with the unedited shape through the identical serialization path.
    control_path = destination.with_name(destination.stem+'-serialization-control.brep')
    if control_path.exists():
        raise ValueError('The pcurve serialization control must use a new path.')
    if not BRepTools.Write_s(root, str(control_path)):
        raise ValueError('Could not save the unedited serialization control.')
    control = TopoDS_Shape()
    if not BRepTools.Read_s(control, str(control_path), BRep_Builder()):
        raise ValueError('Could not read the unedited serialization control.')
    control_fingerprint, readback_fingerprint = geometry_fingerprint(control), geometry_fingerprint(readback)
    if readback_fingerprint != control_fingerprint or not BRepCheck_Analyzer(readback, True, False, True).IsValid():
        raise ValueError('The exported pcurve repair did not preserve frozen geometry and exact validity.')
    if digest(source) != result['inputSha256']:
        raise ValueError('The input candidate changed during isolated pcurve repair.')
    result.update(status='repaired', topologyAfter=True, exactAfter=True, frozen3dGeometryPreserved=True,
                  candidate={'path': str(destination), 'sha256': digest(destination)},
                  serializationControl={'path': str(control_path), 'sha256': digest(control_path)},
                  serializedGeometryEqualsUneditedControl=True,
                  frozenGeometryReadback=readback_fingerprint, frozenGeometryControl=control_fingerprint)
    return result


def reload_partition(gmsh, path, references, widths):
    """Import only the repaired local partition and restore explicit owners."""
    gmsh.model.remove()
    gmsh.model.add('pcurve-repaired-local-partition')
    occ = gmsh.model.occ
    occ.importShapes(str(path))
    occ.synchronize()
    kinds, used = {}, set()
    for dim, tag in gmsh.model.getEntities(3):
        mass, center = occ.getMass(dim, tag), occ.getCenterOfMass(dim, tag)
        matches = [i for i, row in enumerate(references) if i not in used
                   and math.isclose(mass, row['volumeMm3'], abs_tol=1e-8, rel_tol=1e-5)
                   and math.dist(center, row['centerMm']) < 1e-6]
        if len(matches) != 1:
            raise ValueError('Repaired local partition could not retain unique material identity.')
        index, = matches
        kinds[tag] = references[index]['region']
        used.add(index)
    if len(used) != len(references):
        raise ValueError('Repaired local partition lost a source material fragment.')
    interfaces, exterior, orphan = {}, [], []
    for _, surface in gmsh.model.getEntities(2):
        owners = [int(v) for v in gmsh.model.getAdjacencies(2, surface)[0] if int(v) in kinds]
        if len(owners) == 2:
            pair = '/'.join(sorted({kinds[v] for v in owners}))
            interfaces[pair] = interfaces.get(pair, 0)+occ.getMass(2, surface)
        elif len(owners) == 1:
            exterior.append(surface)
            on_box = False
            if gmsh.model.getType(2, surface) == 'Plane':
                low, high = gmsh.model.getParametrizationBounds(2, surface)
                uv = [(a+b)/2 for a, b in zip(low, high)]
                position, normal = gmsh.model.getValue(2, surface, uv), gmsh.model.getNormal(surface, uv)
                axis = max(range(3), key=lambda i: abs(normal[i]))
                on_box = abs(abs(normal[axis])-1) < 1e-9 and abs(abs(position[axis])-widths[axis]/2) < 1e-6
            if not on_box:
                orphan.append(surface)
    for physical, name in enumerate(['air', *dict.fromkeys(row['region'] for row in references if row['region'] != 'air')], 1):
        gmsh.model.setPhysicalName(3, gmsh.model.addPhysicalGroup(3, [tag for tag, region in kinds.items() if region == name], physical), name)
    gmsh.model.setPhysicalName(2, gmsh.model.addPhysicalGroup(2, exterior, 101), 'patchExterior')
    rows = [{'exportTag': tag, 'region': name, 'volumeMm3': occ.getMass(3, tag),
             'centerMm': list(occ.getCenterOfMass(3, tag)), 'boundsMm': list(gmsh.model.getBoundingBox(3, tag))}
            for tag, name in kinds.items()]
    volumes = {name: sum(row['volumeMm3'] for row in rows if row['region'] == name) for name in set(kinds.values())}
    return kinds, rows, {'regionVolumesMm3': volumes, 'relativeClosure': sum(volumes.values())/math.prod(widths)-1,
                         'interfaceAreasMm2': interfaces, 'unpairedInteriorFaces': orphan}
