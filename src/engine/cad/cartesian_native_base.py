"""Build a source-bound, single-fluid Cartesian base for native refinement.

The core has uniform spacing, with bounded grading towards the enclosure.
Thin source bodies do not introduce tiny tensor planes across the whole box;
their resolution must come from subsequent, explicitly bounded refinement.
"""
import argparse
import json
import math
import os
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cartesian_region_writer import export_region, star_components, write_dictionary
import numpy as np


def graded_axis(lower, upper, body_lower, body_upper, spacing, growth, max_aspect):
    if not lower < body_lower <= body_upper < upper:
        raise ValueError('The enclosure must strictly contain the CAD inventory')
    lo, hi = max(lower, body_lower - spacing), min(upper, body_upper + spacing)
    core = np.linspace(lo, hi, max(1, math.ceil((hi - lo) / spacing)) + 1)

    def shell(pad):
        if pad == 0:
            return np.empty(0)
        widths, total, width = [], 0., spacing
        while total < pad:
            widths.append(width)
            total += width
            # Normalising the final shell can shrink its first interval by
            # up to one grading factor. Leave that margin in the width cap.
            width = min(width * growth, spacing * max_aspect / growth)
        return np.asarray(widths) * (pad / total)

    left = lo - np.cumsum(shell(lo - lower))
    right = hi + np.cumsum(shell(upper - hi))
    axis = np.r_[left[::-1], core, right]
    axis[0], axis[-1] = lower, upper
    return axis


def create_base(job, case, spacing, growth=1.25, max_aspect=8.):
    if not math.isfinite(spacing) or spacing <= 0 or not 1 < growth <= 2 or not 1 <= max_aspect <= 100:
        raise ValueError('Invalid base spacing, grading, or maximum aspect ratio')
    if case.exists() and any(case.iterdir()):
        raise FileExistsError('Refuse to replace a nonempty native base case')
    bounds = np.asarray([[*b['minMm'], *b['maxMm']] for b in job['inventory']], dtype=np.float64)
    enclosure = np.asarray([job['enclosure'][k] for k in ('min', 'max')], dtype=np.float64) * 1000
    if bounds.ndim != 2 or bounds.shape[1] != 6 or not np.isfinite(bounds).all() or not np.isfinite(enclosure).all():
        raise ValueError('Invalid inspected source or enclosure bounds')
    axes = [graded_axis(enclosure[0, i], enclosure[1, i], bounds[:, i].min(), bounds[:, i+3].max(), spacing, growth, max_aspect) for i in range(3)]
    widths = [np.diff(a) for a in axes]
    ratio = max(w.max() for w in widths) / min(w.min() for w in widths)
    if ratio > max_aspect * (1 + 1e-10):
        raise ValueError(f'Base cell aspect ratio {ratio:g} exceeds configured {max_aspect:g}; adjust enclosure or base spacing')
    shape = tuple(len(a) - 1 for a in axes)
    cells = math.prod(shape)
    if cells > job['maxCells']:
        raise ValueError(f'Base cells {cells} exceed explicit hard budget {job["maxCells"]}')
    case.mkdir(parents=True, exist_ok=True)
    region = job.get('fluidRegion', 'air')
    external = {side: side.lower() for side in ('xMin', 'xMax', 'yMin', 'yMax', 'zMin', 'zMax')}
    external.update({p['side']: p['name'] for p in job.get('patches', []) if p.get('kind') == 'domainFace'})
    stats = export_region(case, np.zeros(shape, dtype=np.uint8), axes, 0, [region], external, *star_components())
    shutil.move(str(case / 'constant' / region / 'polyMesh'), str(case / 'constant/polyMesh'))
    (case / 'constant' / region).rmdir()
    write_dictionary(case / 'system/controlDict', 'application checkMesh; startFrom startTime; startTime 0; stopAt endTime; endTime 1; deltaT 1; writeControl timeStep; writeInterval 1; writePrecision 17;')
    write_dictionary(case / 'system/fvSchemes', 'ddtSchemes {default steadyState;} gradSchemes {default Gauss linear;} divSchemes {default none;} laplacianSchemes {default none;} interpolationSchemes {default linear;} snGradSchemes {default corrected;}')
    write_dictionary(case / 'system/fvSolution', 'solvers {}')
    report = dict(schemaVersion=1, status='native-base-only', sourceHash=job['sourceHash'], settingsSha256=job.get('settingsSha256'),
                  spacingMm=spacing, grading=growth, maxAspect=max_aspect, measuredAspect=ratio,
                  dimensions=shape, cells=cells, geometryAccepted=False, materialRegionsAssigned=False, **{k: v for k, v in stats.items() if k != 'cells'})
    (case / 'native-base.json').write_text(json.dumps(report, indent=2))
    np.savez_compressed(case / 'native-base-axes.npz', x=axes[0], y=axes[1], z=axes[2])
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--job', type=Path, required=True)
    parser.add_argument('--case', type=Path, required=True)
    parser.add_argument('--spacing-mm', type=float, required=True)
    parser.add_argument('--growth', type=float, default=1.25)
    parser.add_argument('--max-aspect', type=float, default=8.)
    args = parser.parse_args()
    print(json.dumps(create_base(json.loads(args.job.read_text()), args.case, args.spacing_mm, args.growth, args.max_aspect)), flush=True)
