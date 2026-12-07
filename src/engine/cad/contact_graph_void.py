"""Exclude every other original boundary from a complete curved graph tube.

Uses geometry on temporary faces only. A source OUT seed is accepted only after
all other source boundaries are separated from the entire enclosing prism.
"""
from OCP.BRep import BRep_Tool
from OCP.BRepBndLib import BRepBndLib
from OCP.Bnd import Bnd_Box
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace,BRepBuilderAPI_MakePolygon
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.TopAbs import TopAbs_FACE,TopAbs_EDGE,TopAbs_OUT,TopAbs_IN,TopAbs_REVERSED
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt,gp_Vec
from contact_bernstein import RationalSurface,rational
from contact_graph_trim import curve_beziers
from contact_source_surface import source_surface


def bounds(shape):
    box=Bnd_Box();BRepBndLib.Add_s(shape,box,False)
    if box.IsVoid():return None
    return (*box.CornerMin().Coord(),*box.CornerMax().Coord())


def overlap(a,b):
    return a and b and all(a[i]<=b[i+3] and b[i]<=a[i+3] for i in range(3))


def verify_local_complement(source,result,rectangle):
    faces=[];explorer=TopExp_Explorer(result,TopAbs_FACE)
    while explorer.More():faces.append(TopoDS.Face(explorer.Current()));explorer.Next()
    if len(faces)!=1 or faces[0].Orientation()!=source.Orientation():return False
    remaining=faces[0]
    a,b=source_surface(source),source_surface(remaining)
    # Plane trim extents can differ; compare exact affine values/derivatives.
    adaptor=BRepAdaptor_Surface(source)
    from OCP.GeomAbs import GeomAbs_Plane
    if adaptor.GetType()==GeomAbs_Plane:
        if BRepAdaptor_Surface(remaining).GetType()!=GeomAbs_Plane:return False
        for u,v in ((0,0),(1,0),(0,1)):
            p,q=adaptor.Value(u,v),BRepAdaptor_Surface(remaining).Value(u,v)
            if p.Coord()!=q.Coord():return False
    elif a.degree!=b.degree or a.knots!=b.knots or a.poles!=b.poles:return False
    def edges(face):
        values=[];e=TopExp_Explorer(face,TopAbs_EDGE)
        while e.More():values.append(TopoDS.Edge(e.Current()));e.Next()
        return values
    original,output=edges(source),edges(remaining)
    for edge in original:
        matches=[other for other in output if edge.IsSame(other)]
        if len(matches)!=1 or matches[0].Orientation()!=edge.Orientation():return False
    additional=[edge for edge in output if not any(edge.IsSame(other) for other in original)]
    if len(additional)!=4:return False
    u0,u1,v0,v1=map(rational,rectangle)
    for edge in additional:
        first,last=BRep_Tool.Range_s(edge,remaining);curve=BRep_Tool.CurveOnSurface_s(edge,remaining,first,last)
        if curve is None:return False
        try:
            for piece in curve_beziers(curve,first,last):
                if any(not(u0<=p[0]/p[2]<=u1 and v0<=p[1]/p[2]<=v1) for p in piece):return False
        except ValueError:return False
    return True


def full_graph_tube_exclusion(shapes,owner_indices,native_faces,rects,graph_bounds,origin,basis,half,padding_mm=4e-7,outside_seed_chart=None,overlap_owners=False,height_limits=None):
    n,a,b=basis
    def point(s,t,h):return [float(origin[i]+a[i]*s+b[i]*t+n[i]*h) for i in range(3)]
    low=min(float(graph_bounds[0]['height'][0]),float(graph_bounds[1]['height'][0]))-padding_mm
    high=max(float(graph_bounds[0]['height'][1]),float(graph_bounds[1]['height'][1]))+padding_mm
    if height_limits:
        low=min(low,float(height_limits[0])-padding_mm);high=max(high,float(height_limits[1])+padding_mm)
    radius=half+padding_mm
    wire=BRepBuilderAPI_MakePolygon()
    for s,t in [(-radius,-radius),(radius,-radius),(radius,radius),(-radius,radius)]:wire.Add(gp_Pnt(*point(s,t,low)))
    wire.Close();plane=BRepBuilderAPI_MakeFace(wire.Wire(),True)
    if not plane.IsDone():return {'passed':False,'reason':'graph-tube-base-invalid'}
    prism=BRepPrimAPI_MakePrism(plane.Face(),gp_Vec(*[float(v)*(high-low) for v in n])).Shape()
    if not BRepCheck_Analyzer(prism).IsValid():return {'passed':False,'reason':'graph-tube-prism-invalid'}
    prism_bounds=bounds(prism);tested_faces=0;tested_bodies=[];minimum_distance=None
    projection_certificates=[];native_complements=0
    mid=(float(graph_bounds[0]['height'][1])+float(graph_bounds[1]['height'][0]))/2
    seed=gp_Pnt(*point(*(outside_seed_chart or (0,0,mid))))
    for index,shape in enumerate(shapes):
        if not overlap(bounds(shape),prism_bounds):continue
        tested_bodies.append(index)
        expected=TopAbs_IN if overlap_owners and index in owner_indices else TopAbs_OUT
        if BRepClass3d_SolidClassifier(shape,seed,1e-9).State()!=expected:
            return {'passed':False,'reason':'source-connected-seed-material-state-mismatch','sourceBody':index,'testedBodies':tested_bodies}
        faces=TopExp_Explorer(shape,TopAbs_FACE)
        while faces.More():
            face=TopoDS.Face(faces.Current());faces.Next()
            if not overlap(bounds(face),prism_bounds):continue
            if index in owner_indices:
                selected=owner_indices.index(index)
                if face.IsSame(native_faces[selected]):
                    if not BRepCheck_Analyzer(face).IsValid():return {'passed':False,'reason':'selected-source-face-invalid','sourceBody':index}
                    surface=BRep_Tool.Surface_s(face)
                    u0,u1,v0,v1=rects[selected]
                    inner=(u0+(u1-u0)*.01,u1-(u1-u0)*.01,v0+(v1-v0)*.01,v1-(v1-v0)*.01)
                    patch=BRepBuilderAPI_MakeFace(surface,*map(float,inner),1e-10)
                    if not patch.IsDone():return {'passed':False,'reason':'source-chart-patch-face-invalid','sourceBody':index}
                    cut=BRepAlgoAPI_Cut(face,patch.Face());cut.Build()
                    if not cut.IsDone() or not BRepCheck_Analyzer(cut.Shape()).IsValid() or not verify_local_complement(face,cut.Shape(),rects[selected]):
                        # The local boundary graph already covers the requested footprint.
                        # A one-to-one projection of every possible preimage on the complete
                        # support independently excludes a second sheet of this same face.
                        from contact_projection_remainder import support_projection
                        guard=max(2e-7,2*BRep_Tool.Tolerance_s(native_faces[0]),2*BRep_Tool.Tolerance_s(native_faces[1]))
                        certificate=support_projection(source_surface(face),origin,basis,radius,guard)
                        if not certificate:return {'passed':False,'reason':'source-chart-remainder-cut-and-support-projection-unresolved','sourceBody':index}
                        projection_certificates.append({'sourceBody':index,**certificate})
                        continue
                    native_complements+=1
                    face=cut.Shape()
                    if face.IsNull():continue
            distance=BRepExtrema_DistShapeShape(prism,face);distance.Perform()
            if not distance.IsDone():return {'passed':False,'reason':'source-boundary-distance-unresolved','sourceBody':index}
            value=distance.Value();tested_faces+=1
            minimum_distance=value if minimum_distance is None else min(minimum_distance,value)
            guard=max(2e-7,2*BRep_Tool.Tolerance_s(native_faces[0]),2*BRep_Tool.Tolerance_s(native_faces[1]))
            if not value>guard:return {'passed':False,'reason':'other-source-boundary-enters-or-is-too-close-to-complete-tube','sourceBody':index,'distanceMm':value,'distanceGuardMm':guard,'testedFaces':tested_faces}
    method='complete-source-boundary-exclusion-after-native-uv-patch-removal-and-connected-material-seed'
    if projection_certificates:method='complete-source-boundary-exclusion-with-certified-support-projection-and-connected-material-seed'
    return {'passed':True,'method':method,'nativeUvComplements':native_complements,'selectedSupportProjectionChecks':projection_certificates,'consideredBodies':len(shapes),'sourceMaterialDomainComplete':True,'ownerBodyIndices':owner_indices,'ownerSeedState':'IN' if overlap_owners else 'OUT','thirdBodySeedState':'OUT','testedBodies':tested_bodies,'testedFaces':tested_faces,'minimumBoundaryDistanceMm':minimum_distance,'tubePaddingMm':padding_mm,'certifiedTubeHeightBoundsMm':[low,high],'localComplementPreservesAllOriginalEdges':True if native_complements else None,'newHoleEdgesConfinedToCertifiedUvChart':True if native_complements else None,'connectedOutsideSeedChart':outside_seed_chart or [0,0,mid]}
