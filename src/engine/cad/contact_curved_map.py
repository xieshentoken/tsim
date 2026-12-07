"""Read-only whole-area curved proofs on both native sides, with explicit residuals.

Mid-edge subdivision only chooses bounded subdomains. Every accepted triangle is
covered in full by a graph/trim/all-source certificate, never by sampled nodes.
"""
import json,sys,math,hashlib,time,signal
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
from contact_curved_patch import *
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.TopoDS import TopoDS_Compound
from OCP.gp import gp_Pnt
from contact_coaxial import certify_cylinder_patch


def load_source(job):
    original=json.loads(Path(job['auditJob']).read_text());receipt=json.loads(Path(job['auditReceipt']).read_text());work=Path(original['work'])
    if sha(original['file'])!=receipt['sourceSha256'] or sha(work/'source.brep')!=receipt['sourceBrepSha256'] or original['assignments']!=receipt['sourceAssignments'] or job['candidateSha256']!=receipt['candidateSha256']:raise ValueError('Curved source/native mapping identity changed')
    shape=TopoDS_Shape()
    if not BRepTools.Read_s(shape,str(work/'source.brep'),BRep_Builder()):raise ValueError('Frozen source BREP cannot be read')
    explorer=TopExp_Explorer(shape,TopAbs_SOLID);shapes=[]
    while explorer.More():shapes.append(explorer.Current());explorer.Next()
    if len(shapes)!=len(original['inventory']):raise ValueError('Frozen named source body ordering differs')
    return original,receipt,work,shapes


def run_mapping(job):
    original,receipt,work,shapes=load_source(job);rows=json.loads(Path(job['facesFile']).read_text());assignments={r['region']:r['indices'] for r in original['assignments']}
    if not 0<len(rows)<=512:raise ValueError('Curved mapping requires 1–512 actual native faces')
    if not isinstance(job.get('conductivityWPerMK'),(int,float)) or not math.isfinite(job['conductivityWPerMK']) or job['conductivityWPerMK']<=0:raise ValueError('Curved interval mapping requires an explicit finite positive conductivity')
    depth=job.get('maxSubdivisionDepth',1);divisions=job.get('divisions',4)
    if not isinstance(depth,int) or not 0<=depth<=3:raise ValueError('Curved native subdivision depth must be 0–3')
    approved=job.get('approvedIdealOverlap') is True
    if job.get('overlapOnly') and not approved:raise ValueError('Negative source subdomains require explicit source/pair-bound ideal-contact approval')
    prior={}
    if job.get('priorCoverageReport'):
        prior_file=Path(job['priorCoverageReport'])
        if sha(prior_file)!=job.get('priorCoverageSha256'):raise ValueError('Prior complete source coverage receipt changed')
        prior_report=json.loads(prior_file.read_text())
        for field in ('sourceSha256','sourceBrepSha256','candidateSha256'):
            if prior_report[field]!=receipt[field]:raise ValueError('Prior coverage has a different source/native identity')
        if prior_report['nativeGeometrySha256']!=sha(job['facesFile']) or len(prior_report['faces'])!=len(rows):raise ValueError('Prior coverage native polygon inventory differs')
        prior={(r['region'],r['face']):r for r in prior_report['faces']}
    negative_witnesses={};signed_divisions=job.get('negativeProbeDivisions',16)
    if not isinstance(signed_divisions,int) or not 1<=signed_divisions<=64:raise ValueError('Negative probe guided work uses 1–64 interval subdivisions')
    if approved and job.get('probeReport'):
        probes=json.loads(Path(job['probeReport']).read_text())
        for field in ('sourceSha256','sourceBrepSha256','candidateSha256'):
            if probes[field]!=receipt[field]:raise ValueError('Refinement witnesses have a different source/native identity')
        if probes['nativeGeometrySha256']!=sha(job['facesFile']):raise ValueError('Refinement witnesses differ from the actual native polygons')
        for row in probes['faces']:
            for probe in row['probes']:
                if probe['category']=='negative_normal_gap':negative_witnesses.setdefault((row['region'],row['face'],probe['facet']),[]).append(probe['pointMm'])
    def contains(triangle,point):
        a,b,c=triangle;v0=[b[i]-a[i] for i in range(3)];v1=[c[i]-a[i] for i in range(3)];v2=[point[i]-a[i] for i in range(3)];d00=sum(v*v for v in v0);d01=sum(x*y for x,y in zip(v0,v1));d11=sum(v*v for v in v1);d20=sum(x*y for x,y in zip(v2,v0));d21=sum(x*y for x,y in zip(v2,v1));den=d00*d11-d01*d01
        if den<=0:return False
        u=(d11*d20-d01*d21)/den;v=(d00*d21-d01*d20)/den
        return u>=-1e-10 and v>=-1e-10 and u+v<=1+1e-10
    budget=job.get('timeBudgetSeconds',300)
    if not isinstance(budget,(int,float)) or not math.isfinite(budget) or not 1<=budget<=1800:raise ValueError('Curved proof time budget must be 1–1800 seconds')
    deadline=time.monotonic()+budget
    def timeout(signum,frame):raise TimeoutError('Bounded curved proof time elapsed; area remains unresolved')
    previous=signal.signal(signal.SIGALRM,timeout)
    boundaries={};native={}
    for index in set(i for row in rows for region in (row['region'],row['neighbour']) for i in assignments[region]):
        compound=TopoDS_Compound();builder=BRep_Builder();builder.MakeCompound(compound);faces=[];explorer=TopExp_Explorer(shapes[index],TopAbs_FACE)
        while explorer.More():face=TopoDS.Face(explorer.Current());faces.append(face);builder.Add(compound,face);explorer.Next()
        boundaries[index]=compound;native[index]=faces

    def support(body,centre):
        distance=BRepExtrema_DistShapeShape(BRepBuilderAPI_MakeVertex(gp_Pnt(*centre)).Vertex(),boundaries[body]);distance.Perform()
        if not distance.IsDone():raise ValueError('Native source support search failed')
        candidates=[]
        for i in range(1,distance.NbSolution()+1):
            source=distance.SupportOnShape2(i)
            if source.ShapeType()==TopAbs_FACE:
                index=next(j for j,f in enumerate(native[body]) if f.IsSame(source))
                candidates.append((index,list(distance.ParOnFaceS2(i))))
        if len(candidates)!=1:raise ValueError('A unique original source face interior is unavailable')
        return candidates[0]

    results=[];native_exact_cache={}
    for row in rows:
        pieces=[]
        def prove_triangle(vertices,normal,area,facet,path,remaining):
            centre=[sum(p[d] for p in vertices)/3 for d in range(3)];reason='unresolved'
            if time.monotonic()>=deadline:
                pieces.append({'facet':facet,'path':path,'status':'unresolved','areaMm2':area,'verticesMm':vertices,'reason':'Bounded curved proof budget exhausted; full triangle retained unresolved'});return
            try:
                signal.setitimer(signal.ITIMER_REAL,max(.001,deadline-time.monotonic()))
                bodies=[assignments[r] for r in (row['region'],row['neighbour'])]
                if any(len(ids)!=1 for ids in bodies):raise ValueError('A single native source body per side is required')
                bodies=[ids[0] for ids in bodies];found=[support(body,centre) for body in bodies]
                site={'bodyIndices':bodies,'faceIndices':[f[0] for f in found],'uvSeeds':[f[1] for f in found],'centreMm':centre,'projectionNormal':normal,'worldPolygonMm':vertices,'sideMm':1,'conductivityWPerMK':job['conductivityWPerMK'],'divisions':divisions}
                if remaining==0 and any(contains(vertices,p) for p in negative_witnesses.get((row['region'],row['face'],facet),[])):site['divisions']=max(divisions,signed_divisions)
                if row.get('cellCentreMm') and row.get('neighbourCellCentreMm'):site['nativeCellCentresMm']=[row['cellCentreMm'],row['neighbourCellCentreMm']]
                def evaluate(overlap_mode):
                    selected={**site,**({'geometryMode':'overlap'} if overlap_mode else {})}
                    if job.get('analyticOnly'):return certify_cylinder_patch(shapes,selected)
                    try:return certify_patch(shapes,selected,native_exact_cache)
                    except ValueError as error:
                        if 'Unsupported source surface type:' not in str(error) or 'GeomAbs_Cylinder' not in str(error):raise
                        return certify_cylinder_patch(shapes,selected)
                try:proof=evaluate(bool(job.get('overlapOnly')))
                except ValueError as error:
                    if not approved or job.get('overlapOnly') or not any(text in str(error) for text in ('unresolved signed gap','strictly positive gap')):raise
                    proof=evaluate(True)
                status='curved_positive_gap_proved' if proof['status']=='certified-positive-source-patch' else 'curved_approved_overlap_proved' if approved and proof['status']=='certified-negative-source-patch' else None
                if status=='curved_approved_overlap_proved' and proof.get('nativeNormalTubeBetweenOwnerCentres') is not True:raise ValueError('Approved curved overlap needs a complete normal tube between actual native owner-centre planes')
                if status:
                    proof['sourceRegions']=[row['region'],row['neighbour']]
                    if status=='curved_approved_overlap_proved':proof['approvedIdealContact']={'policy':'idealContact','sourceSha256':receipt['sourceSha256'],'regions':[row['region'],row['neighbour']]}
                    pieces.append({'facet':facet,'path':path,'status':status,'areaMm2':area,'verticesMm':vertices,'proof':proof});return
                reason=proof.get('reason','Whole curved source tube unresolved')
            except Exception as error:reason=str(error)
            finally:signal.setitimer(signal.ITIMER_REAL,0)
            terminal='GeomAdaptor_Surface::BSpline' in reason or 'separately certified non-B-spline/periodic curve' in reason
            if remaining and not terminal:
                a,b,c=vertices;ab=[(x+y)/2 for x,y in zip(a,b)];bc=[(x+y)/2 for x,y in zip(b,c)];ca=[(x+y)/2 for x,y in zip(c,a)]
                for index,triangle in enumerate(((a,ab,ca),(ab,b,bc),(ca,bc,c),(ab,bc,ca))):prove_triangle(list(triangle),normal,area/4,facet,path+str(index),remaining-1)
            else:pieces.append({'facet':facet,'path':path,'status':'unresolved','areaMm2':area,'verticesMm':vertices,'reason':reason})
        previous_row=prior.get((row['region'],row['face']))
        if previous_row:
            if previous_row['neighbour']!=row['neighbour'] or previous_row['neighbourFace']!=row['neighbourFace']:raise ValueError('Prior reciprocal native face differs')
            for facet in row['quadrature']['facets']:
                leaves=[p for p in previous_row['pieces'] if p['facet']==facet['index']];paths={p['path'] for p in leaves}
                def complete(prefix):
                    if prefix in paths:return not any(p!=prefix and p.startswith(prefix) for p in paths)
                    return any(p.startswith(prefix) for p in paths) and all(complete(prefix+str(i)) for i in range(4))
                if len(paths)!=len(leaves) or any(len(p)>depth or any(c not in '0123' for c in p) for p in paths) or not complete(''):raise ValueError('Prior native triangle partition is incomplete or duplicated')
                for piece in leaves:
                    triangle=facet['vertices']
                    for code in piece['path']:
                        a,b,c=triangle;ab=[(x+y)/2 for x,y in zip(a,b)];bc=[(x+y)/2 for x,y in zip(b,c)];ca=[(x+y)/2 for x,y in zip(c,a)];triangle=((a,ab,ca),(ab,b,bc),(ca,bc,c),(ab,bc,ca))[int(code)]
                    weight=facet['areaMm2']/4**len(piece['path'])
                    if list(map(list,triangle))!=piece['verticesMm'] or not math.isclose(weight,piece['areaMm2'],rel_tol=2e-13):raise ValueError('Prior triangle geometry differs from the actual native subdivision')
                    if piece['status']=='curved_positive_gap_proved' and piece.get('proof',{}).get('nativeExact',{}).get('finitePatchesPassed') is True:pieces.append(piece)
                    elif piece['status']=='unresolved':prove_triangle(list(map(list,triangle)),facet['normal'],weight,facet['index'],piece['path'],depth-len(piece['path']))
                    else:raise ValueError('Prior coverage contains an unsupported/unapproved retained class')
        else:
            for facet in row['quadrature']['facets']:prove_triangle(facet['vertices'],facet['normal'],facet['areaMm2'],facet['index'],'',depth)
        total=row['quadrature']['areaMm2'];passed=sum(p['areaMm2'] for p in pieces if p['status']=='curved_positive_gap_proved');negative=sum(p['areaMm2'] for p in pieces if p['status']=='curved_approved_overlap_proved');unresolved=sum(p['areaMm2'] for p in pieces if p['status']=='unresolved')
        if not math.isclose(total,passed+negative+unresolved,rel_tol=2e-13,abs_tol=1e-13):raise ValueError('Native triangle subdivision areas do not close')
        status='partial_curved_coverage' if unresolved and passed+negative else 'unresolved' if unresolved else 'curved_mixed_gap_overlap_proved' if passed and negative else 'curved_approved_overlap_proved' if negative else 'curved_positive_gap_proved'
        results.append({'region':row['region'],'neighbour':row['neighbour'],'face':row['face'],'neighbourFace':row['neighbourFace'],'status':status,'facetedAreaMm2':total,'provedPositiveAreaMm2':passed,'provedApprovedOverlapAreaMm2':negative,'unresolvedAreaMm2':unresolved,'pieces':pieces})
        print(json.dumps({'face':row['face'],'provedAreaMm2':passed,'provedApprovedOverlapAreaMm2':negative,'unresolvedAreaMm2':unresolved}),flush=True)
        Path(job['output']+'.progress.json').write_text(json.dumps({'completedFaces':len(results),'selectedFaces':len(rows),'elapsedSeconds':budget-(deadline-time.monotonic()),'faces':results},allow_nan=False))
    if sha(original['file'])!=receipt['sourceSha256'] or sha(work/'source.brep')!=receipt['sourceBrepSha256']:raise ValueError('Original source changed during curved mapping')
    native_sha=hashlib.sha256(Path(job['facesFile']).read_bytes()).hexdigest()
    result={'schemaVersion':1,'method':'whole-native-facet-curved-source-coverage-v1','sourceSha256':receipt['sourceSha256'],'sourceBrepSha256':receipt['sourceBrepSha256'],'sourceBodyCount':len(shapes),'candidateSha256':receipt['candidateSha256'],'nativeGeometrySha256':native_sha,'maxSubdivisionDepth':depth,'timeBudgetSeconds':budget,'budgetExhausted':time.monotonic()>=deadline,'elapsedSeconds':budget-(deadline-time.monotonic()),'faces':results,'physicalAdoption':False}
    signal.signal(signal.SIGALRM,previous)
    Path(job['output']).write_text(json.dumps(result,indent=2,allow_nan=False));return result


if __name__=='__main__':run_mapping(json.loads(Path(sys.argv[1]).read_text()))
