#!/bin/zsh
# Shared Finder entry point; paths are relative to this checkout.
set -eu
APP_ROOT="${0:A:h:h}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  print -u2 '找不到 Node.js，请先安装 Node.js 22.18 或更新版本。'
  if [[ -t 0 ]]; then read -r '?按回车关闭…'; fi
  exit 1
fi
if ! node "$APP_ROOT/scripts/app-command.mjs" "$1"; then
  if [[ -t 0 ]]; then read -r '?操作失败，按回车关闭…'; fi
  exit 1
fi
