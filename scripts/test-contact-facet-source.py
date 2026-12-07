"""Real OCCT box/STEP/BREP source probes on planar and warped native-fan samples.

This isolates source quadrature behavior; native OpenFOAM export is separately
exercised by investigate-contact-facets.ts on an actual fingerprinted candidate.
"""
import hashlib
import json
import math
import os
import sys
import tempfile
from pathlib import Path

for key in ("THERMAL_OCP_PYTHON_DIR", "THERMAL_NUMERIC_PYTHON_DIR"):
    sys.path.insert(0, os.environ[key])
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"src/engine/cad"))
from OCP.BRep import BRep_Builder
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.BRepTools import BRepTools
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.gp import gp_Pnt
from OCP.TopoDS import TopoDS_Compound
from OCP.STEPControl import STEPControl_Writer, STEPControl_Reader, STEPControl_AsIs
from OCP.IFSelect import IFSelect_RetDone
from contact_facet_probe import probe
from contact_void_segments import verify

work = Path(tempfile.mkdtemp(prefix="thermal-facet-source-test-"))
compound, builder = TopoDS_Compound(), BRep_Builder()
builder.MakeCompound(compound)
for x in (0, 8, 8.5, 7.5):
    builder.Add(compound, BRepPrimAPI_MakeBox(gp_Pnt(x, 0, 0), 8, 8, 8).Shape())
source = work/"source.step"
writer = STEPControl_Writer()
writer.Transfer(compound, STEPControl_AsIs)
assert writer.Write(str(source)) == IFSelect_RetDone
reader = STEPControl_Reader()
assert reader.ReadFile(str(source)) == IFSelect_RetDone
reader.TransferRoots()
assert BRepTools.Write_s(reader.OneShape(), str(work/"source.brep"))
# Body order is generated from the reloaded source, exactly as production does.
from OCP.TopExp import TopExp_Explorer
from OCP.TopAbs import TopAbs_SOLID
explorer = TopExp_Explorer(reader.OneShape(), TopAbs_SOLID)
order = []
while explorer.More():
    prop = GProp_GProps()
    BRepGProp.VolumeProperties_s(explorer.Current(), prop)
    order.append(dict(mass=prop.Mass(), center=list(prop.CentreOfMass().Coord())))
    explorer.Next()
(work/"body-order.json").write_text(json.dumps(order))
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
original = dict(work=str(work), file=str(source), numericalToleranceMm=1e-7,
                assignments=[dict(region="left", indices=[0])]+[dict(region=n, indices=[i]) for i,n in enumerate(("zero","positive","negative"), 1)])
(work/"audit.job.json").write_text(json.dumps(original))
receipt = dict(sourceSha256=sha(source), sourceBrepSha256=sha(work/"source.brep"), candidateSha256="fixture-native-input",sourceAssignments=original["assignments"])
(work/"audit.json").write_text(json.dumps(receipt))
faces = []
for i, region in enumerate(("zero", "positive", "negative")):
    for warped in (False, True):
        # Source geometry is broad in y/z; tilted normals stay within each box.
        point = [8.25, 4, 4]
        normal = [1/math.sqrt(1.01), .1/math.sqrt(1.01), 0] if warped else [1,0,0]
        samples = [dict(pointMm=[point[0], point[1]+dy, point[2]+dz], weightMm2=1/3) for dy,dz in ((-.1,-.1),(.1,-.1),(0,.1))]
        faces.append(dict(region="left", neighbour=region, face=len(faces), neighbourFace=len(faces), previousCategory="unsupported_native_polygon" if warped else "unsupported_native_cell",
                          pointsMm=[[8.25,3,3],[8.3,5,3],[8.25,5,5],[8.2,3,5]], cellCentreMm=[4,4,4], neighbourCellCentreMm=[12,4,4],
                          quadrature=dict(warpageMm=.05 if warped else 0,nativeAreaMm2=1,areaMm2=1,
                                          facets=[dict(index=0,normal=normal,samples=samples)])))
# Missing true source assignment is explicitly exposed, even if projected rays resolve.
faces.append({**faces[2],"face":100,"cellCentreMm":[-4,4,4]})
(work/"faces.json").write_text(json.dumps(faces))
job = dict(auditJob=str(work/"audit.job.json"), auditReceipt=str(work/"audit.json"), candidateSha256=receipt["candidateSha256"],facesFile=str(work/"faces.json"),output=str(work/"probes.json"))
result = probe(job)
for f in result["faces"][:6]:
    expected=f["neighbour"]+"_normal_gap"
    assert f["categories"] == {expected:3}, f
    assert f["actualSourceOwnershipAgrees"]
    expected_gap=0 if f["neighbour"]=="zero" else .5 if f["neighbour"]=="positive" else -.5
    for p in f["probes"]:
        # Normal distance is longer than axial gap when the normal is tilted.
        divisor=1/math.sqrt(1.01) if f["warpageMm"] else 1
        assert math.isclose(p["sourceGapMm"],expected_gap/divisor,abs_tol=1e-10)
assert not result["faces"][-1]["actualSourceOwnershipAgrees"]
assert result["faces"][-1]["categories"] == {"source_projection_missing":3}
assert not result["physicalAdoption"]
# The apparently positive pair gap is occupied by a third original source
# solid. A pair-only interval result must never be called a fluid gap.
void_job = dict(probeReport=str(work/"probes.json"),auditJob=str(work/"audit.job.json"),facesFile=str(work/"faces.json"),candidateSha256=receipt["candidateSha256"],output=str(work/"void.json"))
filled = verify(void_job)
assert filled["categories"] == {"occupied_by_source":6}, filled["categories"]
assert not any(s["usableAsLocalRefinementWitness"] for s in filled["segments"])
# Remove those unrelated solids from an independently written/reloaded source.
empty = work/"empty-gap"
empty.mkdir()
pair, pair_builder = TopoDS_Compound(), BRep_Builder()
pair_builder.MakeCompound(pair)
for x in (0,8.5):
    pair_builder.Add(pair,BRepPrimAPI_MakeBox(gp_Pnt(x,0,0),8,8,8).Shape())
pair_writer = STEPControl_Writer()
pair_writer.Transfer(pair,STEPControl_AsIs)
assert pair_writer.Write(str(empty/"source.step")) == IFSelect_RetDone
pair_reader = STEPControl_Reader()
assert pair_reader.ReadFile(str(empty/"source.step")) == IFSelect_RetDone
pair_reader.TransferRoots()
assert BRepTools.Write_s(pair_reader.OneShape(),str(empty/"source.brep"))
(empty/"body-order.json").write_text(json.dumps([order[0],order[2]]))
empty_original={**original,"work":str(empty),"file":str(empty/"source.step"),"assignments":[dict(region="left",indices=[0]),dict(region="positive",indices=[1])]}
(empty/"audit.job.json").write_text(json.dumps(empty_original))
positive_faces=[f for f in faces if f["neighbour"]=="positive"]
positive_results=[f for f in result["faces"] if f["neighbour"]=="positive"]
(empty/"faces.json").write_text(json.dumps(positive_faces))
empty_report={**result,"sourceSha256":sha(empty/"source.step"),"sourceBrepSha256":sha(empty/"source.brep"),"nativeGeometrySha256":sha(empty/"faces.json"),"sourceAssignments":empty_original["assignments"],"faces":positive_results}
(empty/"probes.json").write_text(json.dumps(empty_report))
empty_job={**void_job,"probeReport":str(empty/"probes.json"),"auditJob":str(empty/"audit.job.json"),"facesFile":str(empty/"faces.json"),"output":str(empty/"void.json")}
clear = verify(empty_job)
assert clear["categories"] == {"source_free_open_segment":6}, clear["categories"]
assert sum(s["usableAsLocalRefinementWitness"] for s in clear["segments"]) == 6
bad = {**job,"candidateSha256":"different-native-input"}
try:
    probe(bad)
    raise AssertionError("Mismatched native audit accepted")
except ValueError:
    pass
changed_assignments={**original,"assignments":[dict(region="left",indices=[2])]+original["assignments"][1:]}
(work/"audit.job.json").write_text(json.dumps(changed_assignments))
for operation, options in ((probe,job),(verify,void_job)):
    try:
        operation(options)
        raise AssertionError("Changed source body identities accepted")
    except ValueError:
        pass
(work/"audit.job.json").write_text(json.dumps(original))
source.write_text("changed")
try:
    probe(job)
    raise AssertionError("Changed source accepted")
except ValueError:
    pass
print(json.dumps(dict(passed=True,work=str(work),scope="True STEP/BREP signed normal rays, source membership, identity guards; no native quality or contact adoption")))
