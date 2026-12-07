"""XDE assembly occurrences, STEP exchange, and independent Gmsh reconciliation."""
from dataclasses import dataclass
from hashlib import sha256
import json
import math

from OCP.Bnd import Bnd_Box
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.BRepGProp import BRepGProp
from OCP.collections import (
    DataMap_XCAFDoc_VisMaterial_XCAFDoc_VisMaterial, IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher,
    Sequence_TCollection_AsciiString, Sequence_TDF_Label,
)
from OCP.GProp import GProp_GProps
from OCP.IFSelect import IFSelect_RetDone
from OCP.Interface import Interface_Static
from OCP.STEPCAFControl import STEPCAFControl_Reader, STEPCAFControl_Writer
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name, TDataStd_TreeNode
from OCP.TDF import TDF_Label
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_COMPOUND, TopAbs_COMPSOLID, TopAbs_FACE, TopAbs_SOLID
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Iterator
from OCP.XCAFDoc import XCAFDoc, XCAFDoc_DocumentTool, XCAFDoc_Editor, XCAFDoc_ShapeTool

# Exchange accuracy is intentionally much finer than the reported sub-micron gaps.
# Gmsh's automatically padded bounding box serves only as a coarse import check.
LENGTH_MM = 2e-6
GMSH_BOUNDS_MM = 0.002
VOLUME_MM3 = 1e-6
AREA_MM2 = 1e-7


def items(sequence):
    return [sequence.Value(i) for i in range(1, sequence.Length() + 1)]


def subshapes(shape, kind):
    mapped = IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher()
    TopExp.MapShapes_s(shape, kind, mapped)
    return [mapped.FindKey(i) for i in range(1, mapped.Size() + 1)]


def label_name(label):
    data = TDataStd_Name()
    return data.Get().ToExtString() if label.FindAttribute(TDataStd_Name.GetID_s(), data) else ""


def definition(label):
    target = TDF_Label()
    return target if XCAFDoc_ShapeTool.GetReferredShape_s(label, target) else label


def components(label):
    children = Sequence_TDF_Label()
    XCAFDoc_ShapeTool.GetComponents_s(label, children)
    return items(children)


def placement(location):
    matrix = location.Transformation()
    return tuple(matrix.Value(r, c) for r in range(1, 4) for c in range(1, 5))


@dataclass
class Instance:
    shape: object
    path: tuple
    occurrences: tuple
    location: object

    @property
    def placement(self):
        return placement(self.location)


@dataclass(frozen=True)
class Metrics:
    volume: float
    center: tuple
    box: tuple
    area: float

    def fingerprint(self):
        # Evidence for this version; this digest is never used as an application identity.
        return sha256(json.dumps([self.volume, self.center, self.box, self.area],
                                 separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def bounds(shape):
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, box, False, False)
    if box.IsVoid() or box.IsOpen():
        raise ValueError("Expected finite, bounded CAD geometry.")
    return (*box.CornerMin().Coord(), *box.CornerMax().Coord())


def overlaps_bounds(a, b, margin=LENGTH_MM):
    return all(a[i] <= b[i + 3] + margin and b[i] <= a[i + 3] + margin for i in range(3))


def surface_area(shape):
    props = GProp_GProps()
    BRepGProp.SurfaceProperties_s(shape, props, False, False)
    return props.Mass()


def mass_properties(shape):
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, props, True, False, False)
    return props.Mass(), props.CentreOfMass().Coord()


def metrics(shape):
    volume, center = mass_properties(shape)
    result = Metrics(volume, center, bounds(shape), surface_area(shape))
    if not all(math.isfinite(n) for n in (volume, *center, *result.box, result.area)) or result.area <= 0:
        raise ValueError("A CAD instance returned an invalid volume, area, or bounds.")
    return result


def near(a, b, absolute, relative=0.0):
    return math.isclose(a, b, rel_tol=relative, abs_tol=absolute)


def vectors_near(a, b, error):
    return len(a) == len(b) and all(near(x, y, error) for x, y in zip(a, b))


def same_metrics(a, b, gmsh=False):
    return (near(a.volume, b.volume, VOLUME_MM3, 1e-8 if gmsh else 2e-10)
            and near(a.area, b.area, AREA_MM2, 1e-8 if gmsh else 2e-10)
            and vectors_near(a.center, b.center, LENGTH_MM)
            and vectors_near(a.box, b.box, GMSH_BOUNDS_MM if gmsh else LENGTH_MM))


def face_rows(shape):
    rows = []
    for face in subshapes(shape, TopAbs_FACE):
        props = GProp_GProps()
        BRepGProp.SurfaceProperties_s(face, props, False, False)
        rows.append((int(BRepAdaptor_Surface(TopoDS.Face(face)).GetType()),
                     props.Mass(), props.CentreOfMass().Coord(), bounds(face)))
    return rows


def same_faces(a, b):
    pending = face_rows(b)
    for kind, area, center, box in face_rows(a):
        matches = [i for i, (other_kind, other_area, other_center, other_box) in enumerate(pending)
                   if kind == other_kind and near(area, other_area, AREA_MM2, 2e-10)
                   and vectors_near(center, other_center, LENGTH_MM) and vectors_near(box, other_box, LENGTH_MM)]
        if len(matches) != 1:
            return False
        pending.pop(matches[0])
    return not pending


def read_step(file):
    doc = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
    XCAFDoc_DocumentTool.SetLengthUnit_s(doc, 0.001)
    reader = STEPCAFControl_Reader()
    reader.SetMatMode(True)
    reader.SetSHUOMode(True)
    if reader.ReadFile(file) != IFSelect_RetDone:
        raise ValueError("XDE could not read the source STEP.")
    names = Sequence_TCollection_AsciiString()
    reader.Reader().FileUnits(names, Sequence_TCollection_AsciiString(), Sequence_TCollection_AsciiString())
    if {v.ToCString().lower() for v in items(names)} not in ({"millimetre"}, {"millimeter"}):
        raise ValueError("Every STEP representation must declare millimetres for assembly repair.")
    reader.ChangeReader().SetSystemLengthUnit(1.0)
    if not reader.Transfer(doc):
        raise ValueError("XDE could not transfer the STEP geometry.")
    return doc


def write_step(doc, output):
    writer = STEPCAFControl_Writer()
    writer.SetMaterialMode(True)
    writer.SetSHUOMode(True)
    for key, value in (("write.step.unit", "MM"), ("write.step.schema", "AP214IS")):
        if not Interface_Static.SetCVal_s(key, value):
            raise RuntimeError(f"Cannot configure STEP export setting {key}.")
    if not writer.Transfer(doc) or writer.Write(output) != IFSelect_RetDone:
        raise ValueError("XDE could not write the isolated STEP revision.")


def inventory(doc):
    tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    roots = Sequence_TDF_Label()
    tool.GetFreeShapes(roots)
    result = []
    has_assembly = False

    def walk(label, location, path, ancestry):
        nonlocal has_assembly
        if len(path) > 32:
            raise ValueError("The STEP hierarchy exceeds the assembly repair depth limit.")
        ref = definition(label)
        if XCAFDoc_ShapeTool.IsExternRef_s(ref):
            raise ValueError("External STEP references cannot be preserved by local repair.")
        if not ref.IsEqual(label):
            location = location.Multiplied(XCAFDoc_ShapeTool.GetLocation_s(label))
        ancestry = (*ancestry, label)
        if XCAFDoc_ShapeTool.IsAssembly_s(ref):
            has_assembly = True
            location = location.Multiplied(XCAFDoc_ShapeTool.GetLocation_s(ref))
            for i, child in enumerate(components(ref)):
                walk(child, location, (*path, path_segment(child, i)), ancestry)
            return
        shape = XCAFDoc_ShapeTool.GetShape_s(ref)
        if shape.IsNull():
            raise ValueError("The STEP contains an empty product definition.")
        # A multi-solid leaf is a single product, not a fabricated assembly tree.
        # No faces, wires, or other unsupported top-level shapes may be dropped.
        solids = []

        def leaves(item):
            if item.ShapeType() == TopAbs_SOLID:
                solids.append(item)
            elif item.ShapeType() in (TopAbs_COMPOUND, TopAbs_COMPSOLID):
                children = TopoDS_Iterator(item)
                while children.More():
                    leaves(children.Value())
                    children.Next()
            else:
                raise ValueError("Non-solid STEP products need CAD export review before local repair.")

        leaves(shape)
        if not solids:
            raise ValueError("The STEP contains a product without solids.")
        for i, solid in enumerate(solids):
            solid_path = path if len(solids) == 1 else (*path, f"solid {i + 1}")
            result.append(Instance(solid.Moved(location), solid_path, ancestry, location))

    for i, root in enumerate(items(roots)):
        walk(root, TopLoc_Location(), (path_segment(root, i),), ())
    return tool, result, "xde" if has_assembly else "imported-instances"


def path_segment(label, index):
    product = label_name(definition(label))
    if len(product) > 450:
        raise ValueError("A STEP assembly label exceeds the repair evidence length limit.")
    return f"{index + 1}: {product}"


def reconcile(expected, observed, compatible, stage):
    """A unique match for every instance, independent of importer/exporter order."""
    if len(expected) != len(observed):
        raise ValueError(f"{stage}: expected {len(expected)} solid instances, found {len(observed)}.")
    mapping = []
    used = set()
    for i, entry in enumerate(expected):
        matching = [j for j, candidate in enumerate(observed) if compatible(entry, candidate)]
        if len(matching) != 1 or matching[0] in used:
            raise ValueError(f"{stage}: ambiguous or changed geometry for instance {i} ({len(matching)} possible matches).")
        mapping.append(matching[0])
        used.add(matching[0])
    return mapping


def gmsh_inventory(gmsh, path, load):
    gmsh.model.add("assembly-repair-verification")
    try:
        tags, names = load(path)
        if len(set(names)) != len(tags):
            raise ValueError("Gmsh does not expose unique names for every solid instance.")
        occ = gmsh.model.occ
        def measure(tag):
            faces = set(gmsh.model.getBoundary([(3, tag)], oriented=False))
            return Metrics(occ.getMass(3, tag) * 1e9, tuple(n * 1e3 for n in occ.getCenterOfMass(3, tag)),
                           tuple(n * 1e3 for n in occ.getBoundingBox(3, tag)),
                           sum(occ.getMass(*face) for face in faces) * 1e6)
        return names, [measure(tag) for tag in tags]
    finally:
        gmsh.model.remove()


def replace_instance(tool, target, replacement):
    """Copy a shared definition only along the edited occurrence's branch."""
    leaf = definition(target.occurrences[-1])
    sublabels = Sequence_TDF_Label()
    if XCAFDoc_ShapeTool.GetSubShapes_s(leaf, sublabels) and sublabels.Length():
        raise ValueError("The edited STEP product contains subshape attributes that require manual CAD review.")
    leaf_shape = XCAFDoc_ShapeTool.GetShape_s(leaf)
    if leaf_shape.ShapeType() != TopAbs_SOLID:
        raise ValueError("Repair of one solid within a multi-solid STEP product requires an explicit assembly instance.")
    local = BRepBuilderAPI_Transform(replacement, target.location.Transformation().Inverted(), True, False).Shape()

    def copy_metadata(source, dest):
        XCAFDoc_Editor.CloneMetaData_s(source, dest, DataMap_XCAFDoc_VisMaterial_XCAFDoc_VisMaterial())
        name = label_name(source)
        if name:
            TDataStd_Name.Set_s(dest, TCollection_ExtendedString(name))

    def redirect(occurrence, new_definition):
        ref_id = XCAFDoc.ShapeRefGUID_s()
        node = TDataStd_TreeNode.Set_s(occurrence, ref_id)
        if not node.HasFather() or not node.Remove() or not TDataStd_TreeNode.Set_s(new_definition, ref_id).Append(node):
            raise RuntimeError("Could not update the selected XDE occurrence reference.")

    def update(depth, force_copy=False):
        occurrence = target.occurrences[depth]
        original = definition(occurrence)
        uses = XCAFDoc_ShapeTool.GetUsers_s(original, Sequence_TDF_Label())
        copy = force_copy or uses > 1
        dest = tool.NewShape() if copy else original
        last = depth == len(target.occurrences) - 1
        if last:
            tool.SetShape(dest, local)
        else:
            next_occurrence = target.occurrences[depth + 1]
            modified = update(depth + 1, copy)
            if copy:
                for child in components(original):
                    child_def = modified if child.IsEqual(next_occurrence) else definition(child)
                    added = tool.AddComponent(dest, child_def, XCAFDoc_ShapeTool.GetLocation_s(child))
                    copy_metadata(child, added)
            elif not modified.IsEqual(definition(next_occurrence)):
                redirect(next_occurrence, modified)
        if copy:
            copy_metadata(original, dest)
        return dest

    root = target.occurrences[0]
    new_root = update(0)
    if not new_root.IsEqual(definition(root)):
        if root.IsEqual(definition(root)):
            raise RuntimeError("Unexpected shared free product in the XDE occurrence tree.")
        redirect(root, new_root)
    tool.UpdateAssemblies()
