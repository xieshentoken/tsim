"""Controlled planar native acceptance and source STEP fixture, no application data."""
import copy
import json
import sys
import tempfile
import os
import io

from OCP.BRep import BRep_Builder
from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy, BRepBuilderAPI_Transform
from OCP.BRepTools import BRepTools
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopoDS import TopoDS_Shell, TopoDS_Solid, TopoDS_Shape
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from OCP.gp import gp_Pnt, gp_Trsf, gp_Vec

from assembly_step import inventory, metrics, read_step, write_step
from protected_healing_native import (TopAbs_EDGE, TopAbs_FACE, heal_shape, same_line,
                                     same_plane, subshapes, valid, coverage, retained_geometry)


def operation(method, selected):
    return dict(method=method, bodyIndex=0, selectedFaceIndices=selected, protectedFaceIndices=[],
                protectedEdgeIndices=[], boundsMm=dict(min=[-1,-1,-1],max=[3,2,2]), toleranceMm=1e-7)


def reject(shape, op, text):
    try:
        heal_shape(shape,op)
    except ValueError as e:
        assert text in str(e), str(e)
    else:
        raise AssertionError('Unsafe operation was accepted: '+text)


def fused_box():
    return BRepAlgoAPI_Fuse(BRepPrimAPI_MakeBox(1,1,1).Shape(),
                           BRepPrimAPI_MakeBox(gp_Pnt(1,0,0),1,1,1).Shape()).Shape()


def unsewn_box(gap=0.):
    original = BRepPrimAPI_MakeBox(1,1,1).Shape()
    builder = BRep_Builder()
    shell, solid = TopoDS_Shell(), TopoDS_Solid()
    builder.MakeShell(shell)
    for i,face in enumerate(subshapes(original,TopAbs_FACE)):
        copy = BRepBuilderAPI_Copy(face,False,False).Shape()
        if i == 0 and gap:
            shift = gp_Trsf()
            shift.SetTranslation(gp_Vec(gap,0,0))
            copy = BRepBuilderAPI_Transform(copy,shift,True).Shape()
        builder.Add(shell,copy)
    builder.MakeSolid(solid)
    builder.Add(solid,shell)
    return solid


def run():
    source = fused_box()
    def native_bytes(shape):
        stream = io.BytesIO()
        BRepTools.Write_s(shape,stream)
        return stream.getvalue()
    original_bytes = native_bytes(source)
    op = operation('unify-same-domain',list(range(1,11)))
    result, rows, removable = heal_shape(source,op)
    assert all(valid(source)) and len(subshapes(source,TopAbs_FACE)) == 10
    assert len(subshapes(result,TopAbs_FACE)) == 6 and len(rows) == 10
    assert len(removable) == 4 and sum(bool(r['historyCandidateFaceIndices']) for r in rows) == 8
    assert abs(metrics(source).volume-metrics(result).volume) < 1e-12
    assert native_bytes(source) == original_bytes, 'Native unification mutated its source B-Rep'
    pair = next((i+1,j+1) for i,a in enumerate(subshapes(source,TopAbs_FACE))
                for j,b in enumerate(subshapes(source,TopAbs_FACE)) if j>i and same_plane(a,b))
    selected = operation('unify-same-domain',list(pair))
    selected['protectedFaceIndices'] = [i for i in range(1,11) if i not in pair]
    selected_result,_,_ = heal_shape(source,selected)
    assert len(subshapes(selected_result,TopAbs_FACE)) == 9
    protected = copy.deepcopy(selected)
    protected['protectedEdgeIndices'] = list(range(1,len(subshapes(source,TopAbs_EDGE))+1))
    reject(source,protected,'No approved adjacent')
    conflict = copy.deepcopy(op)
    conflict['protectedFaceIndices'] = [1]
    reject(source,conflict,'protected semantic')
    tiny = copy.deepcopy(op)
    tiny['boundsMm']['max'] = [.5,.5,.5]
    reject(source,tiny,'outside the authorized')
    reject(BRepPrimAPI_MakeCylinder(1,1).Shape(),operation('unify-same-domain',[1]),'planar faces')
    unsewn = unsewn_box()
    edges = subshapes(unsewn,TopAbs_EDGE)
    pairs = [[i+1,j+1] for i,a in enumerate(edges) for j,b in enumerate(edges) if j>i and same_line(a,b)]
    sewing = operation('sew',list(range(1,7)))
    sewing['approvedFreeEdgePairs'] = pairs
    unsewn_bytes = native_bytes(unsewn)
    sewn,_,_ = heal_shape(unsewn,sewing)
    assert native_bytes(unsewn) == unsewn_bytes, 'Native sewing mutated its source B-Rep'
    assert not all(valid(unsewn)) and all(valid(sewn))
    assert len(subshapes(unsewn,TopAbs_EDGE)) == 24 and len(subshapes(sewn,TopAbs_EDGE)) == 12
    # Independent BREP deserialization checks native sewing beyond in-memory flags.
    with tempfile.TemporaryDirectory(prefix='protected-sewn-') as temp:
        path = os.path.join(temp,'sewn.brep')
        BRepTools.Write_s(sewn,path)
        reread = TopoDS_Shape()
        assert BRepTools.Read_s(reread,path,BRep_Builder())
        assert all(valid(reread))
        coverage(unsewn,reread)
        retained_geometry(unsewn,reread)
    reject(unsewn_box(1e-8),sewing,'exactly coincident')
    incomplete = copy.deepcopy(sewing)
    incomplete['approvedFreeEdgePairs'] = pairs[:-1]
    reject(unsewn,incomplete,'unapproved free-edge')
    wrong = copy.deepcopy(sewing)
    wrong['approvedFreeEdgePairs'][0] = [1,2]
    reject(unsewn,wrong,'exactly coincident')
    overreach = copy.deepcopy(sewing)
    overreach['toleranceMm'] = .01
    reject(unsewn,overreach,'at most 1e-6')
    # Independent STEP source for the actual worker: a 0.2 nanometre positive
    # neighbour gap is less than historical global STEP verification tolerance.
    doc = TDocStd_Document(TCollection_ExtendedString('BinXCAF'))
    XCAFDoc_DocumentTool.SetLengthUnit_s(doc,.001)
    tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    parts = [(source,'Split selected block'),
                       (BRepPrimAPI_MakeBox(gp_Pnt(0,1.0000002,0),2,1,1).Shape(),'Positive gap neighbour'),
                       (BRepPrimAPI_MakeBox(gp_Pnt(4,0,0),1,1,1).Shape(),'Protected remote body')]
    if '--with-contact' in sys.argv[2:]:
        parts.append((BRepPrimAPI_MakeBox(gp_Pnt(0,-1,0),2,1,1).Shape(),'Exact contact neighbour'))
    for shape,name in parts:
        TDataStd_Name.Set_s(tool.AddShape(shape,False),TCollection_ExtendedString(name))
    write_step(doc,sys.argv[1])
    _,instances,_ = inventory(read_step(sys.argv[1]))
    assert [len(subshapes(i.shape,TopAbs_FACE)) for i in instances] == [10]+[6]*(len(parts)-1)
    shell_doc = TDocStd_Document(TCollection_ExtendedString('BinXCAF'))
    XCAFDoc_DocumentTool.SetLengthUnit_s(shell_doc,.001)
    shell_tool = XCAFDoc_DocumentTool.ShapeTool_s(shell_doc.Main())
    TDataStd_Name.Set_s(shell_tool.AddShape(unsewn,False),TCollection_ExtendedString('Standalone planar shell'))
    write_step(shell_doc,sys.argv[1]+'.shell.step')
    print(json.dumps(dict(nativeUnifyFaces=[10,6],scopedUnifyFaces=[10,9],nativeSewEdges=[24,12],
                          negativeGates=8, operation=op)))


if __name__ == '__main__':
    run()
