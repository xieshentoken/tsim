"""Complete curved CAD patch proof: native C1 knot crossing and failure cases."""
import os,sys,json
import tempfile,hashlib,math
from pathlib import Path
for key in ('THERMAL_OCP_PYTHON_DIR','THERMAL_NUMERIC_PYTHON_DIR'):sys.path.insert(0,os.environ[key])
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src/engine/cad'))
from OCP.collections import Array1_double,Array1_int,Array2_gp_Pnt
from OCP.gp import gp_Pnt,gp_Vec
from OCP.Geom import Geom_BSplineSurface
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace,BRepBuilderAPI_MakeVertex,BRepBuilderAPI_Sewing
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism,BRepPrimAPI_MakeBox
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.TopExp import TopExp_Explorer
from OCP.TopAbs import TopAbs_EDGE,TopAbs_FACE
from contact_curved_patch import certify_patch
from contact_polygon import area,rectangle_clip
from contact_bernstein import Q
from contact_curved_map import run_mapping
from contact_graph_trim import CircleHull
from contact_coaxial import certify_cylinder_patch
from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.Geom2d import Geom2d_Circle
from OCP.gp import gp_Circ2d,gp_Ax2d,gp_Pnt2d,gp_Dir2d
from OCP.BRep import BRep_Builder
from OCP.BRepTools import BRepTools
from OCP.TopoDS import TopoDS,TopoDS_Compound
from cad_validity import indexed
from joined_spline_support import join_first_spans
from source_spline_rail import matching_spline_rail
circle=CircleHull(Geom2d_Circle(gp_Circ2d(gp_Ax2d(gp_Pnt2d(0,0),gp_Dir2d(1,0)),1)))
assert circle.excludes((-.1,.1,-.1,.1)) and circle.excludes((2,3,2,3))
assert not circle.excludes((.9,1.1,-.1,.1))

def array(cls,values):
    result=cls(1,len(values))
    for i,v in enumerate(values,1):result.SetValue(i,v)
    return result

def spline_wing(sign, reverse=False):
    control = Array2_gp_Pnt(1, 2, 1, 3)
    for i in range(1, 3):
        for j in range(1, 4):
            z = (3-j)/2 if reverse else (j-1)/2
            control.SetValue(i, j, gp_Pnt(sign*(i-1), .2 if j == 2 else 0, z))
    knots = array(Array1_double, (0, 1))
    spline = Geom_BSplineSurface(control, knots, knots, array(Array1_int, (2, 2)), array(Array1_int, (3, 3)), 1, 2)
    return BRepBuilderAPI_MakeFace(spline, 0, 1, 0, 1, 1e-9).Face()


joined_faces = BRepBuilderAPI_Sewing(1e-7)
joined_faces.Add(spline_wing(-1, True))
joined_faces.Add(spline_wing(1))
joined_faces.Perform()
face_map = indexed(joined_faces.SewedShape(), TopAbs_FACE)
assert face_map.Size() == 2
first, second = (TopoDS.Face(face_map.FindKey(i)) for i in (1, 2))
first_edges, second_edges = (indexed(f, TopAbs_EDGE) for f in (first, second))
shared_edge, = (TopoDS.Edge(first_edges.FindKey(i)) for i in range(1, first_edges.Size()+1)
                if second_edges.FindIndex(first_edges.FindKey(i)) > 0)
assert matching_spline_rail(first, second, shared_edge) == 'reversed'
joined_support, deviations = join_first_spans(first, second, shared_edge, 'reversed')
assert deviations == [0, 0]
assert joined_support.Value(-.5, .3).X() * joined_support.Value(.5, .3).X() < 0
assert matching_spline_rail(first, spline_wing(1), shared_edge) is None


def material(gap,direction):
    poles=Array2_gp_Pnt(1,2,1,4)
    for i in range(1,3):
        for j,(z,x) in enumerate(zip((0,.25,.75,1),(.25,0,0,.25)),1):poles.SetValue(i,j,gp_Pnt(.01*x+gap,i-1,z))
    support=Geom_BSplineSurface(poles,array(Array1_double,(0,1)),array(Array1_double,(0,.5,1)),array(Array1_int,(2,2)),array(Array1_int,(3,1,3)),1,2)
    face=BRepBuilderAPI_MakeFace(support,0,1,0,1,1e-9).Face()
    return BRepPrimAPI_MakePrism(face,gp_Vec(direction,0,0)).Shape()
shapes=[material(0,-1),material(.0002,1)];indices=[];uv=[]
point=gp_Pnt(.0001,.5,.5)
for shape in shapes:
    distance=BRepExtrema_DistShapeShape(BRepBuilderAPI_MakeVertex(point).Vertex(),shape);distance.Perform();support=distance.SupportOnShape2(1)
    explorer=TopExp_Explorer(shape,TopAbs_FACE);faces=[]
    while explorer.More():faces.append(explorer.Current());explorer.Next()
    indices.append(next(i for i,f in enumerate(faces) if f.IsSame(support)));uv.append(list(distance.ParOnFaceS2(1)))
site={'label':'real-C1-knot-crossing-curved-layer','bodyIndices':[0,1],'faceIndices':indices,'uvSeeds':uv,'centreMm':[.0001,.5,.5],'sideMm':.01,'conductivityWPerMK':.02551,'divisions':4}
result=certify_patch(shapes,site)
assert result['status']=='certified-positive-source-patch',result
assert result['bezierSpanCounts']==[2,2],result['bezierSpanCounts']
assert result['integral']['unresolvedAreaMm2']==0
reference=.02551*(.01e-3)**2/(.0002e-3)
lo,hi=result['integral']['conductanceBoundsWPerK'];assert lo<=reference<=hi,(lo,reference,hi)
fine=certify_patch(shapes,{**site,'divisions':16})
fine_lo,fine_hi=fine['integral']['conductanceBoundsWPerK'];assert lo<=fine_lo<=reference<=fine_hi<=hi
assert (fine_hi-fine_lo)/reference<1e-4,(lo,hi,fine_lo,fine_hi,reference)
assert fine_hi-fine_lo<.3*(hi-lo)
triangle=[(-Q(1,200),-Q(1,200)),(Q(1,200),-Q(1,200)),(Q(0),Q(1,200))]
clipped=certify_patch(shapes,{**site,'chartPolygon':triangle,'divisions':8})
clo,chi=clipped['integral']['conductanceBoundsWPerK']
assert clipped['integral']['exactFootprintAreaClosed'] and clo<=reference/2<=chi
partition=sum(area(rectangle_clip(triangle,(Q(i,1000),Q(i+1,1000),Q(j,1000),Q(j+1,1000)))) for i in range(-5,5) for j in range(-5,5))
assert partition==area(triangle)==Q(1,20000)
negative_shapes=[material(0,-1),material(-.0002,1)]
negative=certify_patch(negative_shapes,{**site,'centreMm':[-.0001,.5,.5],'projectionAxis':'x','geometryMode':'overlap','yzSquareSideMm':.01,'divisions':4})
assert negative['status']=='certified-negative-source-patch',negative
vlo,vhi=negative['integral']['overlapVolumeBoundsMm3'];assert vlo<=.01**2*.0002<=vhi
assert negative['requestedYzSquare']['componentEnclosed'] is False
box_site={**site,'centreMm':[-.0001,.5,.5],'projectionAxis':'x','geometryMode':'overlap','yzSquareSideMm':.01,'divisions':4,'xBoxHalfWidthMm':.005}
ownership_box=certify_patch(negative_shapes,box_site)
assert ownership_box['twoOwnerUnionCoversRequestedBox']['passed']
outside_overlap_band=BRepPrimAPI_MakeBox(gp_Pnt(.001,.499,.499),.001,.002,.002).Shape()
blocked_box=certify_patch(negative_shapes+[outside_overlap_band],box_site)
assert blocked_box['status']=='unresolved' and blocked_box['allSourceBoundaryExclusion']['sourceBody']==2
blocked=shapes+[BRepPrimAPI_MakeBox(gp_Pnt(.00005,.49,.49),.0001,.02,.02).Shape()]
occupied=certify_patch(blocked,site)
assert occupied['status']=='unresolved' and not occupied['allSourceBoundaryExclusion']['passed'],occupied
boundary={**site,'centreMm':[.0001,.001,.5],'uvSeeds':[[.001,.5],[.001,.5]]}
try:
    outside=certify_patch(shapes,boundary)
    assert outside['status']=='unresolved',outside
except ValueError:pass
work=Path(tempfile.mkdtemp(prefix='thermal-curved-native-mapping-'));compound=TopoDS_Compound();builder=BRep_Builder();builder.MakeCompound(compound)
for shape in shapes:builder.Add(compound,shape)
BRepTools.Write_s(compound,str(work/'source.brep'))
source=work/'fixture-source.brep';source.write_bytes((work/'source.brep').read_bytes());digest=hashlib.sha256(source.read_bytes()).hexdigest();candidate='a'*64
assignments=[{'region':'a','indices':[0]},{'region':'b','indices':[1]}]
original={'file':str(source),'work':str(work),'inventory':[{},{}],'assignments':assignments};receipt={'sourceSha256':digest,'sourceBrepSha256':digest,'sourceAssignments':assignments,'candidateSha256':candidate}
for name,data in [('audit.job.json',original),('receipt.json',receipt)]: (work/name).write_text(json.dumps(data))
corners=[[.0001,.495,.495],[.0001,.505,.495],[.0001,.505,.505],[.0001,.495,.505]];centre=[.0001,.5,.5]
facets=[{'index':i,'vertices':[p,corners[(i+1)%4],centre],'normal':[1,0,0],'areaMm2':.000025} for i,p in enumerate(corners)]
native=[{'region':'a','neighbour':'b','face':4,'neighbourFace':7,'quadrature':{'areaMm2':.0001,'facets':facets}}];(work/'faces.json').write_text(json.dumps(native))
mapped=run_mapping({'auditJob':str(work/'audit.job.json'),'auditReceipt':str(work/'receipt.json'),'candidateSha256':candidate,'facesFile':str(work/'faces.json'),'output':str(work/'proof.json'),'conductivityWPerMK':.02551,'maxSubdivisionDepth':1,'divisions':4})
assert mapped['faces'][0]['status']=='curved_positive_gap_proved',mapped['faces'][0]
assert mapped['faces'][0]['unresolvedAreaMm2']==0 and mapped['faces'][0]['provedPositiveAreaMm2']==.0001
overlap_work=work/'overlap';overlap_work.mkdir();overlap_compound=TopoDS_Compound();builder.MakeCompound(overlap_compound)
for shape in negative_shapes:builder.Add(overlap_compound,shape)
BRepTools.Write_s(overlap_compound,str(overlap_work/'source.brep'));(overlap_work/'fixture.brep').write_bytes((overlap_work/'source.brep').read_bytes());overlap_digest=hashlib.sha256((overlap_work/'source.brep').read_bytes()).hexdigest()
overlap_original={**original,'work':str(overlap_work),'file':str(overlap_work/'fixture.brep')};overlap_receipt={**receipt,'sourceSha256':overlap_digest,'sourceBrepSha256':overlap_digest}
for name,data in [('audit.job.json',overlap_original),('receipt.json',overlap_receipt)]: (overlap_work/name).write_text(json.dumps(data))
overlap_faces=json.loads(json.dumps(native));overlap_faces[0].update(cellCentreMm=[-.5,.5,.5],neighbourCellCentreMm=[.5,.5,.5])
for facet in overlap_faces[0]['quadrature']['facets']:
    for vertex in facet['vertices']:vertex[0]=-.0001
(overlap_work/'faces.json').write_text(json.dumps(overlap_faces))
overlap_job={'auditJob':str(overlap_work/'audit.job.json'),'auditReceipt':str(overlap_work/'receipt.json'),'candidateSha256':candidate,'facesFile':str(overlap_work/'faces.json'),'output':str(overlap_work/'proof.json'),'conductivityWPerMK':.02551,'maxSubdivisionDepth':1,'divisions':4,'approvedIdealOverlap':True}
overlap_mapping=run_mapping(overlap_job)
assert overlap_mapping['faces'][0]['status']=='curved_approved_overlap_proved' and overlap_mapping['faces'][0]['provedApprovedOverlapAreaMm2']==.0001
assert overlap_mapping['sourceBodyCount']==2
probe_point=[sum(p[d] for p in overlap_faces[0]['quadrature']['facets'][0]['vertices'])/3 for d in range(3)]
probe_report={'sourceSha256':overlap_digest,'sourceBrepSha256':overlap_digest,'candidateSha256':candidate,'nativeGeometrySha256':hashlib.sha256((overlap_work/'faces.json').read_bytes()).hexdigest(),'faces':[{'region':'a','face':4,'probes':[{'facet':0,'category':'negative_normal_gap','pointMm':probe_point}]}]}
(overlap_work/'probe.json').write_text(json.dumps(probe_report))
guided=run_mapping({**overlap_job,'maxSubdivisionDepth':0,'probeReport':str(overlap_work/'probe.json'),'negativeProbeDivisions':8})
assert guided['faces'][0]['pieces'][0]['proof']['integral']['divisionsPerSide']==8
assert guided['faces'][0]['pieces'][0]['proof']['allSourceBoundaryExclusion']['completeNativeOwnerCentreTubeChecked']
try:run_mapping({**overlap_job,'approvedIdealOverlap':False,'overlapOnly':True});raise AssertionError('Unauthorized negative mapping accepted')
except ValueError:pass
unbounded=certify_patch(negative_shapes,{**site,'centreMm':[-.0001,.5,.5],'geometryMode':'overlap','nativeCellCentresMm':[[-.001,.5,.5],[-.0005,.5,.5]]})
assert unbounded['status']=='unresolved' and unbounded['integral']['nativeNormalTubeBetweenOwnerCentres'] is False
native_tube_blocked=certify_patch(negative_shapes+[outside_overlap_band],{**site,'centreMm':[-.0001,.5,.5],'geometryMode':'overlap','nativeCellCentresMm':[[-.5,.5,.5],[.5,.5,.5]]})
assert native_tube_blocked['status']=='unresolved' and native_tube_blocked['allSourceBoundaryExclusion']['sourceBody']==2
cylinder_shapes=[BRepPrimAPI_MakeCylinder(1,1).Shape(),BRepAlgoAPI_Cut(BRepPrimAPI_MakeCylinder(1.1,1).Shape(),BRepPrimAPI_MakeCylinder(1.0002,1).Shape()).Shape()]
cylinder_indices=[];cylinder_seeds=[]
for shape in cylinder_shapes:
    measure=BRepExtrema_DistShapeShape(BRepBuilderAPI_MakeVertex(gp_Pnt(1.0001,.001,.5)).Vertex(),shape);measure.Perform();support=measure.SupportOnShape2(1);e=TopExp_Explorer(shape,TopAbs_FACE);all_faces=[]
    while e.More():all_faces.append(e.Current());e.Next()
    cylinder_indices.append(next(i for i,f in enumerate(all_faces) if f.IsSame(support)));cylinder_seeds.append(list(measure.ParOnFaceS2(1)))
cylinder_site={'bodyIndices':[0,1],'faceIndices':cylinder_indices,'uvSeeds':cylinder_seeds,'projectionNormal':[1,0,0],'centreMm':[1.0001,.01,.5],'worldPolygonMm':[[1.0001,.005,.495],[1.0001,.015,.495],[1.0001,.01,.505]],'conductivityWPerMK':.02551,'divisions':8}
cylinder=certify_cylinder_patch(cylinder_shapes,cylinder_site)
assert cylinder['status']=='certified-positive-source-patch' and cylinder['integral']['unresolvedAreaMm2']==0
assert cylinder['integral']['directedGapBoundsMm'][0]>.0002
steps=4096;delta=.01/steps
def cylinder_integrand(y):
    height=.01*(1-abs(y-.01)/.005)
    return height*(math.sqrt(1.0002**2-y*y)+math.sqrt(1-y*y))
cylinder_reference=.02551*.001/(1.0002**2-1)*delta/3*math.fsum((1 if i in (0,steps) else 4 if i%2 else 2)*cylinder_integrand(.005+delta*i) for i in range(steps+1))
assert cylinder['integral']['conductanceBoundsWPerK'][0]<=cylinder_reference<=cylinder['integral']['conductanceBoundsWPerK'][1]
occupied_cylinder=cylinder_shapes+[BRepPrimAPI_MakeBox(gp_Pnt(1.00005,.009,.499),.00005,.002,.002).Shape()]
try:certify_cylinder_patch(occupied_cylinder,cylinder_site);raise AssertionError('Occupied complete cylindrical tube accepted')
except ValueError:pass
print(json.dumps({'passed':True,'completeC1KnotSpans':result['bezierSpanCounts'],'conductanceBoundsWPerK':[lo,hi],'referenceWPerK':reference,'refinedConductanceBoundsWPerK':[fine_lo,fine_hi],'thirdSourceSolidRejected':True,'trimCrossingRejected':True}))

# The original J2 edge witness has a 0.391 nm overlap. Splitting its two
# measured native supports must recover the independently bounded removed volume.
from normalized_ownership_supports import split_verified_supports
from owned_patch_native import read
from contact_curved_patch import face_at
import gzip
fixture = Path(__file__).resolve().parents[1]/'qa/measured-29-body/source-shell-partition-20261203'
data = json.loads((fixture/'shallow-J2-original-face-pair.json').read_text())
encoded = gzip.decompress((fixture/'shallow-J2-original-face-pair.brep.gz').read_bytes())
assert hashlib.sha256(encoded).hexdigest() == data['facePairBrepSha256'] == '66c355a248be6cf43c75cb7d60d2fd7ad9446b4197ca8dcd557ead70d141b785'
with tempfile.TemporaryDirectory() as work:
    pair = Path(work)/'faces.brep'
    pair.write_bytes(encoded)
    native = read(pair)
    faces = [face_at(native,i) for i in (0,1)]
    proof = {'patches': [{**data['patch'], 'faceIndices': [0,0]}]}
    parts, scale, removed, report = split_verified_supports(faces, data['boundsMm'], 0, proof, data['intervalMm3'])
    assert scale == 1e6 and len(parts) == 2
    assert data['intervalMm3'][0] < removed < data['intervalMm3'][1]
    assert report['integrationResolutionMm3'] < removed
    try:
        split_verified_supports(faces, data['boundsMm'], 0, proof, [removed*2,removed*3])
        raise AssertionError('A wrong removed-volume interval was accepted')
    except ValueError as error:
        assert 'independent source integral' in str(error)
print(json.dumps({'passed': True, 'normalizedOriginalJ2RemovedMm3': removed}))

# Independent inverse serialization must reproduce the physical BREP before
# a seam point below the world classifier's tolerance may use kernel coordinates.
from conditioned_patch_classifier import conditioned_classifier
packet = fixture/'shallow-J2-verified'
kernel = packet/'normalized-kernel.brep'
receipt = json.loads((packet/'ownership-result.json').read_text())
mapping = json.loads((packet/'region-map.json').read_text())
kernel_sha = hashlib.sha256(kernel.read_bytes()).hexdigest()
physical_sha = receipt['candidate']['brep']['sha256']
origin = mapping['originMm']
with tempfile.TemporaryDirectory() as work:
    folder = Path(work)
    locate = conditioned_classifier(kernel, kernel_sha, physical_sha, scale, origin, mapping, folder)
    for row in mapping['volumes']:
        point = [a+b for a,b in zip(origin,row['centerMm'],strict=True)]
        assert locate(point) == {'inside':[row['region']],'boundary':[]}
    for bad_sha, bad_scale in [('0'*64,scale),(physical_sha,scale*2)]:
        try:
            conditioned_classifier(kernel, kernel_sha, bad_sha, bad_scale, origin, mapping, folder)
            raise AssertionError('A different physical BREP was accepted')
        except ValueError as error:
            assert 'reproduce' in str(error)
