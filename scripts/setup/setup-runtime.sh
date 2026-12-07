#!/usr/bin/env bash
# Installs every runtime the app needs into <home>/runtime, with downloads
# cached and checksum-verified in <home>/cache/downloads. Nothing is written
# outside <home>; no root needed.
#
#   scripts/setup/setup-runtime.sh <home>
#
# <home> is the app's isolated folder (THERMAL_HOME). See requirements.md.
set -euo pipefail

HOME_DIR=${1:?usage: setup-runtime.sh <home>}
mkdir -p "$HOME_DIR"
abs=$(cd "$HOME_DIR" && pwd)
# OpenFOAM strips whitespace and quotes from case paths and then cannot find the case.
case "$abs" in
	*[[:space:]\'\"]*)
		echo "The app folder's path contains spaces or quotes: $abs" >&2
		echo "OpenFOAM cannot run cases there. Choose a folder without them, e.g. ~/ThermalSim." >&2
		exit 1
		;;
esac
here=$(cd "$(dirname "$0")" && pwd)

"$here/python.sh" "$HOME_DIR"
case "$(uname -s)" in
	Linux)
		"$here/linux/openfoam.sh" "$HOME_DIR"
		"$here/linux/gmsh.sh" "$HOME_DIR"
		"$here/linux/calculix.sh" "$HOME_DIR"
		;;
	Darwin)
		zsh "$here/macos/setup.sh" "$HOME_DIR"
		;;
	*)
		echo "unsupported OS: $(uname -s)" >&2
		exit 1
		;;
esac
"$HOME_DIR/runtime/python/bin/python3" -I -B "$here/cad-runtime.py" "$HOME_DIR"
"$HOME_DIR/runtime/python/bin/python3" -I -B "$here/numeric-runtime.py" "$HOME_DIR"
echo "==> All runtimes installed under $HOME_DIR/runtime"
