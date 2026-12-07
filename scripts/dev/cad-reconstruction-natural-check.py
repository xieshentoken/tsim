"""Run with the staged CAD Python environment and src/engine/cad on PYTHONPATH."""

from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder, BRepPrimAPI_MakePrism
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.Geom2d import Geom2d_Line
from OCP.ShapeAnalysis import ShapeAnalysis_Surface
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Ax2d, gp_Dir2d, gp_Pnt, gp_Pnt2d, gp_Vec

from assembly_repair import LocalBooleans, solid_mass, valid
from assembly_step import bounds, inventory, read_step, subshapes
from reconstruction_assembly import _potential_neighbours
from reconstruction_natural import apply_natural_interface, verify_natural_interface
from reconstruction_natural_atlas import AtlasStation, trace_continuation, trace_equality
from reconstruction_natural_contact import readback_ribbon_patches, ribbon_patch_area
from reconstruction_natural_rays import measure_source_chart, verify_chart, verify_duplicate_rays
from reconstruction_natural_topology import attach_exact_trim, partition_shell, replace_partition
from reconstruction_protection import ContactPatch
from reconstruction_rays import DirectionalRays
from reconstruction_stock import write_stock_donor
from reconstruction_trim_domain import proven_outside_trim


def prism(coords):
    polygon = BRepBuilderAPI_MakePolygon()
    for x, y in coords:
        polygon.Add(gp_Pnt(x, y, 0.))
    polygon.Close()
    face = BRepBuilderAPI_MakeFace(polygon.Wire()).Face()
    return BRepPrimAPI_MakePrism(face, gp_Vec(0., 0., 1.)).Shape()


def must_reject(action):
    try:
        action()
    except ValueError:
        return
    raise AssertionError("The invalid reconstruction was accepted.")


def check_signed_rays(original):
    source = prism(((.9, 0), (2, 0), (2, 2), (1.1, 2)))
    clipped = prism(((1., 0), (2, 0), (2, 2), (1.1, 2), (1., 1.)))
    chart = {"axis": "x", "rayBodyIndices": [0, 1], "rays": []}
    request = {"bodyIndices": [0, 1], "retainedFaceIndices": [], "trimmedFaceIndices": []}
    sensor = DirectionalRays([original, source], chart, identify_faces=True)
    for y, sign, crossings in ((.5, "overlap", (1., .95)), (1., "junction", (1., 1.)),
                               (1.5, "clearance", (1., 1.05))):
        point = [1., y, .5]
        faces = [sorted({hit.face for hit in row}) for row in sensor.crossings(point, .2)]
        chart["rays"].append({"pointMm": point, "halfLengthMm": .2, "sign": sign,
                              "sourceCrossingsMm": list(crossings), "sourceFaceIndices": faces})
        request["retainedFaceIndices"].extend(faces[0])
        request["trimmedFaceIndices"].extend(faces[1])
    request["retainedFaceIndices"] = sorted(set(request["retainedFaceIndices"]))
    request["trimmedFaceIndices"] = list(range(1, len(subshapes(source, TopAbs_FACE)) + 1))
    request["charts"] = [chart]
    before = measure_source_chart([original, source], request, chart)
    after = verify_chart([original, clipped], request, chart, before)
    assert after["maxCrossingDriftMm"] <= 1e-9
    assert {key: value["count"] for key, value in after["source"].items()} == {
        "overlap": 1, "clearance": 1, "junction": 1}
    must_reject(lambda: verify_chart([original, source], request, chart, before))
    overtrim = prism(((1.1, 0), (2, 0), (2, 2), (1.1, 2)))
    must_reject(lambda: verify_chart([original, overtrim], request, chart, before))
    reverse = {"bodyIndices": [1, 0], "retainedFaceIndices": request["trimmedFaceIndices"],
               "trimmedFaceIndices": request["retainedFaceIndices"]}
    clipped_left = prism(((0, 0), (.9, 0), (1., 1.), (1., 2), (0, 2)))
    receipt = measure_source_chart([original, source], reverse, chart)
    assert verify_chart([clipped_left, source], reverse, chart, receipt)["maxCrossingDriftMm"] <= 1e-9
    boolean = LocalBooleans()
    lineage = {0: request["retainedFaceIndices"], 1: request["trimmedFaceIndices"]}
    repaired, cut = apply_natural_interface([original, source], request, [before], lineage, boolean)
    duplicate = verify_duplicate_rays(cut.component, request["charts"])
    assert duplicate["sampleCount"] == 2 and duplicate["maxDuplicateCrossingDriftMm"] < 1e-12
    must_reject(lambda: verify_duplicate_rays(original, request["charts"]))
    with TemporaryDirectory(prefix="natural-contour-check-") as directory:
        donor = Path(directory) / "controlled-natural.step"
        write_stock_donor(repaired, donor)
        _, occurrences, _ = inventory(read_step(str(donor)))
        assert len(occurrences) == 1 and all(valid(occurrences[0].shape))
        result = verify_natural_interface([original, occurrences[0].shape], request, [before], cut, boolean)
        assert abs(result["removedVolumeMm3"] - .05) <= 1e-12
        assert result["afterFaceCount"] == 1 and abs(result["afterAreaMm2"] - 1.) <= 1e-12
    surfaces = [TopoDS.Face(subshapes(shape, TopAbs_FACE)[charts[0] - 1]) for shape, charts in
                zip((original, source), chart["rays"][1]["sourceFaceIndices"], strict=True)]
    maps = [ShapeAnalysis_Surface(BRep_Tool.Surface_s(face)) for face in surfaces]

    def native_uv(y, z, side=0):
        return maps[side].ValueOfUV(gp_Pnt(1., y, z), 1e-12).Coord()

    uv0, uv1 = native_uv(1., .2), native_uv(1., .8)
    fixed = next(i for i in range(2) if uv0[i] != uv1[i])
    parameters = []
    for z in (.2, .35, .5, .65, .8):
        bounds = sorted([native_uv(.9, z)[1 - fixed], native_uv(1.1, z)[1 - fixed]])
        parameters.append(AtlasStation(native_uv(1., z)[fixed], tuple(bounds), native_uv(1., z, 1)))
    parameters.sort(key=lambda station: station.fixed_uv)
    section = trace_equality(*surfaces, parameters, fixed_axis=fixed, world_axis=0,
                             limit_mm=1e-7, trace_limit_mm=1e-9)
    continuation = trace_continuation(*surfaces, uv0, uv1, (native_uv(1., .2, 1), native_uv(1., .8, 1)),
                                      (1., 1.), world_axis=0, limit_mm=1e-7)
    for guide in (section, continuation):
        assert max(guide.native_support_residuals_mm) <= 1e-9
        assert max(abs(p[1] - 1.) for p in guide.station_points_mm) <= 1e-9


def check_shell_partition(original):
    faces = subshapes(original, TopAbs_FACE)
    start, end = gp_Pnt(1., .5, 0.), gp_Pnt(1., .5, 1.)
    edge = BRepBuilderAPI_MakeEdge(start, end).Edge()
    adaptor = BRepAdaptor_Curve(edge)
    support = TopoDS.Face(faces[1])
    projector = ShapeAnalysis_Surface(BRep_Tool.Surface_s(support))
    face_chart = lambda p: projector.ValueOfUV(gp_Pnt(*p), 1e-12)
    assert proven_outside_trim(support, face_chart((1., -2e-7, .5)))
    assert not proven_outside_trim(support, face_chart((1., 2e-7, .5)))
    assert not proven_outside_trim(support, face_chart((1., 0., .5)))
    a, b = [projector.ValueOfUV(anchor, 1e-12) for anchor in (start, end)]
    trim = Geom2d_Line(gp_Ax2d(a, gp_Dir2d(b.X() - a.X(), b.Y() - a.Y())))
    attach_exact_trim(BRep_Builder(), edge, support, trim,
                      (adaptor.FirstParameter(), adaptor.LastParameter()), 1e-7)
    partition = partition_shell(original, {2: [edge]}, range(1, 7), 1e-7)
    assert len(partition.face_domains) == 7 and len(partition.rim_segments) == 2
    patch, = [face for i, j, face in partition.face_domains if (i, j) == (2, 1)]
    candidate = replace_partition(original, partition, subshapes(patch, TopAbs_EDGE), {(2, 1)}, [patch])
    assert all(valid(candidate)) and abs(solid_mass(candidate, "natural test") - 2) < 1e-10
    assert any(face.IsSame(faces[0]) for face in subshapes(candidate, TopAbs_FACE))
    must_reject(lambda: partition_shell(original, {2: [edge]}, [2], 1e-7))


def check_cylindrical_trim_transport():
    wedge = BRepPrimAPI_MakeCylinder(2., 1., .7).Shape()
    face, = [TopoDS.Face(f) for f in subshapes(wedge, TopAbs_FACE)
             if BRepAdaptor_Surface(TopoDS.Face(f)).GetType() == GeomAbs_Cylinder]
    area = ribbon_patch_area(face)
    assert abs(area - 1.4) < 1e-12
    patch = ContactPatch(bounds(face), area, face)
    with TemporaryDirectory(prefix="natural-cylindrical-trim-") as directory:
        path = Path(directory) / "trimmed-cylinder.step"
        write_stock_donor(wedge, path)
        _, occurrences, _ = inventory(read_step(str(path)))
        readback = occurrences[0].shape
        matched, = readback_ribbon_patches(readback, [patch], [(.35, .5)])
        assert abs(matched.area - area) < 1e-12
        must_reject(lambda: readback_ribbon_patches(readback, [patch], [(.75, .5)]))


def check_native_neighbour_mapping(original):
    neighbour = BRepPrimAPI_MakeBox(gp_Pnt(1., 0., 0.), 1., 2., 1.).Shape()
    row = {"bodyIndex": 0, "sourceChangedFaceIndices": [1], "candidateChangedFaceIndices": [2],
           "reconstructedEdges": [{"affectedFaceIndicesBefore": [1]}],
           "reconstructedSupports": [{"newFaceIndex": 2}]}
    source, candidate, kernel = [original, neighbour], {0: original}, {"bodies": [row]}
    assert _potential_neighbours(source, candidate, kernel, set(), []) == [(0, 1)]
    row["candidateChangedFaceIndices"] = [0]
    must_reject(lambda: _potential_neighbours(source, candidate, kernel, set(), []))


original = BRepPrimAPI_MakeBox(1., 2., 1.).Shape()
check_signed_rays(original)
check_shell_partition(original)
check_cylindrical_trim_transport()
check_native_neighbour_mapping(original)
print("PASS signed material boundaries and scoped exact shell reconstruction")
