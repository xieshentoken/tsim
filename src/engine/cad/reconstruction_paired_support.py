"""Fit paired native terminal rows to the two actual retained analytic trim curves."""
from OCP.BRep import BRep_Tool,BRep_Builder
from OCP.GeomAbs import GeomAbs_BSplineSurface
from OCP.GeomAdaptor import GeomAdaptor_Curve,GeomAdaptor_Surface
from OCP.TopoDS import TopoDS
from OCP.TopAbs import TopAbs_EDGE,TopAbs_FACE,TopAbs_VERTEX,TopAbs_FORWARD
from OCP.TopLoc import TopLoc_Location
from OCP.gp import gp_Vec
from assembly_step import subshapes
from cad_reconstruction import topology_copy
from cad_validity import analyzer,indexed
from reconstruction_curves import (
    BoundaryError,Trim,curve_samples,deviation_witness,edge_range,endpoint_deviation,interval_samples,refined_projection_parameters,
)
from reconstruction_reference_strip import interpolate_strip_samples
from reconstruction_surfaces import knots,coefficients,corrections

def fit_paired_terminal_support(source, face_i, edges):
    """Hold two measured analytic coedges and rebuild only their native opposite support rows."""
    shape,maps=topology_copy(source)
    fe,ff=[indexed(shape,k) for k in (TopAbs_EDGE,TopAbs_FACE)]
    face=TopoDS.Face(ff.FindKey(face_i))
    raw=BRep_Tool.Surface_s(face)
    u0,u1,v0,v1=raw.Bounds()
    if raw.IsUPeriodic() or raw.IsVPeriodic():
        raise BoundaryError('Expected ordinary nonperiodic source terminal chart.')
    rails=[]
    for i in edges:
        edge=TopoDS.Edge(fe.FindKey(i).Oriented(TopAbs_FORWARD))
        adj=[(j,TopoDS.Face(f)) for j,f in enumerate(maps[0][1],1)
                            if any(edge.IsSame(e) for e in subshapes(f,TopAbs_EDGE))]
        a,b=[Trim.from_face(j,edge,f) for j,f in adj]
        free,held=(a,b) if a.face_index==face_i else (b,a)
        if not free.face.IsSame(face) or held.adaptor.GetType()==GeomAbs_BSplineSurface:
                raise BoundaryError('Expected actual finite spline plus retained analytic support.')
        if any(BRep_Tool.IsClosed_s(edge,t.face) for t in (free,held)):
                raise BoundaryError('Periodic analytic seam needs both wire representations.')
        old,lo,hi=edge_range(edge)
        old_curve=BRep_Tool.Curve_s(edge,lo,hi)
        main=refined_projection_parameters(old_curve,free,lo,hi)
        main.extend(refined_projection_parameters(old_curve,held,lo,hi))
        clean=[lo]
        for t in sorted(set(main)):
            if t-clean[-1]>1e-10 and hi-t>1e-10:clean.append(t)
        clean.append(hi)
        prior=[(t,free.pcurve.Value(t).Coord(),held.adaptor.Value(*held.pcurve.Value(t).Coord())) for t in clean]
        v_shifts=[max(abs(uv[j]-value) for _,uv,_ in prior) for j,value in ((1,v0),(1,v1))]
        end=(v0,v1)[v_shifts.index(min(v_shifts))]
        if min(v_shifts)>2e-10:
            raise BoundaryError('The original physical coedge is not a genuine terminal isocurve.')
        full=max(p.Distance(raw.Value(u,v)) for _,(u,v),p in prior)
        budget=BRep_Tool.Tolerance_s(edge)
        fit3d=interpolate_strip_samples(clean,[x[2] for x in prior])
        actual=GeomAdaptor_Curve(fit3d,lo,hi)
        movement=max(actual.Value(t).Distance(old.Value(t)) for t in curve_samples((old_curve,fit3d),lo,hi,257))
        if movement>budget:
            raise BoundaryError('The selected fixed analytic authority leaves its original common edge envelope.')
        endpoint=endpoint_deviation(edge,fit3d,lo,hi)
        erra=deviation_witness(actual,held.pcurve,held.adaptor)
        if erra[0]>=4e-8:
            raise BoundaryError('The existing analytic authority requires more exact 3-D interpolation.')
        rails.append({'edge':edge,'index':i,'free':free,'held':held,'fit3d':fit3d,'lohi':(lo,hi),'range':end,'old':old,
                                                            'positions':prior,'analyticResidualMm':erra[0],'maxRailSupportDisagreementMm':full,
                                                            'max3dChangeMm':movement,'maxEndpointDeviationMm':endpoint,'sourceToleranceMm':budget})
    if len(rails) != 2 or {q['range'] for q in rails} != {v0, v1}:
            raise BoundaryError('This face has two targets on the same terminal row.')
    fitted=None
    for count in (33,57,89,121,161):
        n=raw.Copy()
        at_far=v0+(v1-v0)*.06
        at_near=v1-(v1-v0)*.06
        for v in (at_far,at_near):n.InsertVKnot(v,max(1,n.VDegree()-1),1e-14)
        for u in interval_samples(u0,u1,count)[1:-1]:n.InsertUKnot(u,1,1e-14)
        ku=knots(n.NbUKnots(),n.UKnot,n.UMultiplicity)
        kv=knots(n.NbVKnots(),n.VKnot,n.VMultiplicity)
        indices={1 if r['range']==v0 else n.NbVPoles() for r in rails}
        # The other two original rails live at U extrema and share the same material vertices.
        # Leave both original terminal U columns physically unchanged.
        measurements=[]
        for r in rails:
            for _,(u,v),point in r['positions']:
                if u<u0-1e-10 or u>u1+1e-10:raise BoundaryError('The source trace leaves the selected native U domain.')
                u=min(max(u,u0),u1)
                coeff=[(ij,w) for ij,w in coefficients(n,ku,kv,u,r['range']) if ij[1] in indices and ij[0] not in (1,n.NbUPoles())]
                origin=n.Value(u,r['range'])
                displacement=gp_Vec(origin,point)
                if coeff:measurements.append((coeff,displacement.Coord(),1.))
        offsets=corrections(measurements,1e-12)
        datum=max(r['maxRailSupportDisagreementMm'] for r in rails)
        displ=max(v.Magnitude() for v in offsets.values())
        if displ>1.4*datum:
            continue
        for (i,j),df in offsets.items():n.SetPole(i,j,n.Pole(i,j).Translated(df))
        adapter=GeomAdaptor_Surface(n)
        samples=[deviation_witness(GeomAdaptor_Curve(r['fit3d'],*r['lohi']),r['free'].pcurve,adapter)[0] for r in rails]
        if max(samples)<5e-8:
            interior=max(n.Value(u,v).Distance(raw.Value(u,v)) for u in interval_samples(u0,u1,17) for v in interval_samples(at_far,at_near,11))
            if interior>1e-9:raise BoundaryError('The compact terminal fit moved retained interior support.')
            fitted=n
            break
    if fitted is None:raise BoundaryError('The dual terminal rail fit could not match the analytic authorities.')
    all_trims=[]
    side_trace_drift = 0.
    for raw_edge in subshapes(face,TopAbs_EDGE):
        q=TopoDS.Edge(raw_edge.Oriented(TopAbs_FORWARD))
        if BRep_Tool.IsClosed_s(q,face):raise BoundaryError('The edited face still has a periodic native wire.')
        lo,hi=BRep_Tool.Range_s(q,face)
        pc=BRep_Tool.CurveOnSurface_s(q,face,lo,hi)
        if pc is None:raise BoundaryError('The source body face lost an original wire.')
        if not any(r['edge'].IsSame(q) for r in rails):
            for t in interval_samples(lo, hi, 129):
                uv = pc.Value(t).Coord()
                side_trace_drift = max(side_trace_drift, fitted.Value(*uv).Distance(raw.Value(*uv)))
        all_trims.append((q,pc,lo,hi))
    if side_trace_drift > 1e-9:
        raise BoundaryError("The terminal correction moved a retained third wire.")
    builder=BRep_Builder()
    builder.UpdateFace(face,fitted,TopLoc_Location(),0.)
    for q,pc,lo,hi in all_trims:
        builder.UpdateEdge(q,pc,face,0.)
        builder.Range(q,face,lo,hi)
    for r in rails:
        lo,hi=r['lohi']
        builder.UpdateEdge(r['edge'],r['fit3d'],TopLoc_Location(),0.)
        builder.Range(r['edge'],lo,hi,True)
    if not all(analyzer(shape,exact).IsValid() for exact in (False,True)):
        raise BoundaryError('The reconstructed support still has a native wire or complete shell error.')
    for kind, cast in ((TopAbs_FACE, TopoDS.Face), (TopAbs_EDGE, TopoDS.Edge), (TopAbs_VERTEX, TopoDS.Vertex)):
        old_entities, new_entities = subshapes(source, kind), subshapes(shape, kind)
        if (len(old_entities) != len(new_entities) or
                                        any(BRep_Tool.Tolerance_s(cast(old)) != BRep_Tool.Tolerance_s(cast(new))
                                                        for old, new in zip(old_entities, new_entities))):
            raise BoundaryError("The paired terminal support changed a native entity tolerance or correspondence.")
    receipt={'affectedFaceIndicesBefore':[face_i]+[r['held'].face_index for r in rails],
                                        'regeneratedEdgeIndices':[r['index'] for r in rails],'supportDisplacementBoundMm':displ,
                                        'exteriorSupportDisplacementMm':interior,'retainedSideWireDisplacementMm':side_trace_drift,'nativeResidualsMm':samples,
                                        'railEvidence':[{k:v for k,v in r.items() if k not in ('edge','free','held','old','fit3d','positions')} for r in rails]}
    return shape,receipt
