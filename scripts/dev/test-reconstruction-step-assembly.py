"""Regression for preserving placements while exchanging two private STEP shells."""
from contextlib import ExitStack
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src/engine/cad"))
from reconstruction_step import StepProducts


HEADER = b"ISO-10303-21;\nHEADER;\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN'));\nENDSEC;\nDATA;\n"
FOOTER = b"ENDSEC;\nEND-ISO-10303-21;\n"
PLACEMENTS = b"""#1 = SHAPE_DEFINITION_REPRESENTATION(#3,#2);
#2 = SHAPE_REPRESENTATION('',(#5,#6),#4);
#3 = PRODUCT_DEFINITION_SHAPE('','',#9);
#4 = (GEOMETRIC_REPRESENTATION_CONTEXT(3) REPRESENTATION_CONTEXT('',''));
#5 = AXIS2_PLACEMENT_3D('',#8,$,$);
#6 = AXIS2_PLACEMENT_3D('',#9,$,$);
#8 = CARTESIAN_POINT('',(0.,0.,0.));
#9 = CARTESIAN_POINT('',(1.,0.,0.));
"""


def product(n, name):
    return f"""#{n} = SHAPE_DEFINITION_REPRESENTATION(#{n + 1},#{n + 2});
#{n + 1} = PRODUCT_DEFINITION_SHAPE('','',#{n + 3});
#{n + 2} = ADVANCED_BREP_SHAPE_REPRESENTATION('',(#5,#{n + 4}),#4);
#{n + 3} = PRODUCT_DEFINITION('','',#{n + 5},#4);
#{n + 4} = MANIFOLD_SOLID_BREP('',#{n + 7});
#{n + 5} = PRODUCT_DEFINITION_FORMATION('','',#{n + 6});
#{n + 6} = PRODUCT('{name}','','',(#4));
#{n + 7} = CLOSED_SHELL('',(#{n + 8}));
#{n + 8} = ADVANCED_FACE('',(),$,.T.);
""".encode()


class PlacementShellExchange(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.folder = Path(self.stack.enter_context(TemporaryDirectory()))

    def write(self, name, data):
        path = self.folder / name
        path.write_bytes(HEADER + data + FOOTER)
        return path

    def open(self, path, **options):
        return StepProducts(self.stack.enter_context(path.open("rb")), self.stack, **options)

    def test_joint_exchange_preserves_untouched_part_and_placements(self):
        source_path = self.write("source.step", PLACEMENTS + product(10, "housing") + product(20, "cover")
                                 + product(30, "untouched"))
        with self.assertRaises(ValueError):
            self.open(source_path)
        source = self.open(source_path, allow_placement_assemblies=True)
        flat = b"".join(line for line in PLACEMENTS.splitlines(keepends=True) if line.startswith((b"#4", b"#5", b"#8")))
        donor = self.open(self.write("donor.step", flat + product(10, "revised")))
        donor_part, = donor.products
        output = self.folder / "output.step"
        with output.open("xb") as stream:
            result = source.write(stream, [(part, (donor, donor_part)) for part in source.products[:2]])
        back = self.open(output, allow_placement_assemblies=True)
        self.assertEqual([p.name for p in back.products], ["housing", "cover", "untouched"])
        self.assertEqual(source.products[2], back.products[2])
        self.assertIn(PLACEMENTS, output.read_bytes())
        self.assertTrue(all(old.shell != new.shell for old, new in zip(source.products[:2], back.products[:2])))
        roots = {p.root for p in source.products[:2]}
        self.assertEqual(source.protected_bytes(roots), back.protected_bytes(roots))
        self.assertEqual(back.protected_bytes(roots), (result["protectedBytesSha256"], result["protectedRecordCount"]))

    def test_nonplacement_assembly_geometry_is_rejected(self):
        unsafe = PLACEMENTS.replace(b"(#5,#6),#4", b"(#5,#17),#4")
        source = self.write("unsupported.step", unsafe + product(10, "body"))
        with self.assertRaises(ValueError):
            self.open(source, allow_placement_assemblies=True)


if __name__ == "__main__":
    unittest.main()
