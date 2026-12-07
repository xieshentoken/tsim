"""Transfer only privately owned, source-bound UV curve records in an AP214 exchange."""

from hashlib import sha256
import math
import re

from reconstruction_step import references


_STEPSIZE = 4 * 1024 * 1024
_MAX_ID = 8_000_000
_ROUNDOFF_MM = 1e-8
_TOKEN = re.compile(rb"'(?:[^']|'')*'|/\*.*?\*/|#[1-9][0-9]*|[-+]?(?:\d+\.?\d*|\.\d+)(?:[EeDd][-+]?\d+)?|[A-Z_][A-Z_0-9]*|\S", re.S)
_NUMBER = re.compile(rb"[-+]?(?:\d+\.?\d*|\.\d+)(?:[EeDd][-+]?\d+)?")
_RAW_REFERENCE = re.compile(rb"#[1-9][0-9]*")
_ORIENT = re.compile(rb",\s*\.([TF])\.\s*\)\s*;$")
_POINT = re.compile(rb"^CARTESIAN_POINT\s*\(\s*'(?:[^']|'')*'\s*,\s*\(([^()]*)\)\s*\)\s*;$")


def _number(raw):
    return float(raw.replace(b"D", b"E").replace(b"d", b"e"))


def _point(step, entity, dimensions):
    raw = _POINT.fullmatch(step.body(entity, b"CARTESIAN_POINT"))
    if raw is None:
        raise ValueError("An exterior STEP curve has an unsupported coordinate record.")
    result = tuple(_number(value) for value in raw[1].split(b","))
    if len(result) != dimensions or not all(math.isfinite(v) for v in result):
        raise ValueError("An exterior STEP curve has an unexpected parameter coordinate dimension.")
    return result


def _vertices(step, edge):
    a, b, curve = step.links(edge, b"EDGE_CURVE")
    return [_point(step, step.links(vertex, b"VERTEX_POINT")[0], 3) for vertex in (a, b)], curve


def _seat(step, pc):
    support, representation = step.links(pc, b"PCURVE")
    geometry, context = step.links(representation, b"DEFINITIONAL_REPRESENTATION")
    return support, representation, geometry, context


def _coedges(step, product):
    result = {}
    for face in step.links(product.shell, b"CLOSED_SHELL"):
        *bounds, support = step.links(face, b"ADVANCED_FACE")
        for bound in bounds:
            (loop,) = step.links(bound)
            for oriented in step.links(loop, b"EDGE_LOOP"):
                (edge,) = step.links(oriented, b"ORIENTED_EDGE")
                result.setdefault(edge, []).append((face, support, oriented, loop, bound))
    return result


def _units(step, product):
    context = step.links(product.representation, b"ADVANCED_BREP_SHAPE_REPRESENTATION")[-1]
    units = [b"".join(step.body(entity).split()) for entity in step.links(context)]
    if (b"(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));" not in units or
            b"(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));" not in units):
        raise ValueError("Exterior STEP transfer requires the original mm and radian chart units.")


def _same_graph(a, aid, b, bid, visited=None):
    """Compare source/donor geometry graph content with independent entity numbering."""
    if visited is None:
        visited = set()
    if (aid, bid) in visited:
        return True
    visited.add((aid, bid))
    first, second = (_TOKEN.findall(instance.body(entity)) for instance, entity in ((a, aid), (b, bid)))
    if len(first) != len(second):
        return False
    for x, y in zip(first, second, strict=True):
        if x.startswith(b"#") and y.startswith(b"#"):
            if not _same_graph(a, int(x[1:]), b, int(y[1:]), visited):
                return False
        elif x != y and not (_NUMBER.fullmatch(x) and _NUMBER.fullmatch(y) and
                             math.isclose(_number(x), _number(y), abs_tol=2e-12, rel_tol=4e-13)):
            return False
    return True


def _single_uv(step, carrier, seats, support):
    guide, *curves = step.links(carrier, b"SURFACE_CURVE")
    pcs = [(*_seat(step, item), item) for item in curves]
    hits = [seat for seat in pcs if seat[0] == support]
    if len(pcs) != 2 or len(hits) != 1 or sorted(seat[0] for seat in pcs) != sorted(seat[1] for seat in seats):
        raise ValueError("Exterior STEP curve does not have two independently seated source pcurves.")
    return guide, hits[0]


def _match_donor(source, product, edge, target_face, approval, donor):
    faces = _coedges(source, product)
    seats = faces.get(edge, ())
    native_anchors = approval["endpointAnchorsMm"]
    anchors, carrier = _vertices(source, edge)
    supports = [item[1] for item in seats if item[0] == target_face]
    orientation = _ORIENT.search(source.body(edge))
    if (orientation is None or len(seats) != 2 or len(supports) != 1 or len(native_anchors) != 2 or
            max(math.dist(a, b) for a, b in zip(anchors, native_anchors, strict=True)) > _ROUNDOFF_MM):
        raise ValueError("The approved raw edge and unique target face do not match their original finite anchors.")
    support = supports[0]
    original_guide, target = _single_uv(source, carrier, seats, support)
    selected, = donor.products
    _units(source, product)
    _units(donor, selected)
    matches = []
    for item, adjacent in _coedges(donor, selected).items():
        if len(adjacent) != 2:
            continue
        points, dg = _vertices(donor, item)
        if max(math.dist(a, b) for a, b in zip(anchors, points, strict=True)) > _ROUNDOFF_MM:
            continue
        direction = _ORIENT.search(donor.body(item))
        if donor.kind(dg) != b"SURFACE_CURVE" or direction is None or direction[1] != orientation[1]:
            continue
        donor_support = [seat[1] for seat in adjacent if _same_graph(source, support, donor, seat[1])]
        if len(donor_support) != 1:
            continue
        donor_guide, donor_target = _single_uv(donor, dg, adjacent, donor_support[0])
        if not _same_graph(source, original_guide, donor, donor_guide):
            continue
        if not _same_graph(source, target[3], donor, donor_target[3]):
            continue
        matches.append((item, donor_target))
    if len(matches) != 1:
        raise ValueError("The stock donor has no unique original guide and target chart with matching units.")
    d_edge, (_, _, new_uv, _, _) = matches[0]
    return original_guide, carrier, target, seats, d_edge, new_uv


def _relocated(source, entity, ids):
    record = source.body(entity)
    parts, cursor = [], 0
    for token in references(record):
        left, right = token.span()
        parts.extend((record[cursor:left], b"#%d" % ids[int(token[1])]))
        cursor = right
    return b"".join((*parts, record[cursor:]))


def _copy(step, output, start, end, proof):
    for offset in range(start, end, _STEPSIZE):
        chunk = step.data[offset:min(offset + _STEPSIZE, end)]
        output.write(chunk)
        proof.update(chunk)


def _require_private(source, owners):
    for entity in source.ids:
        raw = source.data[source.value[entity]:source.end[entity]]
        if b"#" not in raw or not any(int(token[0][1:]) in owners for token in _RAW_REFERENCE.finditer(raw)):
            continue
        for token in references(source.body(entity)):
            dependency = int(token[1])
            if dependency in owners and entity not in owners[dependency]:
                raise ValueError(f"Exterior STEP target shares a private dependency through unapproved record #{entity}.")


def write_exterior_trim_revision(source, output, targets, *, allow_paired=False):
    """Keep original STEP bytes and replace only approved curve-on-face geometry.

    Targets contain (source product, approved row, bound raw target face ID,
    independently transferred single-product donor). Verify the output with
    verify_exterior_trim_revision and the ordinary native receiver before use.
    """
    replacements, inserted, private, rows = {}, {}, {}, []
    used_edges = set()
    next_id = max(source.ids) + 1
    for product, approval, raw_face, donor in targets:
        if product not in source.products or product.name != approval["sourceName"]:
            raise ValueError("Exterior STEP transfer requires the bound source occurrence.")
        edge = approval["sourceStepEdgeEntity"]
        target_id = (edge, raw_face) if allow_paired else edge
        if target_id in used_edges:
            raise ValueError("Exterior STEP transfer repeats a target side.")
        used_edges.add(target_id)
        guide, carrier, target, seats, d_edge, d_uv = _match_donor(source, product, edge, raw_face, approval, donor)
        support, representation, uv, _, source_pc = target
        if uv in replacements:
            raise ValueError(f"Exterior STEP transfer cannot edit shared UV record #{uv} from both sides.")
        if donor.kind(d_uv) != b"B_SPLINE_CURVE_WITH_KNOTS":
            raise ValueError(f"The STEP donor exported face #{raw_face} trim as {donor.kind(d_uv).decode('ascii')}, not a finite polynomial.")
        ids = {d_uv: uv}
        dependencies = sorted(donor.closure(d_uv) - {d_uv})
        if not dependencies:
            raise ValueError("The approved donor UV curve has no finite control points.")
        for item in dependencies:
            _point(donor, item, 2)
            if next_id > _MAX_ID:
                raise ValueError("The exterior STEP revision exceeds its native record index limit.")
            inserted[next_id] = donor.body(item)
            ids[item] = next_id
            next_id += 1
        replacements[uv] = _relocated(donor, d_uv, ids)
        for dependency, owner in ((uv, representation), (representation, source_pc), (source_pc, carrier), (carrier, edge)):
            private.setdefault(dependency, set()).add(owner)
        for face, _, coedge, loop, bound in seats:
            for dependency, owner in ((edge, coedge), (coedge, loop), (loop, bound), (bound, face), (face, product.shell)):
                private.setdefault(dependency, set()).add(owner)
        rows.append({
            "bodyIndex": approval["bodyIndex"], "edgeIndex": approval["edgeIndex"],
            "targetFaceIndex": approval["targetFaceIndex"], "sourceStepEdgeEntity": edge,
            "sourceStepTargetFaceEntity": raw_face, "sourceGuideEntity": guide,
            "sourceUvEntity": uv, "sourceSupportEntity": support, "sourceUvRepresentation": representation,
            "sourcePCurveEntity": source_pc,
            "donorEdgeEntity": d_edge, "donorUvEntity": d_uv,
            "sourceUvSha256": sha256(source.body(uv)).hexdigest(),
            "replacementUvSha256": sha256(replacements[uv]).hexdigest(),
            "addedControlPointCount": len(dependencies),
        })
    if not rows:
        raise ValueError("Exterior STEP transfer has no bound source trims.")
    _require_private(source, private)
    proof, cursor = sha256(), 0
    for uv in sorted(replacements, key=source.start.__getitem__):
        _copy(source, output, cursor, source.value[uv], proof)
        output.write(replacements[uv] + b"\n")
        cursor = source.end[uv]
    _copy(source, output, cursor, source.footer, proof)
    for entity, record in inserted.items():
        output.write(b"#%d = "%entity + record + b"\n")
    _copy(source, output, source.footer, len(source.data), proof)
    return {"rows": rows, "unchangedSourceRecordCount": len(source.ids) - len(rows),
            "appended2dPointCount": len(inserted), "firstAddedEntity": min(inserted),
            "protectedBytesSha256": proof.hexdigest(), "added2dBytesSha256": _added_digest(inserted)}


def _added_digest(records):
    proof = sha256()
    for entity, body in records.items():
        proof.update(b"#%d = "%entity + body + b"\n")
    return proof.hexdigest()


def _compare_spans(source, candidate, original, received, size, proof):
    for offset in range(0, size, _STEPSIZE):
        count = min(_STEPSIZE, size - offset)
        a = source.data[original + offset:original + offset + count]
        b = candidate.data[received + offset:received + offset + count]
        if a != b:
            raise ValueError("Exterior STEP transfer changed bytes outside the approved 2D trims.")
        proof.update(b)


def verify_exterior_trim_revision(source, candidate, receipt):
    """Independently verify every untouched raw record and appended 2D dependency."""
    if source.products != candidate.products or source.header != candidate.header:
        raise ValueError("Exterior STEP transfer changed the frozen product inventory.")
    added = range(receipt["firstAddedEntity"], receipt["firstAddedEntity"] + receipt["appended2dPointCount"])
    if len(candidate.ids) != len(source.ids) + len(added) or list(candidate.ids[-len(added):]) != list(added):
        raise ValueError("Exterior STEP transfer introduced unexpected topological records.")
    dependencies = set()
    proof = sha256()
    old_end = new_end = 0
    for row in sorted(receipt["rows"], key=lambda item: source.start[item["sourceUvEntity"]]):
        uv = row["sourceUvEntity"]
        size = source.value[uv] - old_end
        if candidate.value[uv] - new_end != size:
            raise ValueError("Exterior STEP transfer changed unapproved entity boundaries.")
        _compare_spans(source, candidate, old_end, new_end, size, proof)
        if (sha256(source.body(uv)).hexdigest() != row["sourceUvSha256"] or
                sha256(candidate.body(uv)).hexdigest() != row["replacementUvSha256"]):
            raise ValueError("Exterior STEP transfer no longer matches the recorded target trim.")
        children = candidate.closure(uv) - {uv}
        if dependencies.intersection(children):
            raise ValueError("Two revised curve-on-face records unexpectedly share control points.")
        dependencies.update(children)
        old_end, new_end = source.end[uv], candidate.end[uv]
    size = source.footer - old_end
    if candidate.start[added.start] - new_end != size or candidate.data[candidate.footer:] != source.data[source.footer:]:
        raise ValueError("Exterior STEP transfer changed protected DATA boundaries.")
    _compare_spans(source, candidate, old_end, new_end, size, proof)
    proof.update(candidate.data[candidate.footer:])
    if proof.hexdigest() != receipt["protectedBytesSha256"] or dependencies != set(added):
        raise ValueError("Exterior STEP transfer failed its immutable record proof.")
    if _added_digest({item: candidate.body(item, b"CARTESIAN_POINT") for item in added}) != receipt["added2dBytesSha256"]:
        raise ValueError("The transferred 2D control point records changed.")
    return {"unchangedSourceRecordCount": receipt["unchangedSourceRecordCount"],
            "protectedBytesSha256": proof.hexdigest(), "productCount": len(candidate.products)}
