"""Sample solid interiors on physical CAD rays. Preserve unresolved geometry as evidence."""
import json
import math
import os
import sys
from pathlib import Path

for key in ("THERMAL_OCP_PYTHON_DIR", "THERMAL_NUMERIC_PYTHON_DIR"):
    sys.path.insert(0, os.environ[key])
import numpy as np
from scipy import ndimage
from OCP.BRep import BRep_Builder
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepGProp import BRepGProp
from OCP.BRepTools import BRepTools
from OCP.Bnd import Bnd_Box
from OCP.GProp import GProp_GProps
from OCP.IntCurveSurface import IntCurveSurface_TransitionOnCurve as Transition
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS_Shape
from OCP.gp import gp_Dir, gp_Lin, gp_Pnt


def solid_inventory(work):
    source = TopoDS_Shape()
    if not BRepTools.Read_s(source, str(work / "source.brep"), BRep_Builder()):
        raise ValueError("Could not read the millimetre CAD solid inventory.")
    shapes, bounds, volumes = [], [], []
    explorer = TopExp_Explorer(source, TopAbs_SOLID)
    refs = json.loads((work / "body-order.json").read_text())
    while explorer.More():
        shape = explorer.Current()
        box = Bnd_Box()
        BRepBndLib.AddOptimal_s(shape, box, False, False)
        bounds.append([*box.CornerMin().Coord(), *box.CornerMax().Coord()])
        prop = GProp_GProps()
        BRepGProp.VolumeProperties_s(shape, prop)
        ref = refs[len(shapes)]
        if not math.isclose(prop.Mass(), ref["mass"], rel_tol=1e-5, abs_tol=1e-5) or math.dist(prop.CentreOfMass().Coord(), ref["center"]) > 1e-4:
            raise ValueError(f"Shape {len(shapes)} does not match its inspected CAD identity.")
        BRepGProp.VolumeProperties_s(shape, prop, 1.e-7, True, False)
        if not prop.Mass() > 0:
            raise ValueError("The CAD inventory contains a non-positive solid.")
        shapes.append(shape)
        volumes.append(prop.Mass())
        explorer.Next()
    if len(shapes) != len(refs):
        raise ValueError("The paired CAD inventory lost a solid.")
    return shapes, np.asarray(bounds), volumes


def planes(bounds, axis, enclosure, spacing, axis_limit):
    low, high = enclosure[:, axis]
    lo = max(low, bounds[:, axis].min() - spacing)
    hi = min(high, bounds[:, axis+3].max() + spacing)
    if not low < hi or not lo < high or bounds[:, axis].min() <= low or bounds[:, axis+3].max() >= high:
        raise ValueError("The air enclosure must surround every assigned solid.")
    fixed = [lo, hi]
    for body in bounds:
        if body[axis+3] - body[axis] < 4 * spacing:
            fixed.extend((body[axis], body[axis+3]))
    anchors = []
    for value in sorted(fixed):
        if not anchors or value - anchors[-1] > min(spacing / 6, 0.15):
            anchors.append(value)
    anchors[-1] = hi
    points = [lo]
    for a, b in zip(anchors, anchors[1:]):
        count = max(1, math.ceil((b-a)/spacing))
        if len(points) + count > min(1_000_000, axis_limit):
            raise ValueError("Requested spacing exceeds the Cartesian sampling budget.")
        points.extend(np.linspace(a, b, count+1)[1:])
    for edge, end, direction in ((lo, low, -1), (hi, high, 1)):
        pad = abs(end-edge)
        if pad == 0:
            continue
        # A thin solid and a distant wall can share transverse planes. Limit
        # the graded fringe so it does not create very flat air cells there.
        cap = 4 * spacing
        widths, total, width = [], 0., spacing
        while total < pad and width < cap:
            widths.append(width)
            total += width
            width = min(cap, 1.25 * width)
        remaining = max(0, math.ceil((pad-total) / cap))
        if remaining + len(points) > min(1_000_000, axis_limit):
            raise ValueError("The enclosure exceeds the Cartesian sampling budget.")
        widths.extend([cap] * remaining)
        sizes = np.asarray(widths)
        extra = edge + direction * np.cumsum(sizes * (pad / sizes.sum()))
        extra[-1] = end
        points = list(extra[::-1]) + points if direction < 0 else points + list(extra)
    return np.asarray(points)


def spans(cross, x, y, low, high):
    cross.Perform(gp_Lin(gp_Pnt(x, y, 0), gp_Dir(0, 0, 1)), low, high)
    if not cross.IsDone():
        return None
    events = []
    for index in range(1, cross.NbPnt()+1):
        sense = cross.Transition(index)
        if sense in (Transition.IntCurveSurface_In, Transition.IntCurveSurface_Out):
            events.append((cross.WParameter(index), 1 if sense == Transition.IntCurveSurface_In else -1))
    groups = []
    for z, sign in sorted(events):
        if groups and abs(z-groups[-1][0]) < 1.e-6:
            groups[-1][1] += sign
        else:
            groups.append([z, sign])
    intervals = []
    start = None
    for z, delta in groups:
        if not delta:
            continue
        if (delta > 0) != (start is None):
            return None
        if delta > 0:
            start = z
        else:
            intervals.append((start, z))
            start = None
    return intervals if start is None else None


def point_fallback(shape, x, y, z, bounds):
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.TopAbs import TopAbs_IN, TopAbs_ON, TopAbs_OUT
    classifier = BRepClass3d_SolidClassifier(shape)
    owned = []
    for k in np.flatnonzero((z >= bounds[2]) & (z <= bounds[5])):
        classifier.Perform(gp_Pnt(x, y, z[k]), 1.e-7)
        state = classifier.State()
        if state not in (TopAbs_IN, TopAbs_ON, TopAbs_OUT):
            raise ValueError("An ambiguous CAD ray could not be resolved by solid point classification.")
        if state == TopAbs_IN:
            owned.append(k)
    return np.asarray(owned, dtype=np.int64)


def sample(job):
    work = Path(job["work"])
    shapes, bounds, volumes = solid_inventory(work)
    spacing = job["spacingMm"]
    enclosure = np.array([job["enclosure"][k] for k in ("min", "max")]) * 1000
    max_samples = job["maxSamples"]
    axes = [planes(bounds, i, enclosure, spacing, max_samples) for i in range(3)]
    dims = tuple(len(p)-1 for p in axes)
    if math.prod(dims) > max_samples:
        raise ValueError(f"Requested grid needs {math.prod(dims):,} sampling cells (budget {max_samples:,}).")
    x, y, z = [(p[1:]+p[:-1])*0.5 for p in axes]
    names = list(dict.fromkeys(row["region"] for row in job["bodies"]))
    if len(names) > 255:
        raise ValueError("Cartesian sampling supports up to 255 assigned regions.")
    zones = np.zeros(dims, np.uint8)
    cad = np.zeros(len(names)+1)
    fallback = overlaps = 0
    for row in job["bodies"]:
        index, name = row["index"], row["region"]
        label = names.index(name)+1
        b, shape = bounds[index], shapes[index]
        cad[label] += volumes[index]
        cross = IntCurvesFace_ShapeIntersector()
        cross.Load(shape, 1.e-7)
        for ix in np.flatnonzero((x >= b[0]) & (x <= b[3])):
            for iy in np.flatnonzero((y >= b[1]) & (y <= b[4])):
                try:
                    intervals = spans(cross, x[ix], y[iy], b[2]-2, b[5]+2)
                except Standard_Failure:
                    intervals = None
                line = zones[ix, iy]
                if intervals is None:
                    fallback += 1
                    owned = point_fallback(shape, x[ix], y[iy], z, b)
                    entered = line[owned]
                    overlaps += np.count_nonzero((entered != 0) & (entered != label))
                    line[owned[entered == 0]] = label
                    continue
                for lo, hi in intervals:
                    k, j = np.searchsorted(z, [lo, hi])
                    selected = line[k:j]
                    overlaps += np.count_nonzero((selected != 0) & (selected != label))
                    selected[selected == 0] = label
        print(f"Sampled {name} ({index+1}/{len(shapes)})", flush=True)
    dx, dy, dz = map(np.diff, axes)
    volume = np.zeros(len(cad))
    area = dy[:, None]*dz[None, :]
    for zone_slice, width in zip(zones, dx):
        volume += width*np.bincount(zone_slice.ravel(), weights=area.ravel(), minlength=len(cad))
    rows = []
    rois = ndimage.find_objects(zones, max_label=len(names))
    for label, (name, roi) in enumerate(zip(names, rois), 1):
        if roi is None:
            raise ValueError(f"Spacing {spacing:g} mm lost the entire region {name}.")
        components = ndimage.label(zones[roi] == label)[1]
        rows.append(dict(region=name, cadMm3=cad[label], gridMm3=volume[label],
                         relative=volume[label]/cad[label]-1, components=components))
    evidence = dict(sourceSha256=job["sourceHash"], spacingMm=spacing, regions=rows, dimensions=dims,
                    cellCount=int(zones.size), fallbackRays=fallback, doubleOccupiedCells=int(overlaps))
    (work / "grid.json").write_text(json.dumps(evidence, indent=2))
    np.savez_compressed(work / "grid.npz", labels=zones, x=axes[0], y=axes[1], z=axes[2])


if __name__ == "__main__":
    sample(json.loads(Path(sys.argv[1]).read_text()))
