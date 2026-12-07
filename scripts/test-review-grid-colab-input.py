"""Run the saved review notebook's input cell with a small local ZIP."""
import hashlib
import json
import sys
import types
from pathlib import Path
from zipfile import ZipFile

book_path, temp_path = map(Path, sys.argv[1:])
book = json.loads(book_path.read_text())
cells = {c['id']: ''.join(c['source']) for c in book['cells'] if c['cell_type'] == 'code'}
for cell_id, source in cells.items():
    compile(source, cell_id, 'exec')
google = types.ModuleType('google')
colab = types.ModuleType('google.colab')
def upload():
    raise AssertionError('A preloaded archive must not request another upload.')
colab.files = types.SimpleNamespace(upload=upload)
sys.modules.update({'google': google, 'google.colab': colab})
receipt = json.dumps({'purpose': 'local regression'}).encode()
digest = hashlib.sha256(receipt).hexdigest()
path = '.thermal/review-grid-validation.json'
base = dict(format='thermal-review-grid-validation-v1', inputFingerprint='c' * 64)
archive = temp_path / 'thermal-review-grid.zip'
meminfo = temp_path / 'meminfo'
meminfo.write_text('MemAvailable: 1024 kB\n')
def run(entry=path, data=receipt, fingerprint=None, bind=True):
    manifest = {**base, 'files': [{'path':entry, 'sha256':digest, 'bytes':len(receipt)}]}
    if fingerprint:
        manifest['inputFingerprint'] = fingerprint
    with ZipFile(archive, 'w') as z:
        z.writestr('validation-input-manifest.json', json.dumps(manifest))
        z.writestr(entry, data)
    source = cells['open-input'].replace('/content', temp_path.as_posix()).replace('/proc/meminfo', str(meminfo))
    env = {}
    # Bind each fixture's published archive identity. The real cell verifies every member.
    if bind:
        source = source.replace('a' * 64, hashlib.sha256(archive.read_bytes()).hexdigest())
        source = source.replace('archive_bytes = 123456789', f'archive_bytes = {archive.stat().st_size}')
    exec(compile(source, 'open-input', 'exec'), env)
    return env

def rejects(substring, **kwargs):
    try:
        run(**kwargs)
    except ValueError as error:
        assert substring in str(error), str(error)
    else:
        raise AssertionError(f'Expected the notebook to reject {kwargs}')

assert run()['receipt']['purpose'] == 'local regression'
rejects('matching ZIP', bind=False)
rejects('different study', fingerprint='d' * 64)
rejects('Damaged input', data=b'corrupt')
rejects('Invalid archive member', entry='../outside')
assert not (temp_path / 'outside').exists()
