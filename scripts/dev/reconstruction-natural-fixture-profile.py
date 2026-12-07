"""Measure the single test overlap on the frozen three-product STEP."""

import json
import sys

from OCP.TopAbs import TopAbs_FACE

from assembly_step import bounds, inventory, read_step, subshapes
from reconstruction_rays import DirectionalRays


path, *indices = sys.argv[1:]
_, items, _ = inventory(read_step(path))
shapes = [item.shape for item in sorted(items, key=lambda item: bounds(item.shape)[0])][:2]
owners = [int(index) for index in indices]
point, span = [.99995, .5, .5], .01
axis = {"rayBodyIndices": [0, 1], "axis": "x"}
sensor = DirectionalRays(shapes, axis, identify_faces=True)
hits = sensor.crossings(point, span)
assert all(len(group) == 1 for group in hits)
sample = {"pointMm": point, "halfLengthMm": span, "sign": "overlap",
          "sourceCrossingsMm": [point[0] + group[0].offset for group in hits],
          "sourceFaceIndices": [[group[0].face] for group in hits]}
request = {"bodyIndices": owners, "retainedFaceIndices": [hits[0][0].face],
           "trimmedFaceIndices": list(range(1, len(subshapes(shapes[1], TopAbs_FACE)) + 1)),
           "charts": [{"axis": "x", "rayBodyIndices": owners, "rays": [sample]}]}
print(json.dumps(request))
