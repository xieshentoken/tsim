import { residentGrid } from "./resident-grid.ts";
import { remoteStrictMesh } from "./strict-mesh.ts";

/** Fixed mesh-only worker. The approved package supplies geometry and no solver dictionaries or fields. */
export const cloudMeshRunner = String.raw`#!/usr/bin/env python3
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import stat
import subprocess

${residentGrid}
${remoteStrictMesh}

MESH_FILES = {'points', 'faces', 'owner', 'neighbour', 'boundary', 'cellZones',
              'faceZones', 'pointZones', 'pointRegionAddressing', 'faceRegionAddressing',
              'cellRegionAddressing', 'boundaryRegionAddressing'}
REQUIRED = {'points', 'faces', 'owner', 'neighbour', 'boundary'}


def run(command, cwd):
    subprocess.run(command, cwd=cwd, stdin=subprocess.DEVNULL, check=True)


def digest(file):
    h = hashlib.sha256()
    with file.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def checked_mesh_members(case, region):
    folder = case / 'constant' / region / 'polyMesh'
    names = {item.name for item in folder.iterdir()}
    if not REQUIRED.issubset(names) or not names.issubset(MESH_FILES):
        raise ValueError('Unexpected OpenFOAM mesh files in ' + region)
    for name in sorted(names):
        file = folder / name
        st = file.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or file.resolve(strict=True) != file:
            raise ValueError('Unexpected mesh file type.')
        yield file


def run_mesh(cores):
    if cores != 1:
        raise ValueError('The blockMesh recipe requires one process.')
    root = Path(__file__).resolve().parent
    case = root / 'case'
    manifest = json.loads((root / 'input-manifest.json').read_text(encoding='utf-8'))
    regions = manifest['meshPolicy']['regions']
    if (manifest['format'] != 'thermal-cloud-mesh-input-v1' or
            manifest['meshPolicy']['kind'] != 'blockMesh-v2512' or not regions or
            len(set(regions)) != len(regions) or
            any(not re.fullmatch(r'[A-Za-z_]\w*', name, re.ASCII) for name in regions)):
        raise ValueError('Unsupported mesh recipe.')
    # splitMeshRegions constructs the fvMesh and requires both dictionary headers.
    defaults = {'fvSchemes': 'ddtSchemes { default steadyState; } gradSchemes { default Gauss linear; } '
                'divSchemes { default none; } laplacianSchemes { default Gauss linear corrected; } '
                'interpolationSchemes { default linear; } snGradSchemes { default corrected; }', 'fvSolution': ''}
    for name, body in defaults.items():
        with (case / 'system' / name).open('x', encoding='ascii') as out:
            out.write(f'FoamFile {{ version 2.0; format ascii; class dictionary; object {name}; }}\n{body}\n')
    run(['blockMesh'], case)
    run(['splitMeshRegions', '-cellZonesOnly', '-overwrite'], case)
    if len(regions) == 1:
        target = case / 'constant' / regions[0] / 'polyMesh'
        if not target.exists():
            shutil.copytree(case / 'constant' / 'polyMesh', target)
    resident = manifest['meshPolicy'].get('resident')
    frozen = {}
    if resident is not None:
        expected = resident['regions']
        require([row['name'] for row in expected] == regions and
                sum(row['cells'] for row in expected) == manifest['meshPolicy']['cells'], 'Invalid retained mesh plan')
        solid = ' '.join(row['name'] for row in expected if row['kind'] == 'solid')
        fluid = ' '.join(row['name'] for row in expected if row['kind'] == 'fluid')
        (case / 'constant' / 'regionProperties').write_text(
            'FoamFile { version 2.0; format ascii; class dictionary; object regionProperties; }\n' +
            f'regions (fluid ({fluid}) solid ({solid}));\n', encoding='ascii')
        for region in regions:
            for file in checked_mesh_members(case, region):
                frozen[file] = digest(file)
        log = root / 'checkMesh.log'
        with log.open('xb') as out:
            subprocess.run(['checkMesh', '-allRegions', '-allTopology', '-allGeometry'],
                           cwd=case, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, check=True)
        quality = strict_mesh_checks(log, expected)
        evidence = verify_box_grid(case, resident)
        evidence.update({'quality': quality, 'checkMeshSha256': digest(log)})
        with (root / 'resident-mesh-evidence.json').open('x', encoding='utf-8') as out:
            json.dump(evidence, out, allow_nan=False, separators=(',', ':'))
    result = root / 'return'
    result.mkdir(mode=0o700)
    files = []
    for region in regions:
        for file in checked_mesh_members(case, region):
            path = file.relative_to(case).as_posix()
            size = file.stat().st_size
            target = result / path
            target.parent.mkdir(parents=True, exist_ok=True)
            file.rename(target)
            checksum = digest(target)
            if resident is not None and checksum != frozen.pop(file, None):
                raise ValueError('The mesh changed during strict validation.')
            files.append({'path': path, 'bytes': size, 'sha256': checksum})
    if frozen:
        raise ValueError('A validated mesh member disappeared.')
    receipt = {'format': 'thermal-cloud-mesh-result-v1', 'handoffId': manifest['handoffId'],
               'inputFingerprint': manifest['inputFingerprint'], 'state': 'meshed',
               'openfoam': 'OpenCFD-v2512', 'files': files}
    (result / 'result-manifest.json').write_text(json.dumps(receipt, sort_keys=True), encoding='utf-8')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--cores', type=int, required=True)
    run_mesh(parser.parse_args().cores)
`;
