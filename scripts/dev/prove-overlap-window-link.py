"""Recheck two bound source-overlap windows and prove only their finite connection."""
import argparse
import json
import os
from pathlib import Path
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-step', required=True, type=Path)
    parser.add_argument('--source-brep', required=True, type=Path)
    parser.add_argument('--first-proof', required=True, type=Path)
    parser.add_argument('--second-proof', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    if not args.output.is_absolute() or args.output.exists():
        raise ValueError('Use a new absolute output path; source and earlier evidence are never overwritten.')
    runtime = os.environ.get('THERMAL_OCP_PYTHON_DIR') or str(next((Path.home() / 'ThermalSim/runtime/ocp').glob('*/python')))
    sys.path[:0] = [runtime, str(Path(__file__).resolve().parents[2] / 'src/engine/cad')]
    from overlap_component_trace import prove_window_link
    result = prove_window_link(args.source_brep, json.loads(args.first_proof.read_text()),
                               json.loads(args.second_proof.read_text()), source_step=args.source_step)
    with args.output.open('x') as stream:
        json.dump(result, stream, indent=2)
    print(json.dumps({key: result[key] for key in ('connectedWithinCertifiedUnion', 'componentEnclosed',
                      'sharedProjectedAreaLowerMm2', 'sharedOverlapVolumeLowerMm3', 'engineeringAccepted')}))


if __name__ == '__main__':
    main()
