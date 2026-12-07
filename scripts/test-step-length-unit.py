"""Offline regression for the units reported by the native CAD worker."""
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

repo = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(repo / "src/engine/cad"))
from geometry_diagnostics import step_length_unit


def check_cases(path):
    header = b"ISO-10303-21;HEADER;ENDSEC;DATA;\n"
    trailer = b"\nENDSEC;END-ISO-10303-21;"
    mm = b"#1=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));"
    metre = b"#2=(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT($,.METRE.));"
    inch = b"#3=(CONVERSION_BASED_UNIT('inch', #50) LENGTH_UNIT() NAMED_UNIT(#51));"

    def check(expected, body, start=header):
        path.write_bytes(start + body + trailer)
        observed = step_length_unit(path)
        assert observed == expected, (expected, observed)

    check("mm", mm)
    check("m", metre)
    check("cm", mm.replace(b"MILLI", b"CENTI"))
    check("um", mm.replace(b"MILLI", b"MICRO"))
    check("in", inch)
    check("in", metre + inch + b"#4=GLOBAL_UNIT_ASSIGNED_CONTEXT((#3,#5,#6));")
    check("unknown", mm + metre)
    check("unknown", mm + metre + b"#4=GLOBAL_UNIT_ASSIGNED_CONTEXT((#1));#5=GLOBAL_UNIT_ASSIGNED_CONTEXT((#2));")
    check("unknown", mm.replace(b"MILLI", b"KILO"))
    check("mm", mm + mm.replace(b"#1=", b"#3="))
    check("mm", b"#6=PRODUCT('it''s a decoy; LENGTH_UNIT() SI_UNIT($,.METRE.);', '', (), ());/*" + inch + b"*/" + mm)
    check("unknown", b"", start=b"ISO-10303-21;HEADER;" + mm + b"ENDSEC;DATA;")
    check("mm", b"#9=PRODUCT('" + b"x" * (2 * 1024 * 1024) + b"', '', (), ());" + mm)
    # Declaration and comment delimiters can straddle the scanner's 64 KiB reads.
    block = 64 * 1024
    fill = b" " * (4 * block - len(header) - len(b"#1=(LENGTH") - 1)
    check("mm", fill + mm)
    fill = b" " * (4 * block - len(header) - 1)
    check("mm", fill + b"/*" + metre + b"*/" + mm)
    left = b"/*" + metre
    fill = b" " * (4 * block - len(header) - len(left) - 1)
    check("mm", left + fill + b"*/" + mm)


with TemporaryDirectory(prefix="thermal-step-units-") as tmp:
    check_cases(Path(tmp) / "units.step")

assert step_length_unit(repo / "scripts/fixtures/collaboration/p6-source-plate.step") == "mm"
print("ok native STEP unit scan handles late declarations, chunk boundaries, unit contexts, labels, comments and ambiguity")
