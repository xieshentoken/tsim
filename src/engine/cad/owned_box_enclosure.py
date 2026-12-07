"""Finite overlap bounds from four complete native IN/OUT half-prisms.

A classification seed is used only after every source boundary has been
excluded from the connected half-prism. Rejection-only ray witnesses accelerate
failed proposals; they can never certify a half-prism. No heat model is applied.
"""
import math
from fractions import Fraction

METHOD = "native-four-half-prism-source-enclosure-v2"
GUARD_MM = 1e-6
DEFLECTION_MM = 1e-9


def _bbox(shape, tolerance=True):
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, box, False, tolerance)
    if box.IsVoid() or box.IsOpen():
        raise ValueError("Native enclosure requires finite tolerance-expanded source bounds.")
    return [*box.CornerMin().Coord(), *box.CornerMax().Coord()]


def _box_distance(a, b):
    return math.sqrt(sum(max(a[k]-b[k+3], b[k]-a[k+3], 0)**2 for k in range(3)))


def _box_cap(face, bounds):
    """An exact axis plane at a requested cap cannot enter the box interior."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Plane
    from OCP.TopoDS import TopoDS
    surface = BRepAdaptor_Surface(TopoDS.Face(face), False)
    if surface.GetType() != GeomAbs_Plane:
        return None
    plane = surface.Plane()
    direction, point = plane.Axis().Direction().Coord(), plane.Location().Coord()
    for axis in range(3):
        if abs(direction[axis]) == 1 and all(direction[k] == 0 for k in range(3) if k != axis) and point[axis] in (bounds[axis], bounds[axis+3]):
            return {"axis":axis,"coordinateMm":point[axis],"method":"exact-native-support-plane-at-authorized-box-cap"}
    return None


def _feature_cap(shape, bounds):
    """An entire exact feature on a requested cap has no interior crossing."""
    box = _bbox(shape, False)
    for axis in range(3):
        if box[axis] == box[axis+3] and box[axis] in (bounds[axis], bounds[axis+3]):
            return {"axis":axis,"coordinateMm":box[axis],"method":"entire-native-feature-on-authorized-box-cap"}
    return None


def _prism(bounds, rect, plane, offset, lower):
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeFace, BRepBuilderAPI_Sewing, BRepBuilderAPI_MakeSolid
    from OCP.BRepLib import BRepLib
    from OCP.TopoDS import TopoDS
    from OCP.gp import gp_Pnt
    from cad_validity import analyzer
    ref, sy, sz = plane["referencePointMm"], plane["slopeY"], plane["slopeZ"]
    y0, z0, y1, z1 = rect
    corners = [(y0,z0), (y1,z0), (y1,z1), (y0,z1)]
    sheet = [[ref[0]+sy*(y-ref[1])+sz*(z-ref[2])+offset,y,z] for y,z in corners]
    if any(not bounds[0] < p[0] < bounds[3] for p in sheet):
        raise ValueError("An enclosure plane escapes the authorized X caps.")
    lo = [[bounds[0],y,z] for y,z in corners] if lower else sheet
    hi = sheet if lower else [[bounds[3],y,z] for y,z in corners]
    def face(points):
        polygon = BRepBuilderAPI_MakePolygon()
        for point in points:
            polygon.Add(gp_Pnt(*point))
        polygon.Close()
        maker = BRepBuilderAPI_MakeFace(polygon.Wire(), True)
        if not maker.IsDone():
            raise ValueError("A finite native enclosure plane could not be constructed.")
        return maker.Face()
    sewing = BRepBuilderAPI_Sewing(1e-9)
    for item in [face(lo[::-1]), face(hi)]+[face([lo[j],lo[(j+1)%4],hi[(j+1)%4],hi[j]]) for j in range(4)]:
        sewing.Add(item)
    sewing.Perform()
    solid = BRepBuilderAPI_MakeSolid(TopoDS.Shell(sewing.SewedShape())).Solid()
    if not BRepLib.OrientClosedSolid_s(solid) or not analyzer(solid, True).IsValid():
        raise ValueError("The complete native half-prism is not exact-valid and closed.")
    return solid, sheet


def _integral(leaves):
    low = high = Fraction(0)
    for leaf in leaves:
        y0,z0,y1,z1 = map(Fraction, leaf["yzBoundsMm"])
        area = (y1-y0)*(z1-z0)
        cert = leaf["certificates"]
        a = max(Fraction(0), Fraction(cert["Lh"]["offsetMm"])-Fraction(cert["Uc"]["offsetMm"]))
        b = max(Fraction(0), Fraction(cert["Uh"]["offsetMm"])-Fraction(cert["Lc"]["offsetMm"]))
        low += area*a
        high += area*b
    return [0.0 if low==0 else math.nextafter(float(low), -math.inf),
            0.0 if high==0 else math.nextafter(float(high), math.inf)]


def membership(proof, point, body_index):
    """A whole-half-prism IN/OUT law, or None in its independently bounded band.

    The caller validates the proof and its source identity once before streaming
    native rows. This does not use ray witnesses or candidate mesh ownership.
    """
    bounds = proof["boundsMm"]
    if len(point)!=3 or any(not bounds[k]<point[k]<bounds[k+3] for k in range(3)):
        return None
    for cap in proof["boxCapExclusions"]+proof["boxCapFeatureExclusions"]:
        if cap["bodyIndex"]==body_index and abs(point[cap["axis"]]-cap["coordinateMm"])<=max(GUARD_MM,2*cap["nativeToleranceMm"]):
            return None
    plane = proof["basePlane"]
    ref, sy, sz = plane["referencePointMm"], plane["slopeY"], plane["slopeZ"]
    offset = point[0]-(ref[0]+sy*(point[1]-ref[1])+sz*(point[2]-ref[2]))
    found = set()
    for leaf in proof["leaves"]:
        y0,z0,y1,z1 = leaf["yzBoundsMm"]
        if not y0<=point[1]<=y1 or not z0<=point[2]<=z1:
            continue
        c = leaf["certificates"]
        if body_index==proof["lowerBodyIndex"]:
            if offset<=c["Lh"]["offsetMm"]:found.add(True)
            if offset>=c["Uh"]["offsetMm"]:found.add(False)
        elif body_index in proof["bodyIndices"]:
            if offset<=c["Lc"]["offsetMm"]:found.add(False)
            if offset>=c["Uc"]["offsetMm"]:found.add(True)
        else:
            raise ValueError("A native enclosure material query has a different source body.")
    if len(found)>1:
        raise ValueError("Independent source enclosure certificates disagree at a native point.")
    return next(iter(found)) if found else None


def validate(proof, indices, bounds):
    if (proof.get("bodyIndices") != indices or proof.get("boundsMm") != bounds or
            proof.get("unionFill") is not True or type(proof.get("componentEnclosed")) is not bool or
            proof.get("localOriginalSolidsExact") != [True,True] or proof.get("closedSourceShells") != [True,True] or
            proof.get("nativeDistanceGuardMm") != GUARD_MM or proof.get("distanceDeflectionMm") != DEFLECTION_MM or
            proof.get("boundaryFeatureVersion") != 1 or
            proof.get("thirdSourceBodiesExcluded") is not True or
            len(proof.get("thirdBodyChecks", [])) != proof.get("sourceBodyCount", -1)-2 or
            any(p.get("clear") is not True for p in proof["thirdBodyChecks"])):
        raise ValueError("The native enclosure does not cover the complete finite source box.")
    if proof["componentEnclosed"]:
        boxes = proof.get("completeSourceGeometryBoundsMm", [])
        if (proof.get("completeOriginalSolidsExact") != [True,True] or len(boxes)!=2 or
                any(len(box)!=6 or any(not math.isfinite(v) for v in box) for box in boxes) or
                any(max(boxes[0][k],boxes[1][k])<bounds[k] or min(boxes[0][k+3],boxes[1][k+3])>bounds[k+3] for k in range(3))):
            raise ValueError("Complete pair-overlap closure lacks exact complete-source bounding geometry.")
    lower = proof.get("lowerBodyIndex")
    if lower not in indices:
        raise ValueError("The native enclosure has no unambiguous lower source material.")
    upper = indices[1-indices.index(lower)]
    for cap in proof.get("boxCapExclusions", []):
        axis = cap.get("axis")
        if (type(axis) is not int or not 0<=axis<=2 or cap.get("bodyIndex") not in indices or
                cap.get("coordinateMm") not in (bounds[axis],bounds[axis+3]) or
                cap.get("method")!="exact-native-support-plane-at-authorized-box-cap"):
            raise ValueError("A source boundary was excluded without an exact authorized box-cap plane.")
    for cap in proof.get("boxCapFeatureExclusions", []):
        axis = cap.get("axis")
        if (type(axis) is not int or not 0<=axis<=2 or cap.get("bodyIndex") not in indices or
                cap.get("coordinateMm") not in (bounds[axis],bounds[axis+3]) or cap.get("kind") not in ("edge","vertex") or
                cap.get("method")!="entire-native-feature-on-authorized-box-cap"):
            raise ValueError("A native edge or vertex lacks exact exterior box-cap exclusion.")
    laws = {"Lh":(lower,"lower","TopAbs_IN"),"Uh":(lower,"upper","TopAbs_OUT"),
            "Lc":(upper,"lower","TopAbs_OUT"),"Uc":(upper,"upper","TopAbs_IN")}
    leaves = proof.get("leaves", [])
    if not leaves or len(leaves)>64:
        raise ValueError("The native enclosure has no complete bounded subdivision.")
    area = Fraction(0)
    for n,leaf in enumerate(leaves):
        r = leaf.get("yzBoundsMm", [])
        if (len(r)!=4 or any(not math.isfinite(v) for v in r) or
                not bounds[1]<=r[0]<r[2]<=bounds[4] or not bounds[2]<=r[1]<r[3]<=bounds[5]):
            raise ValueError("An enclosure subdomain escapes its finite source footprint.")
        area += (Fraction(r[2])-Fraction(r[0]))*(Fraction(r[3])-Fraction(r[1]))
        for other in leaves[:n]:
            s = other["yzBoundsMm"]
            if min(r[2],s[2])>max(r[0],s[0]) and min(r[3],s[3])>max(r[1],s[1]):
                raise ValueError("Native enclosure subdomains overlap.")
        cert = leaf.get("certificates", {})
        for key,(body,half,state) in laws.items():
            p = cert.get(key, {})
            if (p.get("bodyIndex"),p.get("half"),p.get("seedState"))!=(body,half,state) or (
                    p.get("completeSourceSkinExcluded") is not True or
                    not math.isfinite(p.get("offsetMm", math.nan)) or
                    not p.get("minimumGuardedDistanceMm", -1)>0 or
                    p.get("sourceFaceCount") != proof["sourceFaceCounts"].get(str(body)) or
                    p.get("sourceBoundaryFeatureCounts") != proof["sourceBoundaryFeatureCounts"].get(str(body))):
                raise ValueError("An enclosure face lacks complete independent IN/OUT boundary exclusion.")
        if cert["Lh"]["offsetMm"] <= cert["Uc"]["offsetMm"] or cert["Uh"]["offsetMm"] <= cert["Lc"]["offsetMm"]:
            raise ValueError("Strict negative overlap and two-owner union-fill are unresolved on a subdomain.")
    wanted = (Fraction(bounds[4])-Fraction(bounds[1]))*(Fraction(bounds[5])-Fraction(bounds[2]))
    interval = _integral(leaves)
    if area!=wanted or interval!=proof.get("overlapVolumeBoundsMm3") or not 0<interval[0]<=interval[1]:
        raise ValueError("Independent native half-prism bounds do not close the complete footprint integral.")
    return {"componentEnclosed":proof["componentEnclosed"],"overlapVolumeBoundsMm3":interval,
            "method":METHOD,"geometryVerification":proof["geometryVerification"],
            "completeOriginalSolidsExact":proof["completeOriginalSolidsExact"],
            "nativeDistanceGuardMm":GUARD_MM,"depth":max(leaf["depth"] for leaf in leaves)}


def certify(shapes, all_shapes, source_sha, brep_sha, indices, bounds, owner, options, progress):
    from OCP.BRep import BRep_Tool
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.BOPAlgo import BOPAlgo_BOP, BOPAlgo_COMMON
    from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
    from OCP.TopAbs import TopAbs_FACE, TopAbs_SHELL, TopAbs_EDGE, TopAbs_VERTEX
    from OCP.TopoDS import TopoDS
    from OCP.gp import gp_Pnt,gp_Dir,gp_Lin,gp_Vec
    from assembly_step import subshapes
    from cad_validity import analyzer
    from owned_patch_native import third_body_clearance,solids
    if not isinstance(options, dict):
        raise ValueError("Native source enclosure options must be an explicit bounded object.")
    depth = options.get("maxDepth",0)
    if set(options)!={"method","maxDepth"} or options["method"]!="native-four-half-prism-enclosure" or type(depth) is not int or not 0<=depth<=3:
        raise ValueError("Use an explicit native four-half-prism enclosure depth from zero to three.")
    centre = [(bounds[k]+bounds[k+3])/2 for k in range(3)]
    classifiers = {i:BRepClass3d_SolidClassifier(s) for i,s in zip(indices,shapes)}
    box = BRepPrimAPI_MakeBox(gp_Pnt(*bounds[:3]),*[bounds[k+3]-bounds[k] for k in range(3)]).Shape()
    finite_exact,closed,global_exact = [],[],[]
    for shape in shapes:
        closed.append(bool(subshapes(shape,TopAbs_SHELL)) and all(BRep_Tool.IsClosed_s(s) for s in subshapes(shape,TopAbs_SHELL)))
        operation = BOPAlgo_BOP();operation.SetOperation(BOPAlgo_COMMON);operation.AddArgument(box);operation.AddTool(shape);operation.SetNonDestructive(True);operation.Perform()
        finite_exact.append(not operation.HasErrors() and bool(solids(operation.Shape())) and analyzer(operation.Shape(),True).IsValid())
        global_exact.append(analyzer(shape,True).IsValid())
    if finite_exact!=[True,True] or closed!=[True,True]:
        raise ValueError("The native enclosure needs closed source shells and independently exact-valid finite source clips.")
    states = []
    for i in indices:
        pair=[]
        for x in (bounds[0]+GUARD_MM*4,bounds[3]-GUARD_MM*4):
            classifiers[i].Perform(gp_Pnt(x,centre[1],centre[2]),1e-10);pair.append(classifiers[i].State().name)
        states.append(pair)
    if states not in ([["TopAbs_IN","TopAbs_OUT"],["TopAbs_OUT","TopAbs_IN"]],[["TopAbs_OUT","TopAbs_IN"],["TopAbs_IN","TopAbs_OUT"]]):
        raise ValueError("The source X caps do not locate opposite material sides for a finite half-prism enclosure.")
    lower_pos = 0 if states[0][0]=="TopAbs_IN" else 1
    lower,upper = indices[lower_pos],indices[1-lower_pos]
    ray=IntCurvesFace_ShapeIntersector();ray.Load(shapes[lower_pos],1e-10);ray.Perform(gp_Lin(gp_Pnt(*centre),gp_Dir(1,0,0)),bounds[0]-centre[0],bounds[3]-centre[0])
    hits=[j for j in range(1,ray.NbPnt()+1) if ray.Transition(j).name=="IntCurveSurface_Out"]
    if len(hits)!=1:
        raise ValueError("The lower material has no unique central X exit to propose an enclosure plane.")
    j,=hits;p,du,dv=gp_Pnt(),gp_Vec(),gp_Vec();BRep_Tool.Surface_s(ray.Face(j)).D1(ray.UParameter(j),ray.VParameter(j),p,du,dv)
    determinant=du.Y()*dv.Z()-dv.Y()*du.Z()
    if abs(determinant)<1e-16:
        raise ValueError("The central source exit cannot propose a finite X graph plane.")
    plane={"referencePointMm":list(p.Coord()),"slopeY":(du.X()*dv.Z()-dv.X()*du.Z())/determinant,"slopeZ":(du.Y()*dv.X()-dv.Y()*du.X())/determinant}
    if any(not math.isfinite(v) for v in [*plane["referencePointMm"],plane["slopeY"],plane["slopeZ"]]):
        raise ValueError("The proposed native enclosure plane is nonfinite.")
    proof={"schemaVersion":1,"method":METHOD,"options":options,"sourceSha256":source_sha,"sourceBrepSha256":brep_sha,"bodyIndices":indices,"boundsMm":bounds,"overlapOwnerBodyIndex":owner,"lowerBodyIndex":lower,"sourceBodyCount":len(all_shapes),"localOriginalSolidsExact":finite_exact,"closedSourceShells":closed,"completeOriginalSolidsExact":global_exact,"nativeDistanceGuardMm":GUARD_MM,"distanceDeflectionMm":DEFLECTION_MM,"basePlane":plane,"componentEnclosed":False,"unionFill":False,"thirdSourceBodiesExcluded":False,"thirdBodyChecks":[],"sourceFaceCounts":{},"boxCapExclusions":[],"leaves":[],"levels":[],"testedHalfPrisms":0,"rejectionOnlyRayWitnessFailures":0,"engineeringAccepted":False,"geometryVerification":"guarded-native-complete-source-boundary-exclusion; not exact-rational extrema","limits":["Only the stated finite box interior is covered; original source faces exactly on its caps remain its exterior boundary. Overlap components can continue through its sides.","Complete original-source native validity is reported separately; no whole-source or engineering acceptance is inferred."]}
    for i,s in enumerate(all_shapes):
        if i not in indices:
            d=_box_distance(_bbox(s),bounds)
            row={"bodyIndex":i,"boundingBoxDistanceMm":d,**({"clear":True,"method":"complete-tolerance-expanded-source-box"} if d>GUARD_MM else third_body_clearance(s,bounds))}
            proof["thirdBodyChecks"].append(row)
    if any(not row["clear"] for row in proof["thirdBodyChecks"]):
        raise ValueError("A third source body cannot be excluded from the complete native enclosure box.")
    proof["thirdSourceBodiesExcluded"]=True
    proof.update(boundaryFeatureVersion=1,sourceBoundaryFeatureCounts={},boxCapFeatureExclusions=[])
    cache={};reject={}
    for i,s in zip(indices,shapes):
        faces=subshapes(s,TopAbs_FACE);proof["sourceFaceCounts"][str(i)]=len(faces);cache[i]=[]
        for fi,f in enumerate(faces,1):
            tolerance = BRep_Tool.Tolerance_s(TopoDS.Face(f))
            cap = _box_cap(f,bounds)
            if cap is not None:
                proof["boxCapExclusions"].append({"bodyIndex":i,"faceIndex1":fi,"nativeToleranceMm":tolerance,**cap})
                continue
            fb=_bbox(f);required=max(GUARD_MM,2*tolerance)
            if _box_distance(fb,bounds)<=required:cache[i].append(("face",fi,f,fb,required))
        counts={"faces":len(faces)}
        for kind,label,cast in ((TopAbs_EDGE,"edge",TopoDS.Edge),(TopAbs_VERTEX,"vertex",TopoDS.Vertex)):
            features=subshapes(s,kind);counts[label+"s" if label=="edge" else "vertices"]=len(features)
            for fi,feature in enumerate(features,1):
                tolerance=BRep_Tool.Tolerance_s(cast(feature));required=max(GUARD_MM,2*tolerance)
                cap=_feature_cap(feature,bounds)
                if cap is not None:
                    proof["boxCapFeatureExclusions"].append({"bodyIndex":i,"kind":label,"index1":fi,"nativeToleranceMm":tolerance,**cap})
                    continue
                fb=_bbox(feature)
                if _box_distance(fb,bounds)<=required:cache[i].append((label,fi,feature,fb,required))
        proof["sourceBoundaryFeatureCounts"][str(i)]=counts
        # Witnesses reject intersecting proposals only. Acceptance always uses
        # every source face via conservative bounds or native minimum distance.
        query=IntCurvesFace_ShapeIntersector();query.Load(s,1e-10);points=[]
        for yj in range(9):
            for zj in range(9):
                y=bounds[1]+(bounds[4]-bounds[1])*yj/8;z=bounds[2]+(bounds[5]-bounds[2])*zj/8
                query.Perform(gp_Lin(gp_Pnt(centre[0],y,z),gp_Dir(1,0,0)),bounds[0]-centre[0],bounds[3]-centre[0])
                for k in range(1,query.NbPnt()+1):points.append(query.Pnt(k).Coord())
        reject[i]=points
    ref,sy,sz=plane["referencePointMm"],plane["slopeY"],plane["slopeZ"]
    opposite=IntCurvesFace_ShapeIntersector();opposite.Load(shapes[1-lower_pos],1e-10)
    opposite.Perform(gp_Lin(gp_Pnt(*centre),gp_Dir(1,0,0)),bounds[0]-centre[0],bounds[3]-centre[0])
    entries=[k for k in range(1,opposite.NbPnt()+1) if opposite.Transition(k).name=="IntCurveSurface_In"]
    if len(entries)!=1:
        raise ValueError("The upper material has no unique central X entry to propose finite enclosure brackets.")
    centre_offset=opposite.Pnt(entries[0]).X()-ref[0]
    corners=[ref[0]+sy*(y-ref[1])+sz*(z-ref[2]) for y in (bounds[1],bounds[4]) for z in (bounds[2],bounds[5])]
    bracket=(max(max(bounds[0]-v for v in corners)+8*GUARD_MM,min(0,centre_offset)-.01),
             min(min(bounds[3]-v for v in corners)-8*GUARD_MM,max(0,centre_offset)+.01))
    if not bracket[0]<bracket[1]:
        raise ValueError("The proposed source planes have no finite bracket inside the authorized X caps.")
    def prove(rect,q,body,lower_half,state):
        proof["testedHalfPrisms"]+=1
        for x,y,z in reject[body]:
            if not bounds[1]+2*GUARD_MM<y<bounds[4]-2*GUARD_MM or not bounds[2]+2*GUARD_MM<z<bounds[5]-2*GUARD_MM:
                continue
            if rect[0]<=y<=rect[2] and rect[1]<=z<=rect[3]:
                sheet=ref[0]+sy*(y-ref[1])+sz*(z-ref[2])+q
                if bounds[0]+GUARD_MM*2<x<sheet-GUARD_MM*2 if lower_half else sheet+GUARD_MM*2<x<bounds[3]-GUARD_MM*2:
                    proof["rejectionOnlyRayWitnessFailures"]+=1;return None
        shape,_=_prism(bounds,rect,plane,q,lower_half);pb=_bbox(shape);y,z=(rect[0]+rect[2])/2,(rect[1]+rect[3])/2;sx=ref[0]+sy*(y-ref[1])+sz*(z-ref[2])+q;seed=[(bounds[0]+sx)/2 if lower_half else (bounds[3]+sx)/2,y,z];classifier=classifiers[body];classifier.Perform(gp_Pnt(*seed),1e-10)
        if classifier.State().name!=state:return None
        minimum=math.inf;details=[]
        for kind,fi,f,fb,required in cache[body]:
            d=_box_distance(pb,fb)
            if d>required:margin=d-required
            else:
                distance=BRepExtrema_DistShapeShape(shape,f);distance.SetDeflection(DEFLECTION_MM);distance.Perform()
                if not distance.IsDone() or distance.NbSolution()<=0:return None
                value=distance.Value();margin=value-DEFLECTION_MM-required
                if not math.isfinite(margin) or margin<=0:return None
                details.append({"kind":kind,"index1":fi,"distanceMm":value,"requiredMarginMm":required})
            minimum=min(minimum,margin)
        return {"offsetMm":q,"bodyIndex":body,"half":"lower" if lower_half else "upper","seedMm":seed,"seedState":state,"minimumGuardedDistanceMm":minimum,"completeSourceSkinExcluded":True,"sourceFaceCount":proof["sourceFaceCounts"][str(body)],"sourceBoundaryFeatureCounts":proof["sourceBoundaryFeatureCounts"][str(body)],"nativeDistances":details}
    laws=[("Lh",lower,True,"TopAbs_IN",True),("Uh",lower,False,"TopAbs_OUT",False),("Lc",upper,True,"TopAbs_OUT",True),("Uc",upper,False,"TopAbs_IN",False)]
    def node(rect,level,parent=None):
        cert={}
        # A fixed finite bracket is only a proposal; both accepted endpoints
        # are independently re-proved on each child, including all source faces.
        for key,body,low_half,state,maximize in laws:
            lo,hi=bracket if parent is None else (parent["certificates"]["Lh"]["offsetMm"],parent["certificates"]["Uh"]["offsetMm"]) if body==lower else (parent["certificates"]["Lc"]["offsetMm"],parent["certificates"]["Uc"]["offsetMm"])
            accepted=prove(rect,lo if maximize else hi,body,low_half,state)
            if accepted is None:raise ValueError(f"The complete {key} half-prism at depth {level} cannot be independently excluded from the source boundary.")
            for _ in range(14 if parent is None else 7):
                q=(lo+hi)/2;trial=prove(rect,q,body,low_half,state)
                if maximize:
                    if trial is None:hi=q
                    else:lo=q;accepted=trial
                else:
                    if trial is None:lo=q
                    else:hi=q;accepted=trial
            cert[key]=accepted
        return {"yzBoundsMm":list(rect),"depth":level,"certificates":cert}
    leaves=[node([bounds[1],bounds[2],bounds[4],bounds[5]],0)]
    for level in range(depth+1):
        interval=_integral(leaves);proof["leaves"]=leaves;proof["overlapVolumeBoundsMm3"]=interval;proof["levels"].append({"depth":level,"leafCount":len(leaves),"overlapVolumeBoundsMm3":interval});progress("two-solid-ownership",status="native-half-prism-enclosure",depth=level,leaves=len(leaves),overlapVolumeBoundsMm3=interval)
        if level==depth:break
        children=[]
        for parent in leaves:
            y0,z0,y1,z1=parent["yzBoundsMm"];ym,zm=(y0+y1)/2,(z0+z1)/2
            for rect in [(y0,z0,ym,zm),(ym,z0,y1,zm),(y0,zm,ym,z1),(ym,zm,y1,z1)]:children.append(node(rect,level+1,parent))
        leaves=children
    proof["unionFill"]=True
    geometry_boxes=[_bbox(shape,False) for shape in shapes]
    proof["completeSourceGeometryBoundsMm"]=geometry_boxes
    proof["componentEnclosed"]=(global_exact==[True,True] and all(
        max(geometry_boxes[0][k],geometry_boxes[1][k])>=bounds[k] and
        min(geometry_boxes[0][k+3],geometry_boxes[1][k+3])<=bounds[k+3] for k in range(3)))
    try:
        validate(proof,indices,bounds)
    except ValueError as error:
        error.geometry_details = {"nativeSourceEnclosure":proof}
        raise
    return proof
