"""Bounded, source-bound inputs for an isolated three-material CAD candidate."""
import hashlib
import math
import re
from pathlib import Path


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def finite_vector(value, count):
    return (isinstance(value, list) and len(value) == count
            and all(type(v) in (int, float) and math.isfinite(v) for v in value))


def validate(job):
    if not isinstance(job, dict):
        raise ValueError('The local junction job must be a JSON object.')
    if job.get('method', 'exact') not in ('exact', 'source-ray-cartesian'):
        raise ValueError('Unknown local junction candidate method.')
    if job.get('meshMethod', 'tetra-median') not in ('tetra-median', 'transfinite'):
        raise ValueError('Unknown local junction native mesh method.')
    if type(job.get('subcellGasResistance', False)) is not bool:
        raise ValueError('subcellGasResistance must be a boolean.')
    if type(job.get('repairSharedPcurves', False)) is not bool:
        raise ValueError('repairSharedPcurves must be a boolean.')
    if job.get('subcellGasResistance') and job.get('method', 'exact') != 'source-ray-cartesian':
        raise ValueError('Subcell gas resistance is available only for the separate approximate candidate method.')
    levels = job.get('approximationLevels')
    if levels is not None and (not isinstance(levels, list) or not 1 <= len(levels) <= 4
            or any(type(n) is not int or not 4 <= n <= 64 for n in levels) or levels != sorted(set(levels))):
        raise ValueError('approximationLevels must contain one to four increasing integers from 4 to 64.')
    source = Path(job['file'])
    if not source.is_absolute() or not source.is_file() or source.is_symlink():
        raise ValueError('The source must be an absolute regular STEP file.')
    expected = job['sourceSha256']
    if not isinstance(expected, str) or not re.fullmatch('[0-9a-f]{64}', expected) or digest(source) != expected:
        raise ValueError('The source STEP does not match its inspected SHA-256.')
    indices = job['bodyIndices']
    if (not isinstance(indices, list) or len(indices) != 2
            or any(type(i) is not int or i < 0 for i in indices) or len(set(indices)) != 2):
        raise ValueError('Select exactly two distinct source body indices.')
    names = job['regionNames']
    if (not isinstance(names, list) or len(names) != 2
            or any(not isinstance(n, str) or not re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,79}', n)
                   or n == 'air' for n in names) or len(set(names)) != 2):
        raise ValueError('Two distinct assigned region names are required.')
    limits = job['boundsMm']
    if not finite_vector(limits, 6) or any(limits[i] >= limits[i+3] for i in range(3)):
        raise ValueError('boundsMm must contain six finite ordered millimetre coordinates.')
    widths = [limits[i+3]-limits[i] for i in range(3)]
    if min(widths) < 0.01 or max(widths) > 50:
        raise ValueError('A local crop must measure between 0.01 and 50 mm on every axis.')
    if job.get('overlapOwnerBodyIndex') not in indices:
        raise ValueError('Explicit overlap ownership must select one of the two bodies.')
    size = job.get('meshSizeMm')
    if type(size) not in (int, float) or not math.isfinite(size) or not min(widths)/500 <= size <= min(widths)/2:
        raise ValueError('meshSizeMm is outside the bounded local meshing range.')
    if job.get('method') == 'source-ray-cartesian' and levels is None and math.ceil(min(widths)/size) > 64:
        raise ValueError('The requested approximate spacing exceeds 64 source cells per axis; choose a coarser spacing or explicit approximationLevels.')
    witnesses = job.get('gapWitnesses')
    if not isinstance(witnesses, list) or not 1 <= len(witnesses) <= 1000:
        raise ValueError('Supply between one and 1000 independent positive-air-gap witnesses.')
    for row in witnesses:
        if not isinstance(row, dict):
            raise ValueError('Each positive-gap or material witness must be a JSON object.')
        point = row.get('pointMm')
        if (not finite_vector(point, 3) or row.get('expectedRegion') not in ['air', *names]
                or any(not limits[i] < point[i] < limits[i+3] for i in range(3))):
            raise ValueError('Every witness must name an assigned region and lie strictly inside the crop.')
    if not any(row['expectedRegion'] == 'air' for row in witnesses):
        raise ValueError('At least one positive-air-gap witness is required.')
    conductivities = job.get('conductivitiesWPerMK')
    if conductivities is not None and (not isinstance(conductivities, dict)
            or set(conductivities) != {'air', *names}
            or any(type(k) not in (int, float) or not math.isfinite(k) or k <= 0 for k in conductivities.values())):
        raise ValueError('conductivitiesWPerMK must supply positive finite values for air and both selected assigned regions.')
    directory = Path(job['candidateDir'])
    if (not directory.is_absolute() or directory.is_symlink() or directory.exists()
            or not directory.parent.is_dir()):
        raise ValueError('candidateDir must be a new absolute directory under an existing parent.')
    directory.mkdir(mode=0o700)
    return source, directory
