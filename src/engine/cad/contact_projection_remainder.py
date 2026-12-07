"""Enclose all possible preimages of a YZ footprint on an entire rational CAD support."""
from itertools import product
from contact_bernstein import projected_graph_bounds, rational, outward


def _split_curve(values):
    levels = [values]
    while len(levels[-1]) > 1:
        row = levels[-1]
        levels.append([tuple((a+b)/2 for a,b in zip(row[i],row[i+1])) for i in range(len(row)-1)])
    return [row[0] for row in levels], [row[-1] for row in reversed(levels)]


def _split_patch(rect, net, axis):
    if axis == 0:
        halves = [_split_curve([row[j] for row in net]) for j in range(len(net[0]))]
        nets = [[[halves[j][k][i] for j in range(len(net[0]))] for i in range(len(net))] for k in range(2)]
    else:
        halves = [_split_curve(row) for row in net]
        nets = [[halves[i][k] for i in range(len(net))] for k in range(2)]
    a,b = rect[axis*2:axis*2+2]
    middle = (a+b)/2
    for k, values in enumerate(nets):
        child = list(rect)
        child[axis*2:axis*2+2] = (a,middle) if k == 0 else (middle,b)
        yield tuple(child), values


def support_projection(surface, origin, basis, radius, guard):
    """Single-valued X support over the padded prism; every trimmed point is on that support."""
    n, a, b = basis
    if n[0] != 1 or n[1] != 0 or n[2] != 0:
        return None
    footprint = []
    for i in (1, 2):
        radius_i = (abs(a[i])+abs(b[i]))*rational(radius)+rational(guard)
        footprint.append((origin[i]-radius_i, origin[i]+radius_i))
    full = [x for axis in (0, 1) for x in (surface.knots[axis][surface.degree[axis]], surface.knots[axis][surface.count[axis]])]
    possible = []
    span_count = 0
    for rect, net in surface.bezier(full):
        span_count += 1
        points = [p for row in net for p in row]
        if all(max(p[i+1]/p[3] for p in points) >= low and min(p[i+1]/p[3] for p in points) <= high
               for i, (low, high) in enumerate(footprint)):
            possible.append((rect,net))
    original_possible_spans = len(possible)
    # A coarse whole-span hull may contain a stationary point far from the
    # footprint. Exact de Casteljau subdivision removes only boxes whose full
    # positive-weight hull excludes Y or Z. Every possible preimage remains.
    for depth in range(9):
        possible = [(rect,net) for rect,net in possible if all(
            max(p[i+1]/p[3] for row in net for p in row) >= low and
            min(p[i+1]/p[3] for row in net for p in row) <= high
            for i,(low,high) in enumerate(footprint))]
        if not possible or len(possible)>4096:
            return None
        if depth%4 == 0:
            region = [fn(rect[k] for rect,net in possible) for k,fn in enumerate((min,max,min,max))]
            for permutation in ((0,1), (1,0)):
                for flips in product((False,True), repeat=2):
                    try:
                        graph = projected_graph_bounds(surface, region, (0,0,0), (0,0), permutation, flips)
                    except ValueError:
                        continue
                    return dict(method='complete-source-support-YZ-preimage-span-hulls-and-strict-projection-univalence',
                                totalSpans=span_count, possibleSpans=original_possible_spans,
                                possiblePreimagePatches=len(possible), preimageRectangle=list(map(float,region)),
                                exactSubdivisionDepth=depth, graphSpans=graph['patches'],
                                continuousKnotMonotonicity=bool(graph['nonC1StrongMonotonicityMinima']),
                                yzBoundsMm=[[outward(lo),outward(hi,True)] for lo,hi in footprint])
        if depth<8:
            possible = [child for rect,net in possible for child in _split_patch(rect,net,depth%2)]
    return None
