"""Continuous, tolerance-aware source material proof over one finite box."""
import math

from OCP.BRep import BRep_Tool
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.Bnd import Bnd_Box
from OCP.TopAbs import TopAbs_SOLID, TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX, TopAbs_IN, TopAbs_OUT
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt

from assembly_step import subshapes


def uniform_box(source, bounds_mm, body_index):
    """Prove the entire box has one source owner; None means explicit air."""
    if (len(bounds_mm) != 6 or any(not math.isfinite(v) for v in bounds_mm) or
            any(bounds_mm[i] >= bounds_mm[i+3] for i in range(3))):
        raise ValueError('A finite nonempty source ownership box is required.')
    solids = subshapes(source, TopAbs_SOLID)
    if body_index is not None and (isinstance(body_index, bool) or not isinstance(body_index, int) or not 0 <= body_index < len(solids)):
        raise ValueError('The requested uniform source body index is invalid.')
    lower, upper = bounds_mm[:3], bounds_mm[3:]
    seed = gp_Pnt(*[(a+b)/2 for a, b in zip(lower, upper)])
    box_shape = BRepPrimAPI_MakeBox(gp_Pnt(*lower), gp_Pnt(*upper)).Shape()
    rows, blockers = [], []
    for index, solid in enumerate(solids):
        box = Bnd_Box()
        BRepBndLib.Add_s(solid, box, False)
        a, b = box.CornerMin().Coord(), box.CornerMax().Coord()
        separation = math.sqrt(sum(max(a[d]-upper[d], lower[d]-b[d], 0)**2 for d in range(3)))
        if separation > 1e-6:
            rows.append({'bodyIndex': index, 'bboxExcluded': True, 'bboxSeparationMm': separation})
            if index == body_index:
                blockers.append('The requested material is bbox-excluded from the whole transition box.')
            continue
        classifier = BRepClass3d_SolidClassifier(solid)
        classifier.Perform(seed, 1e-8)
        state = classifier.State()
        expected = TopAbs_IN if index == body_index else TopAbs_OUT
        row = {'bodyIndex': index, 'bboxExcluded': False, 'seedState': state.name,
               'seedMatches': state == expected, 'nativeDistanceQueries': 0,
               'minimumNetBoundaryMarginMm': math.inf, 'subshapeCounts': {}}
        for kind, cast, name in ((TopAbs_FACE, TopoDS.Face, 'faces'), (TopAbs_EDGE, TopoDS.Edge, 'edges'), (TopAbs_VERTEX, TopoDS.Vertex, 'vertices')):
            items = subshapes(solid, kind)
            row['subshapeCounts'][name] = len(items)
            for item in items:
                native = cast(item)
                tolerance = BRep_Tool.Tolerance_s(native)
                bounds = Bnd_Box()
                BRepBndLib.Add_s(native, bounds, False)
                a, b = bounds.CornerMin().Coord(), bounds.CornerMax().Coord()
                distance = math.sqrt(sum(max(a[d]-upper[d], lower[d]-b[d], 0)**2 for d in range(3)))
                if distance <= tolerance+1e-6:
                    query = BRepExtrema_DistShapeShape(box_shape, native)
                    query.Perform()
                    if not query.IsDone() or not math.isfinite(query.Value()):
                        raise ValueError(f'Native source boundary exclusion failed for body {index}.')
                    distance = query.Value()
                    row['nativeDistanceQueries'] += 1
                row['minimumNetBoundaryMarginMm'] = min(row['minimumNetBoundaryMarginMm'], distance-tolerance-1e-6)
        row['passed'] = row['seedMatches'] and row['minimumNetBoundaryMarginMm'] > 0
        if not row['passed']:
            blockers.append(f'Body {index} enters the transition box or has an unresolved/incorrect material seed.')
        rows.append(row)
    return {'passed': not blockers, 'boundsMm': list(bounds_mm), 'bodyIndex': body_index,
            'method': 'Entire finite box excludes each original native face, edge and vertex using its own stored tolerance plus 1e-6 mm. The original solid seed must be IN for the sole selected material and OUT for every other body; ON/UNKNOWN never means air.',
            'rows': rows, 'blockers': blockers}
