"""Conservative, zero-displacement planar healing on a private B-Rep.

This deliberately refuses curved/translated trims. Area coverage, exact support
and retained line loci jointly protect gaps; a sampled distance is never proof.
"""
import math

from OCP.BOPAlgo import BOPAlgo_COMMON
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy, BRepBuilderAPI_MakeSolid, BRepBuilderAPI_Sewing
from OCP.GeomAbs import GeomAbs_Line, GeomAbs_Plane
from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_REVERSED, TopAbs_SHELL, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopoDS import TopoDS

from assembly_repair import LocalBooleans, valid
from assembly_step import bounds, subshapes, surface_area

ROUND = 1e-12


def near(a, b):
    return len(a) == len(b) and all(abs(x-y) <= ROUND for x, y in zip(a, b))


def plane(face):
    face = TopoDS.Face(face)
    adaptor = BRepAdaptor_Surface(face, False)
    if adaptor.GetType() != GeomAbs_Plane:
        raise ValueError("Protected healing currently requires planar faces; curved support needs separate proof.")
    p = adaptor.Plane()
    n = p.Axis().Direction().Coord()
    return n, sum(a*b for a, b in zip(n, p.Location().Coord()))


def same_plane(a, b):
    n, d = plane(a)
    m, e = plane(b)
    return (near(n, m) and abs(d-e) <= ROUND) or (near(n, [-v for v in m]) and abs(d+e) <= ROUND)


def normal(face):
    n, _ = plane(face)
    sign = -1 if face.Orientation() == TopAbs_REVERSED else 1
    return tuple(sign*v for v in n)


def line(edge):
    curve = BRepAdaptor_Curve(TopoDS.Edge(edge))
    if curve.GetType() != GeomAbs_Line:
        raise ValueError("Protected healing currently requires finite straight trimming edges.")
    return (curve.Value(curve.FirstParameter()).Coord(), curve.Value(curve.LastParameter()).Coord())


def same_line(a, b):
    a, b = line(a), line(b)
    return (near(a[0], b[0]) and near(a[1], b[1])) or (near(a[0], b[1]) and near(a[1], b[0]))


def tolerance(shape, kind):
    return BRep_Tool.Tolerance_s({TopAbs_FACE: TopoDS.Face, TopAbs_EDGE: TopoDS.Edge, TopAbs_VERTEX: TopoDS.Vertex}[kind](shape))


def checked_indices(values, count, name, nonempty=False):
    if not isinstance(values, list) or (nonempty and not values) or len(values) != len(set(values)) or any(
            type(i) is not int or not 1 <= i <= count for i in values):
        raise ValueError(f"{name} must contain unique original native one-based indices.")
    return set(values)


def coverage(before, after, body_index=0):
    """Directed face overlap plus reverse completeness, including orientation.

    Straight planar trims are checked with non-fuzzy Boolean area intersection.
    Per-face tolerances are matched locally, never against an assembly maximum.
    """
    old, new = subshapes(before, TopAbs_FACE), subshapes(after, TopAbs_FACE)
    boolean = LocalBooleans(limit=max(1, len(old)*len(new)))
    rows, reverse = [], [0.] * len(new)
    for i, face in enumerate(old):
        indices, areas, overlaps = [], [], []
        area = surface_area(face)
        for j, candidate in enumerate(new):
            if not same_plane(face, candidate):
                continue
            common = surface_area(boolean(BOPAlgo_COMMON, face, candidate, "Directed planar face coverage"))
            if common <= 1e-14:
                continue
            if not near(normal(face), normal(candidate)):
                raise ValueError("A candidate face reverses a source boundary normal.")
            if tolerance(candidate, TopAbs_FACE) > tolerance(face, TopAbs_FACE) + ROUND:
                raise ValueError("A locally matched native face tolerance increased.")
            indices.append(j+1)
            areas.append(surface_area(candidate))
            overlaps.append(common)
            reverse[j] += common
        if not indices or abs(math.fsum(overlaps)-area) > max(1e-10, area*2e-12):
            raise ValueError("Source face coverage is incomplete or overlapping.")
        rows.append(dict(bodyIndex=body_index, sourceFaceIndex=i+1, candidateFaceIndices=indices,
                         sourceAreaMm2=area, candidateAreasMm2=areas, overlapAreasMm2=overlaps,
                         orientationPreserved=True))
    for face, covered in zip(new, reverse):
        area = surface_area(face)
        if abs(covered-area) > max(1e-10, area*2e-12):
            raise ValueError("Reverse candidate coverage is incomplete or overlapping.")
    return rows


def retained_geometry(before, after, removable_edges=()):
    """Every new line/point must retain an original locus and local tolerance."""
    old_edges, new_edges = subshapes(before, TopAbs_EDGE), subshapes(after, TopAbs_EDGE)
    for candidate in new_edges:
        matches = [e for e in old_edges if same_line(e, candidate)]
        if not matches or tolerance(candidate, TopAbs_EDGE) > min(tolerance(e, TopAbs_EDGE) for e in matches)+ROUND:
            raise ValueError("A new edge moved, extended, or increased a local native tolerance.")
    for i, edge in enumerate(old_edges):
        if i+1 not in removable_edges and not any(same_line(edge, e) for e in new_edges):
            raise ValueError("A protected trimming edge was removed.")
    old_vertices = subshapes(before, TopAbs_VERTEX)
    for candidate in subshapes(after, TopAbs_VERTEX):
        point = BRep_Tool.Pnt_s(TopoDS.Vertex(candidate)).Coord()
        matches = [v for v in old_vertices if near(point, BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord())]
        if not matches or tolerance(candidate, TopAbs_VERTEX) > min(tolerance(v, TopAbs_VERTEX) for v in matches)+ROUND:
            raise ValueError("A vertex moved or increased a local native tolerance.")


def heal_shape(source, operation):
    faces, edges = subshapes(source, TopAbs_FACE), subshapes(source, TopAbs_EDGE)
    selected = checked_indices(operation['selectedFaceIndices'], len(faces), 'Selected faces', True)
    protected = checked_indices(operation['protectedFaceIndices'], len(faces), 'Protected faces')
    protected_edges = checked_indices(operation['protectedEdgeIndices'], len(edges), 'Protected edges')
    if selected & protected:
        raise ValueError("A selected face also carries a protected semantic boundary.")
    tol = operation['toleranceMm']
    if type(tol) not in (float, int) or not math.isfinite(tol) or not 0 < tol <= 1e-6:
        raise ValueError("Healing tolerance must be positive and at most 1e-6 mm.")
    lower, upper = operation['boundsMm']['min'], operation['boundsMm']['max']
    if len(lower) != 3 or len(upper) != 3 or any(type(v) not in (int,float) or not math.isfinite(v) for v in (*lower,*upper)) or any(a>=b for a,b in zip(lower,upper)):
        raise ValueError('Healing bounds must be finite ordered XYZ coordinates in mm.')
    region = (*lower,*upper)
    for i in selected:
        box = bounds(faces[i-1])
        if any(box[k] < region[k]-ROUND or box[k+3] > region[k+3]+ROUND for k in range(3)):
            raise ValueError("A selected face extends outside the authorized local bounds.")
    # Verify the entire target's support class before any operation.
    for face in faces:
        plane(face)
    for edge in edges:
        line(edge)
    incident = {i+1: [j+1 for j, f in enumerate(faces) if any(e.IsSame(edge) for e in subshapes(f, TopAbs_EDGE))]
                for i, edge in enumerate(edges)}
    # Algorithms get private topology AND geometry, so native in-place changes
    # cannot make a later source/candidate comparison accidentally tautological.
    private = BRepBuilderAPI_Copy(source, True, False)
    removable = set()
    if operation['method'] == 'unify-same-domain':
        if not all(valid(source)):
            raise ValueError("Same-domain unification requires a valid original solid.")
        for i, adjacent in incident.items():
            if len(adjacent) == 2 and set(adjacent) <= selected and i not in protected_edges and same_plane(faces[adjacent[0]-1], faces[adjacent[1]-1]):
                removable.add(i)
        if not removable:
            raise ValueError("No approved adjacent same-domain internal edge can be removed.")
        algorithm = ShapeUpgrade_UnifySameDomain(private.Shape(), False, True, False)
        algorithm.SetLinearTolerance(min(tol, 1e-12))
        algorithm.SetAngularTolerance(1e-13)
        algorithm.AllowInternalEdges(False)
        algorithm.SetSafeInputMode(True)
        for i, edge in enumerate(edges):
            if i+1 not in removable:
                algorithm.KeepShape(private.ModifiedShape(edge))
        algorithm.Build()
        result = algorithm.Shape()
        history = algorithm.History()
        history_faces = lambda f: list(history.Modified(private.ModifiedShape(f)))
    elif operation['method'] == 'sew':
        pairs = operation.get('approvedFreeEdgePairs', [])
        approved = set()
        if not pairs or len(pairs) > 128:
            raise ValueError("Sewing requires explicitly approved original free-edge pairs.")
        for pair in pairs:
            if not isinstance(pair, list) or len(pair) != 2:
                raise ValueError("Each approved free-edge pair needs two original edge indices.")
            indices = checked_indices(pair, len(edges), 'Free-edge pair', True)
            if len(indices) != 2 or approved & indices or protected_edges & indices:
                raise ValueError("Free-edge pairs repeat or include a protected edge.")
            a, b = pair
            if any(len(incident[i]) != 1 or not set(incident[i]) <= selected for i in pair) or incident[a] == incident[b] or not same_line(edges[a-1], edges[b-1]):
                raise ValueError("Sewing is restricted to selected, exactly coincident original free edges.")
            approved.update(indices)
        # Every geometrically coincident free pair must be explicitly approved.
        free = [i for i, adjacent in incident.items() if len(adjacent) == 1]
        for n, i in enumerate(free):
            for j in free[n+1:]:
                if same_line(edges[i-1], edges[j-1]) and {i,j} not in [set(p) for p in pairs]:
                    raise ValueError("Sewing could join an unapproved free-edge pair.")
        algorithm = BRepBuilderAPI_Sewing(tol, True, True, True, False)
        algorithm.SetMinTolerance(min(tol, 1e-12))
        algorithm.SetMaxTolerance(tol)
        algorithm.SetLocalTolerancesMode(False)
        algorithm.Add(private.Shape())
        algorithm.Perform()
        sewn = algorithm.SewedShape()
        shells = subshapes(sewn, TopAbs_SHELL)
        if len(shells) != 1:
            raise ValueError("Sewing did not produce one closed shell.")
        result = BRepBuilderAPI_MakeSolid(TopoDS.Shell(shells[0])).Solid()
        history_faces = lambda f: [algorithm.ModifiedSubShape(private.ModifiedShape(f))] if algorithm.IsModifiedSubShape(private.ModifiedShape(f)) else []
        if len(subshapes(result, TopAbs_EDGE)) != len(edges)-len(pairs):
            raise ValueError("Sewing changed an unapproved edge count.")
    else:
        raise ValueError("Unknown protected healing method.")
    shells = subshapes(result, TopAbs_SHELL)
    if len(subshapes(result, TopAbs_SOLID)) != 1 or not all(valid(result)) or len(shells) != 1 or not BRep_Tool.IsClosed_s(shells[0]):
        raise ValueError("Healing did not yield one closed standard/exact-valid native solid.")
    correspondence = coverage(source, result, operation['bodyIndex'])
    retained_geometry(source, result, removable)
    candidates = subshapes(result, TopAbs_FACE)
    for i, row in enumerate(correspondence):
        changed = history_faces(faces[i])
        row['historyCandidateFaceIndices'] = [j+1 for j, f in enumerate(candidates) if any(f.IsSame(c) for c in changed)]
        if i+1 not in selected and (len(row['candidateFaceIndices']) != 1 or abs(row['candidateAreasMm2'][0]-row['sourceAreaMm2']) > 1e-10):
            raise ValueError("Healing changed an unselected face extent.")
    if operation['method'] == 'unify-same-domain' and len(candidates) >= len(faces):
        raise ValueError("Same-domain unification did not merge any selected faces.")
    return result, correspondence, removable
