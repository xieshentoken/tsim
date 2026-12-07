"""Source-bound STEP/BREP cache shared by a project's geometry worker jobs.

Published entries are immutable directories: geometry, names and manifest become
visible together. The caller owns project-path validation; this module rejects
links at the supplied cache root and below it, and never changes the source.
"""
import contextlib
import fcntl
import hashlib
import json
import os
import shutil
import stat
import time
import uuid


CACHE_VERSION = 3
ENTRY_DIRECTORY = "models-v3"
MAX_METADATA_BYTES = 8 * 1024 * 1024


class ModelCacheError(RuntimeError):
    def __init__(self, phase, message):
        super().__init__(f"[{phase}] {message}")
        self.phase = phase


def _emit(progress, phase, **details):
    if progress:
        progress(phase, **details)


def _regular(path):
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f"Expected a regular, non-linked file: {path}")
    return info


def _open_read(path):
    _regular(path)
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    if not stat.S_ISREG(os.fstat(descriptor).st_mode):
        os.close(descriptor)
        raise ValueError(f"Expected a regular file: {path}")
    return os.fdopen(descriptor, "rb")


def _digest(path):
    digest = hashlib.sha256()
    with _open_read(path) as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _identity(path):
    before = _regular(path)
    digest = _digest(path)
    after = _regular(path)
    fields = ("st_size", "st_mtime_ns", "st_dev", "st_ino")
    if any(getattr(before, key) != getattr(after, key) for key in fields):
        raise ModelCacheError("source-check", "The source STEP changed while its identity was being read.")
    return {"path": os.path.realpath(path), "size": after.st_size, "mtimeNs": after.st_mtime_ns,
            "device": after.st_dev, "inode": after.st_ino, "sha256": digest}


def _unchanged(path, expected):
    if _identity(path) != expected:
        raise ModelCacheError("source-check", "The source STEP changed during model loading; discard this result and inspect the current file.")


def _directory(path):
    try:
        os.mkdir(path, 0o700)
    except FileExistsError:
        pass
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError(f"Cache directories must not be symbolic links or non-directories: {path}")
    return path


def _cache_root(path):
    # A canonicalized parent permits the application's existing project-root
    # alias; the supplied cache directory itself is never a link.
    absolute = os.path.abspath(path)
    if os.path.lexists(absolute) and stat.S_ISLNK(os.lstat(absolute).st_mode):
        raise ValueError("The model cache root must not be a symbolic link.")
    parent = os.path.realpath(os.path.dirname(absolute))
    if not os.path.isdir(parent):
        raise ValueError("The model cache's validated parent directory must exist.")
    return _directory(os.path.join(parent, os.path.basename(absolute)))


@contextlib.contextmanager
def _source_lock(path, progress):
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise ValueError("The model cache lock must be a regular file.")
        reported = 0.0
        while True:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                now = time.monotonic()
                if now - reported >= 1:
                    _emit(progress, "cache-lock", status="waiting")
                    reported = now
                time.sleep(0.1)
        yield
    finally:
        os.close(descriptor)  # Closing also releases flock after ordinary errors.


def _json_read(path):
    if _regular(path).st_size > MAX_METADATA_BYTES:
        raise ValueError("Model-cache metadata exceeds its 8 MiB limit.")
    with _open_read(path) as source:
        return json.load(source)


def _json_write(path, value):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as destination:
        json.dump(value, destination, ensure_ascii=False, separators=(",", ":"))
        destination.flush()
        os.fsync(destination.fileno())


def _sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0))
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _clear_model(gmsh):
    gmsh.model.remove()
    gmsh.model.add("step")


def _names(gmsh, volumes, body_names_fn, display_name_fn):
    names = body_names_fn(volumes) if body_names_fn else [f"body{i + 1}" for i in range(len(volumes))]
    labels = [display_name_fn(tag, i) if display_name_fn else f"Body {i + 1}" for i, tag in enumerate(volumes)]
    value = {"names": names, "displayNames": labels}
    _validate_names(value, len(volumes))
    return value


def _validate_names(value, count):
    if not isinstance(value, dict) or set(value) != {"names", "displayNames"}:
        raise ValueError("Invalid model-cache names metadata.")
    for key in ("names", "displayNames"):
        if not isinstance(value[key], list) or len(value[key]) != count or any(not isinstance(item, str) or not item for item in value[key]):
            raise ValueError("Cached model body names do not match the body's identity count.")


def _read_entry(gmsh, entry, identity, target_unit):
    if not stat.S_ISDIR(os.lstat(entry).st_mode):
        raise ValueError("A model-cache entry must be a non-linked directory.")
    manifest = _json_read(os.path.join(entry, "manifest.json"))
    if not isinstance(manifest, dict) or manifest.get("version") != CACHE_VERSION or manifest.get("source") != identity or manifest.get("targetUnit") != target_unit:
        raise ValueError("Cached model source, units or version does not match this STEP.")
    count = manifest.get("bodies")
    if type(count) is not int or count < 1:
        raise ValueError("Cached model has an invalid solid-body count.")
    files = manifest.get("files")
    if not isinstance(files, dict) or set(files) != {"model.brep", "names.json"}:
        raise ValueError("Cached geometry and names must form one complete pair.")
    for name in ("model.brep", "names.json"):
        path = os.path.join(entry, name)
        expected = files[name]
        if not isinstance(expected, dict) or _regular(path).st_size != expected.get("size") or _digest(path) != expected.get("sha256"):
            raise ValueError(f"Cached {name} failed its size/SHA256 check.")
    names = _json_read(os.path.join(entry, "names.json"))
    _validate_names(names, count)
    gmsh.option.setString("Geometry.OCCTargetUnit", target_unit)
    gmsh.model.occ.importShapes(os.path.join(entry, "model.brep"))
    gmsh.model.occ.synchronize()
    volumes = [tag for _, tag in gmsh.model.getEntities(3)]
    if len(volumes) != count:
        raise ValueError("Cached BREP body count does not match its paired names metadata.")
    return volumes, names


def _prune_staging(directory, lock_key):
    # Holding this source's lock proves no cooperating writer owns these paths.
    prefix = f".tmp-{lock_key}-"
    for name in os.listdir(directory):
        if name.startswith(prefix):
            path = os.path.join(directory, name)
            if not stat.S_ISDIR(os.lstat(path).st_mode):
                raise ValueError("A leftover cache staging entry must be a non-linked directory.")
            shutil.rmtree(path)


def load_model(gmsh, path, cache_dir=None, target_unit="M", display_names=None,
               body_names_fn=None, display_name_fn=None, progress_fn=None, *, source_identity=None):
    """Return (volume tags, CAD names); display_names is filled by volume tag.

    If requested, source_identity receives the SHA-256 and size verified on load.

    Old unbound .brep/.names.json pairs are retained but not trusted: they have
    no source/content digest or atomic-pair proof. One cold read creates a v3
    entry; all later project tasks can then reuse it regardless of job folder.
    """
    source = os.path.abspath(path)
    if not source.lower().endswith((".step", ".stp")):
        raise ModelCacheError("step-read", "Only STEP files are supported; export STEP from your CAD tool.")
    _regular(source)
    if not isinstance(target_unit, str) or not target_unit or len(target_unit) > 32:
        raise ModelCacheError("step-read", "A valid OpenCASCADE target unit is required.")
    if cache_dir is None:
        identity = _identity(source)
        result = _cold_model(gmsh, source, identity, target_unit, display_names, body_names_fn, display_name_fn, progress_fn)
        if source_identity is not None:
            source_identity.update(inputSha256=identity["sha256"], inputSizeBytes=identity["size"])
        return result
    try:
        root = _cache_root(cache_dir)
        entries = _directory(os.path.join(root, ENTRY_DIRECTORY))
        locks = _directory(os.path.join(root, "locks-v3"))
        lock_key = hashlib.sha256(f"{os.path.realpath(source)}\0{target_unit}\0{CACHE_VERSION}".encode()).hexdigest()
        _emit(progress_fn, "cache-lock", status="acquiring")
        with _source_lock(os.path.join(locks, f"{lock_key}.lock"), progress_fn):
            identity = _identity(source)
            key = hashlib.sha256(json.dumps({"source": identity, "targetUnit": target_unit, "version": CACHE_VERSION}, sort_keys=True).encode()).hexdigest()
            entry = os.path.join(entries, key)
            _prune_staging(entries, lock_key)
            if os.path.lexists(entry):
                _emit(progress_fn, "cache-read", status="checking")
                try:
                    volumes, names = _read_entry(gmsh, entry, identity, target_unit)
                    _unchanged(source, identity)
                except ModelCacheError:
                    raise  # A changing source is not a bad-cache recovery request.
                except Exception as error:
                    _emit(progress_fn, "cache-read", status="rejected", reason=str(error))
                    _clear_model(gmsh)
                    os.replace(entry, f"{entry}.invalid-{uuid.uuid4().hex}")
                else:
                    if display_names is not None:
                        display_names.update(zip(volumes, names["displayNames"]))
                    _emit(progress_fn, "model-ready", bodies=len(volumes), cacheHit=True)
                    if source_identity is not None:
                        source_identity.update(inputSha256=identity["sha256"], inputSizeBytes=identity["size"])
                    return volumes, names["names"]
            else:
                legacy = hashlib.sha1(f"{os.path.abspath(source)}|{identity['size']}|{identity['mtimeNs']}|2".encode()).hexdigest()[:16]
                if os.path.lexists(os.path.join(root, f"{legacy}.brep")) or os.path.lexists(os.path.join(root, f"{legacy}.names.json")):
                    _emit(progress_fn, "cache-read", status="legacy-unverified", reason="Legacy pairs lack source and pair hashes; retaining them and reading STEP once.")
            volumes, cad_names = _cold_model(gmsh, source, identity, target_unit, display_names, body_names_fn, display_name_fn, progress_fn, ready=False)
            metadata = _names(gmsh, volumes, lambda _: cad_names,
                              (lambda tag, index: display_names[tag]) if display_names is not None else display_name_fn)
            staging = _directory(os.path.join(entries, f".tmp-{lock_key}-{os.getpid()}-{uuid.uuid4().hex}"))
            try:
                _emit(progress_fn, "cache-write", status="writing")
                brep = os.path.join(staging, "model.brep")
                gmsh.write(brep)
                os.chmod(brep, 0o600)
                with _open_read(brep) as geometry:
                    os.fsync(geometry.fileno())
                _json_write(os.path.join(staging, "names.json"), metadata)
                files = {name: {"size": _regular(os.path.join(staging, name)).st_size, "sha256": _digest(os.path.join(staging, name))} for name in ("model.brep", "names.json")}
                _json_write(os.path.join(staging, "manifest.json"), {"version": CACHE_VERSION, "source": identity, "targetUnit": target_unit, "bodies": len(volumes), "files": files})
                _unchanged(source, identity)
                _sync_directory(staging)
                os.replace(staging, entry)
                _sync_directory(entries)
            finally:
                if os.path.lexists(staging):
                    shutil.rmtree(staging)
            _emit(progress_fn, "model-ready", bodies=len(volumes), cacheHit=False)
            if source_identity is not None:
                source_identity.update(inputSha256=identity["sha256"], inputSizeBytes=identity["size"])
            return volumes, cad_names
    except ModelCacheError:
        raise
    except Exception as error:
        raise ModelCacheError("model-cache", str(error)) from error


def _cold_model(gmsh, source, identity, target_unit, display_names, body_names_fn, display_name_fn, progress, ready=True):
    _emit(progress, "step-read", status="reading")
    try:
        gmsh.option.setString("Geometry.OCCTargetUnit", target_unit)
        gmsh.model.occ.importShapes(source)
        gmsh.model.occ.synchronize()
        volumes = [tag for _, tag in gmsh.model.getEntities(3)]
        if not volumes:
            raise ValueError("The file contains no solid bodies (only surfaces or wires).")
        names = _names(gmsh, volumes, body_names_fn, display_name_fn)
        _unchanged(source, identity)
    except ModelCacheError:
        raise
    except Exception as error:
        raise ModelCacheError("step-read", str(error)) from error
    if display_names is not None:
        display_names.update(zip(volumes, names["displayNames"]))
    if ready:
        _emit(progress, "model-ready", bodies=len(volumes), cacheHit=False)
    return volumes, names["names"]
