"""Compare the clipped skins of two adjacent analytic solids in assembly coordinates."""
import math
import os
import sys

sys.path[:0] = [sys.argv[1], os.environ["THERMAL_OCP_PYTHON_DIR"]]
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.gp import gp_Pnt
from source_window_preview import selected_indices, surface


def check_skin(shape, region, box):
    patch, missed = surface(shape, region, box, 0.001)
    assert missed == 0 and patch["region"] == region
    coords = patch["positions"]
    points = list(zip(coords[::3], coords[1::3], coords[2::3]))
    # Every actual source face in this crop is on the plane x=101.
    assert points and all(math.isclose(x, 101) and 20.2 <= y <= 20.8 and 800.2 <= z <= 800.8
                          for x, y, z in points)
    total = 0
    for a, b, c in zip(*[iter(patch["indices"])] * 3):
        _, ya, za = points[a]
        _, yb, zb = points[b]
        _, yc, zc = points[c]
        total += abs((yb - ya) * (zc - za) - (yc - ya) * (zb - za)) / 2
    assert math.isclose(total, 0.36, abs_tol=1e-10), total


window = [100.8, 20.2, 800.2, 101.2, 20.8, 800.8]
for i, name in enumerate(["housing", "cover"]):
    shape = BRepPrimAPI_MakeBox(gp_Pnt(100 + i, 20, 800), 1, 1, 1).Solid()
    check_skin(shape, name, window)
rules = [{"id": "housing", "cadName": "assembly/a[1]"}, {"id": "cover", "cadName": "assembly/*"}]
assert selected_indices(["assembly/b", "assembly/a[1]"], rules, ["housing", "cover"]) == [("housing", 1), ("cover", 0)]
for names in (["assembly/a1", "assembly/b"], ["assembly/a[1]", "assembly/b", "assembly/c"]):
    try:
        selected_indices(names, rules, ["housing", "cover"])
    except ValueError:
        continue
    raise AssertionError("Ambiguous or missing source assignment was accepted")
print("PASS: two world-space STEP skins, exact clipped areas, no box caps, unique source assignments")
