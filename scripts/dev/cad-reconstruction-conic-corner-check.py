"""Verify a bounded synthetic cone/spline/plane corner in the app CAD runtime."""
from copy import deepcopy
from tempfile import TemporaryDirectory
from pathlib import Path
import math
from OCP.BRep import BRep_Builder,BRep_Tool
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox,BRepPrimAPI_MakeCone
from OCP.BRepTools import BRepTools_ReShape
from OCP.Geom import Geom_RectangularTrimmedSurface
from OCP.GeomConvert import GeomConvert
from OCP.GeomAbs import GeomAbs_Plane, GeomAbs_Cone
from OCP.GeomAPI import GeomAPI_Interpolate,GeomAPI_ProjectPointOnCurve
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.TopAbs import TopAbs_EDGE,TopAbs_FACE,TopAbs_FORWARD,TopAbs_REVERSED,TopAbs_VERTEX,TopAbs_SOLID
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS,TopoDS_Edge
from OCP.collections import HArray1_gp_Pnt,HArray1_gp_Pnt2d
from OCP.gp import gp_Pnt,gp_Vec,gp_Ax1,gp_Dir,gp_Trsf
from assembly_step import inventory, metrics, read_step, subshapes
from cad_validity import analyzer
from reconstruction_curves import BoundaryError, Trim, edge_range, interpolate, interval_samples
from reconstruction_conic_shared_edge import trace_shared_conic_guide
from reconstruction_conic_corner import measure_retained_support_junction
from reconstruction_conic_corner_splice import reshape_shared_conic_corner
from reconstruction_stock import write_stock_donor
from reconstruction_identity import verify_selected_exchange

def normalize(shape, path):
    write_stock_donor(shape,path)
    return inventory(read_step(str(path)))[1][0].shape

def planes(shape, builder):
    faces=[TopoDS.Face(f) for f in subshapes(shape,TopAbs_FACE)]
    cone,=[f for f in faces if BRepAdaptor_Surface(f,False).GetType()==GeomAbs_Cone]
    lower,=[f for f in faces if BRepAdaptor_Surface(f,False).GetType()==GeomAbs_Plane and abs(
       BRepAdaptor_Surface(f,False).Plane().Axis().Direction().Z())>.999 and abs(BRepAdaptor_Surface(f,False).Plane().Location().Z())<1e-10]
    saved=[]
    for q in subshapes(lower,TopAbs_EDGE):
        e=TopoDS.Edge(q.Oriented(TopAbs_FORWARD))
        limits=BRep_Tool.Range_s(e,lower)
        saved.append((e,BRep_Tool.CurveOnSurface_s(e,lower,*limits),limits))
    surface=GeomConvert.SurfaceToBSplineSurface_s(Geom_RectangularTrimmedSurface(BRep_Tool.Surface_s(lower),-4.,4.,-4.,4.))
    builder.UpdateFace(lower,surface,TopLoc_Location(),BRep_Tool.Tolerance_s(lower))
    for e,pc,limits in saved:
        builder.UpdateEdge(e,pc,lower,0.)
        builder.Range(e,lower,*limits)
    return cone,lower,faces
def refresh_edges(shape):
    return [TopoDS.Edge(e.Oriented(TopAbs_FORWARD)) for e in subshapes(shape,TopAbs_EDGE)]
def boundary(supports,edges):
    return next(e for e in edges if all(any(e.IsSame(ed) for ed in subshapes(f,TopAbs_EDGE)) for f in supports))

def to_curves(edge, faces, reverse=False):
    a,f,l=edge_range(edge)
    times=interval_samples(f,l,257)
    samples=[f+l-t if reverse else t for t in times]
    curve=interpolate(times,[a.Value(t) for t in samples],HArray1_gp_Pnt,GeomAPI_Interpolate)
    pcs=[interpolate(times,[Trim.from_face(0,edge,face).pcurve.Value(t) for t in samples],HArray1_gp_Pnt2d,Geom2dAPI_Interpolate)
         for face in faces]
    return (f,l),curve,pcs
def save(builder, edge, curve, pcs, limits, faces):
    builder.UpdateEdge(edge,curve,TopLoc_Location(),0.)
    builder.Range(edge,*limits,True)
    for face,pc in zip(faces,pcs,strict=True):
        builder.UpdateEdge(edge,pc,face,0.)
        builder.Range(edge,face,*limits)
    for v,t in zip((TopExp.FirstVertex_s(edge),TopExp.LastVertex_s(edge)),limits,strict=True):
        builder.UpdateVertex(v,t,edge,0.)
    builder.SameRange(edge,True);builder.SameParameter(edge,True)

def check_corner(folder):
    builder = BRep_Builder()
    retained=normalize(BRepPrimAPI_MakeCone(1.25,.85,2.,1.05).Shape(),folder / 'conic-holder.step')
    angle=.2
    axis=gp_Ax1(gp_Pnt(),gp_Dir(0,0,1))
    rotate=gp_Trsf()
    rotate.SetRotation(axis,angle)
    clip=BRepPrimAPI_MakeBox(gp_Pnt(-3.,0.,-1.),6.,6.,4.).Shape().Located(TopLoc_Location(rotate))
    shapes=subshapes(BRepAlgoAPI_Common(retained,clip).Shape(),TopAbs_SOLID)
    moving=normalize(shapes[0],folder / 'conic-moving.step')
    original_corner=gp_Pnt(1.25*math.cos(angle),1.25*math.sin(angle),0.)
    original_vertex,=[TopoDS.Vertex(v) for v in subshapes(moving,TopAbs_VERTEX) if BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Distance(original_corner)<1e-10]
    ret_cone,ret_cap,_=planes(retained, builder)
    mov_cone,mov_cap,mov_faces=planes(moving, builder)
    ret_edge=boundary((ret_cone,ret_cap),refresh_edges(retained))
    fixed=trace_shared_conic_guide(ret_edge,ret_cone,ret_cap)
    intersection=GeomAPI_ProjectPointOnCurve(original_corner,fixed.curve,*fixed.bounds)
    at=intersection.LowerDistanceParameter()
    assert intersection.LowerDistance()<1e-8 and fixed.bounds[0]<at<fixed.bounds[1]
    sides=[f for f in mov_faces if f not in (mov_cone,mov_cap) and
           any(v.IsSame(original_vertex) for v in subshapes(f,TopAbs_VERTEX))]
    side,=sides
    shaper=BRepTools_ReShape()
    for e in refresh_edges(moving):
        old_ends=(TopExp.FirstVertex_s(e),TopExp.LastVertex_s(e))
        if not any(v.IsSame(original_vertex) for v in old_ends):
            continue
        specs=[f for f in mov_faces if any(ed.IsSame(e) for ed in subshapes(f,TopAbs_EDGE))]
        flip=old_ends[1].IsSame(original_vertex)
        limits,curve,pcs=to_curves(e,specs,flip)
        if flip:
            replacement=TopoDS_Edge()
            builder.MakeEdge(replacement,curve,BRep_Tool.Tolerance_s(e))
            builder.Add(replacement,old_ends[1].Oriented(TopAbs_FORWARD))
            builder.Add(replacement,old_ends[0].Oriented(TopAbs_REVERSED))
            save(builder, replacement, curve, pcs, limits, specs)
            shaper.Replace(e,replacement.Reversed())
        else:
            save(builder, e, curve, pcs, limits, specs)
    moving=shaper.Apply(moving)
    faces=[TopoDS.Face(f) for f in subshapes(moving,TopAbs_FACE)]
    edges=refresh_edges(moving)
    vertices=[TopoDS.Vertex(v) for v in subshapes(moving,TopAbs_VERTEX)]
    N=next(i for i,v in enumerate(vertices,1) if v.IsSame(original_vertex))
    proof=[]
    for i,e in enumerate(edges,1):
        if not any(v.IsSame(original_vertex) for v in subshapes(e,TopAbs_VERTEX)):
            continue
        assert TopExp.FirstVertex_s(e).IsSame(original_vertex)
        fs=[j for j,f in enumerate(faces,1) if any(ex.IsSame(e) for ex in subshapes(f,TopAbs_EDGE))]
        f,l=BRep_Tool.Range_s(e)
        proof.append({"edgeIndex":i,"faceIndices":fs,"cornerInterval":[f,f+.04*(l-f)]})
        assert len(fs)==2
        if all(TopoDS.Face(shaper.Apply(f)).IsSame(faces[j-1]) for j,f in zip(fs,(mov_cone,mov_cap))):
            master=i
    side_current=TopoDS.Face(shaper.Apply(side))
    stage_face=next(i for i,f in enumerate(faces,1) if side_current.IsSame(f))
    builder.UpdateVertex(original_vertex,original_corner.Translated(gp_Vec(2e-7,-2e-7,3e-7)),1e-6)
    root=measure_retained_support_junction(fixed,side_current,(at-.001,at+.001),
                                           BRep_Tool.Pnt_s(original_vertex),.05)
    req={"movingCorner":{"vertexIndex":N,"faceIndex":stage_face,"masterEdgeIndex":master,
                          "approvedPointMm":root.position.Coord(),"incidentEdges":proof}}
    result,receipt=reshape_shared_conic_corner(moving,req,fixed,root)
    assert receipt['nativeExact'], receipt
    fresh=normalize(result,folder / 'conic-approved.step')
    assert all(analyzer(fresh,exact).IsValid() for exact in (False,True))
    for row in receipt["incidentTrims"]:
        assert row["maxFarGuideDriftMm"] <= 1e-9 and row["maxFarTrimImageDriftMm"] <= 1e-9
    assert receipt["unchangedOriginalVertexCount"] == len(vertices) - 1
    matched, normalized = verify_selected_exchange(result, fresh, metrics(result), metrics(fresh), "synthetic conic corner")
    assert matched > 0 and not normalized

    for key in ("missingEdge", "wrongPoint"):
        reject = deepcopy(req)
        if key == "missingEdge":
            reject["movingCorner"]["incidentEdges"].pop()
        else:
            reject["movingCorner"]["approvedPointMm"] = (100., 100., 100.)
        try:
            reshape_shared_conic_corner(moving, reject, fixed, root)
        except BoundaryError:
            continue
        raise AssertionError(f"An invalid corner fixture was accepted: {key}")
    print("Conic, spline and plane junction passed whole native and fresh exact checks without tolerance growth.")


if __name__ == "__main__":
    with TemporaryDirectory(prefix="thermal-conic-corner-check-") as directory:
        check_corner(Path(directory))
