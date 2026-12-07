import { remoteMeasurements } from "./remote-measurements.ts";
import { RESIDENT_MESH_RECEIPT_MAX_BYTES } from "./resident-contract.ts";
import { remoteStableJson } from "./remote-stable-json.ts";
import { remoteStrictMesh } from "./strict-mesh.ts";

/** Self-contained Python standard-library runner; kept separate from export and local import. */
export function remoteRunner(): string {
	return String.raw`#!/usr/bin/env python3
"""Solve one immutable accepted-mesh handoff; publish only a complete return directory."""
import argparse
import hashlib
import json
import math
import os
import platform
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import time
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parent
WORK = ROOT / 'work-case'
RETURN = ROOT / 'return'
CHILD = None
CLAIMED = False

${remoteMeasurements}
${remoteStableJson}
${remoteStrictMesh}

def now():
    return datetime.now(timezone.utc).isoformat()

def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x', encoding='utf-8') as out:
        json.dump(value, out, ensure_ascii=False, indent=2, allow_nan=False)
        out.write('\n')

def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()

def safe_file(root, name):
    if not isinstance(name, str) or not name or name.startswith('/') or '\\' in name or any(x in ('', '.', '..') for x in name.split('/')):
        raise RuntimeError('Unsafe manifest path')
    path = root
    for part in name.split('/'):
        path = path / part
        if path.is_symlink():
            raise RuntimeError('Linked package file: ' + name)
    if not path.is_file():
        raise RuntimeError('Missing regular package file: ' + name)
    return path

def verify_inputs(manifest):
    seen = set()
    for entry in manifest['files']:
        name = entry['path']
        if name in seen:
            raise RuntimeError('Duplicate package path')
        seen.add(name)
        path = safe_file(ROOT, name)
        if path.stat().st_size != entry['bytes'] or digest(path) != entry['sha256']:
            raise RuntimeError('Input hash mismatch: ' + name)
    actual = {str(p.relative_to(ROOT)).replace(os.sep, '/') for p in (ROOT / 'case').rglob('*') if p.is_file() or p.is_symlink()}
    expected = {name for name in seen if name.startswith('case/')}
    if actual != expected:
        raise RuntimeError('Case contains unlisted or missing inputs')
    # Stable JSON uses the same lexicographic key ordering as the local exporter.
    payload = {key: manifest[key] for key in ('identity', 'files', 'stopPolicy')}
    if 'residentSource' in manifest:
        payload['residentSource'] = manifest['residentSource']
        if any('polyMesh' in name.split('/') for name in seen):
            raise RuntimeError('The resident solver package must not contain a mesh')
    encoded = stable_input_json(payload).encode('utf-8')
    if hashlib.sha256(encoded).hexdigest() != manifest['inputFingerprint']:
        raise RuntimeError('Input identity fingerprint mismatch')

def run(command, logfile):
    with (WORK / logfile).open('wb') as out:
        status = subprocess.run(command, cwd=WORK, stdout=out, stderr=subprocess.STDOUT).returncode
    if status:
        raise RuntimeError('Command failed (' + str(status) + '), see work-case/' + logfile)

def table(region, name):
    root = WORK / 'postProcessing' / region / name
    columns, rows = [], []
    if not root.is_dir():
        return columns, rows
    for start in sorted((p for p in root.iterdir() if p.is_dir() and re.fullmatch(r'[0-9.eE+-]+', p.name)), key=lambda p: float(p.name)):
        candidates = sorted(start.glob('*.dat'))
        if not candidates:
            continue
        path = candidates[0]
        # A bounded tail suffices for strict 100-iteration settling. Preserve the headers.
        with path.open('rb') as stream:
            header = stream.read(65536).decode('utf-8', errors='strict')
            stream.seek(max(0, path.stat().st_size - 4 * 1024 * 1024))
            tail = stream.read().decode('utf-8', errors='strict')
        for line in header.splitlines():
            if line.startswith('#') and '\t' in line:
                columns = [c.strip() for c in line.lstrip('# ').split('\t') if c.strip()]
        for line in tail.splitlines()[-4096:]:
            if line.strip() and not line.startswith('#'):
                values = [c.strip() for c in line.split('\t')]
                try:
                    if math.isfinite(float(values[0])):
                        rows.append(values)
                except (ValueError, IndexError):
                    pass
    return columns, rows

def poll(meta, policy):
    iterations, maximum, flow, times = 0, 0.0, 0.0, []
    for monitor in meta['monitors']['residuals']:
        columns, rows = table(monitor['region'], monitor['name'])
        indices = [(i, c[:-8]) for i, c in enumerate(columns) if c.endswith('_initial') and not c.startswith('ILambda')]
        if not rows or not indices:
            return None
        row = rows[-1]
        current = float(row[0])
        if not math.isfinite(current) or current < 0 or current != int(current) or current > policy['maxIterations']:
            raise RuntimeError('Invalid steady monitor iteration')
        times.append(current)
        iterations = max(iterations, current)
        for index, field in indices:
            value = float(row[index])
            if not math.isfinite(value) or value < 0 or value > 1000:
                raise RuntimeError('Residual divergence or invalid residual')
            maximum = max(maximum, value)
            if field != 'h':
                flow = max(flow, value)
    settled = flow <= policy['maxResidual'] and iterations >= policy['windowIterations']
    for monitor in meta['monitors']['patchAverage']:
        if monitor['field'] != 'T':
            continue
        _, rows = table(monitor['region'], monitor['name'])
        if not rows:
            settled = False
            continue
        last = [float(rows[-1][0]), float(rows[-1][1])]
        before = next((row for row in reversed(rows) if float(row[0]) <= last[0] - policy['windowIterations']), None)
        if not math.isfinite(last[1]) or last[1] <= 0:
            raise RuntimeError('Invalid monitored absolute temperature')
        if before and (not math.isfinite(float(before[1])) or float(before[1]) <= 0):
            raise RuntimeError('Invalid temperature history')
        if not before or abs(last[1] - float(before[1])) >= policy['temperatureChangeK'] or max(times + [last[0]]) - min(times + [last[0]]) > 10:
            settled = False
    return {'iterations': int(iterations), 'maxResidual': maximum, 'flowResidual': flow, 'converged': settled}

def solver_log_status(path):
    """Scan large solver logs without loading them into memory (including after End)."""
    ended, problem = False, None
    normal_trap = re.compile(r'^\s*trapFpe:\s*Floating point exception trapping enabled\s*\(FOAM_SIGFPE\)\.\s*$', re.I)
    failure = re.compile(r'FOAM\s+(?:FATAL(?:\s+IO)?\s+)?ERROR|FOAM\s+FATAL|Floating point exception|\bsigFpe\b|\bnan\b|signal\s+(?:8|SIGFPE)\b', re.I)
    with path.open('r', encoding='utf-8', errors='replace') as stream:
        for line in stream:
            if line.strip() == 'End':
                ended = True
            # This is the official startup notice, not a floating-point crash. Keep
            # scanning all later lines, including MPI diagnostics emitted after End.
            if not normal_trap.fullmatch(line) and failure.search(line) and problem is None:
                problem = line.strip()[:1024]
    return {'ended': ended, 'problem': problem}

def copy_link(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(source, target)
    except OSError:
        shutil.copy2(source, target)

def copy_return(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)

def load_resident_mesh(manifest, mesh, receipt_path, retained_path):
    reference = manifest.get('residentSource')
    if reference is None and not (receipt_path or retained_path):
        return []
    if reference is None or receipt_path is None or retained_path is None:
        raise RuntimeError('Expected a verified resident-mesh reference from the runtime')
    path = safe_file(receipt_path.parent, receipt_path.name)
    with path.open('rb') as stream:
        raw = stream.read(${RESIDENT_MESH_RECEIPT_MAX_BYTES} + 1)
    if manifest['identity']['meshHash'] != reference['receiptSha256'] or not raw or len(raw) > ${RESIDENT_MESH_RECEIPT_MAX_BYTES} or hashlib.sha256(raw).hexdigest() != reference['receiptSha256']:
        raise RuntimeError('The resident mesh receipt changed before solver startup')
    receipt = json.loads(raw)
    if (receipt['format'] != 'thermal-cloud-resident-mesh-v1' or receipt['openfoam'] != 'OpenCFD-v2512'
            or receipt['jobId'] != reference['meshJobId'] or receipt['jobId'] != manifest['identity']['attempt']
            or receipt['setupFingerprint'] != manifest['identity']['fingerprint'] or receipt['quality']['passed'] is not True
            or {r['name']: (r['kind'], r['cells']) for r in receipt['regions']} !=
            {r['name']: (r['kind'], r['cells']) for r in mesh['regions']} or receipt['cells'] != mesh['cells']):
        raise RuntimeError('The resident mesh evidence differs from the approved solver configuration')
    files = receipt['files']
    for entry in files:
        relative = entry['path']
        part = safe_file(retained_path, relative)
        target = WORK / relative
        copy_return(part, target)
        if target.stat().st_size != entry['bytes'] or digest(target) != entry['sha256']:
            raise RuntimeError('The retained mesh changed while establishing the solver case')
    return files

def interrupted(signum, _frame):
    if CHILD is not None and CHILD.poll() is None:
        CHILD.terminate()
    raise RuntimeError('Run interrupted by signal ' + str(signum))

def main():
    global CHILD, CLAIMED
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cores', type=int, default=1)
    parser.add_argument('--retained-mesh', type=Path)
    parser.add_argument('--mesh-receipt', type=Path)
    args = parser.parse_args()
    if args.cores < 1 or args.cores > 4096:
        raise RuntimeError('cores must be between 1 and 4096')
    if WORK.exists() or RETURN.exists() or (ROOT / 'failure.json').exists():
        raise RuntimeError('This package was already attempted; use a fresh package for another authorized run')
    manifest_path = safe_file(ROOT, 'input-manifest.json')
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    if manifest['format'] != 'thermal-cloud-input-v1' or manifest['openfoam'] != 'OpenCFD-v2512' or manifest['solver'] != 'chtMultiRegionSimpleFoam' or manifest['stopPolicy']['kind'] != 'thermal-steady-strict-v1':
        raise RuntimeError('Unsupported cloud package contract')
    verify_inputs(manifest)
    if os.environ.get('WM_PROJECT_VERSION') not in ('2512', 'v2512'):
        raise RuntimeError('Source the OpenCFD OpenFOAM v2512 etc/bashrc first')
    required = ['foamDictionary', 'checkMesh', 'chtMultiRegionSimpleFoam']
    if args.cores > 1:
        required += ['decomposePar', 'mpirun', 'reconstructPar']
    for command in required:
        if not shutil.which(command):
            raise RuntimeError('Missing target command: ' + command)
    # Official Debian packages need not install a foamVersion executable. Inspect the
    # actual solver binary instead of assuming that optional shell utility exists.
    help_result = subprocess.run(['chtMultiRegionSimpleFoam', '-help'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=30)
    help_text = help_result.stdout
    versions = re.findall(r'(?:OpenFOAM[- ]v?|OPENFOAM=|version=v?)(\d{4})\b', help_text, re.I)
    if help_result.returncode != 0 or 'openfoam.com' not in help_text.lower() or not versions or any(value != '2512' for value in versions):
        raise RuntimeError('The actual solver build does not identify OpenCFD OpenFOAM v2512')
    version = '\n'.join(line.strip() for line in help_text.splitlines() if re.match(r'^\s*(?:Using|Build)\s*:', line, re.I))[:1024] or 'OpenCFD OpenFOAM-2512 (solver -help)'
    meta = json.loads((ROOT / 'case/.thermal/case.json').read_text(encoding='utf-8'))
    if meta['spec']['physics']['time']['kind'] != 'steady':
        raise RuntimeError('Only steady thermal cases are supported')
    WORK.mkdir()  # Exclusive single execution claim; concurrent starts cannot share a work case.
    CLAIMED = True
    # Copy mutable fields and dictionaries; hard-link immutable mesh files when possible.
    for entry in manifest['files']:
        if not entry['path'].startswith('case/'):
            continue
        source = ROOT / entry['path']
        target = WORK / entry['path'][5:]
        target.parent.mkdir(parents=True, exist_ok=True)
        if '/polyMesh/' in entry['path']:
            copy_link(source, target)
        else:
            shutil.copy2(source, target)
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    control = WORK / 'system/controlDict'
    text = control.read_text(encoding='utf-8')
    # Final fields must remain ASCII for the independent local field reader.
    if not re.search(r'\bwriteFormat\s+ascii\s*;', text):
        raise RuntimeError('Expected native ASCII writeFormat')
    if not re.search(r'\btype\s+abort\s*;', text) or '$FOAM_CASE/STOP' not in text:
        raise RuntimeError('The native writeNow STOP function is missing')
    mesh = json.loads((ROOT / 'case/.thermal/mesh.json').read_text(encoding='utf-8'))
    if sorted(region['name'] for region in mesh['regions']) != sorted(region['name'] for region in manifest['regions']):
        raise RuntimeError('Solver mesh regions differ from the approved inputs')
    resident_files = load_resident_mesh(manifest, mesh, args.mesh_receipt, args.retained_mesh)
    run(['checkMesh', '-allRegions', '-allTopology', '-allGeometry'], 'log.checkMesh')
    strict_mesh_checks(WORK / 'log.checkMesh', mesh['regions'])
    if args.cores > 1:
        for path in [WORK / 'system/decomposeParDict'] + [WORK / 'system' / region['name'] / 'decomposeParDict' for region in manifest['regions']]:
            value = path.read_text(encoding='utf-8')
            value, count = re.subn(r'(\bnumberOfSubdomains\s+)\d+(\s*;)', lambda match: match[1] + str(args.cores) + match[2], value)
            if count != 1:
                raise RuntimeError('Invalid decomposition dictionary')
            path.write_text(value, encoding='utf-8')
        run(['decomposePar', '-allRegions', '-force', '-time', '0'], 'log.decomposePar')
    run_id = 'cloud-' + manifest['handoffId'] + '@' + str(int(time.time() * 1000))
    command = ['chtMultiRegionSimpleFoam']
    if args.cores > 1:
        command = ['mpirun', '-np', str(args.cores)] + command + ['-parallel']
    settled = False
    facts = None
    stop_requested_at = None
    measurements = SolverMeasurements()
    with (WORK / 'log.solver').open('wb') as out:
        CHILD = subprocess.Popen(command, cwd=WORK, stdout=out, stderr=subprocess.STDOUT)
        try:
            while CHILD.poll() is None:
                measurements.sample(CHILD.pid)
                facts = poll(meta, manifest['stopPolicy'])
                if facts and facts['converged'] and not settled:
                    settled = True
                    (WORK / 'STOP').touch()
                    stop_requested_at = time.monotonic()
                if stop_requested_at is not None and time.monotonic() - stop_requested_at > 120:
                    raise RuntimeError('Solver did not honor the native writeNow STOP request')
                time.sleep(1)
        except BaseException:
            CHILD.terminate()
            try:
                CHILD.wait(timeout=15)
            except subprocess.TimeoutExpired:
                CHILD.kill()
                CHILD.wait()
            raise
        code = CHILD.wait()
    resource_usage = measurements.finish()
    facts = poll(meta, manifest['stopPolicy'])
    log_status = solver_log_status(WORK / 'log.solver')
    if code != 0 or not log_status['ended'] or log_status['problem']:
        raise RuntimeError('Solver failed or did not exit normally; inspect work-case/log.solver' + (': ' + log_status['problem'] if log_status['problem'] else ''))
    if not facts or not facts['converged']:
        raise RuntimeError('Iteration limit reached before the strict steady convergence policy passed')
    if args.cores > 1:
        run(['reconstructPar', '-allRegions', '-latestTime'], 'log.reconstructPar')
    times = [path for path in WORK.iterdir() if path.is_dir() and re.fullmatch(r'(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?', path.name) and float(path.name) > 0]
    if not times:
        raise RuntimeError('No positive reconstructed final time')
    final = max(times, key=lambda path: float(path.name))
    if float(final.name) < facts['iterations'] or float(final.name) - facts['iterations'] > 10:
        raise RuntimeError('Final reconstructed time does not match the convergence evidence')
    for region in manifest['regions']:
        for initial in (ROOT / 'case/0' / region['name']).iterdir():
            if not initial.is_file():
                continue
            field = final / region['name'] / initial.name
            if not field.is_file():
                raise RuntimeError('Missing reconstructed field: ' + region['name'] + '/' + initial.name)
            with field.open('rb') as stream:
                header = stream.read(65536)
            if not re.search(rb'\bformat\s+ascii\s*;', header):
                raise RuntimeError('Missing or non-ASCII reconstructed final field: ' + region['name'] + '/' + initial.name)
    verify_inputs(manifest)
    record = {'runId': run_id, 'caseDir': '.', 'state': 'converged', 'iterations': facts['iterations'], 'maxResidual': facts['maxResidual'], 'flowResidual': facts['flowResidual'], 'converged': True, 'cores': args.cores}
    write_json(WORK / '.thermal/run.json', record)
    # Publish through a private staging directory. No processor folders or prior times are returned.
    staging = ROOT / '.return-partial'
    if staging.exists():
        raise RuntimeError('A partial return already exists; preserve its evidence and use a fresh package')
    staging.mkdir()
    for entry in manifest['files']:
        copy_return(ROOT / entry['path'], staging / entry['path'])
    for entry in resident_files:
        target = staging / 'case' / entry['path']
        copy_return(WORK / entry['path'], target)
        if target.stat().st_size != entry['bytes'] or digest(target) != entry['sha256']:
            raise RuntimeError('The solved mesh does not match the retained input')
    copy_return(manifest_path, staging / 'input-manifest.json')
    for source in [final, WORK / 'postProcessing']:
        if not source.is_dir():
            raise RuntimeError('Missing final fields or monitor evidence')
        for path in source.rglob('*'):
            if path.is_symlink():
                raise RuntimeError('Linked result file')
            if path.is_file():
                copy_return(path, staging / 'case' / path.relative_to(WORK))
    copy_return(WORK / '.thermal/run.json', staging / 'case/.thermal/run.json')
    for path in WORK.glob('log.*'):
        copy_return(path, staging / 'case' / path.name)
    for path in (WORK / 'system').rglob('*'):
        if path.is_file():
            copy_return(path, staging / 'execution/system' / path.relative_to(WORK / 'system'))
    files = []
    for path in sorted(staging.rglob('*')):
        if path.is_file():
            files.append({'path': str(path.relative_to(staging)).replace(os.sep, '/'), 'bytes': path.stat().st_size, 'sha256': digest(path), 'executable': bool(path.stat().st_mode & 0o111)})
    result = {'format': 'thermal-cloud-result-v1', 'handoffId': manifest['handoffId'], 'inputFingerprint': manifest['inputFingerprint'], 'identity': manifest['identity'], 'runId': run_id, 'state': 'converged', 'finalTime': final.name, 'files': files, 'environment': {'openfoam': 'OpenCFD-v2512', 'foamVersion': version, 'platform': platform.system() + '-' + platform.machine(), 'cores': args.cores, 'python': platform.python_version()}, 'finishedAt': now(), 'resourceUsage': resource_usage}
    if 'residentSource' in manifest:
        result['residentSource'] = manifest['residentSource']
    write_json(staging / 'result-manifest.json', result)
    staging.rename(RETURN)
    print('Completed. Bring back the entire return/ directory for independent local validation.')
    print('Optional single download: tar -czf thermal-cloud-return.tar.gz return')

if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        if CHILD is not None and CHILD.poll() is None:
            CHILD.terminate()
        # Never replace prior evidence or publish a successful result on failure.
        failure = ROOT / 'failure.json'
        if not failure.exists() and not RETURN.exists() and (CLAIMED or not WORK.exists()):
            try:
                write_json(failure, {'state': 'failed', 'message': str(error), 'finishedAt': now()})
            except OSError:
                pass
        print('FAILED: ' + str(error), file=sys.stderr)
        sys.exit(1)
`;
}
