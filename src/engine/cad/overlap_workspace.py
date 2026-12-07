"""Pair-local overlap checks: the imported assembly never enters a boolean.

Single-solid BREP exports are private, disposable files for this worker job.
They are exported at most once per source tag. Each pair gets its own small
Gmsh model, which is removed as a whole after the measurement.
"""

import hashlib
import math
import os
import shutil
import stat
import tempfile
import uuid

def _digest(path):
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or not info.st_size:
        raise ValueError("A single-solid BREP must be a nonempty, non-linked regular file.")
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class OverlapWorkspace:
    """Use as one context around the inspection's entire candidate-pair loop."""

    def __init__(self, gmsh, job_dir, trace=None):
        self.gmsh = gmsh
        self.job_dir = os.path.abspath(job_dir)
        self.trace = trace
        self.source_model = None
        self.directory = None
        self.exports = {}
        self._visibility = {}
        self._option = None
        self._models = set()
        self._entered = False
        self._closed = False

    def _emit(self, stage, **details):
        if self.trace is not None:
            self.trace({"stage": stage, **details})

    def __enter__(self):
        if self._entered or self._closed:
            raise RuntimeError("An overlap workspace can only be entered once.")
        self._entered = True
        self.source_model = self.gmsh.model.getCurrent()
        try:
            self.directory = tempfile.mkdtemp(prefix="overlap-bodies-", dir=self.job_dir)
            entities = self.gmsh.model.getEntities()
            self.source_volumes = {tag for dim, tag in entities if dim == 3}
            for dim, tag in entities:
                value = self.gmsh.model.getVisibility(dim, tag)
                self._visibility.setdefault(value, []).append((dim, tag))
            self._option = self.gmsh.option.getNumber("Geometry.OCCExportOnlyVisible")
            # Gmsh exports visible orphan faces/edges/points too. Hide every
            # dimension once; showing only a region then exports only its solid.
            self.gmsh.model.setVisibility(entities, 0, recursive=False)
            self.gmsh.option.setNumber("Geometry.OCCExportOnlyVisible", 1)
            return self
        except BaseException:
            self.close()
            raise

    def __exit__(self, kind, error, traceback):
        try:
            self.close()
        except Exception as cleanup:
            if error is not None:
                raise RuntimeError(f"Overlap workspace cleanup failed after {error}: {cleanup}") from error
            raise
        return False

    def _export(self, tag):
        if tag in self.exports:
            return self.exports[tag]
        if type(tag) is not int or tag not in self.source_volumes:
            raise ValueError(f"Solid tag {tag} is not part of the source assembly.")
        self.gmsh.model.setCurrent(self.source_model)
        mass = float(self.gmsh.model.occ.getMass(3, tag))
        bounds = tuple(float(value) for value in self.gmsh.model.occ.getBoundingBox(3, tag))
        if not math.isfinite(mass) or mass <= 0 or len(bounds) != 6 or not all(math.isfinite(value) for value in bounds):
            raise ValueError(f"Source solid {tag} has invalid volume or bounds.")
        path = os.path.join(self.directory, f"body-{tag}.brep")
        temporary = path + ".part.brep"
        self._emit("overlap-export", tag=tag, status="writing")
        self.gmsh.model.setVisibility([(3, tag)], 1, recursive=False)
        try:
            self.gmsh.write(temporary)
            digest = _digest(temporary)
            os.replace(temporary, path)
        finally:
            self.gmsh.model.setVisibility([(3, tag)], 0, recursive=False)
            if os.path.exists(temporary):
                os.unlink(temporary)
        record = {"path": path, "sha256": digest, "mass": mass, "bounds": bounds}
        self.exports[tag] = record
        self._emit("overlap-export", tag=tag, status="ready", exportedBodies=len(self.exports))
        return record

    def _import(self, source_tag, exported):
        if _digest(exported["path"]) != exported["sha256"]:
            raise ValueError(f"Single-solid BREP for source tag {source_tag} changed after export.")
        before = set(self.gmsh.model.occ.getEntities(3))
        self.gmsh.model.occ.importShapes(exported["path"], highestDimOnly=True)
        after = set(self.gmsh.model.occ.getEntities(3))
        added = after - before
        if len(added) != 1 or len(after) != len(before) + 1:
            raise ValueError(f"Single-solid BREP for source tag {source_tag} imported {len(added)} bodies; expected exactly one.")
        _, tag = next(iter(added))
        mass = float(self.gmsh.model.occ.getMass(3, tag))
        bounds = self.gmsh.model.occ.getBoundingBox(3, tag)
        if not math.isclose(mass, exported["mass"], rel_tol=1e-9, abs_tol=1e-30):
            raise ValueError(f"Single-solid BREP volume does not match source tag {source_tag}.")
        extent = max(exported["bounds"][index + 3] - exported["bounds"][index] for index in range(3))
        tolerance = max(extent * 1e-9, 1e-12)
        if not all(math.isclose(actual, expected, rel_tol=1e-9, abs_tol=tolerance) for actual, expected in zip(bounds, exported["bounds"])):
            raise ValueError(f"Single-solid BREP bounds do not match source tag {source_tag}.")
        return tag

    def _remove_model(self, name):
        if name in self.gmsh.model.list():
            self.gmsh.model.setCurrent(name)
            self.gmsh.model.remove()
        self._models.discard(name)

    def _measure_disposable(self, a, b):
        # This model already contains disposable BREP copies. Copying again or
        # individually removing faces/edges causes expensive OCC registry scans
        # for complex single solids. The caller always destroys this entire
        # model in volume()'s finally block, including after native failures.
        if self.gmsh.model.getCurrent() not in self._models:
            raise RuntimeError("Overlap measurement requires a workspace-owned disposable model.")
        if a == b or set(self.gmsh.model.occ.getEntities(3)) != {(3, a), (3, b)}:
            raise RuntimeError("A disposable overlap model must contain exactly the two imported solids.")
        try:
            common, _ = self.gmsh.model.occ.intersect([(3, a)], [(3, b)], removeObject=False, removeTool=False)
        except Exception as error:
            raise RuntimeError(f"Disposable-model intersection failed: {error}") from error
        volume = 0.0
        for dim, tag in common:
            if dim == 3:
                try:
                    mass = float(self.gmsh.model.occ.getMass(dim, tag))
                except Exception as error:
                    raise RuntimeError(f"Disposable-model intersection mass failed: {error}") from error
                if not math.isfinite(mass) or mass < 0:
                    raise ValueError(f"Disposable-model intersection returned a non-finite or negative volume ({mass!r} in model units).")
                volume += mass
        if not math.isfinite(volume):
            raise ValueError("Disposable-model intersection volume exceeds the finite numeric range.")
        return volume

    def volume(self, a, b, *, pair=None):
        if not self._entered or self._closed:
            raise RuntimeError("Enter the overlap workspace before measuring pairs.")
        label = str(pair)[:512] if pair is not None else f"tags {a}, {b}"
        if a == b:
            raise ValueError(f"Overlap {label} requires two distinct source solids.")
        stage = "export"
        model = None
        failure = None
        cleanup = []
        value = None
        try:
            self.gmsh.model.setCurrent(self.source_model)
            left, right = self._export(a), self._export(b)
            stage = "import"
            model = "overlap-pair-" + uuid.uuid4().hex
            self.gmsh.model.add(model)
            self._models.add(model)
            aa, bb = self._import(a, left), self._import(b, right)
            stage = "measure"
            self._emit("overlap-local-model", pair=label, sourceTags=[a, b], localTags=[aa, bb], bodies=2)
            value = self._measure_disposable(aa, bb)
        except BaseException as error:
            failure = error
        finally:
            if model is not None:
                try:
                    self._remove_model(model)
                except Exception as error:
                    cleanup.append(f"removing pair model: {error}")
            try:
                self.gmsh.model.setCurrent(self.source_model)
            except Exception as error:
                cleanup.append(f"restoring source model: {error}")
        if failure is not None:
            if not isinstance(failure, Exception):
                raise failure
            suffix = "; cleanup also failed: " + "; ".join(cleanup) if cleanup else ""
            raise RuntimeError(f"Overlap {label} failed during workspace {stage}: {failure}{suffix}") from failure
        if cleanup:
            raise RuntimeError(f"Overlap {label} failed during workspace cleanup: {'; '.join(cleanup)}")
        return value

    def close(self):
        if self._closed:
            return
        self._closed = True
        errors = []
        for model in list(self._models):
            try:
                self._remove_model(model)
            except Exception as error:
                errors.append(f"removing pair model: {error}")
        if self.source_model is not None:
            try:
                self.gmsh.model.setCurrent(self.source_model)
                for value, entities in self._visibility.items():
                    self.gmsh.model.setVisibility(entities, value, recursive=False)
            except Exception as error:
                errors.append(f"restoring source model/visibility: {error}")
        if self._option is not None:
            try:
                self.gmsh.option.setNumber("Geometry.OCCExportOnlyVisible", self._option)
            except Exception as error:
                errors.append(f"restoring export option: {error}")
        if self.directory is not None:
            try:
                shutil.rmtree(self.directory)
            except Exception as error:
                errors.append(f"removing disposable single-body exports: {error}")
        if errors:
            raise RuntimeError("; ".join(errors))
