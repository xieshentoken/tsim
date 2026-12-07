#!/usr/bin/env bash
# Builds, meshes and runs a spec by hand (for engine development).
# Usage: scripts/dev/run-case.sh <spec.json> <caseDir>
set -euo pipefail
spec=$1; dir=$2
root=$(cd "$(dirname "$0")/../.." && pwd)
rm -rf "$dir"
node "$root/scripts/build-case.ts" "$spec" "$dir"
cd "$dir"
set +u; . "${THERMAL_OPENFOAM_ENV:-$HOME/.local/openfoam-root/openfoam-env.sh}" >/dev/null 2>&1 || true; set -u
blockMesh > log.blockMesh 2>&1
rm -rf 0 && cp -r 0.orig 0
splitMeshRegions -cellZones -overwrite > log.splitMeshRegions 2>&1
chtMultiRegionSimpleFoam > log.solver 2>&1 || { tail -30 log.solver; exit 1; }
echo "done: $(grep -c '^Time =' log.solver) iterations"
