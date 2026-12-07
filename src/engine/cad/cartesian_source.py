"""Freeze the same millimetre BREP and named body order used by CAD inspection."""
import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from worker import CACHE, gmsh, load


def main(job):
    target = Path(job["work"])
    gmsh.initialize()
    try:
        gmsh.option.setNumber("General.Terminal", 0)
        gmsh.model.add("cartesian_source")
        CACHE.update(dir=job["cache"], input_identity={})
        volumes, names = load(job["file"], target_unit="MM")
        if CACHE["input_identity"]["inputSha256"] != job["sourceHash"]:
            raise ValueError("The inspected STEP changed before Cartesian sampling.")
        if names != [body["cadName"] for body in job["inventory"]]:
            raise ValueError("The CAD solid names differ from the inspected assignment order.")
        measures = [dict(mass=gmsh.model.occ.getMass(3, tag),
                         center=gmsh.model.occ.getCenterOfMass(3, tag)) for tag in volumes]
        gmsh.write(str(target / "source.brep"))
        (target / "body-order.json").write_text(json.dumps(measures))
        with (target / "source.brep").open("rb") as frozen:
            brep_sha = hashlib.file_digest(frozen, "sha256").hexdigest()
        with (target / "body-order.json").open("rb") as inventory:
            inventory_sha = hashlib.file_digest(inventory, "sha256").hexdigest()
        (target / "source-identity.json").write_text(json.dumps(dict(
            sourceHash=job["sourceHash"], brepSha256=brep_sha, inventorySha256=inventory_sha, names=names,
            assignments=job["bodies"])))
    finally:
        gmsh.finalize()


if __name__ == "__main__":
    main(json.loads(Path(sys.argv[1]).read_text()))
