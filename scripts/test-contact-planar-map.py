import json
import os
import sys
import tempfile
from pathlib import Path
for key in ("THERMAL_OCP_PYTHON_DIR", "THERMAL_NUMERIC_PYTHON_DIR"):
    sys.path.insert(0, os.environ[key])
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"src/engine/cad"))
from OCP.BRep import BRep_Builder
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.BRepTools import BRepTools
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.gp import gp_Pnt
from OCP.TopoDS import TopoDS_Compound
from contact_planar_map import prove, sha
root=Path(tempfile.mkdtemp(prefix="thermal-planar-proof-test-"))

def fixture(gap,blocked=False,partial=False,approved=False):
    work=root/str(len(list(root.iterdir())))
    work.mkdir()
    compound,builder=TopoDS_Compound(),BRep_Builder();builder.MakeCompound(compound)
    shapes=[BRepPrimAPI_MakeBox(gp_Pnt(0,0,0),8,8,8).Shape(),BRepPrimAPI_MakeBox(gp_Pnt(8+gap,0,0),8,8,8).Shape()]
    if blocked:shapes.append(BRepPrimAPI_MakeBox(gp_Pnt(8+gap*.3,3,3),gap*.3,2,2).Shape())
    order=[]
    for shape in shapes:
        builder.Add(compound,shape);prop=GProp_GProps();BRepGProp.VolumeProperties_s(shape,prop);order.append(dict(mass=prop.Mass(),center=list(prop.CentreOfMass().Coord())))
    # This fixture writes a real independently reloadable source BREP; STEP
    # generation/readback is covered by test-contact-facet-source.py.
    source=work/'source.step';source.write_text('fixture source identity')
    BRepTools.Write_s(compound,str(work/'source.brep'));(work/'body-order.json').write_text(json.dumps(order))
    original=dict(work=str(work),file=str(source),numericalToleranceMm=1e-7,assignments=[dict(region='left',indices=[0]),dict(region='right',indices=[1])]);(work/'audit.job.json').write_text(json.dumps(original))
    receipt=dict(sourceSha256=sha(source),sourceBrepSha256=sha(work/'source.brep'),candidateSha256='a'*64,sourceAssignments=original['assignments']);(work/'audit.json').write_text(json.dumps(receipt))
    z=9 if partial else 5
    face=dict(region='left',neighbour='right',face=4,neighbourFace=7,pointsMm=[[8+gap/2,3,3],[8+gap/2,5,3],[8+gap/2,5,z],[8+gap/2,3,z]],areaVectorMm2=[2*(z-3),0,0],cellCentreMm=[4,4,4],neighbourCellCentreMm=[12,4,4]);(work/'faces.json').write_text(json.dumps([face]))
    job=dict(auditJob=str(work/'audit.job.json'),auditReceipt=str(work/'audit.json'),candidateSha256='a'*64,facesFile=str(work/'faces.json'),conductivityWPerMK=.025,approvedIdealOverlap=approved,output=str(work/'planar.json'))
    return prove(job)['faces'][0]
zero=fixture(0);assert zero['status']=='planar_zero_contact_proved' and zero['m2KPerW']==0,zero
positive=fixture(.5);assert positive['status']=='planar_positive_gap_proved' and abs(positive['m2KPerW']-.02)<1e-12,positive
occupied=fixture(.5,blocked=True);assert occupied['status']=='unresolved_gap_prism_occupied',occupied
partial=fixture(.5,partial=True);assert partial['status']=='unresolved_trimmed_planar_coverage',partial
small=fixture(1e-8);assert small['status'].startswith('unresolved_') and 'm2KPerW' not in small,small
overlap=fixture(-.5);assert overlap['status']=='unresolved_source_overlap',overlap
approved=fixture(-.5,approved=True);assert approved['status']=='planar_approved_overlap_contact_proved' and approved['m2KPerW']==0,approved
print(json.dumps(dict(passed=True,zero=zero,positive=positive,occupied=occupied,partial=partial)))
