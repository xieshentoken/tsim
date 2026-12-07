import { remoteStableJson } from "../../../engine/cloud-handoff/remote-stable-json.ts";

/** Python transfer helpers shared by the Colab command endpoint and detached job supervisor. */
export const remoteFiles = String.raw`
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile

${remoteStableJson}

CHUNK = 4 * 1024 * 1024
MAX_BYTES = 20 * 1024 ** 3
MAX_FILES = 10000

class Refused(Exception):
    pass

def safe_path(name):
    return isinstance(name, str) and len(name) <= 512 and bool(re.fullmatch(r'[A-Za-z0-9_./-]+', name)) and all(
        part not in ('', '.', '..') for part in name.split('/'))

def regular(root, name):
    if not safe_path(name):
        raise Refused('unsafe-file')
    path = root / name
    st = path.lstat()
    if path.resolve(strict=True) != path or not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        raise Refused('unsafe-file')
    return path

def directory(path, create=False):
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077 or path.resolve(strict=True) != path:
        raise Refused('unsafe-folder')
    return path

def sha(data):
    return hashlib.sha256(data).hexdigest()

def read_record(root, name, max_bytes=8 * 1024 * 1024):
    path = regular(root, name)
    if path.stat().st_size > max_bytes:
        raise Refused('invalid-record')
    return json.loads(path.read_bytes())

def atomic_record(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.pending-', delete=False, mode='w', encoding='utf-8') as out:
        temp = Path(out.name)
        try:
            json.dump(data, out, allow_nan=False, separators=(',', ':'))
            out.flush()
            os.fsync(out.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)

def lock(path):
    fd = os.open(path, os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_RDWR, 0o600)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_nlink != 1:
        os.close(fd)
        raise Refused('unsafe-lock')
    return os.fdopen(fd, 'r+b')

def part_name(index):
    return f'{index:08d}.bin'

def part_ok(root, index, info):
    try:
        path = regular(root, part_name(index))
        return path.stat().st_size == info['bytes'] and sha(path.read_bytes()) == info['sha256']
    except FileNotFoundError:
        return False

def valid_part(item, limit):
    return isinstance(item, dict) and type(item.get('bytes')) is int and 0 <= item['bytes'] <= limit and isinstance(item.get('sha256'), str) and bool(re.fullmatch(r'[a-f0-9]{64}', item['sha256']))

def check_layout(layout):
    files, chunks = layout['files'], layout['chunks']
    if not isinstance(files, list) or not isinstance(chunks, list) or not 1 <= len(files) <= MAX_FILES or len(chunks) > MAX_BYTES // CHUNK:
        raise Refused('invalid-layout')
    names = []
    for item in files:
        if not valid_part(item, MAX_BYTES) or not safe_path(item.get('path')):
            raise Refused('invalid-layout')
        names.append(item['path'])
    if names != sorted(set(names)):
        raise Refused('invalid-layout')
    for index, part in enumerate(chunks):
        if not valid_part(part, CHUNK) or not part['bytes'] or (index < len(chunks) - 1 and part['bytes'] != CHUNK):
            raise Refused('invalid-layout')
    length = sum(item['bytes'] for item in files)
    if not 1 <= length <= MAX_BYTES or length != sum(part['bytes'] for part in chunks):
        raise Refused('invalid-layout')
    return length

def verify_package(root, contract):
    manifest = read_record(root, 'input-manifest.json')
    mesh = contract.get('mode') in ('mesh', 'resident-mesh')
    expected_format = 'thermal-cloud-mesh-input-v1' if mesh else 'thermal-cloud-input-v1'
    if manifest.get('format') != expected_format or manifest.get('handoffId') != contract['exportId'] or manifest.get('inputFingerprint') != contract['inputFingerprint']:
        raise Refused('wrong-package')
    payload = {key: manifest[key] for key in ('identity', 'files', 'meshPolicy' if mesh else 'stopPolicy')}
    resident_mesh = contract.get('mode') == 'resident-mesh'
    if resident_mesh != bool(manifest.get('meshPolicy', {}).get('resident')) or manifest.get('residentSource') != contract.get('residentSource'):
        raise Refused('wrong-package')
    if contract.get('mode') == 'resident-solve':
        payload['residentSource'] = manifest['residentSource']
    encoded = stable_input_json(payload).encode()
    if sha(encoded) != contract['inputFingerprint']:
        raise Refused('wrong-package')
    entries = [{'path': 'input-manifest.json', 'bytes': (root / 'input-manifest.json').stat().st_size, 'sha256': sha((root / 'input-manifest.json').read_bytes())}]
    mesh_inputs = {'case/system/blockMeshDict', 'case/system/controlDict', 'run-remote.py'}
    if mesh and (len(manifest['files']) != len(mesh_inputs) or {item['path'] for item in manifest['files']} != mesh_inputs):
        raise Refused('wrong-package')
    for item in manifest['files']:
        name = item.get('path')
        if not safe_path(name) or not (name.startswith('case/') or name in ('run-remote.py', 'README.md')) or not valid_part(item, MAX_BYTES):
            raise Refused('wrong-package')
        if contract.get('mode') == 'resident-solve' and 'polyMesh' in name.split('/'):
            raise Refused('wrong-package')
        entries.append({key: item[key] for key in ('path', 'bytes', 'sha256')})
    return sorted(entries, key=lambda item: item['path'])

def assemble_input(job, layout, contract):
    if (job / 'input').exists():
        directory(job / 'input')
        if verify_package(job / 'input', contract) != layout['files']:
            raise Refused('wrong-package')
        return
    stage = Path(tempfile.mkdtemp(dir=job, prefix='.assembling-'))
    parts = directory(job / 'upload')
    try:
        block, offset, index = b'', 0, 0
        for item in layout['files']:
            target = stage / item['path']
            target.parent.mkdir(parents=True, exist_ok=True)
            remaining, digest = item['bytes'], hashlib.sha256()
            with target.open('xb') as out:
                while remaining:
                    if offset == len(block):
                        expected = layout['chunks'][index]
                        part = regular(parts, part_name(index))
                        if part.stat().st_size != expected['bytes']:
                            raise Refused('upload-incomplete')
                        block = part.read_bytes()
                        if sha(block) != expected['sha256']:
                            raise Refused('upload-incomplete')
                        offset, index = 0, index + 1
                    length = min(remaining, len(block) - offset)
                    piece = memoryview(block)[offset:offset + length]
                    out.write(piece)
                    digest.update(piece)
                    remaining, offset = remaining - length, offset + length
            if digest.hexdigest() != item['sha256']:
                raise Refused('upload-incomplete')
        if verify_package(stage, contract) != layout['files']:
            raise Refused('wrong-package')
        stage.rename(job / 'input')
    finally:
        if stage.exists():
            shutil.rmtree(stage)

def verify_staged(job, contract):
    root = directory(job / 'input')
    layout = read_record(job, 'upload-layout.json')
    check_layout(layout)
    files = verify_package(root, contract)
    if files != layout['files']:
        raise Refused('wrong-package')
    names = [path.relative_to(root).as_posix() for path in root.rglob('*') if path.is_symlink() or not path.is_dir()]
    if sorted(names) != [item['path'] for item in files]:
        raise Refused('wrong-package')
    for item in files:
        path = regular(root, item['path'])
        if path.stat().st_size != item['bytes']:
            raise Refused('wrong-package')
        digest = hashlib.sha256()
        with path.open('rb') as stream:
            for block in iter(lambda: stream.read(CHUNK), b''):
                digest.update(block)
        if digest.hexdigest() != item['sha256']:
            raise Refused('wrong-package')

def return_files(root, contract):
    manifest = read_record(root, 'result-manifest.json')
    mesh = contract.get('mode') in ('mesh', 'resident-mesh')
    expected_format, expected_state = ('thermal-cloud-mesh-result-v1', 'meshed') if mesh else ('thermal-cloud-result-v1', 'converged')
    if manifest.get('format') != expected_format or manifest.get('handoffId') != contract['exportId'] or manifest.get('inputFingerprint') != contract['inputFingerprint'] or manifest.get('state') != expected_state:
        raise Refused('wrong-return')
    if manifest.get('residentSource') != contract.get('residentSource'):
        raise Refused('wrong-return')
    manifest_bytes = regular(root, 'result-manifest.json').read_bytes()
    files = [{'path': 'result-manifest.json', 'bytes': len(manifest_bytes), 'sha256': sha(manifest_bytes)}]
    for item in manifest['files']:
        if not safe_path(item.get('path')) or not valid_part(item, MAX_BYTES):
            raise Refused('invalid-return')
        files.append({key: item[key] for key in ('path', 'bytes', 'sha256')})
    return sorted(files, key=lambda item: item['path'])

def check_return(job, contract):
    source = job / 'input' / 'return'
    files = return_files(source, contract)
    names = [path.relative_to(source).as_posix() for path in source.rglob('*') if path.is_symlink() or not path.is_dir()]
    length = sum(item['bytes'] for item in files)
    if sorted(names) != [item['path'] for item in files] or len(files) > MAX_FILES or not 1 <= length <= MAX_BYTES:
        raise Refused('invalid-return')
    for item in files:
        if regular(source, item['path']).stat().st_size != item['bytes']:
            raise Refused('invalid-return')
    return source, files, length

def split_return(job, contract, stop):
    source, files, length = check_return(job, contract)
    if shutil.disk_usage(job).free < length:
        raise Refused('insufficient-disk')
    stage = Path(tempfile.mkdtemp(dir=job, prefix='.return-'))
    chunks, block = [], bytearray()
    def flush():
        (stage / part_name(len(chunks))).write_bytes(block)
        chunks.append({'bytes': len(block), 'sha256': sha(block)})
        block.clear()
    try:
        for item in files:
            digest, count = hashlib.sha256(), 0
            with regular(source, item['path']).open('rb') as stream:
                while data := stream.read(CHUNK - len(block)):
                    if stop():
                        raise Refused('return-interrupted')
                    block.extend(data)
                    digest.update(data)
                    count += len(data)
                    if count > item['bytes']:
                        raise Refused('invalid-return')
                    if len(block) == CHUNK:
                        flush()
            if count != item['bytes'] or digest.hexdigest() != item['sha256']:
                raise Refused('invalid-return')
        if block:
            flush()
        atomic_record(stage / 'layout.json', {'files': files, 'chunks': chunks})
        stage.rename(job / 'download')
    finally:
        if stage.exists():
            shutil.rmtree(stage)
`;
