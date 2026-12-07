"""Real OCCT proof for empty-set occupancy, and unchanged rejection of material outside bounds."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/engine/cad"))
from OCP.BOPAlgo import BOPAlgo_CUT
from OCP.BRep import BRep_Builder
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.TopoDS import TopoDS_Compound, TopoDS_Shape
from OCP.gp import gp_Pnt
from assembly_repair import LocalBooleans, LocalBooleanError, empty_compound, occupancy_difference, solid_mass, verify_ownership

boolean = LocalBooleans()
empty = TopoDS_Compound()
BRep_Builder().MakeCompound(empty)
assert empty_compound(empty)
assert not empty_compound(TopoDS_Shape())
try:
    occupancy_difference(TopoDS_Shape(), empty, boolean)
    raise AssertionError("Null shapes must not count as empty-set proof")
except ValueError:
    pass
box = BRepPrimAPI_MakeBox(10, 10, 2).Shape()
assert not empty_compound(box)
try:
    boolean(BOPAlgo_CUT, empty, empty, "Expected native empty-input rejection")
    raise AssertionError("Native errors must remain strict")
except LocalBooleanError:
    pass
assert solid_mass(occupancy_difference(empty, empty, boolean), "proof") == 0
assert solid_mass(occupancy_difference(empty, box, boolean), "proof") == 0
assert abs(solid_mass(occupancy_difference(box, empty, boolean), "proof") - 200) < 1e-9
# Full pair window: both outside sets are provably empty, native warning is irrelevant to the set identity.
owner = BRepPrimAPI_MakeBox(gp_Pnt(0,0,0), gp_Pnt(10,10,2)).Shape()
trim = BRepPrimAPI_MakeBox(gp_Pnt(0,0,1.5), gp_Pnt(10,10,3.5)).Shape()
window = BRepPrimAPI_MakeBox(gp_Pnt(-.01,-.01,-.01), gp_Pnt(10.01,10.01,3.51)).Shape()
after = boolean(BOPAlgo_CUT, trim, owner, "Native fixture cut")
proof = verify_ownership(trim, after, owner, window, boolean, 50)
assert proof["sourceEmpty"] and proof["candidateEmpty"]
assert proof["symmetricDifferenceMm3"] == [0,0]
# A real nonempty protected outside region still uses both directional native Booleans.
small_window = BRepPrimAPI_MakeBox(gp_Pnt(-.01,-.01,1.49), gp_Pnt(10.01,10.01,2.01)).Shape()
proof = verify_ownership(trim, after, owner, small_window, boolean, 50)
assert not proof["sourceEmpty"] and not proof["candidateEmpty"]
assert proof["symmetricDifferenceMm3"] == [0,0]
# One empty operand cannot hide protected material; the exact difference is the nonempty solid.
assert solid_mass(occupancy_difference(box, empty, boolean), "negative") > 0
bad = BRepPrimAPI_MakeBox(gp_Pnt(0,0,2), gp_Pnt(9,10,3.5)).Shape()
try:
    verify_ownership(trim, bad, owner, small_window, boolean, 65)
    raise AssertionError("Changed material outside the approved window must fail")
except ValueError as error:
    assert "outside" in str(error), str(error)
print("PASS OCCT empty compounds, strict native alerts, bidirectional material proof and outside-change rejection")
