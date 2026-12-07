"""Real native solids exercise complete half-prism source laws, not mocks."""
import os,sys,json,copy
for key in ('THERMAL_OCP_PYTHON_DIR','THERMAL_NUMERIC_PYTHON_DIR'):
 if os.environ.get(key):sys.path.insert(0,os.environ[key])
sys.path.insert(0,sys.argv[1])
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.BOPAlgo import BOPAlgo_BOP,BOPAlgo_CUT
from OCP.gp import gp_Pnt
from owned_patch_proof import certify_source_box,validate_proof
window=[-.5,-.5,-.5,.5,.5,.5];options={'method':'native-four-half-prism-enclosure','maxDepth':0}
def box(x,y,z,dx,dy,dz):return BRepPrimAPI_MakeBox(gp_Pnt(x,y,z),dx,dy,dz).Solid()
left=box(-2,-2,-2,2.04,4,4);right=box(0,-2,-2,2,4,4)
proof=certify_source_box([left,right],[left,right],'source','brep',[0,1],window,0,source_proof=options)
assert proof['method']=='native-four-half-prism-source-enclosure-v2'
assert proof['rejectionOnlyRayWitnessFailures']>0
interval=validate_proof(proof,'source','brep',[0,1],window)['overlapVolumeBoundsMm3']
assert 0<interval[0]<=.04<=interval[1]<.041
reverse=certify_source_box([right,left],[right,left],'source','brep',[0,1],window,0,source_proof=options)
assert reverse['lowerBodyIndex']==1
from owned_box_enclosure import membership
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
for index,shape in enumerate([left,right]):
 classifier=BRepClass3d_SolidClassifier(shape)
 for x in (-.2,.01,.02,.039,.0400000001,.1):
  point=[x,.12,-.13];derived=membership(proof,point,index);classifier.Perform(gp_Pnt(*point),1e-10)
  if derived is not None:assert classifier.State().name==('TopAbs_IN' if derived else 'TopAbs_OUT')
assert membership(proof,[.04,0,0],0) is None
assert membership(proof,[0,0,0],1) is None
assert membership(proof,[.6,0,0],0) is None
from tempfile import TemporaryDirectory
from pathlib import Path
from OCP.BRep import BRep_Builder
from OCP.TopoDS import TopoDS_Compound
from OCP.BRepTools import BRepTools
from local_junction_identity import native_signature
from owned_patch_interior import overlap_centres
with TemporaryDirectory() as tmp:
 compound=TopoDS_Compound();builder=BRep_Builder();builder.MakeCompound(compound);builder.Add(compound,left);builder.Add(compound,right);path=Path(tmp)/'original.brep';BRepTools.Write_s(compound,str(path))
 sites=overlap_centres(proof,window,[0,1],0,{'file':str(path),'bindings':[native_signature(left),native_signature(right)]})
 assert len(sites)==25 and all(0<p[0]<.04 for p in sites)
for mutate in ('missing-half','missing-tile','wrong-body','zero-overlap','wrong-source','old-native-v1','missing-features'):
 bad=copy.deepcopy(proof)
 if mutate=='missing-half':bad['leaves'][0]['certificates']['Uh']['completeSourceSkinExcluded']=False
 elif mutate=='missing-tile':bad['leaves'][0]['yzBoundsMm'][2]=0
 elif mutate=='wrong-body':bad['leaves'][0]['certificates']['Lc']['bodyIndex']=0
 elif mutate=='zero-overlap':bad['leaves'][0]['certificates']['Uc']['offsetMm']=bad['leaves'][0]['certificates']['Lh']['offsetMm']
 elif mutate=='old-native-v1':bad['method']='native-four-half-prism-source-enclosure-v1'
 elif mutate=='missing-features':bad['leaves'][0]['certificates']['Uh'].pop('sourceBoundaryFeatureCounts')
 else:bad['sourceSha256']='other'
 try:validate_proof(bad,'source','brep',[0,1],window)
 except ValueError:pass
 else:raise AssertionError(mutate)
gap=box(.05,-2,-2,2,4,4)
try:certify_source_box([left,gap],[left,gap],'s','b',[0,1],window,0,source_proof=options)
except ValueError:pass
else:raise AssertionError('Positive gas was accepted as owner contact.')
third=box(.1,.12,.13,.01,.01,.01)
try:certify_source_box([left,right],[left,right,third],'s','b',[0,1],window,0,source_proof=options)
except ValueError as error:assert 'third source body' in str(error)
else:raise AssertionError('A buried third material escaped complete-box exclusion.')
notch=box(-.2,.15,.16,.24,.1,.1);cut=BOPAlgo_BOP();cut.SetOperation(BOPAlgo_CUT);cut.AddArgument(left);cut.AddTool(notch);cut.SetNonDestructive(True);cut.Perform();assert not cut.HasErrors()
try:certify_source_box([cut.Shape(),right],[cut.Shape(),right],'s','b',[0,1],window,0,source_proof=options)
except ValueError:pass
else:raise AssertionError('An off-centre source cavity was accepted as a full union.')
# Native cap coincidence is exact: a nearby cap leaving a thin air strip is
# not accepted by increasing a coordinate tolerance.
misaligned=[-.5,-2.00000001,-2,.5,2,2]
try:certify_source_box([left,right],[left,right],'s','b',[0,1],misaligned,0,source_proof=options)
except ValueError:pass
else:raise AssertionError('A near-cap air strip was silently absorbed.')
# Original edge tolerance tubes are independently guarded, even when all
# underlying planes themselves are exact and retain their small face tolerance.
from OCP.BRep import BRep_Builder
from OCP.TopAbs import TopAbs_EDGE,TopAbs_FACE
from assembly_step import subshapes
from OCP.TopoDS import TopoDS
near_left=box(-2,-.5,-.5,2.04,1,1);near_right=box(0,-.5,-.5,2,1,1)
from OCP.BRep import BRep_Tool
assert all(BRep_Tool.Tolerance_s(TopoDS.Face(f))<1e-6 for f in subshapes(near_left,TopAbs_FACE))
for edge in subshapes(near_left,TopAbs_EDGE):BRep_Builder().UpdateEdge(TopoDS.Edge(edge),.1)
try:certify_source_box([near_left,near_right],[near_left,near_right],'s','b',[0,1],[-.5,-.49,-.49,.5,.49,.49],0,source_proof=options)
except ValueError:pass
else:raise AssertionError('Large original native edge tolerances were ignored by a face-only enclosure.')
print(json.dumps({'passed':True,'intervalMm3':interval,'testedHalfPrisms':proof['testedHalfPrisms']}))
