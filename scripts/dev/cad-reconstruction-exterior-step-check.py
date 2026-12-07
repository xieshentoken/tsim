"""Exercise the one-sided STEP record transfer using a real clipped spherical solid."""
from contextlib import ExitStack
from io import BytesIO
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from OCP.BRepAlgoAPI import BRepAlgoAPI_Common
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeSphere
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_SOLID
from OCP.gp import gp_Pnt

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src/engine/cad"))
from assembly_repair import valid
from assembly_step import inventory, read_step, subshapes
from reconstruction_exterior_step import _coedges, _single_uv, _vertices, write_exterior_trim_revision, verify_exterior_trim_revision
from reconstruction_exterior_trims import exterior_trim_binding, reconstruct_exterior_guide_trims, verify_exterior_guide_readback
from reconstruction_step import StepProducts
from reconstruction_stock import write_stock_donor


def replace_record(source, entity, body):
    return source.data[:source.value[entity]] + body + b"\n" + source.data[source.end[entity]:]


def open_step(path, stack):
    return StepProducts(stack.enter_context(path.open("rb")), stack)


def require_rejection(apply, expected):
    try:
        apply()
    except ValueError as error:
        assert expected in str(error), str(error)
    else:
        raise AssertionError("The raw STEP transfer accepted an unapproved dependency")


def main():
    with TemporaryDirectory(prefix="four-exterior-step-") as directory, ExitStack() as stack:
        base = Path(directory)
        original = base / "native-sphere-cap.step"
        damaged = base / "damaged-uv-only.step"
        donor_path = base / "qualified-donor.step"
        output = base / "source-records-preserved.step"
        spherical = BRepPrimAPI_MakeSphere(5).Shape()
        clip = BRepPrimAPI_MakeBox(gp_Pnt(-6, 3, -3), 12, 6, 6).Shape()
        solid, = subshapes(BRepAlgoAPI_Common(spherical, clip).Shape(), TopAbs_SOLID)
        write_stock_donor(solid, original)
        protected = open_step(original, stack)
        root, = protected.products
        choices = []
        for edge, seats in _coedges(protected, root).items():
            if len(seats) != 2:
                continue
            candidates = [seat for seat in seats if protected.kind(seat[1]) == b"SPHERICAL_SURFACE"]
            if len(candidates) != 1:
                continue
            target_face, surface, *_ = candidates[0]
            _points, carrier = _vertices(protected, edge)
            _, (_, _, curve, _, pcurve) = _single_uv(protected, carrier, seats, surface)
            if protected.kind(curve) == b"B_SPLINE_CURVE_WITH_KNOTS":
                choices.append((edge, target_face, surface, curve, pcurve))
        raw_edge, target_raw_face, sphere, uv, pc = choices[0]
        controls = protected.links(uv, b"B_SPLINE_CURVE_WITH_KNOTS")
        selected = controls[len(controls) // 3]
        u, v = (float(x) for x in protected.body(selected).rsplit(b"(", 1)[-1].split(b")", 1)[0].split(b","))
        damaged.write_bytes(replace_record(protected, selected, f"CARTESIAN_POINT('',({u:.17g},{v + 0.00004:.17g}));".encode()))
        source = open_step(damaged, stack)
        native, = [i.shape for i in inventory(read_step(str(damaged)))[1]]
        assert not valid(native)[1], "The edited source pcurve must survive normal STEP read."
        rows = []
        for ei in range(1, len(subshapes(native, TopAbs_EDGE)) + 1):
            for fi in range(1, len(subshapes(native, TopAbs_FACE)) + 1):
                try:
                    binding = exterior_trim_binding(native, ei, fi)
                    result, proof = reconstruct_exterior_guide_trims(native, [binding])
                except ValueError:
                    continue
                rows.append((binding, result, proof))
        (row, repaired, local), = rows
        assert local["nativeExact"] and local["rows"][0]["nativeResidualMm"] < 1e-8
        write_stock_donor(repaired, donor_path)
        donor = open_step(donor_path, stack)
        approved = {"bodyIndex": 0, "sourceName": root.name, "sourceStepEdgeEntity": raw_edge, **row}
        target = (root, approved, target_raw_face, donor)
        with output.open("wb") as destination:
            transport = write_exterior_trim_revision(source, destination, [target])
        captured = verify_exterior_trim_revision(source, open_step(output, stack), transport)
        assert captured["productCount"] == 1 and transport["rows"][0]["sourceUvEntity"] == uv
        fresh, = [i.shape for i in inventory(read_step(str(output)))[1]]
        measured = verify_exterior_guide_readback(native, repaired, fresh, [row])
        assert measured["transportPassed"], measured

        require_rejection(lambda: write_exterior_trim_revision(source, BytesIO(), [target, target]), "two sides")
        bad = base / "shared-target-uv.step"
        added_id = max(source.ids) + 1
        bad.write_bytes(source.data[:source.footer] + f"#{added_id} = PCURVE('',#{sphere},#{source.links(pc)[1]});\n".encode()
                        + source.data[source.footer:])
        shared = open_step(bad, stack)
        require_rejection(lambda: write_exterior_trim_revision(shared, BytesIO(), [target]), "shares a private dependency")
        print("PASS clipped sphere with real STEP UV defect, retained source records, exact ordinary reimport and shared-UV rejection.")


if __name__ == "__main__":
    main()
