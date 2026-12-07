"""Run real OpenFOAM mesh checks only; never initialize or run a heat solver."""
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
from uuid import uuid4
from local_junction_contract import digest
from local_junction_process import run


def check(directory, regions, *, retain_case=False):
    directory = Path(directory)
    expected = digest(directory/'mesh-si.msh')
    if any(character.isspace() for character in str(directory)):
        # OpenFOAM rejects whitespace even in correctly shell-quoted fileName
        # arguments. Stage only the candidate MSH in a separate safe work case.
        temporary_root = '/private/tmp' if Path('/private/tmp').is_dir() else None
        with tempfile.TemporaryDirectory(prefix='junction-native-', dir=temporary_root) as temporary:
            work = Path(temporary)
            if any(character.isspace() for character in str(work)):
                raise ValueError('A whitespace-free native mesh-check work directory is required.')
            shutil.copyfile(directory/'mesh-si.msh', work/'mesh-si.msh')
            if digest(work/'mesh-si.msh') != expected:
                raise ValueError('The candidate mesh changed while staging the native check.')
            result = _check_here(work, regions)
            history = directory/'native-check-history'/uuid4().hex
            for name in ('native-run.log', 'native-check.sh', 'log.import', 'log.combined', 'log.split', 'log.allRegions'):
                if not (work/name).exists():
                    continue
                if (directory/name).exists():
                    history.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(directory/name, history/name)
                shutil.copyfile(work/name, directory/name)
            for row in result.get('regions', []):
                row['log'] = str(directory/Path(row['log']).name)
            if result.get('log'):
                result['log'] = str(directory/Path(result['log']).name)
            result.update(stagedForWhitespace=True, nativeWorkingDirectoryRetained=False, checkedMshSha256=expected)
            if retain_case and (work/'constant/polyMesh/points').is_file():
                # Retain the actual checked CASE for review/recalculation. Never
                # overwrite a caller's existing CASE directories.
                for name in ('constant', 'system', '0'):
                    if (work/name).is_dir():
                        shutil.copytree(work/name, directory/name)
                result.update(nativeWorkingDirectoryRetained=True, nativeCaseDir=str(directory))
    else:
        result = _check_here(directory, regions)
        result.update(stagedForWhitespace=False, checkedMshSha256=expected)
    if digest(directory/'mesh-si.msh') != expected:
        result.update(status='blocked', reason='The candidate mesh changed during its native check.')
    return result


def _check_here(directory, regions):
    launcher = os.environ.get('THERMAL_OPENFOAM_LAUNCHER')
    configured = os.environ.get('THERMAL_OPENFOAM_BASHRC') or os.environ.get('THERMAL_OPENFOAM_ENV')
    if launcher and (not Path(launcher).is_absolute() or not Path(launcher).is_file()):
        return {'status': 'not-run', 'reason': 'The configured OpenFOAM launcher does not exist.'}
    if not configured and not launcher:
        return {'status': 'not-run', 'reason': 'THERMAL_OPENFOAM_BASHRC is not configured.'}
    bashrc = Path(configured) if configured else None
    if bashrc and (not bashrc.is_absolute() or not bashrc.is_file()):
        return {'status': 'not-run', 'reason': 'The configured OpenFOAM bashrc does not exist.'}
    system = directory/'system'
    system.mkdir()
    header = 'FoamFile { version 2.0; format ascii; class dictionary; object %s; }\n'
    (system/'controlDict').write_text(header % 'controlDict' + 'application checkMesh; startFrom startTime; startTime 0; stopAt endTime; endTime 1; deltaT 1; writeControl timeStep; writeInterval 1; writePrecision 17;\n')
    (system/'fvSchemes').write_text(header % 'fvSchemes' + '\n'.join([
        'ddtSchemes { default steadyState; }', 'gradSchemes { default Gauss linear; }',
        'divSchemes { default none; }', 'laplacianSchemes { default Gauss linear corrected; }',
        'interpolationSchemes { default linear; }', 'snGradSchemes { default corrected; }']))
    (system/'fvSolution').write_text(header % 'fvSolution' + 'solvers {}\n')
    (directory/'constant').mkdir(exist_ok=True)
    fluid_regions = [region for region in regions if region == 'air']
    solid_regions = [region for region in regions if region != 'air']
    (directory/'constant/regionProperties').write_text(header % 'regionProperties'
        + 'regions (fluid (' + ' '.join(fluid_regions) + ') solid (' + ' '.join(solid_regions) + '));\n')
    # Job strings are positional shell parameters, never shell source text.
    script = '''set -e
cd "$1"
gmshToFoam -case "$1" "$1/mesh-si.msh" >log.import 2>&1
checkMesh -case "$1" -allTopology -allGeometry >log.combined 2>&1
splitMeshRegions -case "$1" -cellZonesOnly -overwrite >log.split 2>&1
shift
# The native splitter deliberately writes no named mesh for one region. Copy
# the unchanged whole mesh only after its log proves a single matching zone.
if [ "$#" -eq 1 ] && [ ! -d "constant/$1/polyMesh" ]; then
  grep -Eq '^Number of regions:[[:space:]]*1$' log.split
  awk -v expected="$1" '$1 == "0" && $2 == "(0)" && $3 == expected { found=1 } END { exit !found }' log.split
  mkdir -p "constant/$1"
  cp -R constant/polyMesh "constant/$1/polyMesh"
fi
for region in "$@"; do
  mkdir -p "system/$region"
  cp system/fvSchemes system/fvSolution "system/$region/"
done
checkMesh -case "$PWD" -allRegions -allTopology -allGeometry >log.allRegions 2>&1
'''
    script_file = directory/'native-check.sh'
    script_file.write_text(script)
    arguments = [str(directory), *regions]
    if launcher:
        command = shlex.join(['/bin/bash', str(script_file), *arguments])
        argv = [launcher, '-c', command]
    else:
        argv = ['/bin/bash', '-c', 'junction_env_script=$1; shift; junction_task_command=("$@"); set --; source "$junction_env_script" >/dev/null 2>&1; exec /bin/bash "${junction_task_command[@]}"',
                'junction-check', str(bashrc), str(script_file), *arguments]
    with (directory/'native-run.log').open('w') as log:
        try:
            completed = run(argv, stdout=log, stderr=subprocess.STDOUT, timeout=300, check=False, cwd=directory)
        except subprocess.TimeoutExpired:
            return {'status': 'blocked', 'reason': 'Native mesh checks exceeded 300 seconds.'}
    if not (directory/'log.import').is_file():
        launcher_log = directory/'native-run.log'
        message = launcher_log.read_text(errors='replace')
        reason = ('OpenFOAM could not mount its runtime volume.' if 'Failed to mount the OpenFOAM' in message
                  else 'The OpenFOAM runtime did not start mesh import.')
        return {'status': 'not-run', 'reason': reason, 'exitCode': completed.returncode,
                'combinedPassed': False, 'regions': [], 'log': str(launcher_log)}
    rows = []
    all_path = directory/'log.allRegions'
    all_content = all_path.read_text(errors='replace') if all_path.exists() else ''
    for region in regions:
        sections = re.split(r'\nMesh stats\s+', all_content)
        content = next((section for section in sections[1:] if section.splitlines()[0].strip(" :'\"") == region), '')
        if not content:
            continue
        failures = [line.strip() for line in content.splitlines()
                    if '***' in line or re.search(r'Failed \d+ mesh checks|FOAM FATAL', line)]
        passed = bool(re.search(r'^Mesh OK\.', content, re.M)) and not failures
        rows.append({'region': region, 'passed': passed, 'failures': failures, 'log': str(all_path)})
    combined = (directory/'log.combined').read_text(errors='replace') if (directory/'log.combined').exists() else ''
    passed = completed.returncode == 0 and len(rows) == len(regions) and all(row['passed'] for row in rows) and bool(re.search(r'^Mesh OK\.', combined, re.M))
    return {'status': 'passed' if passed else 'blocked', 'exitCode': completed.returncode,
            'combinedPassed': bool(re.search(r'^Mesh OK\.', combined, re.M)), 'regions': rows,
            'command': 'checkMesh -allTopology -allGeometry (combined and each material region)',
            'log': str(directory/'native-run.log')}
