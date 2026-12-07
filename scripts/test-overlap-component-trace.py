"""Native overlap paths require fresh geometry and a shared positive-volume tube."""
import copy
import hashlib
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src/engine/cad"))
runtime = os.environ.get("THERMAL_OCP_PYTHON_DIR")
if not runtime:
    runtime = next((Path.home() / "ThermalSim/runtime/ocp").glob("*/python"), None)
if runtime:
    sys.path.insert(0, str(runtime))
from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.BRepTools import BRepTools
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS, TopoDS_Compound
from OCP.gp import gp_Pnt
from OCP.STEPControl import STEPControl_Writer, STEPControl_AsIs
from OCP.IFSelect import IFSelect_RetDone
from overlap_component_trace import prove_window_link


class OverlapTraceTests(unittest.TestCase):
    def source(self, directory, *, gap=False):
        left_end, right_start = (-.05, .05) if gap else (.05, 0.)
        shapes = [BRepPrimAPI_MakeBox(gp_Pnt(-1, -2, -2), 1 + left_end, 4, 4).Solid(),
                  BRepPrimAPI_MakeBox(gp_Pnt(right_start, -2, -2), 1 - right_start, 4, 4).Solid()]
        compound, builder = TopoDS_Compound(), BRep_Builder()
        builder.MakeCompound(compound)
        for shape in shapes:
            builder.Add(compound, shape)
        file = directory / "original.brep"
        BRepTools.Write_s(compound, str(file))
        step = directory / "original.step"
        writer = STEPControl_Writer()
        writer.Transfer(compound, STEPControl_AsIs)
        self.assertEqual(writer.Write(str(step)), IFSelect_RetDone)
        step_sha = hashlib.sha256(step.read_bytes()).hexdigest()
        faces, indices = [], []
        for shape, outward in zip(shapes, (1, -1)):
            explorer, ordinal = TopExp_Explorer(shape, TopAbs_FACE), 0
            while explorer.More():
                face = TopoDS.Face(explorer.Current())
                plane = BRepAdaptor_Surface(face).Plane()
                normal = plane.Axis().Direction().X() * (-1 if face.Orientation() == TopAbs_REVERSED else 1)
                if normal == outward:
                    faces.append(face)
                    indices.append(ordinal)
                    break
                explorer.Next()
                ordinal += 1
        native_sha = hashlib.sha256(file.read_bytes()).hexdigest()
        def document(y):
            rectangles = []
            for face in faces:
                projection = GeomAPI_ProjectPointOnSurf(gp_Pnt(.025, y, 0), BRep_Tool.Surface_s(face))
                u, v = projection.LowerDistanceParameters()
                rectangles.append([u - .1, u + .1, v - .1, v + .1])
            return {"method": "exact-rational-bernstein-curved-source-patch-v1",
                    "sourceSha256": step_sha, "sourceBrepSha256": native_sha,
                    "patches": [{"label": "native-box-overlap", "bodyIndices": [0, 1], "faceIndices": indices,
                                 "centreMm": [.025, y, 0.], "chartUvRectangles": rectangles,
                                 "requestedYzSquare": {"sideMm": .5},
                                 "twoOwnerUnionCoversRequestedBox": {"halfWidthsMm": [.25, .25, .25]}}]}
        return file, document

    def test_positive_volume_connection_with_explicit_open_component(self):
        with TemporaryDirectory() as temp:
            file, document = self.source(Path(temp))
            first, second = document(0), document(.35)
            frozen = copy.deepcopy((first, second))
            result = prove_window_link(file, first, second, source_step=Path(temp) / "original.step")
            self.assertTrue(result["connectedWithinCertifiedUnion"])
            self.assertFalse(result["componentEnclosed"])
            self.assertFalse(result["engineeringAccepted"])
            self.assertGreater(result["sharedProjectedAreaLowerMm2"], .074)
            self.assertGreater(result["sharedOverlapVolumeLowerMm3"], .0037)
            self.assertTrue(all(p["projectionDomain"] == "untrimmed-source-support-uv-hull"
                                for p in result["unionProjectionCertificates"]))
            self.assertTrue(result["sourceStepIndependentlyHashed"])
            self.assertEqual((first, second), frozen)

    def test_disjoint_windows_and_unknown_support_transition_not_connected(self):
        with TemporaryDirectory() as temp:
            file, document = self.source(Path(temp))
            with self.assertRaisesRegex(ValueError, "positive projected area"):
                prove_window_link(file, document(0), document(1.2), source_step=Path(temp) / "original.step")
            second = document(.35)
            second["patches"][0]["faceIndices"] = [99, 99]
            with self.assertRaisesRegex(ValueError, "distinct native support"):
                prove_window_link(file, document(0), second, source_step=Path(temp) / "original.step")

    def test_source_binding_and_fabricated_pass_flags_do_not_authorize_connection(self):
        with TemporaryDirectory() as temp:
            file, document = self.source(Path(temp))
            second = document(.35)
            second["sourceBrepSha256"] = "b" * 64
            with self.assertRaisesRegex(ValueError, "same actual source"):
                prove_window_link(file, document(0), second, source_step=Path(temp) / "original.step")
            first, second = document(0), document(.35)
            (Path(temp) / "original.step").write_text("changed original source")
            with self.assertRaisesRegex(ValueError, "actual original STEP"):
                prove_window_link(file, first, second, source_step=Path(temp) / "original.step")
        with TemporaryDirectory() as temp:
            file, document = self.source(Path(temp), gap=True)
            first, second = document(0), document(.35)
            for doc in (first, second):
                doc["patches"][0].update(status="certified-negative-source-patch", completeProjectedGraph=True)
            with self.assertRaises(ValueError):
                prove_window_link(file, first, second, source_step=Path(temp) / "original.step")


if __name__ == "__main__":
    unittest.main()
