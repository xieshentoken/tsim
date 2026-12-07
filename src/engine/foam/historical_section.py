"""Worker for read-only OpenFOAM plane sections. All input files belong to an isolated mesh snapshot."""

import json
import math
import os
from pathlib import Path
import re
import sys

import numpy as np
from vtkmodules.util.numpy_support import numpy_to_vtk, numpy_to_vtkIdTypeArray, vtk_to_numpy
from vtkmodules.vtkCommonCore import vtkPoints
from vtkmodules.vtkCommonDataModel import vtkCellArray, vtkPlane, vtkPolyData
from vtkmodules.vtkCommonExecutionModel import vtkAlgorithm
from vtkmodules.vtkFiltersCore import vtkCutter, vtkTriangleFilter
from vtkmodules.vtkIOGeometry import vtkOpenFOAMReader

from section_measurement import GEOMETRY_TOL_MM, measure_sections


MAX_POLYGONS = 450_000
MAX_VERTICES = 3_000_000
MAX_POLYGON_WORDS = 3_000_000
MAX_OUTPUT_BYTES = 64 * 1024 * 1024
MIN_SECTION_AREA_MM2 = 1e-8
SOURCE_LABEL = "openFoamCellLabel"
NATIVE_COUNTS = {"points": 5_000_000, "faces": 12_000_000, "owner": 12_000_000,
                 "neighbour": 12_000_000, "boundary": 1024}
COMMENT = re.compile(rb"/\*.*?\*/|//[^\n]*", re.S)


def verify_headers(folder):
    for name, maximum in NATIVE_COUNTS.items():
        with (folder / name).open("rb") as handle:
            head = COMMENT.sub(b" ", handle.read(64 * 1024))
        header, close, values = head.partition(b"}")
        count = re.match(rb"\s*(\d+)\s*[(\{]", values) if close else None
        if not re.search(rb"\bformat\s+ascii\s*;", header) or not count or int(count[1]) > maximum:
            raise ValueError(f"The native {name} file exceeds the ASCII section limits.")


def original_points(path, vtk_original):
    # The VTK OpenFOAM reader keeps vtkPoints in Float32 even when ASCII numbers
    # are read as doubles. Recover the sealed coordinates in native point order.
    text = COMMENT.sub(b" ", path.read_bytes())
    _, header_end, values = text.partition(b"}")
    list_start = re.match(rb"\s*(\d+)\s*\(", values)
    if not header_end or not list_start or int(list_start[1]) != len(vtk_original):
        raise ValueError("Could not verify the native OpenFOAM point order.")
    body = values[list_start.end():].translate(bytes.maketrans(b"();", b"   "))
    points = np.fromstring(body, dtype=np.float64, sep=" ").reshape(-1, 3)
    if points.shape != vtk_original.shape or not np.isfinite(points).all() or \
            not np.array_equal(points.astype(vtk_original.dtype), vtk_original):
        raise ValueError("The OpenFOAM reader's point addressing differs from the sealed native points.")
    return points


def vtk_errors(obj, errors, label):
    obj.AddObserver("ErrorEvent", lambda *_: errors.append(label))


class Region:
    def __init__(self, snapshot, index, manifest):
        self.name = manifest["name"]
        self.kind = manifest["kind"]
        self.errors = []
        folder = snapshot / str(index) / "constant/polyMesh"
        verify_headers(folder)
        reader = vtkOpenFOAMReader()
        vtk_errors(reader, self.errors, "Could not parse the native mesh files.")
        reader.SetFileName(str(snapshot / str(index) / "mesh.foam"))
        reader.ListTimeStepsByControlDictOff()
        reader.CreateCellToPointOff()
        reader.CacheMeshOff()
        reader.SkipZeroTimeOff()
        if hasattr(reader, "DecomposePolyhedraOff"):
            reader.DecomposePolyhedraOff()
        reader.UpdateInformation()
        reader.DisableAllPatchArrays()
        reader.SetPatchArrayStatus("internalMesh", 1)
        reader.DisableAllCellArrays()
        reader.DisableAllPointArrays()
        reader.DisableAllLagrangianArrays()
        reader.Update()
        output = reader.GetOutput()
        grid = output.GetBlock(0) if output.GetNumberOfBlocks() else None
        if self.errors or grid is None or not grid.IsA("vtkUnstructuredGrid") or grid.GetNumberOfCells() != manifest["cells"]:
            raise ValueError(f"The native cell count or topology for {self.name} disagrees with the accepted mesh.")
        cell_types = vtk_to_numpy((grid.GetCellTypes() if hasattr(grid, "GetDistinctCellTypes") else grid.GetCellTypesArray()))
        if len(cell_types) != manifest["cells"] or not np.isin(cell_types, (10, 12, 13, 14, 42)).all():
            raise ValueError(f"The native region {self.name} contains unsupported or empty volume cells.")
        coordinates = original_points(folder / "points", vtk_to_numpy(grid.GetPoints().GetData()))
        vtk_points = vtkPoints()
        vtk_points.SetData(numpy_to_vtk(coordinates))
        grid.SetPoints(vtk_points)
        self.coordinates = coordinates
        self.grid = grid
        self.bounds = grid.GetBounds()
        if not all(math.isfinite(x) and abs(x) <= 10_000 for x in self.bounds):
            raise ValueError(f"The native coordinate range for {self.name} exceeds the section limit.")
        labels = numpy_to_vtk(np.arange(grid.GetNumberOfCells(), dtype=np.uint32))
        labels.SetName(SOURCE_LABEL)
        grid.GetCellData().AddArray(labels)
        self.plane = vtkPlane()
        self.cutter = vtkCutter()
        vtk_errors(self.cutter, self.errors, "Could not cut a native mesh cell.")
        self.cutter.SetInputData(grid)
        self.cutter.SetCutFunction(self.plane)
        self.cutter.GenerateTrianglesOff()
        self.cutter.SetOutputPointsPrecision(vtkAlgorithm.DOUBLE_PRECISION)

    def cut(self, axis, coordinate_mm, lower_limit_mm):
        exterior_lower = abs(coordinate_mm - lower_limit_mm) <= GEOMETRY_TOL_MM
        coordinate = (lower_limit_mm if exterior_lower else coordinate_mm) / 1000
        # Use the limit from smaller axis values at a coincident native face.
        # The whole mesh's exterior minimum has only a larger-side owner.
        origin = [0., 0., 0.]
        query = math.nextafter(coordinate, math.inf if exterior_lower else -math.inf)
        origin[axis] = query
        normal = [0., 0., 0.]
        normal[axis] = 1
        self.plane.SetOrigin(*origin)
        self.plane.SetNormal(*normal)
        self.errors.clear()
        self.cutter.Update()
        poly = self.cutter.GetOutput()
        polygon_count = poly.GetNumberOfPolys()
        row = dict(region=self.name, kind=self.kind, areaMm2=0.,
                   planeOnNativePoints=bool(np.any(np.abs(self.coordinates[:, axis] - coordinate) <= GEOMETRY_TOL_MM / 1000)),
                   ownership="positive-boundary" if exterior_lower else "negative",
                   points=np.empty((0, 3)), ids=np.empty(0, np.uint32), areas=np.empty(0),
                   offsets=np.array([0], np.int64), indices=np.empty(0, np.int64))
        if self.errors:
            raise ValueError(f"{self.name}: {self.errors[0]}")
        if not polygon_count:
            return row
        polys = poly.GetPolys()
        if polygon_count > MAX_POLYGONS or poly.GetNumberOfPoints() > MAX_VERTICES or polys.GetNumberOfConnectivityIds() > MAX_POLYGON_WORDS:
            raise ValueError("The full native section exceeds the polygon budget. Choose a different plane.")
        coordinates_m = vtk_to_numpy(poly.GetPoints().GetData())
        if coordinates_m.dtype != np.float64:
            raise ValueError("The ParaView runtime did not retain double precision in the native section.")
        positions = coordinates_m * 1000
        positions[:, axis] = coordinate_mm
        ids = poly.GetCellData().GetArray(SOURCE_LABEL)
        if ids is None or ids.GetNumberOfTuples() != poly.GetNumberOfCells():
            raise ValueError("The section lost native OpenFOAM cell labels.")
        ids = vtk_to_numpy(ids)[poly.GetNumberOfVerts() + poly.GetNumberOfLines():][:polygon_count].copy()
        offsets = vtk_to_numpy(polys.GetOffsetsArray()).astype(np.int64, copy=True)
        indices = vtk_to_numpy(polys.GetConnectivityArray()).astype(np.int64, copy=True)
        if np.any(ids >= self.grid.GetNumberOfCells()) or np.any(np.diff(offsets) < 3):
            raise ValueError("Invalid native polygon addressing in section output.")

        # Suppress zero-area contacts at vertices/edges. Translate before area
        # summation to preserve the precision of polygons far from the origin.
        sizes = np.diff(offsets)
        dimensions = [dim for dim in range(3) if dim != axis]
        point_2d = positions[indices][:, dimensions]
        centered = point_2d - np.repeat(point_2d[offsets[:-1]], sizes, axis=0)
        twice_area = centered[:-1, 0] * centered[1:, 1] - centered[:-1, 1] * centered[1:, 0]
        twice_area = np.append(twice_area, 0.)
        areas = np.abs(np.add.reduceat(twice_area, offsets[:-1])) / 2
        keep = areas >= MIN_SECTION_AREA_MM2
        if not keep.all():
            indices = indices[np.repeat(keep, sizes)]
            offsets = np.concatenate(([0], np.cumsum(sizes[keep])))
            ids = ids[keep]
        row.update(points=positions, ids=ids, offsets=offsets, indices=indices, areas=areas[keep], areaMm2=float(areas[keep].sum()))
        return row


def stage_drawing(data, path):
    points, offsets, indices, labels = (data[k] for k in ("points", "offsets", "indices", "ids"))
    triangles = np.empty(0, np.uint32)
    lines = np.empty(0, np.uint32)
    if len(labels):
        # Copy only true perimeter sides. Triangle-filter diagonals are never
        # available to the edge actors or to the measurement.
        next_indices = np.roll(indices, -1)
        next_indices[offsets[1:] - 1] = indices[offsets[:-1]]
        # Numerically equivalent endpoints must be rendered as a single wire.
        _, distinct, inverse = np.unique(np.rint(points / GEOMETRY_TOL_MM).astype(np.int64), axis=0,
                                         return_index=True, return_inverse=True)
        canonical = distinct[inverse.reshape(-1)]
        edges = np.sort(np.column_stack((canonical[indices], canonical[next_indices])), axis=1)
        edges = np.unique(edges[edges[:, 0] != edges[:, 1]], axis=0)
        lines = np.column_stack((np.full(len(edges), 2, dtype=np.uint32), edges)).ravel()
        cells = vtkCellArray()
        cells.SetData(numpy_to_vtkIdTypeArray(offsets, deep=True), numpy_to_vtkIdTypeArray(indices, deep=True))
        vtk_points = vtkPoints()
        vtk_points.SetData(numpy_to_vtk(points))
        poly = vtkPolyData()
        poly.SetPoints(vtk_points)
        poly.SetPolys(cells)
        rings = numpy_to_vtk(np.arange(len(labels), dtype=np.uint32))
        rings.SetName("sectionRing")
        poly.GetCellData().AddArray(rings)
        triangulator = vtkTriangleFilter()
        triangulator.SetInputData(poly)
        triangulator.Update()
        drawn = triangulator.GetOutput()
        connectivity = drawn.GetPolys()
        triangles = vtk_to_numpy(connectivity.GetConnectivityArray())
        xyz = points[triangles].reshape(-1, 3, 3)
        areas = np.linalg.norm(np.cross(xyz[:, 1] - xyz[:, 0], xyz[:, 2] - xyz[:, 0]), axis=1) / 2
        ring_ids = vtk_to_numpy(drawn.GetCellData().GetArray("sectionRing"))
        drawn_areas = np.bincount(ring_ids, weights=areas, minlength=len(labels))
        if not np.allclose(drawn_areas, data["areas"], rtol=1e-7, atol=1e-9):
            raise ValueError("Could not triangulate the complete native section area for display.")
    arrays = [(points.ravel(), "<f4"), (labels, "<u4"), (offsets, "<u4"),
              (indices, "<u4"), (triangles, "<u4"), (lines, "<u4")]
    lengths = [len(array) for array, _ in arrays]
    if sum(lengths) * 4 > MAX_OUTPUT_BYTES:
        raise ValueError("The native section exceeds the display data budget. Choose a different plane.")
    with path.open("wb") as handle:
        for array, dtype in arrays:
            array.astype(dtype, copy=False).tofile(handle)
    return dict(lengths=lengths, **{key: data[key] for key in
                ("region", "kind", "areaMm2", "planeOnNativePoints", "ownership")})


def reply(payload):
    print(json.dumps(payload, allow_nan=False, separators=(",", ":")), flush=True)


def worker(snapshot):
    manifest = json.loads((snapshot / "manifest.json").read_text())
    regions = [Region(snapshot, index, region) for index, region in enumerate(manifest)]
    bounds = [1000 * (min if side % 2 == 0 else max)(region.bounds[side] for region in regions) for side in range(6)]
    reply(dict(ready=True))
    cached_plane = None
    cached_cut = None
    for line in os.fdopen(os.dup(0), encoding="utf-8"):
        try:
            request = json.loads(line)
            axis = "xyz".index(request["axis"])
            coordinate = request["coordinateMm"]
            if not bounds[2 * axis] - GEOMETRY_TOL_MM <= coordinate <= bounds[2 * axis + 1] + GEOMETRY_TOL_MM:
                raise ValueError("The section coordinate lies outside the native mesh bounds.")
            plane = (axis, coordinate)
            if cached_plane != plane:
                cached_cut = cached_plane = None
                cut = [region.cut(axis, coordinate, bounds[2 * axis]) for region in regions]
                if sum(len(row["ids"]) for row in cut) > MAX_POLYGONS or sum(len(row["indices"]) for row in cut) > MAX_POLYGON_WORDS:
                    raise ValueError("The full native section exceeds the polygon budget. Choose a different plane.")
                cached_cut = cut
                cached_plane = plane
            if "measure" in request:
                response = dict(measurement=measure_sections(cached_cut, axis, request["measure"]))
            else:
                rows = [stage_drawing(row, snapshot / f"section-{index}.bin") for index, row in enumerate(cached_cut)]
                response = dict(regions=rows)
                if sum(sum(row["lengths"]) for row in rows) * 4 > MAX_OUTPUT_BYTES:
                    raise ValueError("The full native section exceeds the display data budget. Choose a different plane.")
            reply(dict(bounds=bounds, **response))
        except (ValueError, RuntimeError) as error:
            reply(dict(error=str(error)))


if __name__ == "__main__":
    try:
        worker(Path(sys.argv[1]))
    except (ValueError, RuntimeError) as error:
        reply(dict(error=str(error)))
