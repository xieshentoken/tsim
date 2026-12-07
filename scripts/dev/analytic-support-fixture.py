"""A 3D guide leaves two planes away from the old pcurve's maximum error."""
import sys
from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.Geom import Geom_BSplineCurve
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.collections import Array1_double, Array1_gp_Pnt, Array1_gp_Pnt2d, Array1_int
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopoDS import TopoDS
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from OCP.gp import gp_Pnt2d, gp_Vec
from assembly_step import subshapes, write_step

body=BRepPrimAPI_MakeBox(1.,1.,1.).Shape()
edge=TopoDS.Edge(subshapes(body,TopAbs_EDGE)[0].Oriented(TopAbs_FORWARD))
faces=[TopoDS.Face(face) for face in subshapes(body,TopAbs_FACE) if any(other.IsSame(edge) for other in subshapes(face,TopAbs_EDGE))]
assert len(faces)==2
builder=BRep_Builder();first,last=BRep_Tool.Range_s(edge);original=BRepAdaptor_Curve(edge)
fractions=[0.,.141,.1411,.1412,.4999,.5,.5001,1.]
knots=Array1_double(1,len(fractions));multiplicities=Array1_int(1,len(fractions));poles=Array1_gp_Pnt(1,len(fractions))
for i,fraction in enumerate(fractions,1):
 parameter=first+fraction*(last-first);knots.SetValue(i,parameter);multiplicities.SetValue(i,2 if i in (1,len(fractions)) else 1)
 point=original.Value(parameter)
 if fraction==.5:point.Translate(gp_Vec(2e-7,2e-7,0.))
 poles.SetValue(i,point)
for face in faces:
 old=BRepAdaptor_Curve2d(edge,face);uv=Array1_gp_Pnt2d(1,len(fractions))
 for i,fraction in enumerate(fractions,1):
  point=old.Value(first+fraction*(last-first))
  uv.SetValue(i,gp_Pnt2d(point.X()+ (1e-5 if fraction==.1411 else 0.),point.Y()))
 builder.UpdateEdge(edge,Geom2d_BSplineCurve(uv,knots,multiplicities,1),face,0.)
builder.UpdateEdge(edge,Geom_BSplineCurve(poles,knots,multiplicities,1),0.)
doc=TDocStd_Document(TCollection_ExtendedString('BinXCAF'));XCAFDoc_DocumentTool.SetLengthUnit_s(doc,.001)
TDataStd_Name.Set_s(XCAFDoc_DocumentTool.ShapeTool_s(doc.Main()).AddShape(body,False),TCollection_ExtendedString('Masked support error'))
# The stock STEP exchange can rederive plane pcurves. Re-read an actual native
# BREP to test the masked source relationship independently of that conversion.
import json
from OCP.BRepTools import BRepTools
from owned_patch_native import read
from cad_validity import inspect_body,MAX_FACES,MAX_RELATIONS,MAX_ISSUES
BRepTools.Write_s(body,sys.argv[1]+'.brep')
report=inspect_body(read(sys.argv[1]+'.brep'),'geometry',dict(faces=MAX_FACES,relations=MAX_RELATIONS,issues=MAX_ISSUES))
open(sys.argv[2],'w').write(json.dumps(report))
write_step(doc,sys.argv[1])
