# Architecture

Desktop app (Electron, macOS on Apple Silicon, 32 GB RAM target) that turns a
materials researcher's question into a verified ESI OpenFOAM conjugate heat
transfer simulation.

## Processes

```
┌─ Renderer (React, sandboxed, no Node) ─────────────────────────────────────┐
│  Chat + guidance │ Spec review card │ 3D viewer (vtk.js) │ Run monitor      │
└──────────────┬──────────────────────────────────────────────────────────────┘
               │ preload: contextBridge IPC (typed channels only)
┌─ Main process (Node 24) ───────────────────────────────────────────────────┐
│  Pi AgentSession  ← models.json / auth.json under userData/agent            │
│   └─ thermal extension: 16 tools + tool_call gates (src/agent)              │
│  ProjectState: draft spec, confirmation hash, run gates                     │
│  SimulationEngine (deterministic, tested)                                   │
│   ├─ templates: spec → ESI case files                                       │
│   ├─ RuntimeAdapter: Linux env script (tested) │ OpenFOAM.app (untested)   │
│   └─ utilityProcess: STEP/STL import (OCCT), gmsh meshing, log parsing      │
└─────────────────────────────────────────────────────────────────────────────┘
```

- **Pi runs in the main process** through the SDK (`createAgentSession`). Agent
  events (`message_update`, tool start/end) are forwarded to the renderer over IPC.
- **The renderer never touches the file system or OpenFOAM.** It asks the main
  process through a short list of typed IPC calls.
- **Heavy work leaves the main process:** geometry import and meshing run in a
  `utilityProcess`; OpenFOAM runs as child processes via the RuntimeAdapter.

## Data flow for one study

1. User drops a STEP/STL into the project and asks a question in chat.
2. Agent: `inspect_geometry` → `update_spec` (repeatedly, asking the user as needed).
3. `review_spec` shows the review card: plain-language summary plus every
   assumption marked *default* or *inferred*. The user confirms or asks for changes.
   Once the spec has no errors, `quick_estimate` gives a hand estimate (1D
   network, `src/engine/quick.ts`); it is stored with the case and every run is
   compared with it.
4. `estimate_resources` → `generate_case` → `mesh_case` → `run_solver`.
   Each step is blocked unless the previous one ran on the *current* spec
   (`ProjectState.gate`). Editing the spec closes the gates again.
5. During the run, OpenFOAM function objects write small result files
   (`wallHeatFlux`, `surfaceFieldValue`, `fieldMinMax`, `solverInfo`; VTP
   surfaces for the viewer are planned). The run monitor reads these directly.
6. `verify_results` must run before `compute_metrics` numbers are shown as
   results. See "Engine pipeline" below for the checks.

## Engine pipeline (implemented)

For one confirmed spec, `LocalEngine` does the following:

1. **Generate:** `buildCase(spec)` writes the case into
   `<project>/cases/<title>-<hash>/`, plus `.thermal/case.json` (spec, mesh plan,
   monitors, file notes). Parametric shapes become a `blockMeshDict` with one
   cellZone per body. Fields go to `0.orig/<region>/`.
2. **Mesh:** `blockMesh`, then copy `0.orig` → `0`, then
   `splitMeshRegions -cellZones -overwrite`, then `checkMesh -allRegions`.
   Interfaces come out as `<a>_to_<b>` mapped patches.
3. **Run:** `chtMultiRegionSimpleFoam`. Function objects record residuals
   (`solverInfo`), patch-average T and p, mass flow and mixed-mean T at
   inlets and outlets, wall heat flows, and min/max/volume-average T. Every 2 s
   the engine reads them. When every monitored temperature has changed by less
   than 10⁻⁴ K over 100 iterations and the flow residuals (velocity, pressure)
   are below 10⁻³, it creates `STOP`, and the `abort` function object makes the
   solver write and exit. Energy residuals are not part of the rule: on
   unstructured meshes they plateau near 10⁻³ while every temperature is fixed
   to 10⁻⁶ K. With more than one process the case is split with `decomposePar
   -allRegions` (scotch), run with `mpirun -np N … -parallel`, and gathered with
   `reconstructPar -allRegions -latestTime` before results are read.
4. **Verify:** convergence, checkMesh, energy balance (< 1 %), temperature
   bounds, mesh resolution, and a textbook reference where one applies.
   The references are the 1D series resistance for stacks and the laminar
   flat-plate correlation for plates. A check that cannot apply reports
   `notApplicable` with the reason, rather than passing.

Contact resistances are written as a thin virtual layer on both sides of the
interface (`thicknessLayers`/`kappaLayers`), which is what makes heat flow
balance across it.

## STEP geometry (implemented)

The geometry worker (`src/engine/cad/worker.py`, gmsh with OpenCASCADE) is a
separate process that the engine calls with a JSON job. It runs as
`python3 -I` because it reads user files. Coordinates are converted to metres
from the unit the STEP file declares.

1. **inspect:** body names (the last part of the STEP product label), sizes,
   thinnest dimension, whether every face is flat and axis-aligned, and pairwise
   overlaps (refused: bodies may only touch).
2. **Mesher choice:** the user picks from the options `meshOptions` lists
   (cells, memory and run time on this computer for each scheme and
   resolution). `auto`: box grid if every used body is box-shaped, the extruded
   mesher for a cover-plate cavity, else tetrahedra. Spec body entries may use
   `*` patterns; each CAD body goes to the first entry that matches, so one
   entry can make a region of 1192 pins. Large STEP files are cached as BREP
   after the first read (80 s → 1 s for a 1193-body plate).
3. **Box grid:** `grid` returns the planes through every body vertex (plus the
   enclosure) and the body that owns each grid cell (`isInside` at the cell
   centre). `rectilinearPlan` makes one blockMesh block per owned cell, with a
   global division count per interval (about h wide, at least 4 at medium
   resolution) so blocks stay conformal. It coarsens h until the spec's maxCells
   fits. Outer block faces become patches by selector.
4. **Tetrahedra:** `mesh` fragments the bodies (and the enclosure box) so shared
   faces are conformal, sets the cell size per region from the thinnest
   dimension, writes one physical volume per region and one physical surface per
   patch (Gmsh 2.2), and reports cell counts and interfaces. The engine runs
   `gmshToFoam`, then sets patch types in `constant/polyMesh/boundary`.
   Tetrahedral cases use least-squares gradients.
5. **Extruded (cover plate):** `layer` finds the floor (largest upward flat
   face below the pin tips), the cover plane (pin tips) and each pin's cross
   section (its bottom face, after checking flat equal top and bottom and
   vertical walls; plates with pins fused to the base are sliced at three
   heights instead). It reports the narrowest gap and counts cross-section
   faces at 3, 4 and 6 cells across it. `extrude` imprints the cavity outline,
   pin outlines and port circles on the base's top face, meshes that in 2D
   (curve points set directly, triangles or recombined quads), meshes the base
   in 3D (tetrahedra; Delaunay with pyramids under quads), and writes the layer
   as prisms/hexahedra stacked in graded layers, all into one Gmsh 2.2 file.
   Unstructured fluids use cell-limited least-squares gradients with
   `linearUpwind` (bounded, converges); solids get one non-orthogonal
   corrector.
6. From here the pipeline is the same as for parametric shapes: copy `0.orig`,
   `splitMeshRegions -cellZones -overwrite`, `checkMesh`, solve, verify.

Selector matching:

- `bodyFace {body, side}` takes the body's outer flat faces whose outward
  normal points to `side` and that lie at the body's extreme in that direction.
- `bodyExterior` takes all of the body's outer faces.
- `domainFace` takes the faces on the enclosure's boundary planes (for a cover
  plate: the cavity walls and, as zMax, the cover).
- `port {id}` takes the coolant's faces inside a cover port's circle.

The first matching boundary wins. Faces that no boundary claims go to `exterior`
(insulated).

## Warpage and stress: CalculiX (implemented, phases 1 and 2)

`src/engine/solver.ts` picks the solver: a solid-only spec with `mechanics`, or
a lone `lidStack`, goes to CalculiX; `mechanics` with a fluid region (or
`mechanics.temperatures: "openfoam"`) is **coupled**. `src/engine/engines.ts`
routes every engine call (new specs by solver, existing cases and runs by the
`solver` or `coupled` entry in their `case.json`), so the agent tools, studies
and the app see one engine.

**Coupled runs (phase 2).** The case is an OpenFOAM case whose `case.json` has
`coupled: { stressDir: "mechanics" }`. `Engines.startRun` starts OpenFOAM and
chains the rest: when the run has settled, `LocalEngine.regionFields` exports
each solid region's cells and point temperatures (`foamToVTK -no-boundary`),
`calculix/mapping.ts` interpolates them onto CalculiX's nodes (both meshes are
box grids: binary search on the part's grid lines, trilinear in the box; nodes
shared by parts take the mean), and `CalculixEngine.generateMappedCase` writes
`<case>/mechanics` with a `*STATIC` step at those nodal temperatures
(`temperatures.inp`). The heat the die and TIM shed straight to the air comes
from OpenFOAM's `wallHeatFlux` (for R_TIM). One run id covers both steps
(`.thermal/coupled-run.json` holds the stage and the stress run id, which is
`<case>/mechanics@time`); status, checks and metrics combine them, the viewer
shows the stress step's parts.

**Lid stack in OpenFOAM.** `lidStackFoamMesh` (templates/blockmesh.ts) is a
tensor grid through every part edge, one block per box, with an optional air
`enclosure` whose cells grow away from the parts; the enclosure's faces are
patches named after their `domainFace` boundary. Its parts conduct far better
than their surroundings, which the region-by-region solve handles badly (the
temperature level climbs by the heat imbalance over the interface conductance
per iteration: tens of thousands of iterations), so lid-stack cases use ESI's
implicit coupling (`useImplicit` on the coupled patches: all regions' energy in
one matrix). It couples enthalpy and needs one specific heat across every
interface: the solids share one Cp (no effect in a steady run). Only
solid–solid interfaces are implicit: air–solid ones carry radiation, which the
implicit path mishandles, and converge well explicitly.

**Radiation.** `physics.radiation: "fvDOM"` puts the discrete-ordinates model
(64 directions) in every air region: `radiationProperties`,
`boundaryRadiationProperties` (each interface takes its solid's `emissivity`,
other walls are black), `IDefault`, and `qr`/`qrNbr` on the air–solid
interfaces. A function object integrates `qr` over each interface for the check
against εσA(T⁴ − T_w⁴).

**CAD parts.** The stress mesh is OpenFOAM's own solid mesh: `femesh.ts` turns
foamToVTK's cells into C3D10 / C3D15 / C3D20R (mid-edge nodes shared, corners
merged by coordinate across regions so the parts are bonded, mirrored cells
flipped), stored as `femesh.bin`; `cad.ts` writes the deck (iterative solver
above 60,000 nodes), and computes the bottom face's flatness, stresses, checks
and viewer surfaces.

`src/engine/calculix/`: `mesh.ts` (structured C3D20R grid through every part
edge; deterministic, so results are read back by rebuilding it), `deck.ts`
(input deck: materials, coupled steady step, film/flux/fixed temperature,
volumetric heat, 3-2-1 supports, element sets next to each interface),
`results.ts` (`.frd`/`.dat` readers, fixed-width), `analysis.ts` (metrics and
checks), `surfaces.ts` (viewer bundle with displacement and von Mises),
`mapping.ts` (OpenFOAM temperatures onto the nodes, and the check that they
survived), `femesh.ts` and `cad.ts` (CAD parts), `history.ts` and `plastic.ts`
(phase 3: load steps, `*PLASTIC`, plastic strain and shakedown), `engine.ts`
(generate, run `ccx`, status, verify, metrics).

**Load history (phase 3).** With plasticity or a power cycle the stress part is
a series of static steps at prescribed temperatures, one time unit each, so
step k's results are those at total time k. CalculiX-alone stacks then run a
heat-transfer job first (`thermal.inp`) whose temperatures become
`temperatures.inp`; coupled and CAD runs already have that file. The operating
step's results feed the single-step metrics; the last power-off step gives the
residual ones. With creep (3c) each temperature change is a ramp and a dwell of
real seconds (`*VISCO`), and results are read at those end times.

**Materials and packages (3b, 3d).** `calculix/materials.ts` writes every
material card for both deck kinds (tables over temperature, `*PLASTIC`,
`*CREEP`); `spec/tables.ts` has the table maths (OpenFOAM's k(T) polynomial,
mean CTE, the exact 1D rise for k(T)). `spec/lidstack.ts` is the lid stack's
layout, shared by both meshers: parts per point, face names, the sealed cavity
inside a lid foot.

## The app folder (implemented)

`src/platform/home.ts` defines one folder that holds everything: `runtime/`
(OpenFOAM, gmsh, Python), `data/` (agent config, Electron profile, logs, temp,
and a private HOME for child processes), `projects/` and `cache/downloads/`.

- **Finding it:** `THERMAL_HOME`, else the folder containing the installed app
  (the `.app` bundle's parent on macOS), else `<repo>/.thermal-home` when
  running from source.
- **Before the app is ready,** the main process points Electron's appData,
  userData, sessionData, logs, crashDumps and temp paths into `data/`. It sets
  `PI_CODING_AGENT_DIR` to `data/agent` and turns off Pi's telemetry and
  version check.
- **Runtimes are found only in `runtime/`** (or through explicit overrides),
  never in system locations. OpenFOAM, gmsh and Python run with `HOME` set to
  `data/home`.
- **Installation:** `scripts/setup/setup-runtime.sh <folder>` downloads the
  pinned versions in `scripts/setup/versions.env` into `cache/downloads/`,
  verifies the checksums, and installs into `runtime/`. See requirements.md.

## Results in the viewer (implemented)

`show_view` asks the main process for a run's surfaces. `foamToVTK -legacy
-ascii` exports the latest time and `surfaces.ts` parses it into triangles (mm)
with point temperatures (°C). 2D cases take the front face from the volume mesh,
because `foamToVTK` skips "empty" patches. The bundle crosses IPC as typed
arrays. The renderer draws it with vtk.js using the colour map in
`app/shared/colormap.ts`, scaled to the visible surfaces. By default it shows
solid outer faces and solid–fluid interfaces (`app/shared/visibility.ts`),
plus a hotspot marker. `snapshot.ts` renders the same bundle to PNG without a
GPU.

## Users' own models

- The Models settings page writes Pi's `models.json` / `auth.json` in the app's
  data folder. This covers OpenAI-compatible endpoints (Ollama, LM Studio, vLLM)
  and the built-in providers.
- **Model check:** when a model is added, run a short scripted conversation
  against stub tools and grade it Recommended / Usable / Not suitable.
- **Memory conflict:** a local model and the solver share 32 GB. The engine
  reports a loaded local model as a conflict in `estimate_resources`, which
  blocks `run_solver` until it is unloaded.

## Security

- Renderer: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`.
- Pi has no permission system, so the thermal extension's `tool_call` hook is the
  policy. Built-in tools are off, unknown tools are blocked, and file arguments
  must resolve inside the project or case folder.
- The agent never writes OpenFOAM files; only the templates do.

## Packaging (planned)

- electron-builder, arm64 macOS. The app goes inside the distributed folder
  (`ThermalSim/ThermalSim.app`), next to `runtime/`, `data/` and `projects/`.
  Signing and notarization are optional for an internal tool.
- `worker.py`, `tutorials/` and `skills/` ship as extra resources outside the
  asar archive, so the bundled Python can read the worker.
- Runtimes are not bundled into the app: `scripts/setup/setup-runtime.sh`
  installs them into the folder, or a pre-filled `cache/downloads/` lets it run
  offline. Homebrew and Docker are not used, because both install outside
  the folder.
- First launch: if `runtime/` is incomplete, Settings shows the setup command.
  A small calibration case will later fit the run-time estimator to the machine.
- Case-sensitive disks are not needed: no two field names differ only by case.
