"""One measured open UV loop. Check positive repair, an over-budget refusal and repeatability."""
import hashlib
import json
from pathlib import Path

from OCP.BRep import BRep_Tool
from OCP.BRepCheck import BRepCheck_NoError, BRepCheck_NotClosed, BRepCheck_Wire
from OCP.TopAbs import TopAbs_EDGE, TopAbs_WIRE
from OCP.TopoDS import TopoDS
from assembly_step import subshapes
from cad_validity import analyzer, indexed
from owned_patch_native import read
from reconstruction_wire_closure import restore_wire_endpoints

base = Path(__file__).resolve().parents[2]/'qa/measured-29-body/source-shell-partition-20261203/wire-closure-fixture'
manifest = json.loads((base/'manifest.json').read_text())
def load(role):
    path = base/(role+'.brep')
    with path.open('rb') as f:
        assert hashlib.file_digest(f,'sha256').hexdigest() == manifest['files'][role]['faceBrepSha256']
    return TopoDS.Face(read(path))
def edges(face):
    mapping = indexed(face,TopAbs_EDGE)
    return [TopoDS.Edge(mapping.FindKey(i)) for i in range(1,mapping.Extent()+1)]
source,opened = load('original'),load('open-uv')
old,new = edges(source),edges(opened)
assert len(old)==len(new)
indices = list(range(1,len(new)+1))
wire, = [TopoDS.Wire(w) for w in subshapes(opened,TopAbs_WIRE)]
assert BRepCheck_Wire(wire).Closed()==BRepCheck_NoError and BRepCheck_Wire(wire).Closed2d(opened)==BRepCheck_NotClosed
assert not restore_wire_endpoints(source,opened,indices,old,new,{i:1e-12 for i in indices})
assert BRepCheck_Wire(wire).Closed2d(opened)==BRepCheck_NotClosed
tolerances = [BRep_Tool.Tolerance_s(edge) for edge in new]
repaired = restore_wire_endpoints(source,opened,indices,old,new,{})
assert len(repaired)==1 and analyzer(opened,True).IsValid() and analyzer(opened,False).IsValid()
assert BRepCheck_Wire(wire).Closed2d(opened)==BRepCheck_NoError
assert [BRep_Tool.Tolerance_s(edge) for edge in new]==tolerances
assert not restore_wire_endpoints(source,opened,indices,old,new,{})
print('PASS measured open wire, original-UV closure, unchanged native tolerances, tight-target rejection, idempotence')
