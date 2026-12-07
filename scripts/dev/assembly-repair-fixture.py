"""Build a genuine STEP/XDE assembly with repeated placed subassemblies."""
import math
from pathlib import Path
import sys

from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopLoc import TopLoc_Location
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from OCP.gp import gp_Ax1, gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src/engine/cad"))
from assembly_step import write_step

doc = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
XCAFDoc_DocumentTool.SetLengthUnit_s(doc, 0.001)
tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())


def name(label, value):
    TDataStd_Name.Set_s(label, TCollection_ExtendedString(value))
    return label


def box(p, size):
    return BRepPrimAPI_MakeBox(gp_Pnt(*p), *size).Shape()


def cylinder(p):
    return BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(*p), gp_Dir(0, 0, 1)), 2, 3).Shape()


def location(x=0., y=0., theta=0.):
    trans = gp_Trsf()
    trans.SetRotation(gp_Ax1(gp_Pnt(), gp_Dir(0, 0, 1)), theta)
    trans.SetTranslationPart(gp_Vec(x, y, 0))
    return TopLoc_Location(trans)


def part(value, shape):
    return name(tool.AddShape(shape, False), value)


root = name(tool.NewShape(), "Test Assembly")
branch = name(tool.NewShape(), "Repeated Module")
tool.AddComponent(root, part("Far Block", box((-10, -2, -1), (1, 1, 1))), location())
tool.AddComponent(root, part("Neighbour", box((10.5, -0.25, 3), (1, .5, 1))), location())
tool.AddComponent(root, part("Retainer", cylinder((8, 0, 0))), location())
tool.AddComponent(branch, part("Rotated Cylinder", cylinder((0, 0, 0))), location())
tool.AddComponent(branch, part("Module Block", box((0, -3.0001, 0), (1, 1, 1))), location())
tool.AddComponent(root, branch, location(10, 0, math.pi / 2))
tool.AddComponent(root, branch, location(20, 10, -math.pi / 2))
if "--second-overlap" in sys.argv:
    tool.AddComponent(root, part("Second Retainer", cylinder((22, 10, 0))), location())
if "--ambiguous" in sys.argv:
    tool.AddComponent(root, part("Duplicate Retainer", cylinder((8, 0, 0))), location())
tool.UpdateAssemblies()
write_step(doc, sys.argv[1])
