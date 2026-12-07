"""Finite exact coaxial-cylinder graph class; native trim uses whole 3-D edges.

The native affine cylinder frame is kept as persisted. Its dual coordinates
obey xi²+eta²=R², so no angle reparameterization or approximate pole conversion
is involved. Other analytic families remain unresolved.
"""
import math
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.BRep import BRep_Tool
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakePolygon,BRepBuilderAPI_MakeFace
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.TopAbs import TopAbs_EDGE,TopAbs_FACE,TopAbs_IN,TopAbs_OUT,TopAbs_REVERSED
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt,gp_Vec,gp_Pnt2d
from contact_bernstein import Q,rational,outward,inverse_bernstein
from contact_polygon import area,rectangle_clip
from contact_graph_void import bounds,overlap
from contact_source_surface import source_native_exact


def dot(a,b):return sum(x*y for x,y in zip(a,b))
def cross(a,b):return (a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0])
def norm(a):return tuple(v/rational(math.sqrt(float(dot(a,a)))) for v in a)
def sqrt_interval(value):
    if value<=0:raise ValueError('Cylinder discriminant is not strictly positive')
    root=math.sqrt(float(value));lo=hi=root
    while rational(lo)**2>value:lo=math.nextafter(lo,-math.inf)
    while rational(hi)**2<value:hi=math.nextafter(hi,math.inf)
    return rational(lo),rational(hi)
def faces(shape):
    result=[];e=TopExp_Explorer(shape,TopAbs_FACE)
    while e.More():result.append(TopoDS.Face(e.Current()));e.Next()
    return result


def polynomial_bounds(function,rectangle):
    s0,s1,t0,t1=map(rational,rectangle);inv=inverse_bernstein(2)
    samples=[[function(s0+(s1-s0)*Q(i,2),t0+(t1-t0)*Q(j,2)) for j in range(3)] for i in range(3)]
    coefficients=[sum(inv[i][k]*inv[j][l]*samples[k][l] for k in range(3) for l in range(3)) for i in range(3) for j in range(3)]
    return min(coefficients),max(coefficients)


def certify_cylinder_patch(shapes,site):
    native=[faces(shapes[b])[f] for b,f in zip(site['bodyIndices'],site['faceIndices'])];adaptors=[BRepAdaptor_Surface(f) for f in native]
    if any(a.GetType()!=GeomAbs_Cylinder for a in adaptors):raise ValueError('Exact coaxial class requires two native cylinders: '+','.join(str(a.GetType()) for a in adaptors))
    if not all(source_native_exact(face) for face in native):raise ValueError('This analytic cylinder class requires exact-valid native source faces')
    cylinders=[a.Cylinder() for a in adaptors];frames=[]
    for cylinder in cylinders:
        frames.append(tuple(tuple(map(rational,v.Coord())) for v in (cylinder.XAxis().Direction(),cylinder.YAxis().Direction(),cylinder.Axis().Direction())))
    if frames[0]!=frames[1]:raise ValueError('Native cylinder affine frames are not exactly equal')
    x,y,z=frames[0];det=dot(x,cross(y,z));dual=(tuple(v/det for v in cross(y,z)),tuple(v/det for v in cross(z,x)),tuple(v/det for v in cross(x,y)))
    origins=[tuple(map(rational,c.Location().Coord())) for c in cylinders]
    offset=tuple(a-b for a,b in zip(*origins))
    if dot(dual[0],offset)!=0 or dot(dual[1],offset)!=0:raise ValueError('Native cylinder axes are not exactly coaxial')
    radii=[rational(c.Radius()) for c in cylinders];difference=radii[1]**2-radii[0]**2
    n=norm(tuple(map(rational,site['projectionNormal'])));a=norm(tuple(z[i]-n[i]*dot(z,n)/dot(n,n) for i in range(3)));b=norm(cross(n,a));origin=tuple(map(rational,site['centreMm']))
    chart=[tuple(dot(axis,tuple(rational(p[i])-origin[i] for i in range(3)))/dot(axis,axis) for axis in (a,b)) for p in site['worldPolygonMm']]
    side=2*max(abs(v) for p in chart for v in p);half=side/2
    expected_area=area(chart)
    if expected_area<=0:raise ValueError('Cylinder footprint has no positive projected area')
    def transverse(point):return tuple(dot(d,point) for d in dual[:2])
    normal=transverse(n);alpha=dot(normal,normal)
    if alpha<=0:raise ValueError('Cylinder projection is parallel to its axis')
    def coefficients(s,t):
        p=transverse(tuple(origin[i]-origins[0][i]+a[i]*s+b[i]*t for i in range(3)));return dot(normal,p),dot(p,p)
    def discriminant(s,t,index):
        beta,gamma=coefficients(s,t);return beta*beta-alpha*(gamma-radii[index]**2)
    # Determine one native graph branch, then prove it remains unique everywhere.
    signs=[]
    for i,(adaptor,seed,face) in enumerate(zip(adaptors,site['uvSeeds'],native)):
        p=gp_Pnt();du=gp_Vec();dv=gp_Vec();adaptor.D1(*seed,p,du,dv)
        outward_normal=cross(tuple(map(rational,du.Coord())),tuple(map(rational,dv.Coord())))
        orientation=dot(outward_normal,n)*(-1 if face.Orientation()==TopAbs_REVERSED else 1)
        if not(orientation>0 if i==0 else orientation<0):raise ValueError('Cylinder native material normals are not opposing along this projection')
        point=tuple(rational(v)-origins[i][d] for d,v in enumerate(p.Coord()));sign=dot(normal,transverse(point));signs.append(1 if sign>0 else -1 if sign<0 else 0)
    overlap_mode=site.get('geometryMode')=='overlap'
    if not signs[0] or signs[0]!=signs[1] or not(difference*signs[0]<0 if overlap_mode else difference*signs[0]>0):raise ValueError('Cylinder branches do not define the required strictly negative gap' if overlap_mode else 'Cylinder branches do not define a strictly positive gap')
    sign=signs[0]
    def root_bounds(rectangle,index,branch=sign):
        dlo,dhi=polynomial_bounds(lambda s,t:discriminant(s,t,index),rectangle)
        slo=sqrt_interval(dlo)[0];shi=sqrt_interval(dhi)[1]
        beta=polynomial_bounds(lambda s,t:coefficients(s,t)[0],rectangle)
        roots=((-beta[1]+slo)/alpha,(-beta[0]+shi)/alpha) if branch>0 else ((-beta[1]-shi)/alpha,(-beta[0]-slo)/alpha)
        return roots,(slo,shi)
    rectangle=(-half,half,-half,half);roots=[root_bounds(rectangle,i)[0] for i in range(2)];low=min(r[0] for r in roots);high=max(r[1] for r in roots);pad=Q(4,10**7)
    bounded=None
    if site.get('nativeCellCentresMm'):
        levels=[dot(n,tuple(rational(p[d])-origin[d] for d in range(3)))/dot(n,n) for p in site['nativeCellCentresMm']]
        bounded=bool(levels[0]<levels[1] and levels[0]<=low<=high<=levels[1])
        if overlap_mode and not bounded:raise ValueError('The complete negative cylinder normal tube leaves the actual native owner-centre planes')
        if overlap_mode:low=min(low,levels[0]);high=max(high,levels[1])
    for i in range(2):
        other=root_bounds((-half-pad,half+pad,-half-pad,half+pad),i,-sign)[0]
        if not(other[1]<low-pad or other[0]>high+pad):raise ValueError('Opposite cylinder branch can enter the complete tube')
    def point(s,t,h):return [float(origin[i]+a[i]*s+b[i]*t+n[i]*h) for i in range(3)]
    wire=BRepBuilderAPI_MakePolygon()
    for s,t in [(-half-pad,-half-pad),(half+pad,-half-pad),(half+pad,half+pad),(-half-pad,half+pad)]:wire.Add(gp_Pnt(*point(s,t,low-pad)))
    wire.Close();prism=BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(wire.Wire(),True).Face(),gp_Vec(*[float(v*(high-low+2*pad)) for v in n])).Shape()
    if not BRepCheck_Analyzer(prism).IsValid():raise ValueError('Analytic cylinder tube topology is invalid')
    centre_roots=[root_bounds((0,0,0,0),i)[0] for i in range(2)];middle=sum(sum(r)/2 for r in centre_roots)/2;seed=gp_Pnt(*point(0,0,middle));guard=max(2e-7,*[2*BRep_Tool.Tolerance_s(f) for f in native]);tested=0
    # Removing whole selected faces is safe only after every original trim edge
    # is separated from the full tube and one original face IN witness is bound.
    for i,face in enumerate(native):
        h=sum(centre_roots[i])/2;p=tuple(origin[d]+n[d]*h-origins[i][d] for d in range(3));xi,eta=transverse(p);u=math.atan2(float(eta),float(xi));reference=site['uvSeeds'][i][0];u+=round((reference-u)/(2*math.pi))*2*math.pi;v=float(dot(dual[2],p))
        if BRepClass_FaceClassifier(face,gp_Pnt2d(u,v),1e-10).State()!=TopAbs_IN:raise ValueError('Cylinder native trim interior seed is unresolved')
        explorer=TopExp_Explorer(face,TopAbs_EDGE)
        while explorer.More():
            distance=BRepExtrema_DistShapeShape(prism,explorer.Current());distance.Perform();explorer.Next()
            if not distance.IsDone() or distance.Value()<=guard:raise ValueError('An original cylinder trim edge enters the complete tube')
            tested+=1
    tested_bodies=[];prism_bounds=bounds(prism)
    for index,shape in enumerate(shapes):
        if not overlap(bounds(shape),prism_bounds):continue
        tested_bodies.append(index)
        expected=TopAbs_IN if overlap_mode and index in site['bodyIndices'] else TopAbs_OUT
        if BRepClass3d_SolidClassifier(shape,seed,1e-9).State()!=expected:raise ValueError('Cylinder connected source material seed does not match both approved owners/third-body exclusion')
        for face in faces(shape):
            if any(face.IsSame(f) for f in native):continue
            if not overlap(bounds(face),prism_bounds):continue
            distance=BRepExtrema_DistShapeShape(prism,face);distance.Perform()
            if not distance.IsDone() or distance.Value()<=guard:raise ValueError('Another original source boundary enters the complete cylinder tube')
            tested+=1
    count=site.get('divisions',4)
    if not isinstance(count,int) or not 1<=count<=64:raise ValueError('Cylinder integration uses 1–64 bounded subdivisions')
    lower=upper=0.;covered=Q(0);gap_low=gap_high=None;determinant=abs(dot(cross(a,b),n))/dot(n,n);k=rational(site['conductivityWPerMK']);cells=0
    for i in range(count):
        for j in range(count):
            rect=(-half+side*i/count,-half+side*(i+1)/count,-half+side*j/count,-half+side*(j+1)/count);weight=area(rectangle_clip(chart,rect))
            if not weight:continue
            square_roots=[root_bounds(rect,d)[1] for d in range(2)];denominator=(sum(r[0] for r in square_roots),sum(r[1] for r in square_roots));delta=abs(difference);glo,ghi=delta/denominator[1],delta/denominator[0]
            gap_low=glo if gap_low is None else min(gap_low,glo);gap_high=ghi if gap_high is None else max(gap_high,ghi);covered+=weight;cells+=1
            lo,hi=(weight*determinant*dot(n,n)*glo,weight*determinant*dot(n,n)*ghi) if overlap_mode else (k*weight*determinant*Q(1,1000)/ghi,k*weight*determinant*Q(1,1000)/glo)
            lower=math.nextafter(lower+outward(lo),-math.inf);upper=math.nextafter(upper+outward(hi,True),math.inf)
    if covered!=expected_area:raise ValueError('Exact cylinder polygon integration area failed to close')
    signed_gap=[-outward(gap_high,True),-outward(gap_low)] if overlap_mode else [outward(gap_low),outward(gap_high,True)]
    return {'status':'certified-negative-source-patch' if overlap_mode else 'certified-positive-source-patch','sourceClass':'exact-coaxial-native-cylinders','bodyIndices':site['bodyIndices'],'faceIndices':site['faceIndices'],'completeProjectedGraph':True,'nativeNormalTubeBetweenOwnerCentres':bounded,'nativeExact':{'finitePatchesPassed':True,'completeOriginalFacesPassed':[True,True],'mode':'BRepCheck_Analyzer(shape,True,False,True)-fresh-constructor'},'allSourceBoundaryExclusion':{'passed':True,'sourceMaterialDomainComplete':True,'completeNativeOwnerCentreTubeChecked':bool(overlap_mode and site.get('nativeCellCentresMm')),'consideredBodies':len(shapes),'ownerBodyIndices':site['bodyIndices'],'ownerSeedState':'IN' if overlap_mode else 'OUT','thirdBodySeedState':'OUT','testedBodies':tested_bodies,'testedBoundaries':tested,'method':'original-full-trim-edge-separation-opposite-root-exclusion-and-all-other-source-boundaries'},'integral':{'exactFootprintAreaClosed':True,'unresolvedAreaMm2':0,'completeSubdomains':cells,'directedGapBoundsMm':signed_gap,'overlapVolumeBoundsMm3' if overlap_mode else 'conductanceBoundsWPerK':[lower,upper]},'physicalAdoption':False}
