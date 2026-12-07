"""Bounded native checkpoint display. Reads only manifests, mesh and T; never executes case content."""
import array
import datetime
import hashlib
import json
import math
import os
import re
import resource
import stat
import sys
import time as clock
import zipfile
from pathlib import Path

MAX_FACES = 60000
MAX_POINTS = 480000
WORD = re.compile(r'^[A-Za-z0-9_-]{1,128}$')
HASH = re.compile(r'^[a-f0-9]{64}$')
NUMBER = re.compile(r'^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$')


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def safe_path(path):
    require(isinstance(path, str) and len(path) < 512 and not any(c in path for c in '\\\x00\r\n') and
            all(p not in ('', '.', '..') for p in path.split('/')), 'Invalid archive member path')


class Archive:
    def __init__(self, path, manifest_name):
        require(os.path.realpath(path) == path, 'Linked archive paths are unsupported')
        self.path = path
        self.file = os.fdopen(os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)), 'rb')
        self.before = os.fstat(self.file.fileno())
        require(stat.S_ISREG(self.before.st_mode) and self.before.st_nlink == 1 and self.before.st_size <= 32 * 1024**3, 'Invalid checkpoint archive size')
        self.z = zipfile.ZipFile(self.file)
        self.members = {}
        require(len(self.z.infolist()) <= 10000, 'Too many archive entries')
        for item in self.z.infolist():
            safe_path(item.filename)
            require(item.filename not in self.members and not item.is_dir() and
                    item.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) and not item.flag_bits & 1 and
                    stat.S_IFMT(item.external_attr >> 16) in (0, stat.S_IFREG) and item.file_size <= 4 * 1024**3,
                    'Invalid or duplicate archive member')
            self.members[item.filename] = item
        require(sum(i.file_size for i in self.members.values()) <= 64 * 1024**3, 'Archive expansion exceeds budget')
        self.consumed = {}
        self.manifest_bytes = self.small(manifest_name)
        self.manifest = json.loads(self.manifest_bytes)
        require(self.manifest.get('schemaVersion') == 1 and HASH.fullmatch(self.manifest.get('inputFingerprint', '')), 'Invalid archive manifest identity')
        self.rows = {}
        for row in self.manifest.get('files', []):
            path = row.get('path'); safe_path(path)
            require(path not in self.rows and type(row.get('bytes')) is int and row['bytes'] > 0 and
                    HASH.fullmatch(row.get('sha256', '')) and path in self.members and
                    self.members[path].file_size == row['bytes'], 'Manifest member inventory mismatch')
            self.rows[path] = row
        require(set(self.members) == set(self.rows) | {manifest_name}, 'Archive has missing or unlisted members')

    def small(self, path):
        require(path in self.members and self.members[path].file_size <= 2 * 1024**2, 'Missing or oversized metadata')
        data = self.z.read(path)
        if hasattr(self, 'rows'):
            require(sha(data) == self.rows[path]['sha256'], 'Metadata SHA256 mismatch: ' + path)
        self.consumed[path] = dict(path=path, bytes=len(data), sha256=sha(data))
        return data

    def tokens(self, path):
        require(path in self.rows, 'Required native field absent: ' + path)
        digest = hashlib.sha256(); size = 0; block = False
        with self.z.open(path) as stream:
            while True:
                raw = stream.readline(65537)
                if not raw:
                    break
                require(len(raw) <= 65536, 'Native ASCII line exceeds preview budget')
                digest.update(raw); size += len(raw)
                line = raw.decode('ascii')
                # Preserve comments across lines, with bounded line storage.
                plain = ''; offset = 0
                while offset < len(line):
                    if block:
                        end = line.find('*/', offset)
                        if end < 0:
                            break
                        block = False; offset = end + 2
                    else:
                        start = line.find('/*', offset); end = line.find('//', offset)
                        if end >= 0 and (start < 0 or end < start):
                            plain += line[offset:end]; break
                        if start < 0:
                            plain += line[offset:]; break
                        plain += line[offset:start]; block = True; offset = start + 2
                for token in re.findall(r'"[^"\r\n]*"|[(){};\[\]]|[^\s(){};\[\]"]+', plain):
                    require(len(token) <= 8192, 'Native token exceeds budget')
                    yield token
        require(not block and size == self.rows[path]['bytes'] and digest.hexdigest() == self.rows[path]['sha256'], 'Native input SHA256 mismatch: ' + path)
        self.consumed[path] = dict(path=path, bytes=size, sha256=digest.hexdigest())

    def finish(self):
        after = os.fstat(self.file.fileno()); visible = os.stat(self.path, follow_symlinks=False)
        key = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
        require(key(self.before) == key(after) == key(visible), 'Archive changed during display generation')
        self.file.seek(0); digest = hashlib.sha256()
        while chunk := self.file.read(1024**2):
            digest.update(chunk)
        require(key(self.before) == key(os.fstat(self.file.fileno())) == key(os.stat(self.path, follow_symlinks=False)), 'Archive changed during hashing')
        self.z.close(); self.file.close()
        return digest.hexdigest()


class Tokens:
    def __init__(self, archive, path, obj, classes):
        self.items = iter(archive.tokens(path))
        self.expect('FoamFile'); self.expect('{'); fields = {}
        while (key := self.next()) != '}':
            require(key not in fields and len(fields) < 32, 'Invalid OpenFOAM header')
            fields[key] = self.next(); self.expect(';')
        require(fields.get('format') == 'ascii' and fields.get('object') == obj and fields.get('class') in classes, 'Unsupported native OpenFOAM object ' + obj)
        self.header = fields

    def next(self):
        try:
            return next(self.items)
        except StopIteration:
            raise ValueError('Truncated native OpenFOAM input') from None

    def expect(self, value):
        require(self.next() == value, 'Malformed native OpenFOAM input; expected ' + value)

    def end(self):
        for item in self.items:
            require(item == ';', 'Unexpected trailing native input')


def label(value):
    require(value.isascii() and value.isdigit() and len(value) <= 10, 'Invalid native label')
    number = int(value)
    require(number <= 100000000, 'Native label exceeds budget')
    return number


def scalar(value):
    require(NUMBER.fullmatch(value), 'Invalid native temperature or coordinate')
    number = float(value)
    require(math.isfinite(number), 'Nonfinite native temperature or coordinate')
    return number


def boundary(archive, region):
    text = archive.small('constant/' + region + '/polyMesh/boundary').decode('ascii')
    plain = re.sub(r'/\*.*?\*/|//[^\n]*', '', text, flags=re.S)
    match = re.fullmatch(r'\s*FoamFile\s*\{([^}]+)\}\s*(\d+)\s*\((.*)\)\s*', plain, re.S)
    require(match and re.search(r'\bformat\s+ascii\s*;', match[1]) and re.search(r'\bclass\s+polyBoundaryMesh\s*;', match[1]), 'Invalid boundary metadata')
    patches = []
    for name, body in re.findall(r'([^\s{}()]+)\s*\{([^{}]+)\}', match[3]):
        require(WORD.fullmatch(name) and all(p['name'] != name for p in patches), 'Invalid boundary patch name')
        field = lambda key: re.search(r'(?:^|\s)' + key + r'\s+([^;\s]+)\s*;', body)
        first, count = field('startFace'), field('nFaces')
        require(first and count, 'Incomplete boundary patch')
        neighbour = field('sampleRegion')
        patches.append(dict(name=name, first=label(first[1]), count=label(count[1]), neighbour=neighbour[1] if neighbour else None))
    require(len(patches) == int(match[2]) and len(patches) <= 1024, 'Boundary patch count mismatch')
    patches.sort(key=lambda p: p['first'])
    for a, b in zip(patches, patches[1:]):
        require(a['first'] + a['count'] == b['first'], 'Boundary ranges are not contiguous')
    return patches


def read_mesh(archive, region, patches, stride):
    prefix = 'constant/' + region['name'] + '/polyMesh/'
    selected = {}; owners = {}; points = {}; patch_index = 0; total = 0
    t = Tokens(archive, prefix + 'faces', 'faces', ['faceList']); count = label(t.next()); t.expect('(')
    for index in range(count):
        n = label(t.next()); require(3 <= n <= 64, 'Unsupported native polygon size'); t.expect('(')
        vertices = [label(t.next()) for _ in range(n)]; t.expect(')')
        while patch_index < len(patches) and index >= patches[patch_index]['first'] + patches[patch_index]['count']:
            patch_index += 1
        patch = patches[patch_index] if patch_index < len(patches) else None
        if patch and index >= patch['first']:
            total += 1
            if patch['display'] and (index - patch['first']) % stride == 0:
                require(len(selected) < MAX_FACES, 'Native polygon sampling exceeds budget')
                selected[index] = dict(labels=vertices, patch=patch['name'], local=index - patch['first'])
                for vertex in vertices:
                    points[vertex] = None
    t.expect(')'); t.end()
    require(patches and patches[-1]['first'] + patches[-1]['count'] == count, 'Boundary coverage disagrees with native faces')
    t = Tokens(archive, prefix + 'owner', 'owner', ['labelList']); require(label(t.next()) == count, 'Owner/face counts disagree'); t.expect('(')
    declared = re.search(r'\bnCells:(\d+)', t.header.get('note', ''))
    require(not declared or int(declared[1]) == region['cells'], 'Native cell count differs from inventory')
    for index in range(count):
        owner = label(t.next()); require(owner < region['cells'], 'Native owner label is out of range')
        if index in selected:
            selected[index]['owner'] = owner; owners[owner] = None
    t.expect(')'); t.end()
    t = Tokens(archive, prefix + 'points', 'points', ['vectorField', 'pointField']); count = label(t.next()); t.expect('(')
    require(len(points) <= MAX_POINTS and (not points or max(points) < count), 'Native points exceed display budget or references')
    for index in range(count):
        t.expect('('); xyz = [scalar(t.next()) * 1000 for _ in range(3)]; t.expect(')')
        require(all(abs(v) < 1e12 for v in xyz), 'Native coordinate exceeds display range')
        if index in points:
            points[index] = xyz
    t.expect(')'); t.end()
    return selected, owners, points, total


def scalar_field(t, first, count, needed):
    values = {}; low = math.inf; high = -math.inf
    if first == 'uniform':
        value = scalar(t.next()); low = high = value
        values = {i: value for i in needed}
    else:
        require(first == 'nonuniform' and t.next() == 'List<scalar>', 'Unsupported native scalar field')
        require(label(t.next()) == count, 'Native scalar field count mismatch'); t.expect('(')
        for index in range(count):
            value = scalar(t.next()); low = min(low, value); high = max(high, value)
            if index in needed:
                values[index] = value
        t.expect(')')
    t.expect(';')
    return values, low, high


def skip_entry(t, first):
    depth = 0; token = first; steps = 0
    while True:
        steps += 1; require(steps <= 100000000, 'Native dictionary exceeds budget')
        if token in ('(', '{', '['): depth += 1
        elif token in (')', '}', ']'):
            depth -= 1; require(depth >= 0, 'Malformed native dictionary entry')
        elif token == ';' and depth == 0: return
        token = t.next()


def read_temperature(archive, time, region, patches, selected, owners):
    t = Tokens(archive, time + '/' + region['name'] + '/T', 'T', ['volScalarField'])
    t.expect('dimensions'); require([t.next() for _ in range(9)] == ['[','0','0','0','1','0','0','0',']'], 'Temperature dimensions are not kelvin'); t.expect(';')
    t.expect('internalField'); internal, low, high = scalar_field(t, t.next(), region['cells'], owners)
    require(low > 0, 'Nonpositive absolute temperature')
    t.expect('boundaryField'); t.expect('{'); seen = set(); sources = {}
    while (name := t.next()) != '}':
        patch = next((p for p in patches if p['name'] == name), None)
        require(patch and name not in seen, 'Unknown or duplicate T boundary patch'); seen.add(name); t.expect('{')
        needs = {face['local'] for face in selected.values() if face['patch'] == name}
        values = None; kind = None; keys = set()
        while (key := t.next()) != '}':
            require(key not in keys and len(keys) < 128, 'Duplicate or excessive boundary dictionary entries'); keys.add(key)
            first = t.next()
            if key == 'value':
                values, minimum, maximum = scalar_field(t, first, patch['count'], needs)
                require(not patch['count'] or minimum > 0, 'Nonpositive wall absolute temperature')
            elif key == 'type':
                kind = first; t.expect(';')
            else:
                skip_entry(t, first)
        if values is None:
            require(not needs or kind in ('zeroGradient', 'empty', 'symmetry', 'symmetryPlane', 'wedge'), 'No explicit wall temperature for ' + name)
            sources[name] = 'owner-cell'
        else:
            sources[name] = 'boundary-value'
        for face in selected.values():
            if face['patch'] == name:
                face['temperatureC'] = (values[face['local']] if values is not None else internal[face['owner']]) - 273.15
    t.end(); require(seen == {p['name'] for p in patches}, 'Incomplete T boundary inventory')
    return [low - 273.15, high - 273.15], sources


def triangulate(xyz):
    """Project a native polygon and ear-clip indentations instead of filling across them."""
    if len(xyz) == 3:
        return [0, 1, 2]
    normal = [sum((a[(axis+1) % 3] - b[(axis+1) % 3]) * (a[(axis+2) % 3] + b[(axis+2) % 3])
                  for a, b in zip(xyz, xyz[1:] + xyz[:1])) for axis in range(3)]
    axis = max(range(3), key=lambda i: abs(normal[i]))
    points = [[p[(axis+1) % 3], p[(axis+2) % 3]] for p in xyz]
    cross = lambda a, b, c: (b[0]-a[0]) * (c[1]-a[1]) - (b[1]-a[1]) * (c[0]-a[0])
    area = sum(a[0]*b[1]-b[0]*a[1] for a, b in zip(points, points[1:] + points[:1]))
    require(area != 0, 'Degenerate native polygon cannot be displayed')
    sign = 1 if area > 0 else -1
    if all(sign * cross(points[i-1], points[i], points[(i+1) % len(points)]) >= 0 for i in range(len(points))):
        return [vertex for i in range(1, len(points)-1) for vertex in (0, i, i+1)]
    remaining = list(range(len(points))); triangles = []
    while len(remaining) > 3:
        found = False
        for offset, b in enumerate(remaining):
            a, c = remaining[offset-1], remaining[(offset+1) % len(remaining)]
            if sign * cross(points[a], points[b], points[c]) <= 0:
                continue
            if any(all(sign * cross(points[u], points[v], points[p]) >= 0 for u, v in ((a,b),(b,c),(c,a)))
                   for p in remaining if p not in (a,b,c)):
                continue
            triangles.extend((a,b,c)); remaining.pop(offset); found = True; break
        require(found, 'Native polygon triangulation failed')
    return triangles + remaining


def build(grid_path, checkpoint_path, output_dir):
    started = clock.monotonic()
    grid = Archive(grid_path, 'validation-input-manifest.json'); checkpoint = Archive(checkpoint_path, 'checkpoint-manifest.json')
    gm, cm = grid.manifest, checkpoint.manifest
    require(gm.get('format') == 'thermal-review-grid-validation-v1' and cm.get('format') == 'thermal-review-checkpoint-v1' and
            cm['inputFingerprint'] == gm['inputFingerprint'] and cm.get('inputManifestSha256') == sha(grid.manifest_bytes), 'Checkpoint belongs to a different input manifest')
    if 'originalControlSha256' in cm:
        require(HASH.fullmatch(cm['originalControlSha256']) and
                sha(checkpoint.small('.thermal/segments/original-controlDict')) == cm['originalControlSha256'], 'Checkpoint original control identity mismatch')
        state = json.loads(checkpoint.small('.thermal/segments/state.json'))
        require(all(state.get(key) == cm.get(key) for key in ('inputFingerprint', 'inputManifestSha256', 'originalControlSha256', 'absoluteEndTime', 'deltaT')), 'Checkpoint segment state identity mismatch')
    validation = json.loads(grid.small('.thermal/review-grid-validation.json'))
    cad_source = json.loads(grid.small('.thermal/cad-source.json'))
    require(HASH.fullmatch(gm.get('sourceMeshSha256','')) and HASH.fullmatch(gm.get('specSha256','')) and
            HASH.fullmatch(validation.get('sourceSha256','')) and validation.get('sourceMeshSha256') == gm['sourceMeshSha256'] and
            validation.get('thermalSpecSha256') == gm['specSha256'] and cad_source.get('sha256') == validation['sourceSha256'], 'Checkpoint mesh/spec/source provenance mismatch')
    require(validation.get('purpose') == 'independent-review-grid-computational-validation' and validation.get('formalResultAdoption') is False,
            'Checkpoint input is not an independent validation package')
    canonical = dict(sourceMeshSha256=gm.get('sourceMeshSha256'), specSha256=gm.get('specSha256'), purpose=validation.get('purpose'), files=gm['files'])
    require(sha(json.dumps(canonical, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()) == gm['inputFingerprint'], 'Input fingerprint does not match canonical manifest')
    time = cm.get('latestTime', '')
    require(isinstance(time, str) and re.fullmatch(r'(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?', time) and float(time) > 0 and math.isfinite(float(time)), 'Invalid checkpoint latestTime')
    origin = dict(format=cm['format'], latestTime=time)
    for key in ('absoluteEndTime', 'deltaT', 'fieldHistoryPolicy'):
        if key in cm:
            require(isinstance(cm[key], str) and 0 < len(cm[key]) <= 2048, 'Invalid checkpoint origin ' + key)
            origin[key] = cm[key]
    if 'maxClosedComponentRelativeMassError' in cm:
        mass_error = cm['maxClosedComponentRelativeMassError']
        require(type(mass_error) in (float, int) and math.isfinite(mass_error) and mass_error >= 0, 'Invalid checkpoint mass diagnostic')
        origin['maxClosedComponentRelativeMassError'] = mass_error
    if 'converged' in cm:
        require(type(cm['converged']) is bool, 'Invalid declared checkpoint convergence flag')
        origin['declaredConverged'] = cm['converged']
    created = {}
    if 'createdAt' in cm:
        require(isinstance(cm['createdAt'], str) and len(cm['createdAt']) < 128, 'Invalid checkpoint creation time')
        timestamp = datetime.datetime.fromisoformat(cm['createdAt'].replace('Z', '+00:00'))
        require(timestamp.tzinfo is not None, 'Checkpoint creation time requires timezone')
        created['createdAt'] = cm['createdAt']
    inventory = json.loads(grid.small('.thermal/mesh.json')); regions = inventory.get('regions', [])
    require(0 < len(regions) <= 64 and len({r.get('name') for r in regions}) == len(regions), 'Invalid native region inventory')
    require(all(WORD.fullmatch(r.get('name','')) and r.get('kind') in ('solid','fluid') and type(r.get('cells')) is int and 0 < r['cells'] <= 20000000 for r in regions), 'Invalid region metadata')
    require(sum(r['cells'] for r in regions) == inventory.get('cells') <= 20000000, 'Invalid total cell count')
    inventory_patches = []
    for region in regions:
        patches = boundary(grid, region['name'])
        for patch in patches:
            patch['display'] = region['kind'] == 'solid' or patch['neighbour'] is not None
        inventory_patches.append(patches)
    total_display = sum(p['count'] for patches in inventory_patches for p in patches if p['display'])
    patch_count = sum(p['count'] > 0 and p['display'] for patches in inventory_patches for p in patches)
    require(0 < patch_count < MAX_FACES, 'No bounded native boundary inventory')
    stride = max(1, math.ceil(total_display / (MAX_FACES - patch_count)))
    output = []; summaries = []; all_low = math.inf; all_high = -math.inf; sampled = 0
    binary = bytearray()
    def append(values, code):
        data = array.array(code, values)
        if sys.byteorder != 'little': data.byteswap()
        offset = len(binary); binary.extend(data.tobytes())
        return dict(offset=offset, length=len(values))
    for index, (region, patches) in enumerate(zip(regions, inventory_patches)):
        print(json.dumps(dict(progress=f"Reading {region['name']} ({index+1}/{len(regions)})")), flush=True)
        selected, owners, points, _ = read_mesh(grid, region, patches, stride)
        temperature_range, sources = read_temperature(checkpoint, time, region, patches, selected, owners)
        sampled += len(selected); require(sampled <= MAX_FACES, 'Global native display budget exceeded')
        for patch in patches:
            faces = [face for face in selected.values() if face['patch'] == patch['name']]
            if not faces: continue
            positions = []; temperatures = []; triangles = []
            for face in faces:
                base = len(temperatures); labels = face['labels']; value = face['temperatureC']
                # Preserve the native polygon and its wall value without vertex averaging.
                for vertex in labels:
                    positions.extend(points[vertex]); temperatures.append(value)
                triangles.extend(base + vertex for vertex in triangulate([points[vertex] for vertex in labels]))
                all_low = min(all_low, value); all_high = max(all_high, value)
            output.append(dict(region=region['name'], regionKind=region['kind'], patch=patch['name'], role='interface' if patch['neighbour'] else 'boundary',
                               neighbour=patch['neighbour'], positionsMm=append(positions,'f'), triangles=append(triangles,'I'), temperatureC=append(temperatures,'f')))
        summaries.append(dict(name=region['name'], kind=region['kind'], cells=region['cells'], temperatureRangeC=temperature_range,
                              sampledFaces=len(selected), patches=[dict(name=p['name'], nativeFaces=p['count'], displayed=p['display'], temperatureSource=sources[p['name']]) for p in patches]))
    require(output and math.isfinite(all_low) and len(binary) <= 64 * 1024**2, 'No finite bounded native temperature surface')
    archive_hashes = dict(grid=grid.finish(), checkpoint=checkpoint.finish())
    result = dict(schemaVersion=1, time=time, rangeC=[all_low,all_high], patches=output, regions=summaries, sampledFaces=sampled, totalFaces=total_display,
                  metrics=dict(wallTimeMs=round((clock.monotonic()-started)*1000), peakRssBytes=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == 'darwin' else 1024)),
                  warnings=['Sampled actual native boundary polygons; display gaps are sampling omissions. Exterior fluid box faces are omitted.',
                            'Face colours use saved boundary T values, with owner-cell fallback only for native zero-gradient/symmetry boundaries. This checkpoint is an independent validation preview; no engineering adoption.'],
                  provenance=dict(inputFingerprint=gm['inputFingerprint'], inputManifestSha256=sha(grid.manifest_bytes), archiveSha256=archive_hashes,
                                  consumedFiles=dict(grid=list(grid.consumed.values()), checkpoint=list(checkpoint.consumed.values())), formalResultAdoption=False,
                                  meshSha256=gm['sourceMeshSha256'], specSha256=gm['specSha256'], sourceSha256=validation['sourceSha256'],
                                  converged=False, validationStatus='independent-checkpoint', checkpointOrigin=origin, **created))
    target = Path(output_dir); target.mkdir(parents=True, exist_ok=True)
    with (target/'surface.bin').open('xb') as stream: stream.write(binary)
    with (target/'surface.json').open('x') as stream: json.dump(result,stream,allow_nan=False,separators=(',',':'))
    print(json.dumps(dict(complete=True)),flush=True)
    return result


if __name__ == '__main__':
    try:
        build(*sys.argv[1:])
    except Exception as error:
        print(json.dumps(dict(error=str(error))), flush=True)
        sys.exit(1)
