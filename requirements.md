# Requirements

Everything ThermalSim needs besides its own code, with where to get it. All of
it installs **inside the app's folder**; nothing goes into system locations and
no administrator rights are needed.

The exact versions and checksums live in
[`scripts/setup/versions.env`](scripts/setup/versions.env). One command
downloads, verifies and installs everything:

```sh
scripts/setup/setup-runtime.sh /path/to/ThermalSim
```

## Platforms and hardware

| Platform | Status |
|---|---|
| macOS 14 Sonoma or later, Apple Silicon (arm64) | Target platform. Setup script written; **not yet tested on a Mac** |
| Ubuntu 24.04, arm64 | Tested (the development machine) |
| Ubuntu 24.04, x86_64 | Same packages; expected to work, not tested |
| Windows | Not supported |

- **Memory:** 32 GB recommended, which allows a few million cells. 16 GB is enough for the tutorials and small parts. A local AI model, if used, shares this memory with the solver; the app checks before each run.
- **Disk:** about 0.7 GB for the runtimes, 0.2–0.4 GB of cached downloads, plus the projects themselves (a case is typically 10 MB–2 GB).
- **Network:** needed for the one-time setup and for cloud AI models. The app sends no telemetry.

## The app folder

```
ThermalSim/                  ← copy this folder to move the whole installation
├─ ThermalSim.app            the app (Linux: the app's folder)
├─ runtime/
│  ├─ OpenFOAM-v2512.app     macOS     ┐
│  ├─ openfoam/              Linux     ┘ OpenFOAM
│  ├─ gmsh/                  gmsh + its Python API, gmsh-env.sh
│  └─ python/                standalone Python 3.12
├─ data/
│  ├─ agent/                 AI settings: models.json, auth.json (API keys), sessions
│  ├─ electron/              window profile, caches, logs, crash reports
│  ├─ home/                  HOME for OpenFOAM, gmsh and Python
│  ├─ materials.json         the user's own material library (Materials panel), for all projects
│  ├─ calibration.json       this computer's measured solver speed
│  └─ tmp/
├─ projects/                 one folder per project: CAD files, cases, results
└─ cache/downloads/          the verified downloads, reusable offline
```

The app finds this folder from its own location. Set `THERMAL_HOME` to use a
different one.

**The folder's path must not contain spaces or quotes.** OpenFOAM strips those
characters from case paths and then cannot find the case. `~/ThermalSim` works;
`~/Documents/Claude Code Desktop/ThermalSim` does not. The setup script refuses
such a folder, and the app shows a warning instead of failing at the first
mesh. Non-ASCII letters and `;` are fine.

## 1. Runtime software (installed into `runtime/`)

### OpenFOAM v2512 (ESI, openfoam.com): required

Runs the meshing (`blockMesh`, `gmshToFoam`, `splitMeshRegions`, `checkMesh`),
the solver (`chtMultiRegionSimpleFoam`) and the result export (`foamToVTK`).
The case templates are verified against **v2512**. v2606 is probably compatible
but untested.

**macOS: OpenFOAM.app** (ESI OpenFOAM built for macOS by Gabriel Gerlero, GPL-3.0)

| | |
|---|---|
| Release | [v2.2.3](https://github.com/gerlero/openfoam-app/releases/tag/v2.2.3) |
| File | `openfoam2512-app-arm64.zip` (257 MB) |
| SHA-256 | `e1bf2c1b58a6d125199d34b78dbf1372984210381edbc62812be4b8d6c8d97f1` |
| Install | unzip into `runtime/`, which gives `runtime/OpenFOAM-v2512.app` |

- The app is not notarized. If you download it with a browser, clear the
  quarantine flag: `xattr -dr com.apple.quarantine runtime/OpenFOAM-v2512.app`.
  The setup script uses `curl`, which sets no flag.
- While running it mounts its read-only OpenFOAM disk image at
  `/Volumes/OpenFOAM-v2512`.
- macOS file systems ignore letter case. The app's field names never differ
  only by case, so cases run on a normal disk.

**Linux: ESI's Ubuntu packages**, unpacked without root into `runtime/openfoam`

| Package | Source |
|---|---|
| `openfoam2512_2512.0-2_<arch>.deb` | https://dl.openfoam.com/repos/deb (redirects to SourceForge) |
| `openfoam2512-common_2512.0-2_all.deb` | same |

Checksums come from the repository's `Packages.gz` index, which is kept in the
download cache. OpenFOAM also needs these Ubuntu 24.04 packages, fetched from
ports.ubuntu.com (arm64) or archive.ubuntu.com (x86_64) and verified against
apt's SHA-512: `libboost-system1.83.0`, `libopenmpi3t64`, `openmpi-bin` (for
`mpirun`: parallel runs), `libptscotch-7.0`, `libscotch-7.0`, and those of their
dependencies a minimal system lacks. Ubuntu normally links `mpirun` through
update-alternatives, which a non-root unpack skips, so the setup script adds the
`mpirun` link itself and sets `OPAL_PREFIX`/`PMIX_INSTALL_PREFIX` for the
relocated Open MPI. On the
development machine those were `libatomic1`, `libevent-pthreads-2.1-7t64`,
`libfabric1`, `libhwloc15`, `libhwloc-plugins`, `libmunge2`, `libpciaccess0`,
`libpmix2t64`, `librdmacm1t64`, `libucx0`, `libxnvctrl0` and
`ocl-icd-libopencl1`.

**Parallel runs.** The app measures the solver speed once per computer (a 3D
benchmark of about 56,000 cells, about a minute) and starts a 2-process test run
with `mpirun`. If that works, solves use all performance cores; if it does not,
or `mpirun` is missing, runs use one core and the mesh options say so. On macOS
the app relies on the `mpirun` inside OpenFOAM.app; no separate MPI is
installed.

These are expected from the base system: `libc6`, `libstdc++6`, `libgcc-s1`,
`zlib1g`, `libgmp10`, `libmpfr6`, `libfftw3-double3`, `libreadline8t64`,
`libgomp1`.

### gmsh with OpenCASCADE and its Python API: required for STEP files

Reads STEP files, works out the box grid, and builds tetrahedral meshes for
curved parts. GPL-2.0-or-later.

| Platform | What | Size | SHA-256 |
|---|---|---|---|
| macOS arm64 | PyPI wheel [`gmsh-4.15.2-py2.py3-none-macosx_12_0_arm64.whl`](https://files.pythonhosted.org/packages/3d/b4/0d25938ad62ea4db6bcbdecbc77c72d05d8a6a679abe4addcd86167ffd77/gmsh-4.15.2-py2.py3-none-macosx_12_0_arm64.whl) | 36 MB | `f6649b3e59f49272e7ee8ab282ecb4d1a6e0d627e86cf3e3b1a83fd07417e4f8` |
| Linux | Ubuntu 24.04 package `python3-gmsh` 4.12.1 and its libraries | 45 MB | apt's SHA-512 |

- macOS: the setup script places `gmsh.py` and `lib/libgmsh.4.15.dylib` in
  `runtime/gmsh/python/`. The library is self-contained.
- Linux: the libraries are `libgmsh4.12t64`; OpenCASCADE 7.6
  (`libocct-foundation-7.6t64`, `-modeling-data-`, `-modeling-algorithms-`,
  `-data-exchange-`, `-ocaf-`, `-visualization-`, `-draw-`, plus `occt-misc`);
  `libfltk1.3t64` (with `-gl` and `-images`); `libglu1-mesa`, `libopengl0`,
  `libglut3.12`, `libgl2ps1.4`; `libalglib4.0`, `libmetis5`, `libvoro++1`;
  `libtbb12`, `libtbbbind-2-5`, `libtbbmalloc2`; `libfreeimage3`,
  `libopenexr-3-1-30`, `libimath-3-1-29t64`, `libjxr0t64`; `libtcl8.6`,
  `libtk8.6`, `libxss1`, `libhwloc15`. Fonts are skipped.
- PyPI has no Linux arm64 wheel, which is why Linux uses Ubuntu's package.
- The worker's current STEP inspection, assembly repair exchange and tetrahedral
  mesh regressions have been tested with 4.15.2 on macOS arm64. The Linux
  package path is retained; this release has not been revalidated on Linux.

### Python 3.12, standalone: required for STEP files

Runs the geometry worker, so the app never depends on a system Python. From
[python-build-standalone](https://github.com/astral-sh/python-build-standalone)
release `20261020`, CPython 3.12.15, "install_only" builds (PSF license):

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS arm64 | `cpython-3.12.15+20261020-aarch64-apple-darwin-install_only.tar.gz` | 25 MB | `921fc822416bbad146b026d2051dbfe08338ce4144ced64c56afd899a4351752` |
| Linux arm64 | `cpython-3.12.15+20261020-aarch64-unknown-linux-gnu-install_only.tar.gz` | 53 MB | `b050a124a427d4df15c421036c218ac54c9f0b1e6fa20126c771f0f3f6fbfef7` |
| Linux x86_64 | `cpython-3.12.15+20261020-x86_64-unknown-linux-gnu-install_only.tar.gz` | 67 MB | `075054df18953f605a96bbf3942b3daad57ea37d3143a7db36dbde44cfdfdb48` |

Download URL: `https://github.com/astral-sh/python-build-standalone/releases/download/20261020/<file>`,
with `+` written as `%2B`. Gmsh and OCP are kept in separate application-owned
directories and added only to the CAD worker's Python path.

### OCP 8: required for assembly repair and exact CAD diagnosis

The app pins `cadquery-ocp-novtk` and `cadquery-ocp-proxy` to `8.0.1.1.0`.
Official PyPI wheel URLs, sizes and SHA-256 values are recorded in
`scripts/setup/cad-runtime-lock.json`. The no-VTK distribution supplies the
OCCT Python bindings used by the repair worker. Package licenses are retained
with the wheels' installed metadata.

`scripts/setup/setup-runtime.sh` installs these wheels after Python and Gmsh.
For an existing installation, run its Python with
`scripts/setup/cad-runtime.py <app-home>`. This installs a versioned directory
under `runtime/ocp/`, tests native exact BRep validation, then atomically writes
`runtime/ocp/runtime.json`. `--verify-only` checks the installed runtime;
`--offline` uses checksum-verified wheels already in `cache/downloads`.
It does not modify Python's global packages or download anything at app startup.

The current installer pins CPython 3.12 wheels for macOS arm64 and Linux
arm64/x86_64. macOS arm64 installation and native import are verified. Linux
wheel installation and CAD behavior remain unverified in this release.
The app discovers this runtime automatically; `THERMAL_OCP_PYTHON_DIR` remains
an explicit development override. Missing or invalid OCP does not disable
ordinary Gmsh inspection, and advanced operations report their dependency error.

### CalculiX (ccx): required for warpage and stress

Solves solids with temperature, deformation and stress (lid stacks, layer stacks
with mechanics), alone or after OpenFOAM (coupled runs: OpenFOAM computes the
air or coolant, CalculiX the warpage at those temperatures). GPL-2.0; the app
runs it as a separate program. Its direct
solver (SPOOLES) needs about 3 GB for 50,000 nodes and grows faster than
linearly; the mesh options show the estimate.

| Platform | What | Source |
|---|---|---|
| Linux (Ubuntu 24.04) | `calculix-ccx` 2.21 and the libraries it needs (`libspooles2.2t64`, `libarpack2t64`, `libopenblas0-pthread`, `libgfortran5`, …), unpacked without root, apt SHA-512 checked | ports.ubuntu.com / archive.ubuntu.com |
| macOS arm64 | conda-forge `calculix` 2.23 with its dependencies, installed by micromamba into `runtime/calculix/env`; package cache in `cache/micromamba` | [conda-forge](https://anaconda.org/conda-forge/calculix) |
| macOS arm64 | micromamba 2.10.0-0, single binary, SHA-256 `c547639f5caf742236641c362746abb4a3505774753ecd08fe341643670c4c01` | https://github.com/mamba-org/micromamba-releases/releases/download/2.10.0-0/micromamba-osx-arm64 |

Both write `runtime/calculix/calculix-env.sh` (sets `CCX` and the library
path). `THERMAL_CALCULIX_ENV` points the app at another such script. On
Ubuntu the setup also stages Open MPI and sets `OPAL_PREFIX` for CalculiX.
If an older isolated Linux runtime cannot load `libmpi.so.40`, rerun the
updated runtime setup for that installation.

## 2. AI model access: needed to use the assistant, nothing to install

Configured in the app's Settings; stored in `data/agent/`. This folder is
separate from a `pi` command-line installation's `~/.pi/agent`, so settings made
for the `pi` CLI do not apply. Add any extra models or endpoints to
`data/agent/models.json`. The model list comes from the catalog bundled with the
app; listing models needs no network. Use one of:

- **A cloud provider API key:** Anthropic, OpenAI, Google, OpenRouter,
  Mistral, DeepSeek and others. Keys are saved in `data/agent/auth.json` with
  owner-only file permissions, as plain text; protect the folder accordingly.
- **A local or self-hosted OpenAI-compatible server:**
  [Ollama](https://ollama.com), [LM Studio](https://lmstudio.ai) or vLLM. It
  runs separately and is not installed by the setup script. Small models are
  unreliable at multi-step tool use; prefer 30B-class models or a cloud model.

## 3. Optional

- [ParaView](https://www.paraview.org) 5.13 or later, for post-processing
  beyond the built-in viewer. Each case folder is a normal OpenFOAM case.

## 4. Building the app from source (developer machine only)

User machines need none of this: Electron ships its own Node.js.

| Tool | Version | Purpose |
|---|---|---|
| Node.js + npm | ≥ 22.19 (24 recommended) | build and test scripts |
| `@earendil-works/pi-coding-agent` | 1.3.0 (MIT) | built-in agent (runtime dependency) |
| `typebox` | 1.3.27 (MIT) | spec schema (runtime dependency) |
| `react`, `react-dom` | 19.3.1 (MIT) | user interface (bundled) |
| `@kitware/vtk.js` | 37.4.4 (BSD-3-Clause) | 3D viewer (bundled) |
| `electron` | 44.9.2 (MIT; Chromium + Node 24.22) | desktop shell |
| `esbuild` | 0.28.2 (MIT) | bundler |
| `typescript`, `@types/*` | see package-lock.json | type checking |
| `@napi-rs/canvas` | 1.0.12 (MIT) | PNG figure snapshots (dev tool today) |

Exact versions are pinned in `package.json` and `package-lock.json`.

After `npm install`, Electron's own binary (about 100 MB) can be missing: npm
skips Electron's download step when install scripts are blocked.
`npm start` checks for it and downloads it if needed;
`node scripts/ensure-electron.ts --check` only reports.

To package for macOS you need a Mac with the Xcode Command Line Tools. For
distribution without Gatekeeper warnings you also need an Apple Developer ID
certificate for signing and notarization; an internal tool can skip this, but
then users must approve the app once. The packaging tool (electron-builder) is
not set up yet.

## 5. Setting up another machine

1. Put the app folder where you want it, for example `~/ThermalSim/`. Its path
   must not contain spaces or quotes.
2. Run `scripts/setup/setup-runtime.sh ~/ThermalSim`. It takes a few minutes
   on a fast connection; the slowest part is OpenFOAM from SourceForge.
3. **Offline machines:** copy `cache/downloads/` from a machine of the same
   OS and architecture that has run the setup. The scripts reuse the cached
   files and still verify every checksum. On Linux, the computer's apt package
   lists must cover Ubuntu 24.04, as on any standard installation.
4. Start the app and add an API key or a local model in Settings.

## What can still appear outside the folder

- **macOS records every app gets:** preferences under
  `~/Library/Preferences/<bundle id>.plist`, saved window state, and
  Gatekeeper's record of approving the app. Electron's own data (profile,
  caches, logs, crash reports, temp files) is redirected into `data/`.
- **OpenFOAM.app's disk image** is mounted at `/Volumes/OpenFOAM-v2512` while
  in use. It is read-only and is unmounted when ejected or at restart.
- Nothing else: the agent's configuration is pointed at `data/agent`, and
  OpenFOAM, gmsh and Python run with `HOME` set to `data/home`. In testing,
  gmsh's GUI toolkit wrote a `.fltk` folder there rather than into the real
  home.
