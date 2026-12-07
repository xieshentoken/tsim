#!/usr/bin/env bash
# Installs a standalone CPython into <home>/runtime/python (macOS and Linux).
# The geometry worker runs on it, so the app never depends on a system Python.
#
#   scripts/setup/python.sh <home>
set -euo pipefail

# Absolute path without GNU realpath -m, which macOS does not have.
mkdir -p "${1:?usage: python.sh <home>}"
HOME_DIR=$(cd "$1" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
. "$here/versions.env"

case "$(uname -s)-$(uname -m)" in
	Darwin-arm64) triple=aarch64-apple-darwin ;;
	Linux-aarch64) triple=aarch64-unknown-linux-gnu ;;
	Linux-x86_64) triple=x86_64-unknown-linux-gnu ;;
	*) echo "unsupported platform: $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac
sha_var="PYTHON_SHA256_${triple//-/_}"
file="cpython-$PYTHON_VERSION+$PYTHON_RELEASE-$triple-install_only.tar.gz"
url="https://github.com/astral-sh/python-build-standalone/releases/download/$PYTHON_RELEASE/${file//+/%2B}"
DL="$HOME_DIR/cache/downloads"
mkdir -p "$DL" "$HOME_DIR/runtime"

echo "==> Python $PYTHON_VERSION ($triple)"
if [ ! -f "$DL/$file" ]; then
	curl -sSfL --retry 3 -o "$DL/$file.part" "$url" && mv "$DL/$file.part" "$DL/$file"
fi
(cd "$DL" && echo "${!sha_var}  $file" | shasum -a 256 -c --quiet -)
# The archive's top-level folder is python/.
tar -xzf "$DL/$file" -C "$HOME_DIR/runtime"
"$HOME_DIR/runtime/python/bin/python3" -I -c "import sys; print('==> Python ready:', sys.executable, sys.version.split()[0])"
