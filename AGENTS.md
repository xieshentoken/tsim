# Project instructions

## Permanently retained GUI rollback version

The user explicitly requested on 2026-10-31 that the original GUI before the
Impeccable workbench redesign must be kept and must not be deleted later.

- Preserve `backups/gui-20261031-original/` permanently, including its archive,
  manifest and retention instructions. Do not delete, overwrite, prune, move or
  replace it during cleanup, packaging, refactoring or future GUI work unless the
  user explicitly authorizes changing this retention requirement.
- The archive and manifest are read-only intentionally. Do not remove that
  protection as a maintenance shortcut.
- See `backups/gui-20261031-original/KEEP.md` for verification and rollback scope.
- GUI changes must preserve simulation data, history, model configuration,
  confirmation gates and solver behavior. The approved image is a composition
  reference; its generated 3D geometry and illustrative values are not data.

