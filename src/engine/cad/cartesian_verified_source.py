"""Verify the frozen STEP/BREP/body-order contract shared by CAD mesh stages."""
import hashlib
import json
from pathlib import Path


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def verified_source(job):
    work = Path(job['work'])
    origin = json.loads((work/'source-identity.json').read_text())
    if (origin['sourceHash'] != job['sourceHash'] or digest(job['file']) != job['sourceHash']
            or digest(work/'source.brep') != origin['brepSha256']
            or digest(work/'body-order.json') != origin['inventorySha256']
            or origin['assignments'] != job['bodies']):
        raise ValueError('STEP, BREP, assignments, or body order differ from the verified source.')
    return work, origin
