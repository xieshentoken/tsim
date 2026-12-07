"""Whole-domain curved source patches, with enclosed area conductance.

This is CAD evidence, not a solver adoption path. Fraction Bernstein bounds use
persisted binary64 poles/weights/knots as the exact input model. Native trim and
3-D boundary exclusions retain the explicit OCCT/model guards.
"""
import hashlib
import json
import math
import os
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
for key in ('THERMAL_OCP_PYTHON_DIR','THERMAL_NUMERIC_PYTHON_DIR'):
    if os.environ.get(key):sys.path.insert(0,os.environ[key])
from OCP.BRep import BRep_Builder
from OCP.BRepTools import BRepTools
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.TopoDS import TopoDS_Shape,TopoDS
from OCP.TopExp import TopExp_Explorer
from OCP.TopAbs import TopAbs_SOLID,TopAbs_FACE,TopAbs_REVERSED
from contact_bernstein import Q,rational,RationalSurface,projected_graph_bounds,outward
from contact_graph_trim import certify_trim_rectangle,NativeTrimDomain
from contact_graph_void import full_graph_tube_exclusion
from contact_polygon import area as polygon_area,rectangle_clip
from contact_source_surface import source_surface,source_native_exact,finite_native_exact


def dot(a,b):return sum(x*y for x,y in zip(a,b))
def cross(a,b):return (a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0])
def normalize(a):return tuple(v/rational(math.sqrt(float(dot(a,a)))) for v in a)
def scalar(row,point):return dot(row[:3],point)+row[3]
def face_at(shape,index):
    explorer=TopExp_Explorer(shape,TopAbs_FACE);faces=[]
    while explorer.More():faces.append(TopoDS.Face(explorer.Current()));explorer.Next()
    return faces[index]


def chart_rectangle(surface,seed,rows,half):
    _,ds=surface.derivatives(*seed)
    jac=[[float(dot(row[:3],d)) for d in ds] for row in rows[1:]]
    order=(0,1) if abs(jac[0][0]*jac[1][1])>=abs(jac[0][1]*jac[1][0]) else (1,0)
    a,b=abs(jac[0][order[0]]),abs(jac[0][order[1]])
    c,d=abs(jac[1][order[0]]),abs(jac[1][order[1]])
    denominator=a*d-b*c
    if denominator<=0:raise ValueError('Projected parameter axes cannot certify a complete rectangle')
    widths=[0,0];widths[order[0]]=1.25*half*(d+b)/denominator;widths[order[1]]=1.25*half*(a+c)/denominator
    rectangle=(seed[0]-widths[0],seed[0]+widths[0],seed[1]-widths[1],seed[1]+widths[1])
    return rectangle,order,(jac[0][order[0]]<0,jac[1][order[1]]<0)


def check_coverage(bounds,half):
    edges=bounds['edges'];h=rational(half)
    if not(edges[0]<=-h and edges[1]>=h and edges[2]<=-h and edges[3]>=h):
        raise ValueError('Full opposite-edge Miranda bounds do not cover this physical rectangle')


def inverse_seed(surface,initial,rows,target):
    uv=list(initial)
    for _ in range(12):
        point,ds=surface.derivatives(*uv)
        errors=[float(scalar(row,point))-target[i] for i,row in enumerate(rows[1:])]
        jac=[[float(dot(row[:3],d)) for d in ds] for row in rows[1:]]
        det=jac[0][0]*jac[1][1]-jac[0][1]*jac[1][0]
        if abs(det)<1e-30:raise ValueError('A graph centre has singular projected derivatives')
        uv[0]-=(errors[0]*jac[1][1]-errors[1]*jac[0][1])/det
        uv[1]-=(jac[0][0]*errors[1]-jac[1][0]*errors[0])/det
        if max(map(abs,errors))<1e-12:return uv
    raise ValueError('The centre seed failed to converge; no coverage inferred')


def common_plane_rows(surface,seed,rows,centre):
    _,ds=surface.derivatives(*seed)
    hu,hv=[dot(rows[0][:3],d) for d in ds]
    su,sv=[dot(rows[1][:3],d) for d in ds]
    tu,tv=[dot(rows[2][:3],d) for d in ds]
    det=su*tv-sv*tu
    a,b=(hu*tv-hv*tu)/det,(su*hv-sv*hu)/det
    residual=tuple(h-a*s-b*t for h,s,t in zip(*rows))
    centred=[tuple(row[:3])+(row[3]-rational(value),) for row,value in zip(rows[1:],centre)]
    return [residual,*centred],(a,b)


def sqrt_bounds(value):
    root=math.sqrt(float(value));lo=hi=root
    while Q.from_float(lo)**2>value:lo=math.nextafter(lo,-math.inf)
    while Q.from_float(hi)**2<value:hi=math.nextafter(hi,math.inf)
    return rational(lo),rational(hi)


def conductance_bounds(gap,side,basis,conductivity):
    n,a,b=basis;area=sqrt_bounds(dot(cross(a,b),cross(a,b)));length=sqrt_bounds(dot(n,n))
    k=rational(conductivity);s=rational(side)
    return k*s*s*Q(1,1000)*area[0]/length[1]/gap[1],k*s*s*Q(1,1000)*area[1]/length[0]/gap[0]


def integrate_columns(surfaces,seeds,rows,parent_rects,basis,side,conductivity,divisions,trim_domains=None,parent_graphs=None,parent_orientations=None,parent_trims=None,polygon=None,overlap=False,native_levels=None):
    if not isinstance(divisions,int) or not 1<=divisions<=64:raise ValueError('Bounded exact integration uses 1–64 subdivisions per side')
    side=rational(side);half=side/(2*divisions);lower=upper=0.0;minimum=None;maximum=None;outside_seed=None;covered=Q(0);count=0;native_bounded=True if native_levels and native_levels[0]<native_levels[1] else False
    polygon=[tuple(map(rational,p)) for p in polygon] if polygon else [(-side/2,-side/2),(side/2,-side/2),(side/2,side/2),(-side/2,side/2)]
    expected_area=polygon_area(polygon)
    if expected_area<=0 or any(abs(v)>side/2 for p in polygon for v in p):raise ValueError('The complete footprint must be a nonempty polygon inside the certified parent chart')
    n,a,b=basis;determinant=abs(dot(cross(a,b),n));factor=determinant/dot(n,n)
    for i in range(divisions):
        for j in range(divisions):
            centre=(-side/2+Q(2*i+1,2)*side/divisions,-side/2+Q(2*j+1,2)*side/divisions)
            clipped=rectangle_clip(polygon,(centre[0]-half,centre[0]+half,centre[1]-half,centre[1]+half));cell_area=polygon_area(clipped)
            if not cell_area:continue
            covered+=cell_area;count+=1
            local_seeds=[inverse_seed(surface,seed,rows,centre) for surface,seed in zip(surfaces,seeds)]
            local_rows,plane=common_plane_rows(surfaces[0],local_seeds[0],rows,centre);values=[]
            for k,(surface,seed) in enumerate(zip(surfaces,local_seeds)):
                rectangle,order,flips=chart_rectangle(surface,seed,local_rows,half)
                parent=parent_rects[k]
                if not(parent[0]<=rectangle[0]<rectangle[1]<=parent[1] and parent[2]<=rectangle[2]<rectangle[3]<=parent[3]):raise ValueError('A subdomain leaves its full trim/void proof; reprove rather than extrapolate')
                inherit=bool(parent_graphs and parent_graphs[k]['jacobianMinima'] and parent_orientations and parent_orientations[k]==(order,flips))
                bounds=projected_graph_bounds(surface,rectangle,[0,0,0],[0,0],order,flips,local_rows,certify_jacobian=not inherit);check_coverage(bounds,half)
                if trim_domains and not(parent_trims and parent_trims[k]['passed']) and not trim_domains[k].certify(rectangle)['passed']:raise ValueError('A complete integration subdomain crosses an unresolved original trim')
                values.append(bounds)
            gap=values[1]['height'][0]-values[0]['height'][1],values[1]['height'][1]-values[0]['height'][0]
            if not(gap[1]<0 if overlap else gap[0]>0):raise ValueError('A complete integration subdomain has unresolved signed gap')
            if native_levels:
                offset=plane[0]*centre[0]+plane[1]*centre[1];radius=(abs(plane[0])+abs(plane[1]))*half
                native_bounded=native_bounded and all(native_levels[0]<=value['height'][0]+offset-radius<=value['height'][1]+offset+radius<=native_levels[1] for value in values)
            if outside_seed is None:
                middle=(values[0]['height'][0]+values[1]['height'][1])/2 if overlap else (values[0]['height'][1]+values[1]['height'][0])/2
                outside_seed=[float(centre[0]),float(centre[1]),float(middle+plane[0]*centre[0]+plane[1]*centre[1])]
            minimum=gap[0] if minimum is None else min(minimum,gap[0]);maximum=gap[1] if maximum is None else max(maximum,gap[1])
            lo,hi=(cell_area*determinant*(-gap[1]),cell_area*determinant*(-gap[0])) if overlap else (rational(conductivity)*cell_area*Q(1,1000)*factor/gap[1],rational(conductivity)*cell_area*Q(1,1000)*factor/gap[0])
            lower=math.nextafter(lower+outward(lo),-math.inf);upper=math.nextafter(upper+outward(hi,True),math.inf)
    if covered!=expected_area:raise ValueError('Exact clipped-polygon area does not close; no complete coverage')
    return {'divisionsPerSide':divisions,'completeSubdomains':count,'exactFootprintAreaClosed':True,'chartFootprintAreaMm2':outward(covered),'unresolvedAreaMm2':0.0,'directedGapBoundsMm':[outward(minimum),outward(maximum,True)],'overlapVolumeBoundsMm3' if overlap else 'conductanceBoundsWPerK':[lower,upper],'relativeIntervalWidth':(upper-lower)/((upper+lower)/2),'method':'complete-polygon-coverage-and-outward-summed-exact-Bernstein-column-intervals','nativeNormalTubeBetweenOwnerCentres':bool(native_bounded) if native_levels else None,'connectedOutsideSeedChart':outside_seed}


def certify_patch(shapes,site,native_exact_cache=None):
    native=[face_at(shapes[body],face) for body,face in zip(site['bodyIndices'],site['faceIndices'])]
    surfaces=[source_surface(face) for face in native]
    seeds=site['uvSeeds'];_,(du,dv)=surfaces[0].derivatives(*seeds[0]);normal=cross(du,dv)
    if native[0].Orientation()==TopAbs_REVERSED:normal=tuple(-v for v in normal)
    n=normalize(tuple(map(rational,site['projectionNormal']))) if site.get('projectionNormal') else ((Q(1),Q(0),Q(0)) if site.get('projectionAxis')=='x' else normalize(normal))
    a=normalize(tuple(du[i]-n[i]*dot(du,n)/dot(n,n) for i in range(3)));b=normalize(cross(n,a));origin=tuple(map(rational,site['centreMm']))
    dual=[tuple(v/dot(axis,axis) for v in axis) for axis in (n,a,b)]
    rows=[axis+(-dot(axis,origin),) for axis in dual]
    seeds=[inverse_seed(surface,seed,rows,(0,0)) for surface,seed in zip(surfaces,seeds)]
    overlap=site.get('geometryMode')=='overlap'
    conductivity=site.get('conductivityWPerMK')
    if not overlap and (not isinstance(conductivity,(int,float)) or not math.isfinite(conductivity) or conductivity<=0):raise ValueError('An explicit positive finite gap conductivity is required for the interval law')
    side=float(site['sideMm']);polygon=site.get('chartPolygon');requested_yz=site.get('yzSquareSideMm')
    if site.get('worldPolygonMm'):
        polygon=[tuple(scalar(row,tuple(map(rational,point))) for row in rows[1:]) for point in site['worldPolygonMm']]
        side=math.nextafter(float(2*max(abs(v) for p in polygon for v in p)),math.inf)
    if requested_yz:
        requested=rational(requested_yz)/2
        polygon=[tuple(dot(row[:3],(Q(0),y,z)) for row in rows[1:]) for y,z in [(-requested,-requested),(requested,-requested),(requested,requested),(-requested,requested)]]
        side=math.nextafter(float(2*max(abs(v) for p in polygon for v in p)),math.inf)
    half=side/2
    if not math.isfinite(side) or not 0<side<=50:raise ValueError('Positive bounded physical patch size is required')
    values=[];rectangles=[];trims=[];orientations=[];trim_domains=[NativeTrimDomain(face) for face in native]
    for i,surface in enumerate(surfaces):
        rectangle,order,flips=chart_rectangle(surface,seeds[i],rows,half)
        bounds=projected_graph_bounds(surface,rectangle,[0,0,0],[0,0],order,flips,rows);check_coverage(bounds,half)
        trim=trim_domains[i].certify(rectangle)
        _,derivatives=surface.derivatives(*seeds[i]);orientation=dot(cross(*derivatives),n)*(-1 if native[i].Orientation()==TopAbs_REVERSED else 1)
        if not(orientation>0 if i==0 else orientation<0):raise ValueError('Source graph normals do not bound an opposing material layer')
        values.append(bounds);rectangles.append(rectangle);trims.append(trim);orientations.append((order,flips))
    gap=values[1]['height'][0]-values[0]['height'][1],values[1]['height'][1]-values[0]['height'][0]
    report={'label':site.get('label'),'bodyIndices':site['bodyIndices'],'faceIndices':site['faceIndices'],'centreMm':site['centreMm'],'sideMm':side,'chartUvRectangles':rectangles,'bezierSpanCounts':[r['patches'] for r in values],'graphUniquenessMethods':['piecewise-strong-monotonicity-across-C0-knots' if r.get('nonC1StrongMonotonicityMinima') else 'C1-P-matrix-global-univalence' for r in values],'wholeGraphGapBoundsMm':[outward(gap[0]),outward(gap[1],True)],'completeProjectedGraph':True,'trimCertificates':trims,'physicalAdoption':False,'status':'unresolved'}
    exact_cache=native_exact_cache if native_exact_cache is not None else {};original_exact=[]
    for body,index,face in zip(site['bodyIndices'],site['faceIndices'],native):
        key=(body,index)
        if key not in exact_cache:exact_cache[key]=source_native_exact(face)
        original_exact.append(exact_cache[key])
    finite_exact=[finite_native_exact(face,rectangle) for face,rectangle in zip(native,rectangles)]
    report['nativeExact']={'finitePatchesPassed':all(finite_exact),'finitePatchSidesPassed':finite_exact,'completeOriginalFacesPassed':original_exact,'mode':'BRepCheck_Analyzer(shape,True,False,True)-fresh-constructor'}
    if not all(finite_exact):report['reason']='A finite native UV patch failed exact BRepCheck; only underlying support bounds remain';return report
    levels=None
    if site.get('nativeCellCentresMm'):
        levels=[scalar(rows[0],tuple(map(rational,p))) for p in site['nativeCellCentresMm']]
        report['nativeCentreLevelsMm']=list(map(float,levels))
    integral=integrate_columns(surfaces,seeds,rows,rectangles,(n,a,b),side,conductivity,site.get('divisions',4),trim_domains,values,orientations,trims,polygon,overlap,levels)
    if levels:report['nativeNormalTubeBetweenOwnerCentres']=integral['nativeNormalTubeBetweenOwnerCentres']
    if overlap and report.get('nativeNormalTubeBetweenOwnerCentres') is False:
        report['integral']=integral;report['reason']='Strict negative source footprint proved, but its complete normal tube is not bounded by the actual native owner-centre planes';return report
    caps=site.get('xBoxHalfWidthMm')
    if caps is not None and (site.get('projectionAxis')!='x' or not requested_yz or not overlap or not isinstance(caps,(int,float)) or not math.isfinite(caps) or caps<=0):raise ValueError('A bounded X ownership box requires a negative X-graph on a complete YZ square')
    native_caps=(float(levels[0]),float(levels[1])) if overlap and levels else None
    height_limits=(-caps,caps) if caps else None
    if native_caps:height_limits=(min(native_caps[0],height_limits[0]),max(native_caps[1],height_limits[1])) if height_limits else native_caps
    exclusion=full_graph_tube_exclusion(shapes,site['bodyIndices'],native,rectangles,values,origin,(n,a,b),half,outside_seed_chart=integral['connectedOutsideSeedChart'],overlap_owners=overlap,height_limits=height_limits);report['allSourceBoundaryExclusion']=exclusion
    if overlap and levels:exclusion['completeNativeOwnerCentreTubeChecked']=True
    if not exclusion['passed']:report['reason']='The full interposed source-free tube is unresolved';return report
    report['status']='certified-negative-source-patch' if overlap else 'certified-positive-source-patch'
    area=sqrt_bounds(dot(cross(a,b),cross(a,b)))
    chart_area=polygon_area([tuple(map(rational,p)) for p in polygon]) if polygon else rational(side)**2
    report['projectedAreaBoundsMm2']=[outward(chart_area*area[0]),outward(chart_area*area[1],True)]
    report['chartFrame']={'originMm':list(map(float,origin)),'basis':[[float(v) for v in axis] for axis in (n,a,b)]}
    if requested_yz:report['requestedYzSquare']={'sideMm':requested_yz,'areaMm2':float(rational(requested_yz)**2),'entireBoundaryHasSameGapSign':True,'xSupportBoundsMm':[float(origin[0])+min(outward(v['height'][0]) for v in values),float(origin[0])+max(outward(v['height'][1],True) for v in values)],'componentEnclosed':False}
    report['columnModel']={'definition':'Geometric signed overlap volume only. No material removal, ownership replacement or thermal law is adopted.'} if overlap else {'conductivityWPerMK':conductivity,'definition':'Independent straight columns along the exact local plane normal, isothermal ends; continuum conduction only. No physical gas accommodation, radiation or lateral-spreading acceptance.'}
    if caps:
        lo,hi=report['requestedYzSquare']['xSupportBoundsMm']
        if not(float(origin[0])-caps<lo<hi<float(origin[0])+caps):raise ValueError('Certified graph support bounds leave the requested ownership box')
        report['twoOwnerUnionCoversRequestedBox']={'passed':True,'centreMm':site['centreMm'],'halfWidthsMm':[caps,requested_yz/2,requested_yz/2],'sourceBodyIndices':site['bodyIndices'],'thirdSourceBodyExcluded':True,'overlapComponentEnclosed':False,'proof':'whole-YZ-polygon-strict-negative-gap-opposing-native-boundaries-and-all-source-boundary-exclusion-to-both-X-caps'}
    report['integral']=integral
    return report


def sha(file):return hashlib.sha256(Path(file).read_bytes()).hexdigest()
def run(job):
    original=json.loads(Path(job['sourceAuditJob']).read_text());receipt=json.loads(Path(job['sourceAuditReceipt']).read_text());work=Path(original['work'])
    if sha(original['file'])!=receipt['sourceSha256'] or sha(work/'source.brep')!=receipt['sourceBrepSha256'] or original['assignments']!=receipt.get('sourceAssignments'):raise ValueError('Source CAD, BREP or named ownership differs from its independently bound audit')
    shape=TopoDS_Shape()
    if not BRepTools.Read_s(shape,str(work/'source.brep'),BRep_Builder()):raise ValueError('Source BREP could not be read')
    explorer=TopExp_Explorer(shape,TopAbs_SOLID);shapes=[]
    while explorer.More():shapes.append(explorer.Current());explorer.Next()
    if len(shapes)!=len(original['inventory']):raise ValueError('Source BREP lost its original named body order')
    if not 0<len(job['patches'])<=16:raise ValueError('A bounded set of source patches is required')
    results=[];exact_cache={}
    for site in job['patches']:
        try:results.append(certify_patch(shapes,site,exact_cache))
        except Exception as error:results.append({'label':site.get('label'),'sourceDomain':site,'status':'unresolved','reason':str(error),'physicalAdoption':False})
    if sha(original['file'])!=receipt['sourceSha256'] or sha(work/'source.brep')!=receipt['sourceBrepSha256']:raise ValueError('Source CAD changed during curved patch proof')
    report={'schemaVersion':1,'method':'exact-rational-bernstein-curved-source-patch-v1','sourceSha256':receipt['sourceSha256'],'sourceBrepSha256':receipt['sourceBrepSha256'],'sourceAuditReceiptSha256':sha(job['sourceAuditReceipt']),'patches':results,'physicalAdoption':False,'limits':['Exact rational bounds apply to the persisted binary64 source poles/weights/knots. Complete native trim exclusion and source-boundary distance tests additionally use the stated OCCT/model tolerance guards.','This source patch certificate covers the explicitly clipped footprint polygon, or the full chart rectangle when no polygon is supplied. It does not cover an entire engineering mesh patch or an unexamined source region.','A column-conductance interval is a bounded reduced model. A solver face law additionally requires full native-face coverage, complete material ownership and independent physical-model validation.'],'references':['https://fig.if.usp.br/~marchett/fluidos/jacobian-matrix-global-univalence-mapping_gale-nikaido.pdf']}
    Path(job['output']).write_text(json.dumps(report,indent=2,allow_nan=False));print(json.dumps({'patches':len(results),'statuses':[p['status'] for p in results]}),flush=True);return report

if __name__=='__main__':run(json.loads(Path(sys.argv[1]).read_text()))
