"""Finite linear facet error against a certified axis graph of source CAD.

The enclosure covers convex combinations of facet vertices, including native
face-centre triangle fans. It proves a surface distance bound; material
ownership, graph completeness outside the selected chart and volume coverage
are separate checks.
"""
import math

import numpy as np
from OCP.BRepBndLib import BRepBndLib
from OCP.Bnd import Bnd_Box
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt, gp_Dir, gp_Lin

from contact_bernstein import projected_graph_bounds, rational, outward
from contact_graph_trim import NativeTrimDomain
from contact_source_surface import source_surface


class SourceFacetEncloser:
    def __init__(self, face, uv_rectangle, *, height_axis, chart_axes, parameter_order=(0, 1), parameter_flips=(False, False)):
        if (any(type(v) is not int for v in (height_axis, *chart_axes)) or
                sorted([height_axis, *chart_axes]) != [0, 1, 2]):
            raise ValueError('Height and graph axes must name three distinct source coordinates.')
        if tuple(parameter_order) not in ((0, 1), (1, 0)) or len(parameter_flips) != 2 or any(type(v) is not bool for v in parameter_flips):
            raise ValueError('A supported parameter order and two explicit parameter flip flags are required.')
        if (len(uv_rectangle) != 4 or not all(math.isfinite(v) for v in uv_rectangle) or
                uv_rectangle[0] >= uv_rectangle[1] or uv_rectangle[2] >= uv_rectangle[3]):
            raise ValueError('A finite source UV graph rectangle is required.')
        self.face = TopoDS.Face(face)
        self.surface = source_surface(self.face)
        self.rectangle = tuple(map(rational, uv_rectangle))
        self.height = height_axis
        self.axes = tuple(chart_axes)
        self.order = tuple(parameter_order)
        self.flips = tuple(parameter_flips)
        trim = NativeTrimDomain(self.face).certify(self.rectangle)
        if not trim['passed']:
            raise ValueError('The finite source graph leaves its complete native trim domain.')
        rows = []
        for axis in (self.height, *self.axes):
            row = [0, 0, 0, 0]
            row[axis] = 1
            rows.append(tuple(row))
        graph = projected_graph_bounds(self.surface, self.rectangle, (0, 0, 0), (0, 0),
            permutation=self.order, flips=self.flips, coordinate_rows=rows)
        self.proof = {'nativeTrim': trim, 'jacobianNumeratorLowerBounds': [outward(v) for v in graph['jacobianMinima']],
                      'nonC1StrongMonotonicity': [outward(v) for v in graph['nonC1StrongMonotonicityMinima']] if graph['nonC1StrongMonotonicityMinima'] else None}
        box = Bnd_Box()
        BRepBndLib.Add_s(self.face, box, False)
        self.ray_range = (box.CornerMin().Coord()[self.height]-1, box.CornerMax().Coord()[self.height]+1)
        self.intersector = IntCurvesFace_ShapeIntersector()
        self.intersector.Load(self.face, 1e-9)

    def inverse(self, a, b):
        origin, direction = [0., 0., 0.], [0., 0., 0.]
        origin[self.axes[0]], origin[self.axes[1]] = float(a), float(b)
        direction[self.height] = 1.
        ray = self.intersector
        ray.Perform(gp_Lin(gp_Pnt(*origin), gp_Dir(*direction)), *self.ray_range)
        if not ray.IsDone():
            raise ValueError('A native source graph inverse did not complete.')
        values = []
        for index in range(1, ray.NbPnt()+1):
            uv = (ray.UParameter(index), ray.VParameter(index))
            if (self.rectangle[0] <= rational(uv[0]) <= self.rectangle[1] and
                    self.rectangle[2] <= rational(uv[1]) <= self.rectangle[3]):
                values.append(uv)
        if len(values) != 1:
            raise ValueError('The facet projection has no unique inverse inside the certified source chart.')
        return values[0]

    def enclose(self, vertices_mm):
        points = np.asarray(vertices_mm, dtype=float)
        if points.ndim != 2 or points.shape[1] != 3 or not 3 <= len(points) <= 4096 or not np.all(np.isfinite(points)):
            raise ValueError('A facet needs at least three finite source-world vertices.')
        exact_points = [tuple(rational(v) for v in point) for point in vertices_mm]
        low = tuple(min(p[axis] for p in exact_points) for axis in self.axes)
        high = tuple(max(p[axis] for p in exact_points) for axis in self.axes)
        if any(b <= a for a, b in zip(low, high)):
            raise ValueError('The facet must have a nonempty graph projection.')
        centres = tuple((a+b)/2 for a, b in zip(low, high))
        uv = self.inverse(*centres)
        point, derivatives = self.surface.derivatives(*uv)
        du, dv = derivatives
        a, b, h = *self.axes, self.height
        denominator = du[a]*dv[b]-dv[a]*du[b]
        if denominator == 0:
            raise ValueError('The source tangent plane is singular.')
        slope_a = (du[h]*dv[b]-dv[h]*du[b])/denominator
        slope_b = (du[a]*dv[h]-dv[a]*du[h])/denominator
        intercept = point[h]-slope_a*point[a]-slope_b*point[b]
        plane = [0, 0, 0, -intercept]
        plane[h], plane[a], plane[b] = 1, -slope_a, -slope_b
        first, second = [0, 0, 0, -centres[0]], [0, 0, 0, -centres[1]]
        first[a], second[b] = 1, 1
        corners = [self.inverse(x, z) for x in (low[0], high[0]) for z in (low[1], high[1])]
        target = (low[0]-centres[0], high[0]-centres[0], low[1]-centres[1], high[1]-centres[1])
        accepted = None
        for fraction in (.0003, .001, .003, .01, .03):
            pu = fraction*float(self.rectangle[1]-self.rectangle[0])
            pv = fraction*float(self.rectangle[3]-self.rectangle[2])
            rectangle = (min(p[0] for p in corners)-pu, max(p[0] for p in corners)+pu,
                         min(p[1] for p in corners)-pv, max(p[1] for p in corners)+pv)
            if not (self.rectangle[0] <= rational(rectangle[0]) < rational(rectangle[1]) <= self.rectangle[1] and
                    self.rectangle[2] <= rational(rectangle[2]) < rational(rectangle[3]) <= self.rectangle[3]):
                continue
            enclosure = projected_graph_bounds(self.surface, rectangle, (0, 0, 0), (0, 0),
                permutation=self.order, flips=self.flips, coordinate_rows=(plane, first, second), certify_jacobian=False)
            edges = enclosure['edges']
            if edges[0] < target[0] and edges[1] > target[1] and edges[2] < target[2] and edges[3] > target[3]:
                accepted = rectangle, enclosure
                break
        if accepted is None:
            raise ValueError('No complete finite source chart covers this entire facet projection.')
        rectangle, enclosure = accepted
        residuals = [p[h]-slope_a*p[a]-slope_b*p[b]-intercept for p in exact_points]
        lower = min(residuals)-enclosure['height'][1]
        upper = max(residuals)-enclosure['height'][0]
        return {'sourceUvRectangle': list(rectangle),
                'meshMinusSourceHeightBoundsMm': [outward(lower), outward(upper, True)],
                'maximumDistanceToSourceUpperBoundMm': outward(max(abs(lower), abs(upper)), True),
                'sourceMinusPlaneBoundsMm': [outward(enclosure['height'][0]), outward(enclosure['height'][1], True)],
                'meshMinusPlaneBoundsMm': [outward(min(residuals)), outward(max(residuals), True)],
                'coverage': 'Complete facet convex hull; exact rational source residual hull over a covering UV chart. Global source trim and injectivity were separately checked.'}
