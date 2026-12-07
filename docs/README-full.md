# thermal-sim-app

**ThermalSim 0.2.0-rc.2 for macOS** supports CNC-constrained STEP candidates in Pi, steady-state field initialization and local numerical archives. The desktop build includes its signed macOS helper. [Cold-plate workflow](topology-optimisation.md) · [Field data and provenance](data-contracts.md) · [Release verification](../qa/acceptance.json)

Natural language → ESI OpenFOAM conjugate heat transfer (solid–liquid, solid–gas),
for thermal-materials researchers without simulation experience. Desktop tool;
Electron on macOS (Apple Silicon); Pi as the built-in agent with user-configured models.

The agent, spec and engine work end to end for two parametric shapes and for
STEP assemblies, verified against analytical answers on real OpenFOAM v2512
runs. The Electron app (chat, spec review, 3D viewer, results, settings,
tutorials) builds and its main-process logic is tested. The current workbench
also passes isolated Electron GUI checks, with existing results read back without
starting solvers or calling AI providers.

The app is self-contained: it runs from one folder that holds its runtimes,
settings, AI configuration and projects. Everything else it needs is listed in
[requirements.md](../requirements.md).

The optional **ChatGPT collaboration** panel shares selected task information and
receives reviewed proposals or revised STEP files using your signed-in ChatGPT.
It preserves the application's existing model provider and data folder. See
[ChatGPT connection and file handoff](chatgpt.md) for setup, disconnect behavior,
file limits and local approval steps.

In **Settings → AI model → Cloud provider API key**, choose **Refresh models**
to update all saved OpenAI, DeepSeek and OpenCode Go model lists at once.
The result appears for each provider. The model picker shows the supported
models returned by each provider and retains the current selection.
Select a provider to inspect its other returned model IDs. If one request
fails, that provider keeps its previous list while successful lists update.
Refresh again after relaunching the app or replacing a key.

| Path | What it is |
|---|---|
| `src/spec/schema.ts` | Simulation spec (TypeBox). CAD or parametric geometry; units in field names |
| `src/spec/validate.ts` | Schema check plus cross-reference and physics-consistency checks |
| `src/spec/bodies.ts` | Bodies and named faces of every geometry kind |
| `src/engine/templates/` | Spec → ESI case: block meshes, materials, boundary conditions, monitors |
| `src/engine/local-engine.ts` | Generates, meshes and runs cases; stops the solver once results settle |
| `src/engine/analysis.ts` | Verification checks and result metrics |
| `src/engine/quick.ts` | Hand estimate: 1D thermal network + textbook correlations, before any mesh; compared with every run |
| `src/spec/user-library.ts`, `material-data.ts`, `material-check.ts` | The user's material library, pasted tables (CSV/spreadsheet), plausibility checks |
| `src/engine/compare.ts` | Material comparisons: one material slot, several candidates, baseline first |
| `src/engine/goals.ts`, `src/engine/optimize.ts` | The user's goals (objective + limits) and guided optimisation (screening, calibrated hand estimate, refinement) |
| `src/engine/topology/`, `scripts/topology_loop.py` | [Generate a CNC cold-plate candidate in the current Pi chat](topology-optimisation.md). Select a saved Case, confirm cutter diameter, minimum rib thickness and pressure-drop limit, then open the checked candidate STEP. |
| `src/engine/results.ts` | Readers for OpenFOAM function-object output |
| `src/engine/runtime.ts` | Runs OpenFOAM commands (native install; OpenFOAM.app and Docker planned) |
| `src/engine/cad/worker.py` | Geometry worker on gmsh/OpenCASCADE: reads STEP, builds grids and tetrahedral meshes |
| `src/engine/cad/plan.ts` | STEP bodies → regions, patches and mesh (box grid or tetrahedra) |
| `src/agent/` | Pi tools, extension with run gates, session setup, system prompt |
| `src/platform/home.ts` | The isolated app folder: layout, environment for Pi and child processes |
| `src/app/main/` | Electron main process: window, IPC, agent host per project |
| `src/app/renderer/` | React UI: chat, spec review card, vtk.js viewer, results, settings, tutorials |
| `src/engine/surfaces.ts` | Results → triangle surfaces in °C for the viewer (via `foamToVTK`) |
| `src/engine/snapshot.ts` | Renders those surfaces to PNG without a GPU (figures, headless checks) |
| `scripts/setup/` | Installs OpenFOAM, gmsh and Python into `<app folder>/runtime` |
| `tutorials/*/` | Built-in tutorials: `spec.json` plus a step-by-step `guide.md` |
| `examples/*.spec.json` | CAD examples (cold plate, heat sink, RVE) for validation; the engine cannot run them yet |
| `docs/architecture.md` | Electron process layout, engine pipeline, security, packaging |

## Commands

Node ≥ 22.19 (Node 24 recommended; it runs the TypeScript directly).

```sh
npm install --ignore-scripts
npm run typecheck
npm run check            # offline: validation, run gates, case generation
npm run bench            # run reference cases in the chosen THERMAL_HOME
npm run test:tutorials   # both tutorials through OpenFOAM + verification, and the Stop request
npm run test:agent-flow  # the agent's tool sequence against the real engine, no LLM
npm run test:cad         # synthetic STEP assemblies through import, meshing, OpenFOAM and checks
npm run test:mesh-preparation # isolated STEP overlap repair and conformal mesh, without a solver
npm run test:coldplate   # pin-fin cold plate: extruded mesher, ports, regime, options
npm run test:materials   # material library tools, TIM and cover comparisons (OpenFOAM + CalculiX)
npm run test:optimize    # guided optimisation on the synthetic plate (A); "" A B adds a 9-run brute-force grid
npm run test:topology    # numeric runtime checks and optional model, candidate and STEP integration checks
npm run test:calculix    # CalculiX: 1D stack, Timoshenko, Stoney, lid stack, gap study, plasticity, creep, package
npm run test:coupled     # OpenFOAM → CalculiX: lid stack both ways, still air, gap study, radiation, CAD bilayer, CAD cold plate, k(T), package
node scripts/test-turbulence.ts   # k-ω SST: turbulent flat plate, jet-fed cold plate
npm run build:app        # Electron bundles into dist/app
npm run test:gui         # isolated renderer checks; provide an installed Playwright module
npm run test:markdown    # delimiter behavior plus isolated message/formula rendering
npm start                # build and launch the app (needs a desktop)
node scripts/app-host-smoke.ts <scratchHome>  # main process without a window: settings, tutorials, viewer payloads, imports, reopening runs
node scripts/session-smoke.ts <emptyDir>      # real Pi session with a stub engine
node scripts/dev/snapshot.ts <caseDir> <out.png> [title]   # PNG of a finished case
```

On macOS, double-click these files in the project folder:

- `启动应用.command`: build and launch; reuse the existing instance if running.
- `终止应用.command`: request normal shutdown and wait for cleanup.
- `重启应用.command`: wait for shutdown, rebuild, then launch the current GUI.

These controls target this checkout's Electron main process and retain the
existing `.thermal-home` data directory (following its symlink to the space-free
solver path). Node.js 22.18+ and installed project dependencies are required.
Logs are in `.command-state/app.log`. Concurrent operations are serialized; a
shutdown timeout reports failure without force-killing or starting a second copy.
Stopping or restarting also ends work in this application. Control checks:
`npm run test:app-commands`; add `-- --native` for an isolated macOS Electron test.

The tests use the repo's own app folder, `.thermal-home/` (git-ignored), and
run their cases in its `projects/`. Set it up once with
`scripts/setup/setup-runtime.sh .thermal-home`. If the repo's path contains
spaces, OpenFOAM cannot run there. Point `THERMAL_HOME` at a space-free folder
instead, or at a space-free symlink to `.thermal-home`. `THERMAL_HOME`
selects another app folder; `THERMAL_OPENFOAM_ENV` and `THERMAL_GMSH_ENV`
override single runtimes.


## Analysis workflow and reports

For local steady STEP conduction, import a model and click **Use for current analysis** in the viewer, project model row, or a draft/sent chat STEP. ThermalSim binds a digest-checked copy to the active task and shows **Inspecting STEP** in the conversation and top bar. You can keep editing your draft while Send and model selection are paused. A successful check opens **Simulation Setup**. If inspection fails, the original conversation records the cause and Send becomes available again. An AI account is optional for this path.

In a STEP task you can ask Pi “检查当前冷板，在右侧显示固体域和水域，再让我确认进出口”. The model window contains separate reviews for CAD findings, domains, ports, thermal interfaces and the checked mesh. Click a native face or region to locate it. After proposing geometry or changing an assignment, review the current surfaces and confirm each item. Adopting a repaired STEP opens a fresh domain review. Accept the strictly checked mesh before using the separate solver start action. If a mesh fails, review its affected region, proposed adjustment and retry sizing, then compare both attempts in the mesh tab.

Open **Inspection & mesh** in the model window. Click a STEP finding to focus the identified body, body pair, or CAD face. **Restore full view** returns to the assembly. Findings without a verified location stay in the list with an explanation.

When the assistant saves settings for the current STEP, **Simulation Setup → Review settings** updates during the conversation. The component review and the settings summary show the same native draft, including material assignments, STEP units, thermal inputs, fluid domains and mesh parameters. Complete missing inputs in chat, then review the displayed settings before confirming. A matching mesh choice already approved in chat is shown in the setup panel. Changing the settings expires that approval.

In **Simulation Setup → Mesh · Cartesian review grid**, generate the Cartesian mesh, run strict checks, then click **Use checked mesh as current review grid**. Selection rehashes the actual native files and requires matching source and generation settings. Reopening checks the selected grid's retained strict receipt, bound manifest and file metadata; generating or checking another candidate does not replace it. **Show selected grid case** and **Show selected grid strict evidence** open that grid's evidence. Mesh progress distinguishes a staged review grid from final acceptance, and keeps unresolved CAD/contact findings visible. Solver start and ready-to-run export retain their existing acceptance gates; previous preparation-route failures remain in route history.

In **Model operation review → Mesh review**, use **Generate Cartesian candidate** to create a separate orthogonal candidate from the current STEP and declared regions. The method selector preserves the existing **Uniform Cartesian** default; **CAD-refined Cartesian** starts with a 1 mm target near solids. Surrounding air is graded. After generation, click **Run strict checks**. **Check candidate mesh…** selects an existing case with a source-bound `candidate-mesh.json` manifest. The review displays each region's strict topology/geometry result, cells, boundary face counts, CAD assignment metrics when available, and local evidence paths. **View sampled candidate surface** shows a bounded, approximate sample of the actual native boundary polygons; choose a named patch to inspect a covered material interface. A passing candidate receipt records geometry checks only; it does not confirm CAD defects, contact physics, thermal boundary conditions, or solver readiness. Changing the STEP, settings, or checked files requires a fresh review. Each native strict run keeps a separate read-only JSON receipt beside its log, including failures, when the latest candidate changes.

**Audit source contacts** compares actual solid-solid native face centres and supported adjacent polyhedral cell centres with a freshly loaded source BREP. It reports raw signed axial or face-normal gaps, missing projections, unsupported warped geometry, conflicts, ambiguous rays and face coverage. These directed distances do not establish minimum CAD separation or curved-film thickness. Tiny nonzero gaps within the stated OCCT tolerance remain unresolved. **Load source contact audit…** displays existing audit evidence only when its source hash, checked candidate hash, body IDs and native boundary inventory match. Neither action adopts a contact law or changes geometry/thermal acceptance.

For a bounded engineering investigation of an existing completed v2 audit, run `node scripts/investigate-contact-facets.ts <contact-audit.json> <separate-output-directory>`. This reads OpenFOAM's actual cell centres, volumes and face geometry for selected unresolved witnesses, probes individual native fan facets against CAD, and checks positive open ray interiors against every original source solid. It leaves the case unchanged and does not repeat the whole audit. Outputs retain missing, mixed and numerical results; source-free directed segments are local refinement evidence. The separate `source-gap-refinement.cellSet` targets a future exact-hash mesh copy and requires fresh CAD classification and strict checks after refinement. It does not assign materials, resolve a film or accept contact physics. `npm run test:contact-facets` exercises the quadrature and true STEP/BREP source checks.

After meshing, click **View actual mesh** to see the current attempt’s OpenFOAM boundary faces and edges. Expand a region for its cell count and boundary patch counts. Click a mesh diagnostic to highlight the recorded faces or the measured bounds of affected cells. The panel follows the selected STEP revision and mesh attempt. For a mesh held on a remote runtime or above the local preview limit, it shows the available receipt and the reason the surface is unavailable. Starting the solver requires its own approval.

To revisit an accepted mesh, open the original conversation and click **View mesh for this run** on the run's result card. **Run history** also lists accepted runs without a result card. The viewer opens with the opaque native OpenFOAM boundary surfaces. Use the region checkboxes to show the solid and fluid together or inspect either region separately. Open **Boundary patches** and choose a patch to frame it and draw all original polygon edges with normal depth occlusion. Use **Locate selected patch** to repeat the framing or **Show selected patch only** to inspect a covered interface. The patch displays its native face count.

**Run details** shows the saved run, Case, and geometry source. **Collapse mesh card** preserves the current camera, visible regions, and patch. **Return to previous view** exits the historical mesh. This read-only view requires the saved mesh acceptance record and local uncompressed ASCII OpenFOAM mesh files. If the complete surface exceeds the display budget, the verified patch list remains available and each selected patch is loaded and checked independently. A patch that exceeds its display budget shows the reason and remains undisplayed.

Use **Local section** in the historical mesh card to cut the accepted volume mesh. Select X, Y, or Z and drag the plane or enter a millimetre coordinate. The view computes the native section when you release the slider or click **Compute section**. **Locate by point** accepts a picked or entered point for a through-point section. Under **Point-to-point measurement**, pick or enter both endpoints on the same plane to see the length, distinct native cell counts per region, and intervals outside the mesh or along cell boundaries. Coincident faces are assigned to the lower-coordinate side, with the higher-coordinate side used at the mesh's minimum exterior bound. The count excludes cells that the line follows along an in-plane boundary or touches at one point only.

Volume sections use ParaView's local `pvpython` (verified with ParaView 6.1.1). ThermalSim searches installed ParaView bundles on macOS and `PATH`. Set `THERMAL_SECTION_PVPYTHON` to an absolute executable path to select a specific installation. The reader works from the five sealed native mesh files per region and supports up to four million cells, sixteen regions, and 1 GiB of native mesh input. The section omits polygons below 0.00000001 mm² and measures intervals at a 0.0000001 mm geometric tolerance. Sections and measurements are read-only.

Select one or more components, choose a built-in or user-library material, and click **Apply material to selected**. **User-provided thermal properties** requires conductivity in W/(m·K), density in kg/m³, heat capacity in J/(kg·K), and a data source. Every component must be assigned or explicitly ignored; **Save partial setup** preserves incomplete work.

**Cooling setup → Open local stationary-air setup** uses a just-imported STEP even while its preview loads, or the only project model. When several models require a choice, it opens the STEP chooser and retains the stationary-air selection in this task until a model is chosen. It opens the same editor in **Stationary air — conduction only** mode. Mark an explicit STEP air body, supply or confirm its properties, and confirm the temperature-only approximation. Confirm the STEP unit, heat input component/face and heat flux or total surface power, plus the exterior sink face and temperature. Other exterior faces are adiabatic and touching regions use perfect thermal contact. Directional face controls support box-like components; curved faces use the existing measured face-group workflow. Missing air, material, source or sink inputs block confirmation.

Material values entered in the conversation can fill the same review without an AI provider. Select exact components and click **Enter properties in chat**: it opens Chat with a `/material` JSON template at the start of the composer and preserves any earlier draft behind **Earlier message draft preserved**. Replace the template name, values and source, then **Send**. The required unit strings are exactly `W/(m*K)`, `kg/m^3` and `J/(kg*K)`; values must be positive. For example:

```text
/material {"stepSha256":"<current STEP SHA-256 from the generated template>","components":["COPPER_PLATE"],"name":"Measured copper","conductivity":{"value":398,"unit":"W/(m*K)"},"density":{"value":8960,"unit":"kg/m^3"},"specificHeat":{"value":385,"unit":"J/(kg*K)"},"source":"Supplier test sheet, sample A","stationaryAir":false}
```

The command requires the current STEP digest and exact component names. It records the literal user command and source against this task, updates material inputs, and returns to Simulation Setup for human confirmation. For a native draft, each named solid must have its own body mapping. The command preserves the draft's thermal conditions, geometry and other material assignments. Selecting or rechecking a GUI STEP also starts the source-bound native repair scan; incomplete materials do not prevent geometry diagnosis or the separate repair review.

Click **Confirm materials and thermal conditions**, estimate and select a mesh, then prepare/check it. Repair adoption, mesh selection and solver start retain separate approvals. No import, material edit or cooling-mode selection starts a solver. Reopening the task restores its model and local setup; changing the model requires a fresh material/condition review. The normal result verification and manual report gates still apply.

After a local Case reaches **Mesh ready for review**, select **Check solver inputs**
to inspect the initial region fields, their actual mesh patches, reciprocal
temperature coupling and MPI decomposition. **Start solver** repeats the check
against the approved Case before launching. Blocked inputs show the file, region
or patch and the evidence to review. Restore the exact checked inputs or prepare
and approve an updated Case, then select **Recheck solver inputs**. A precheck
neither starts the solver nor replaces strict mesh or result verification.

Use **Diagnose solver failure** in **Simulation Setup**, or ask Pi to diagnose a
saved run. The diagnostic view reads bounded excerpts of the original OpenFOAM
logs and distinguishes observed errors from possible causes. Review any proposed
changes before rerunning a Case.


The Simulation Setup card shows Plan, Geometry, Mapping, Mesh, Solve, Verify
and Report. The assistant records evidence and decisions per task under
`.thermal/decisions/`. Setup, mesh and solver approvals still use the existing
controls.

- Use **Start full analysis** after selecting the task's STEP. Review the
  findings and use the existing approval controls for supported CAD repair,
  setup, mesh retry and solver start.
- Use `list_cases`, `list_case_files` and `read_case_file` in chat to inspect
  the project's saved Cases, including failed and unrun Cases.
- Use `export_mapping` and `import_mapping` to review CAD body, material and power
  assignments in a spreadsheet. Preview changes and check the units before
  applying. In a STEP preview, **Pick faces** identifies specific surfaces
  that can be saved as named face groups.
- Closed internal coolant channels can be extracted from the solid STEP model
  when the ports and host body are confirmed. Orthotropic solids support a
  through-plane axis per CAD body. Check oblique insulated boundaries with
  CalculiX when the OpenFOAM wall check flags them.
- Use `read_sensors` to compare measurements with a stored solution. The
  assistant can prepare separately reviewed mesh-independence, calibration,
  RVE and uncertainty studies.
- Send `/report` in the conversation after the current analysis has completed
  and passed verification. Use `/report <runId>` for another completed project
  run. Use `/report --study <id>` for a finished or stopped study with a
  verified reference run. Add `--zh` for Chinese.
  Open the HTML or save a PDF under **Project & results → Results → Reports**.
  Report data and figures are saved with the HTML under `reports/<id>/`.
- Send `/reportsim` for the active verified Case or `/reportsim <runId>` for a
  completed run in this project. The Chinese engineering report records the
  saved conditions, mesh, solver inputs, temperature fields and verification.
  CalculiX runs include the finite-element setup and computed fields. Coupled
  runs also identify the source temperature run, mapping and structural run.
  Open the HTML or export PDF from the conversation receipt. The companion
  `report.json` contains versioned sections and case-relative evidence hashes.
- Run benchmarks with a separate `THERMAL_HOME`. Use `npm run bench -- --all`
  to include longer cases. The [roadmap](../ROADMAP.md) describes the benchmarks
  and the numerical limits of the new features.


## Embedded Pi resources and desktop control

The embedded Pi loads skills only from this app's `skills/` directory and
`<app-home>/data/agent/skills/`. Put each skill in its own folder with a `SKILL.md`
containing `name` and `description` frontmatter. The assistant uses `read_skill`
to read the skill and its text references. Symlinks and paths outside those roots
are rejected. Global `~/.agents/skills`, `~/.pi/agent`, `~/.claude/skills`, project
resource discovery and resource paths/packages in Pi settings are not loaded.
Model credentials, preferences and conversations remain in their existing app folders.

`@injaneity/pi-computer-use@0.5.1` is an application dependency. Install with
`npm ci --ignore-scripts` (also enforced by this project's `.npmrc`), then build
with `npm run build:app`. The build stages a private macOS helper and its license
at `dist/app/computer-use/`; it does not run the upstream installer or install
anything in the user's global Pi/Applications folders. `npm start` explicitly
checks/downloads Electron when its binary is missing.

Desktop tools use an isolated worker with app-local configuration, browser data
and a private temporary socket. The helper starts only when a desktop tool is
used. First use may ask for Accessibility and Screen Recording for **ThermalSim
Computer Use**; enable those permissions in macOS System Settings. This helper
has its own bundle identity, separate from the helper used by a global Pi.
Settings shows the helper and skill locations. Stop cancels pending desktop work
and permission dialogs; it cannot undo completed desktop actions. Switching
conversations/projects or quitting closes that conversation's desktop worker.
The model must use the normal simulation/export tools and confirmations for
ThermalSim work. Direct observations/actions targeting ThermalSim's process are
rejected. This target check is not a desktop sandbox: global input, focus races
and actions in other programs can affect other applications.
Desktop observations may contain screenshots sent to the selected model.
Undelivered native actions are reported as errors. For Electron text inputs,
use a single click-plus-type transaction and verify the resulting value; a
background `setText` request can be ignored by Electron.

For later macOS packaging, retain the app's production `node_modules` (including
Pi SDK, `jiti` and `pi-computer-use`) beside the application code. Keep
`dist/app/computer-use-worker.mjs` in that same real-file package tree; with ASAR,
unpack the worker **and its production dependencies** into `app.asar.unpacked`.
Copy `dist/app/computer-use/` to `Contents/Resources/computer-use/`, and `skills/`
to `Contents/Resources/skills/`. All lookup paths are relative to the application,
not the developer's home. Run `npm run test:pi-resources` for resource/worker/helper checks and
`npm run test:pi-integration` after building to verify a moved unpacked package. `npm run test:pi-native` optionally launches the staged helper for diagnostics
and shutdown only; it does not capture the screen or request permissions.
The local build uses an ad-hoc signed universal Mac helper; Developer ID
signing/notarization of a release is a separate distribution step. Desktop-control
packaging on Windows/Linux is not implemented by this Mac integration.

## Workbench

**Project & results → Export…** creates a checked `.tar.gz` package for
ESI/OpenCFD OpenFOAM **v2512**. Choose the current setup or a saved run, then:

| Mode | Included work | Starting point |
|---|---|---|
| Ready-to-run OpenFOAM case | Existing region meshes, fields, material/boundary dictionaries, Allrun and instructions | Initial conditions or the latest complete reconstructed serial time |
| Remote mesh and solve project | Saved spec, source STEP when needed, Python workers, standalone JavaScript runner, Allmesh/Allrun and dependency instructions | Initial conditions; meshing takes place on the recipient computer |

Click **Ask Pi to check** to append a request to the existing chat draft without
sending it automatically. After Pi calls `check_case_export`, reopen Export to
reuse its report. **Check completeness** runs the same deterministic check
directly. **Export archive…** stays unavailable until a matching report passes;
files and options are checked again before saving. Setup/task/file changes
invalidate a receipt. Receipts are held only until application restart.
Cancelling the save dialog writes nothing; existing destination files are not
overwritten. Every archive includes `export-manifest.json` with per-file SHA256.

For example, ask: “请检查当前配置的远端网格与求解工程包是否完整，暂不生成网格、
不运行求解器，也不导出文件；通过后我会使用 Export 按钮导出。”

Export never meshes, solves, benchmarks or changes the source case. Existing
solver exports require passed mesh records and valid regional input files;
incomplete reconstructions, binary fields, external links, custom code/libraries
and unsupported solver formats are reported rather than exported as ready.
Remote preparation can be exported before any local CAD meshing, so it does not
require the source computer to fit the intended mesh in RAM. Its recipient still
needs sufficient RAM/disk, Node.js 22.19+, the v2512 runtime, and for CAD, the Python
environment described in the package. No application install or API key is
needed on the recipient. Both modes cover the **OpenFOAM thermal stage**;
CalculiX stress/warpage and temperature mapping are not exported.

In the unpacked solver package, `bash Allrun` defaults to serial execution;
use `NP=4 END_TIME=5000 bash Allrun` to select target MPI allocation/end time.
In a remote project use `bash Allmesh --cores 4`, then `bash Allrun --cores 4`.
Read its README before rerunning: generated cases/results are preserved unless
`--rebuild` or `--rerun` is explicitly requested. Follow the included mesh-check workflow before solving. File completeness does not certify physical accuracy, mesh
independence or target hardware feasibility.

Checks: `npm run test:case-export`, and `npm run test:gui -- --case-export`.
Application builds also produce `dist/app/remote-runner.mjs`; packaged releases
must ship it beside `worker.py` and its three CAD Python helper modules in their
resources directory.

Use **Project** in the main toolbar to see and switch the active project.
Settings also lets you create a project. ThermalSim reopens the last
successfully opened project at launch. If it is missing or cannot be opened,
the app shows a notice and opens `default`. Unsent text and files stay with
their original task when you switch projects.

In **Project & results**, switch between **3D models** and **Results** at the
top of the drawer. The first visit opens Results if the project has saved runs
or Studies. The drawer remembers the chosen tab for each project. Results
shows the latest 20 runs. **Load more** adds another batch, and **Search
results** searches all saved runs by title, run ID, case name or setup, and
Studies by title or ID. Click **Studies** to expand its list.

Click **Edit** to select imported models, saved runs and Studies. Selections
persist while switching tabs and searching. **Select visible** adds the
displayed rows, and **Clear selection** clears both tabs. **Delete selected**
lists every selected entry for confirmation. Confirming moves the selected project
copies to macOS Trash; external originals and chat transcripts stay intact.
A run includes its whole generated case (mesh, setup and outputs). A Study
deletion removes only its comparison record; select its runs separately to
remove their files. Referenced runs require selecting their Study as well.
Deletion is blocked during calculations, previews and pending confirmations.
Failed items remain selected with an error; successful items leave the list.
Deleted result associations are cleared from tasks, while their drafts and
history remain. Reusing a deleted model requires reimporting it and reviewing
the setup again. Checks: `npm run test:project-delete` and
`npm run test:gui -- --project-delete` (isolated Electron, including native Trash).

Click the layout icon beside **Import model** to switch between
**Single Column** and **Three Columns**. **Single Column** shows **Chat**, **CAD Repair**, or **Simulation Setup** on the
left. The 3D view and results stay on the right. **Three Columns** shows all
three sections for the current conversation across the top, with the 3D view
and results side by side below. Each section scrolls independently under its
header. Drag the dividers to resize the panes. ThermalSim remembers the
layout, the selected section and the divider positions. Project & results,
Materials and Tutorials open as drawers. Click outside an open drawer or press
Escape to close it. Settings and simulation confirmations
use keyboard-accessible dialogs. The application's logo is the user's supplied
image, used unchanged in the header and favicon. The runtime Dock uses a derived
1024×1024 PNG with transparent margins and a rounded silhouette, so its visual
size fits macOS. The macOS build also generates a multi-resolution
`dist/app/renderer/app-icon.icns`; the original logo file is retained unchanged.

To add OpenCode Go, open **Settings → Cloud provider API key**, select
**OpenCode Go**, enter its API key and click **Save key**. Then choose an
`opencode-go` entry under **Selected model**. The bundled provider catalog supplies
the models and their API protocols; no custom Base URL is needed. Adding the key
keeps an already selected model until you change it. Account setup is described
in the [OpenCode Go documentation](https://opencode.ai/v2/docs/console/go/).

**Settings → Thinking effort** lists only the levels supported by the selected
model's catalog metadata. A model without reasoning controls shows Off and a
disabled selector. Selecting a model or effort saves the effective level under
its `provider/model` key in `<home>/data/agent/settings.json`; switching models
restores their own levels. An explicit model selection becomes the default for
new or empty conversations, and survives restart. Existing conversations retain
their model selection and apply that model's saved effort. Preferences are saved
automatically; model changes are disabled during active responses/confirmations.

Small text immediately left of **Send** (or **Stop**) shows the current model,
thinking level and estimated context occupancy, e.g. `Context ~25.0% · 32K / 128K`.
Hover for the provider, full model name and exact token estimate. Usage updates
after messages, tool results and compaction; it excludes unsent drafts and is
not cumulative API billing or the length of the visible chat history. `—` means
the runtime has no current estimate, including after compaction until the next
response. Models and their context limits come from the installed SDK catalog.

User and assistant messages render Markdown headings, emphasis, lists, tables,
quotes and code. LaTeX formulas support `$...$`, `$$...$$`, `\(...\)` and
`\[...\]`; long display formulas scroll within the message. Code blocks and
inline code keep their literal contents. Formula rendering and fonts are
bundled locally, and malformed formulas retain their source without breaking
the conversation. No AI call is needed to render existing history.

Select message text and right-click **Copy** to copy the selection, including
rendered Markdown and formulas, through the system clipboard. Formula copying
uses the browser's rendered selection; it does not convert to LaTeX source.
The input box also offers native Undo, Redo, Cut, Paste and Select All actions.

Use **Attach files** beside the chat input, or drop files into the assistant,
to attach STEP (`.step`, `.stp`), PDF, Excel (`.xlsx`, `.xlsm`, `.xlsb`, `.xls`), `.docx`,
`.csv`, `.tsv`, `.md`/`.markdown`, `.txt`, `.json`, `.yaml`, `.yml` and `.zip` files
(case-insensitive). You can attach a STEP model and its supporting documents together.
Pending attachments stay with their task across restarts and can be removed
before sending. Click **Send** with a question, or send files alone to request a
summary. The selected model receives file references on Send and can read extracted
text through `read_attachment`. Standalone STEP files stay local. The assistant
uses a verified project-relative path and SHA-256 to inspect them with local CAD tools.
Drop STEP files on the workbench to import them directly into the project.
The top bar shows the active project and conversation in one button. Open its
menu to switch projects or conversations, start a **New conversation**, or select
**New project** to open an empty project with its own first conversation.
Spaces in a new project's name become hyphens.
Use the pencil on a project row to rename it without moving its folder.
Use the trash icon to review and move the whole project to the system Trash,
including its conversations, CAD, meshes, results and any listed managed cloud
returns. Original import files and manually exported copies stay where they are.
In single-column mode, the Chat, CAD Repair and Simulation Setup controls share
the active panel's header. Chat history and setup review are available on that row.

PDF extraction reads the text layer locally and labels each original page.
Pages without extractable text are flagged. For image-only scans, run OCR
first and attach the searchable copy. Excel extraction preserves sheet names,
cell addresses, values, number formats,
merged ranges and available saved formula results. Macros are never run.
Formulas are not recalculated; missing caches are reported as unknown and saved
caches may be stale. Word preserves body
paragraphs and table rows/cells; images and embedded objects are not OCRed.
Text documents retain source contents and order. Pi should cite source locations,
compare part names with CAD, and resolve units or assignment ambiguities before
applying physical properties. Existing simulation approvals still apply.

Use **Attach folder** beside **Attach files** to select a folder, or drop a folder
into the assistant. ZIP/folder attachments preserve relative paths and all
regular original files. Each package counts as one attachment; the chip shows
its file count. On Send, the agent receives a bounded inventory and can search
or page members with `list_attachment_files`, then read exact member paths with
`read_attachment_file`. Text/configuration files (including extensionless
OpenFOAM dictionaries) and material spreadsheets are read on demand. STEP,
BREP, STL and other binaries stay intact; CAD inspection uses the verified
project-relative path. Import does not execute included scripts, recursively
unpack nested archives, apply materials/settings, or start a simulation.

ZIP limits: 512 MiB compressed, 512 MiB per member, 1 GiB expanded, 10,000
entries. Folders use the same member/expanded limits. Text members up to 10 MiB
are paginated; PDF/Office members retain the document extraction limits below.
Encrypted, split, ZIP64 and non-ZIP archives are not supported. Unsafe paths,
links, conflicting names, invalid CRCs and changing sources are rejected;
member reads verify the complete SHA-256. Copying and extraction run outside
the GUI thread and can be cancelled. Select a folder outside the current task's
attachment storage. Large packages occupy local disk for their frozen copies.

Each message accepts up to 8 attachments. Standalone STEP files allow 256 MiB each.
Individual documents allow 10 MiB each, with at most 1,000,000 extracted
characters per file. Parsing runs in a cancellable, time- and memory-bounded
worker; oversized, encrypted and unreadable files report errors. Save legacy
`.doc` files as `.docx` first. Originals and extracts are kept under
`<project>/.thermal/attachments/<task-id>/`; external source files stay intact.
Checks: `npm run test:attachments` and `npm run test:gui -- --attachments`.

### Fill a component material from Registry

Use **Settings → Registry** to connect once, then fill material gaps in
**Simulation Setup**. Imported values and their sources are saved in the task.
For setup and lookup steps, open **Tutorials → 连接 Registry 并按需导入材料**.
[Read the guide](../tutorials/04-registry-materials/guide.md).

### Prepare and run a thermal case from the conversation

1. In a task, attach the STEP, the test report and any material or operating
   data. Send them with the simulation objective. If more than one STEP was
   sent, select the intended model under **Simulation Setup**.
2. Review the draft and answer the missing or conflicting inputs in chat.
   Expand a cited value to see the original quote and its location. For a test
   reproduction, confirm that the heat input, cooling and measurement
   conditions describe the actual test. Use **Work on setup in chat** to
   continue the discussion.
3. Open **Review simulation setup** from **Chat**, or open **Review settings** in
   **Simulation Setup**. Review the STEP units, ports, material assignments,
   heat loads, contacts and mesh parameters. Pending inputs appear above the
   settings. **Confirm setup and prepare mesh** checks the selected
   STEP, estimates resources and generates and checks the mesh. Chat shows
   **Preparing mesh…** while the mesh is being prepared. You can keep editing
   your draft and send it once preparation ends.
4. Check the mesh and resources, then select **Start solver**. The original
   Chat shows a saved notice when the run passes verification, fails or stops.
   Reopen the task to see its saved outcome. The card shows the result checks
   and metrics. **Open result** opens the viewer.

**CAD Repair** and **Simulation Setup** show the task's **Current analysis model** (current
analysis model) with its revision and STEP hash. Use **STEP preview** to inspect
another version or **Return to current analysis model** to return to the analysis model. The
results panel keeps the saved run selected during geometry preview. **Open run
view** opens that run's field display, including after reopening the task.
Use **Selected model** in the viewport to keep an imported STEP, saved result or mesh on screen. **Current step** follows the latest model, physical domain, port, interface or mesh under review. Switching views leaves the draft and approval decisions intact.
Hover over a toolbar icon to see its name. At narrow widths, the toolbar wraps so every action stays accessible.

After strict mesh acceptance, the viewport opens the exterior of the accepted OpenFOAM mesh. Select a region or boundary patch to inspect its native faces. The view identifies the loaded scope. While the next preview loads, the viewport keeps this task's last available view. If reading fails, the viewport shows the reason and offers a retry. With no previous view, it opens a coarse preview of the bound analysis STEP when available. Verified temperature contours follow the result verification step.

Choosing another STEP pauses automatic switching. Each view remembers its camera when you return to the same model or result.
In a STEP or mesh preview, lower **Model opacity** below the viewer toolbar to see through the outer surfaces. Set it back to 100% for an opaque view.

Under **STEP baseline**, choose the new file and click **Adopt as analysis model** to
adopt it. Re-selecting identical STEP content keeps the current revision.
When applying a different model, **Historical analysis models** lists the prior model and
settings snapshot, plus linked Case and run details when available.

**CAD Repair → Processing history** lists this task’s measured geometry, heating
surface assignments, mesh retries and checks, and recorded STEP revisions.
Expand **Evidence** for measurements and the local receipt. A **Same STEP**
row records work on the setup or mesh using the existing geometry. Candidate
and adopted STEP rows identify the model version and offer a read-only preview
when the referenced file is available.

Ask the assistant to prepare a checked OpenFOAM Case when you want to stop
at mesh acceptance. The task resumes after a matching CAD or setup approval,
verifies the adopted geometry with strict checks and displays **Open Case
folder** when the Case inputs and mesh have been verified. On OpenFOAM v2512,
the task records native mesh diagnostics, including region and bad-set bounds
when available. A measured box-grid incompatibility can offer one approved
Gmsh retry with the same STEP, physical settings and quality requirements.

The workflow runs a single steady or transient thermal Case. Editing the setup or
selecting another STEP requires fresh mesh and resource checks. Reopening
the task restores the draft and the last execution receipt.

After Confirm, the task posts the mesh execution receipt in Chat and the
configured Pi model explains it in the same conversation. Gmsh failures retain
the native log and the face or node coordinates available from the failed mesh
in **Mesh failure evidence**. When two short arcs leave an extruded face with
only two boundary nodes, **Approve local Gmsh retry once** authorizes one
interior node on each measured arc. The retry uses the same STEP, setup, mesh
limits and acceptance checks. **Start solver** remains a separate approval.

For a failed v2512 cover-plate mesh attempt, open **Receive a checked project
mesh** in **Simulation Setup**. Select a project Case and click **Verify and
use this mesh**. ThermalSim rebuilds the setup in a new Case and runs strict
checks on the submitted mesh. For each cover port the app compares the CAD
fluid opening after pin-tip occlusion with the OpenFOAM patch area. It allows
the measured area misclassified at the circular rim within one local cell
width. **Port opening areas** shows the net area, mesh area, difference and
allowance. A passing receipt appears in the original Chat, and **Start solver**
remains a separate action.

To authorize a local trial to submit its result, click **Accept a local mesh
result**. After publishing the checked Case into the same project, run:

```sh
node scripts/return-project-mesh.ts <project-directory> <task-id> <request-id> <case-id>
```

Use the task and request IDs shown in Setup. The original task receives the
result when open. The Case must contain its native Case and strict mesh
reports, the ASCII Gmsh 2.2 `mesh.msh`, and `.thermal/mesh-trial.json` with
`stepSha256` and `hashes["mesh.msh"]` for the STEP source and mesh bytes.

Checks:
`npm run test:workflow`, `npm run test:analysis` and
`npm run test:gui -- --simulation-workflow`.

### Conversation tasks

The compact task bar replaces the former assistant/model header. Use **＋** for
an independent task, or the task-name menu to create a named task linked to an
existing result. The task-name menu is a compact sidebar-style list: single-line
rows, a soft selected state, hover/focus actions and delayed title/project/time
previews. Right-click a row (or press Shift+F10) to rename or archive it. Arrow
keys, Home/End and Escape navigate and dismiss the list; clicking outside also
closes it. **＋** beside the project name opens title/result settings for a new
task. Search and Show archived tasks provide access to older tasks. Motion
respects the system's Reduce Motion setting.
Models, materials and result files remain shared by the project; each task keeps
its own transcript and simulation draft. Input drafts and reading positions are
saved per task on this device. Model readiness is shown next to Settings; it
indicates configuration, not a background API connectivity probe.

Task metadata and simulation drafts live in `<project>/.thermal/tasks.json`;
Pi transcripts remain in `.thermal/sessions/`. Existing transcripts are retained
as Earlier conversation. Restoring settings does not restore approval: review,
mesh and resource gates must be checked before another solve. Active operations
and pending confirmations block task switching. Archive hides a task without
deleting its history; switch away before archiving the active task.
Hover or focus a task row to show **Delete task**. Confirming hides it from
normal navigation. Use **Show deleted tasks → Restore deleted task** to recover
its transcript and drafts. Deleting the active task opens the most recently
updated available task, or creates a blank task. Models and results belong to
the project and are kept when a conversation is deleted.

Type **/** in the assistant input to open the command popup above the composer.
Keep typing to filter **/compact** and **/recap**. Click a row or use the arrow
keys and Tab to fill the input, then press Enter or Send. Escape dismisses the
popup. Both commands use the configured model. **/compact** uses
Pi's native compaction to shorten model context while keeping the full visible
history. **/recap** adds a summary of decisions, progress and open work to the
conversation, with tools disabled for the summary. Pending attachments stay in
the draft during either command.

**History** searches questions in the current task. The left-edge conversation
rail uses compact, centered marks. Hover to expand nearby marks and preview the
question with its first assistant reply; move vertically to browse, then click
the mark or preview to jump. Moving into the preview keeps it open; leaving
closes it. The bookmark icon saves a local marker for this task. Focus the rail
and use Up/Down or Home/End to browse every question, Enter to jump, Tab to enter
the preview and Escape to dismiss. The toolbar's previous/next buttons also jump
between questions. Motion respects Reduce Motion. The renderer mounts a bounded
message window, with earlier/later loading and Jump to latest. History comes
from the complete saved branch, independently of model context compaction.

The viewer toolbar keeps the controls in one row. Hover over an icon to read
its action. Use **＋ / −** to zoom, the projection icons to switch between
**Perspective** and **Orthographic**, the four arrows to **Pan**, and the
curved arrow to **Restore view**. Switching projection
keeps the viewing direction, focal point and apparent size at the focal plane.
**Fit model to view** retains the current projection. Toggle **Pan** and
drag with the primary mouse or trackpad button to move the model across the
viewport. Toggle it again to rotate. **Restore view** exits pan mode and fits
the model in its initial orientation. In a flow section it looks straight at
the selected plane using orthographic projection. The section coordinate,
visible regions, colours and line settings are retained.

Open a saved calculation with **Project & results → Results → Open**, then choose
**Edit contours** in the viewer. Temperature, and the displacement/von Mises
fields available in mechanical results, use the actual saved point values.
The editor supports automatic or explicit colour limits, continuous or banded
colour, reversed palettes, a legend, a maximum marker, mesh edges and standard
3D/XY/XZ/YZ views. Explicit limits clamp the displayed colours; they do not
change the result values. Apply edited limits before saving or exporting.
Changing the displayed field clears the previous field's limits.

**Save view** stores this result's field, colour settings, visible objects,
slice plane, context opacity, deformation setting and camera. Reopening it
restores the saved view. **Revert to saved** discards current display edits;
**Reset view** restores defaults (save afterward to retain the reset).
Display sidecars are stored under the project's `.thermal/contour-views/`,
bound to the case/run records and displayed result time. A changed result does
not silently inherit an old scale. Damaged settings are reported and the
original sidecar is kept until an explicit save.

**Export PNG** uses a native Save dialog and exports the current rendered view
with its selected legend, run/time, field/unit, colour limits and deformation
factor. Rendering is up to twice the viewport resolution, bounded to 4096 pixels
on its longest side before adding captions. Sampling/error/empty states cannot
be exported as completed figures. Save failures preserve edits; cancelling an
export writes no image. On small windows or at high zoom, the existing
**Hide assistant / Hide results** controls provide a larger viewport.
These operations use saved results. For a 3D case with both a solid temperature
and a fluid velocity field, choose **Flow + solid section**, select **XY**,
**XZ** or **YZ**, enter the coordinate in **mm**, then click **Apply position**.
For example, **XY** at **Z = 3 mm** cuts through the pins in the synthetic
pin-fin cold plate. The solid faces show temperature in °C. The lines follow
the in-plane velocity and their colour shows the full three-component speed
in m/s. In **Edit contours**, **Colour map** sets the solid temperature
palette and **Streamline colour map** sets the velocity palette. Each has its
own limits and legend. **Export PNG** includes both legends and the section
coordinate.

Under **Streamline paths**, click **Fine spacing** for a denser view, or choose
**Millimetres**, enter the seed spacing, and click **Apply spacing**. The editor
calculates the lower limit from both dimensions of the fluid section and the
budget for candidate seeds. The upper limit for new entries is one twelfth
of the section's longest dimension. Automatic spacing uses one forty-eighth
of that dimension. Fine spacing uses a quarter of the automatic value, within
the displayed range. For the 168 × 68 mm EG30 section at Z = 7 mm, the range
is 0.2–14 mm, automatic is 3.5 mm, and Fine is 0.875 mm. A saved view can
still reopen with a coarser spacing selected in an earlier version.

Smaller spacing places seeds closer together in the saved velocity field.
**Continuity → Long streamlines** lets paths continue closer to nearby lines
while respecting the fluid boundary. **Stroke width (px)** changes the
thickness drawn on screen and in the PNG. New views use 0.5 px. Choose
0.25 or 0.1 px for finer strokes. Previously saved views retain their width.
Changing the width or palette updates the figure immediately. Changing
spacing or continuity retraces the velocity section. **Save view** retains
these settings and the camera.

Verification: `npm run test:contours` covers the storage/validation boundary;
`npm run test:gui -- --contours` exercises the real renderer with an isolated
production sidecar/PNG backend. Set `THERMAL_PLAYWRIGHT_MODULE` if Playwright is
provided externally. `THERMAL_CONTOUR_CASE=/path/to/a/small/saved/case node
scripts/test-contour-native.mjs` additionally copies that case into a temporary
home and tests the actual main/preload/renderer, with network blocked. It only
post-processes the copy and verifies the original case hashes. With the saved
synthetic pin-fin benchmark at iteration 591, append `--pin-fin-flow` to exercise
millimetre entry, seed spacing, continuity, pan/restore, saved settings and
native PNG comparisons for independent palettes and stroke widths.
Use `--fine-flow` with `THERMAL_FINE_Z_MM` and `THERMAL_FINE_SPACING_MM`
to verify manual and preset spacing, subpixel PNG strokes, and reopening an
older contour view on a copied cold-plate case.

The temperature viewer offers **Solid / Coolant / Both** in both **Surface** and
**Slice** modes. Slice samples saved internal temperatures on XY, XZ or YZ planes;
the position slider spans the whole model. Switching regions keeps the same
physical plane, and Both uses one temperature scale for solid and coolant.
Objects checkboxes select the individual regions to sample. The first slice
starts in the selected regions' overlapping bounds, or their combined midpoint
when they do not overlap. Solid context opacity supplies a neutral structural
reference without fading the coloured solid slice. **Lock scale** fixes the
temperature range for comparison; otherwise it follows visible temperature data.
Solid-only results also support Slice; Coolant and Both are disabled when there
is no fluid region.

Sampling uses OpenFOAM `postProcess` in a separate cached case under
`.thermal/viewer-slices/`, with a custom control dictionary and saved fields/mesh
used only for reading. It never starts a solver or changes source case settings.
Requests are debounced, queued and cached. An empty intersection is identified
explicitly; other regions remain visible. Sampling failures name the affected
region without replacing successful results or inventing a field. The internal
slice IPC returns `patch: null, rangeC: null` for a confirmed empty intersection.

Drag a boundary to resize the assistant, 3D view, results or resource drawer.
Hovering shows the resize cursor. Sizes are remembered on this computer.
Focused boundaries also accept arrow keys (Shift for larger steps), Home / End
for limits, and Enter or double-click to reset; Escape cancels a drag. The
workspace buttons hide or show the assistant and results. At narrow widths or
high zoom, the assistant opens over the workspace and keeps the same draft.

For GUI and Markdown renderer tests, make Playwright available through `THERMAL_PLAYWRIGHT_MODULE`
(an absolute module path) if it is not already installed. Tests use a temporary
Electron profile and synthetic IPC. `THERMAL_GUI_PROJECT` optionally reads saved
run records, monitor output and existing VTK caches; it refuses all solver and
export commands. `THERMAL_GUI_EVIDENCE` selects the screenshot/check output folder.
`node scripts/test-gui.mjs --tasks` checks task/history and temperature-view interactions.
`node scripts/test-gui.mjs --slices` runs only the Solid/Coolant/Both slice checks.
`node scripts/test-gui.mjs --copy-context` checks native menu creation, selected
message text, input editing roles and task-menu compatibility. Actual macOS
menu clicks and clipboard results require a separate unlocked-desktop check.
`npm run test:models` checks model/effort persistence and context accounting with
an offline stream. `node scripts/test-gui.mjs --models` checks effort menus and
the composer readout, including narrow layouts and stale-task updates.
`npm run test:tasks` checks real task persistence and the agent host without model
requests. `npm run test:slices` checks sampled data and validation. To also test
post-processing on an existing solid or multi-region result, set `THERMAL_SAMPLE_CASE` to its
space-free case path and `THERMAL_HOME` to the existing runtime home; the script
writes only a temporary sampling cache and checks source-file hashes.

The pre-redesign GUI is **permanently retained in the local working copy;
never delete it**. Its signed archive and manifest are kept outside this
repository, and the retention rules are recorded in [AGENTS.md](../AGENTS.md).
The archive excludes simulation data, credentials and sessions. GUI rollback
must not overwrite those files.

## STEP import

In the app: **Import model…** in the top bar (or drop STEP files on the window)
copies them into the project's `cad/` folder under a plain name (identical files
are reused, a different file with the same name is numbered) and suggests asking
the assistant to inspect them. **Project & results** lists the project's models,
finished runs (with headline numbers) and studies; *Open* shows a run again in
the viewer with its checks and metrics, or a study as its comparison table.
*Import results…* copies finished cases from another project or computer (pick
a project folder, its `cases/` folder, or single case folders); their records
are pointed at the new place. The assistant is told about imports and reopened
results with the user's next message.

Import opens a 3D preview automatically, without sending a message or starting
a calculation. For batches, the first successfully imported file opens; other
models remain available through **Project & results → 3D models → Preview**. Partial import
failures are reported alongside successful files. Preparing a preview can be
cancelled; failures retain the previous view and offer **Retry preview**.

Large models have a separate, cancellable preparation stage (up to ten minutes
by default), followed by the app's two-minute drawing budget. The viewer shows
whether it is reading the STEP or drawing the model. Preparation publishes a
source-hash-bound geometry/name pair atomically; inspection, preview and probes
share that project cache. Legacy caches remain on disk while a verified cache is
prepared once. Changed sources and incomplete or damaged cache entries are not
silently reused.

`probe_geometry` reports preparation timing separately from its sixty-second
probe-execution budget, which includes loading the prepared model and measuring
the selected bodies/sections. Smaller selections reduce measurement work, but
do not shorten full-model loading. Errors retain their phase and entity pair;
a timeout or missing OCC runtime tag alone does not prove STEP corruption or
an overly fine mesh. Each invocation owns its output directory and request ID. Overlap measurements
use disposable copies in a separate two-body model, preserving the assembly and
avoiding per-pair cleanup across the full CAD registry.

`npm run test:cad-worker` covers worker isolation/cancellation, cache identity,
and real Gmsh overlap/cache regressions without starting a solver.

Inspection retains the complete inventory when OCC reports zero or negative
signed body volumes. `geometryIssues` identifies each affected body and keeps its
raw value; `overlapCheck.complete=false` explains that overlap checking has not
established a result. Empty `overlaps` in that state does not mean no overlap.
Resource estimation and case generation reject unresolved inspection findings
before preparing a simulation. No bodies are discarded, repaired or converted
to absolute volumes. Legacy inspection results are invalidated by the new
inspection version; saved sessions, models and cases are retained.

The preview's **Parts** panel displays STEP solid-body names. Search by name,
select a row to highlight its body, toggle visibility, or **Isolate selected**.
**Show all** and **Hide all** stay directly under the panel heading, even when
the window is scrolled or minimized. They affect every part, including other pages
and parts outside the current search.
Parts and **Preview notes** are independent floating windows. Their − button
minimizes them to their last manually moved compact position, or to the viewport
bottom if none has been set; ↗ expands Parts at the right and Notes at the left.
Both sizes remain draggable using the dotted heading. Dragging detaches
the window from its dock. Each window remembers its compact position independently
of expanded movements, including across reloads. Modes and positions stay reachable
after window/pane resizing. Arrow keys move the focused handle (Shift moves
farther), Home returns it to its current dock, and Escape cancels an active drag.
Each body has a stable identification color matching its list swatch;
selection keeps that color with a contrasting outline. These colors identify
bodies; they do not encode material properties or simulation temperatures.
Duplicate labels keep independent body IDs; unnamed bodies receive a fallback
name. Long lists show 50 rows per page and share one merged surface plus one
selected surface. Names come from the exported STEP solids: a fused single
solid remains one item, and names or assembly hierarchy absent from the export
cannot be reconstructed. This is a geometry preview with no temperature field.
CAD display triangulation is independent of the simulation mesh. If some faces
have no display triangles, **Preview notes** discloses the missing coverage;
the original geometry remains available for separate mesh and physics checks.
Preview statistics appear as small text below the filename, within its displayed
width. An arrow appears when text is truncated; it expands the full text in the
same width. Very long details remain scrollable. Previews have no footer stats box.

Checks: `npm run test:step-preview` (real STEP runtime required),
`npm run test:preview-flow`, `npm run test:gui -- --model-preview`, and
`npm run test:gui -- --viewer-windows`.

`inspect_geometry` reads each body's name, size and the file's length unit.
Bodies map to regions by name in the spec. Faces are selected the way a researcher
says them: `bodyFace` ("the bottom of the chip"), `bodyExterior`, or `domainFace`
on the air or coolant enclosure the app builds around the parts. Two meshers:

- **Box grid** when every body has only flat, axis-aligned faces (most
  electronics stacks, spreaders, rectangular fins). Grid planes run through
  every face; each grid cell becomes a hex block, so a 0.1 mm TIM costs four
  cells through its thickness rather than millions of tetrahedra.
- **Tetrahedra** (gmsh, conformal across bodies) for curved parts, converted
  with `gmshToFoam`.

## Warpage and stress (CalculiX)

Specs with a `mechanics` block (stress-free temperature, support) and the
parametric `lidStack` (die, TIM gap, cover with an optional insert above the
die) are solved with CalculiX instead of OpenFOAM; layer stacks with mechanics
too. The same tools, gates, studies and viewer apply.

- **Mesh:** structured quadratic bricks (C3D20R) through every edge of every
  part, bonded where parts touch, at least two through each layer.
- **Physics:** one steady coupled temperature–displacement step; film cooling
  h·(T − T∞) on outer faces (still air: h ≈ 10 W/m²K), the die's power as a
  volumetric source; held only against rigid-body motion; linear elastic.
- **Results:** junction temperature; junction-to-ambient, junction-to-case and
  TIM resistance (K/W and K·mm²/W); BLT nominal and under load; cover warpage
  (peak-to-valley after a best-fit plane, centre-to-corner bow); von Mises per
  part (maximum and 99th percentile); peel and shear stress at each interface.
  The viewer colours by temperature, displacement or von Mises on the deformed
  shape.
- **Checks:** energy balance from the film heat; TIM as 1D conduction (BLT/k);
  1D stack resistance; Timoshenko bimetal curvature and Stoney film stress;
  stresses above yield and corner concentrations as notes.
- **Materials:** `lookup_material` has typical values (Si, Cu, SS304, Al,
  Cu–diamond, CVD diamond, AlSiC, CuW, grease, indium, SAC305, alumina, FR-4).
- **Air computed by OpenFOAM (coupled runs):** a lid stack in an `enclosure`
  of air (natural convection in a closed box at ambient, or forced air) is
  solved by OpenFOAM first; the solid temperatures are then mapped onto
  CalculiX's mesh for warpage and stress. One run id, combined checks (both
  solvers' plus "temperatures carried over to the stress mesh"), and an
  effective h to compare with the 10 W/m²K assumption. Radiation through the
  air (`physics.radiation: "fvDOM"`, an emissivity per material, black walls).
- **Plasticity and power cycles:** `mechanics.plasticity` lets metals with a
  yield strength yield and harden; `mechanics.cycle` runs stress-free → room →
  (operating → room) × N. Reports the warpage and stress left at room
  temperature, the equivalent plastic strain and its increment per cycle
  (Coffin–Manson input), and whether the parts shake down.
- **Temperature-dependent properties:** k(T) tables (both solvers; OpenFOAM
  takes a fitted cubic) and E, ν, CTE, yield over temperature (CalculiX).
- **Creep:** Norton creep with Arrhenius temperature dependence for solders,
  acting over the cycle's ramp and dwell times.
- **Packages:** a substrate under the die (optionally through bumps +
  underfill), and a lid foot glued to it; the sealed cavity is an insulated
  void. Package warpage is reported at the substrate bottom.
- **CAD parts (e.g. a cold plate's own warpage):** OpenFOAM runs first; its
  solid cells become quadratic CalculiX elements (tetrahedra, prisms,
  hexahedra), so the temperatures carry over exactly. Reports the bottom
  face's flatness and von Mises per part; large meshes use CalculiX's
  iterative solver.

## Pin-fin cold plates without their cover

Benchmark cold plates are often a base with hundreds of pins and no cover or
coolant body. `inspect_geometry` groups identical bodies (e.g. 1192 pins), and
the spec covers them with a `*` pattern. Fluid domain `coverPlate`:

- a flat cover lies on the pin tips; the coolant fills the layer between the
  base's top face and the cover, inside the cavity outline (`auto`: the pins'
  footprint plus a plenum margin, or a rectangle);
- ports are round openings in the cover (centre and diameter, in the file's
  coordinates), selected with `{ kind: "port", id }` and given an inlet or outlet;
- coolants: water, ethylene glycol 30/50 %, propylene glycol 30/50 % (vol.), or
  custom properties;
- the heat load is usually a heat flux on the base bottom (`bodyFace` zMin).

A STEP model with physically closed internal channels can also have independent
surrounding air: retain `fluidDomain: { kind: "internalChannels", ... }` and add
`exteriorAir: { material: "air", paddingMm: { xMin, xMax, yMin, yMax, zMin, zMax } }`.
Each padding is positive, in mm, and `air` references a fluid material with preset
`air`. Gmsh builds separate solid, coolant and air regions. Port selectors belong
to coolant; `domainFace` selectors belong to the outer air box. The air excludes
cylindrical supply/exhaust access passages from each port to the air-box boundary;
these passages have insulated walls. Review this assumption in the native domain
preview. An assumed `coverPlate` has no physical lid or perimeter walls, so it
cannot be combined with exterior air; model the closed solid housing and use
`internalChannels` instead. Domain preview constructs the same native CAD
partition as meshing and generates display triangles without a volume mesh.

For a rectangular heater defined by the pins, use `measure_feature_envelope`
with the selected project STEP and the margin in mm per side. It measures
the complete XY projection of proven prismatic pins and saves the four
extreme face references. `preview_surface_patch` takes the saved
`envelopeEvidenceId` and measures coverage on the original bottom face.
Use its returned `where` in a `surfacePower` boundary after confirming the
total watts. Gmsh imprints that rectangle as a separate solid boundary. The
local mesh gate checks its measured area against the CAD preview and runs
strict OpenFOAM checks. The cavity review reports the effective fluid opening
of each port and checks that the coolant cross-section is connected.
If the STEP changes, measure and preview again. For a remote solver, export
the checked case with its mesh already generated locally.

The layer is meshed by the **extruded mesher**: the cross-section at mid-height
(cavity, pin outlines, port circles) is meshed in 2D and stacked in layers
graded towards base and cover; prisms (triangles) or mostly hexahedra (quads).
The base below gets tetrahedra (and pyramids under quads) that match face for
face. The pins must be prisms (straight walls); tapered pins are refused with
the reason and can use tetrahedra instead.

**Mesh choice.** For CAD geometry the assistant shows every scheme and
resolution the engine can build (box grid, extruded prisms or hexahedra,
tetrahedra at coarse/medium/fine, i.e. 3, 4 or 6 cells across the narrowest pin
gap) with cells, memory and run time on this computer, plus a custom size. The
user's choice goes into the spec; the review step waits for it.

**Back to setup** stays visible above the scrolling mesh table. It cancels this
choice, stops the assistant turn and keeps the current setup for editing; Escape
does the same. Over-budget options cannot be selected. **Request changes…** is a
separate feedback path that asks the assistant to continue discussing the mesh.
Stop also releases a pending mesh/setup confirmation rather than leaving the
conversation locked. Focused checks: `npm run test:mesh-cancel` and
`npm run test:gui -- --mesh-back`.

**Feasibility and diagnosis.** `preflight_model` reviews incomplete or complete
setups before mesh choice. Optional bounded CAD probes and resource estimates
do not generate a full mesh or run a solver/calibration. Solver RAM and runtime
are explicitly separate from unknown CAD, meshing and post-processing costs;
local-model occupancy is deducted when observed and otherwise marked unknown.
An estimate fitting memory is not a guarantee that the whole job will fit.
When no choice fits, **Diagnose alternatives** asks the assistant to investigate
without approving a run. `diagnose_case` explains recorded failures and can read
a saved run's checks, keeping them separate from the current draft.

**Inspect and repair a STEP from chat.** Ask “Check this STEP for overlap”
or “Keep the housing and trim the interference on the bracket.” Inspection
and a local candidate can start before the thermal setup is complete. The
assistant identifies the named instances and measures an edit window from the
STEP. Review the location, bounds and affected settings in **CAD repair**,
then select **Approve and create candidate**. The source STEP stays intact.

Preview a candidate and review the affected boundary, heat-source and contact
assignments before using **Adopt repaired STEP**. If you add or change
assignments, choose **Review candidate with current setup** to reuse the saved
STEP and review the new settings. You can continue from an approved candidate
when more than one local overlap needs attention. Each edit needs a separate
review. The app keeps the source and intermediate revisions and verifies their
instance mappings before you adopt a complete candidate.

The local overlap trim supports two simple boxes through Gmsh and supported
assembly instances through an OCP 8 runtime. Native validity diagnosis can
identify invalid faces and edges. The assistant can measure both sides of a
shared 3D edge and submit a locally generated protection manifest when
both parameter curves can be refitted on the original guide and supports.
When earlier protections cover those curves, a task user can authorize just
the two face-side changes. The CAD review and repair status show the exact
scope and record individual fit and STEP readback results.
For a measured non-seam edge, ask the assistant to compare the default and
bounded automatic search targets with `diagnose_pcurve_fit`. The CAD Repair
panel shows each face side's effective goal, original tolerance, best measured
full-edge deviation and worst position. It also shows the separate whole-solid
native and STEP readback verdicts. A verified receipt can prefill the repair
approval with the same numerical goals. The source guide, supports, endpoints,
tolerances and assembly protections remain required.
`repair_status` reports the current task's registered `toolInterface`, including
its version, actions and numerical fit support. ThermalSim checks the CAD skill's
declared interface when it opens a task and when the skill is read.
Parameter-curve reprojection is limited to
supported line or circle edges on planar or cylindrical faces with a bounded
edit area and protected geometry, contacts and tolerances. A report that
requires rebuilding faces or an unsupported repair returns a blocked stage
with evidence. The corrected STEP can be reimported from CAD.

Once the setup is complete, use **Prepare strict mesh** to run isolated
OpenFOAM topology and geometry checks and review each region and interface.
Geometry and mesh failures show a blocked or failed stage with the recorded
reason. Case preparation and solver approval still use their separate
simulation controls.

`probe_geometry` reads selected bodies and x/y/z sections in mm, independent of
cold-plate recognition. It saves source hashes and evidence under the project's
`.thermal` directory. Bounding-box extent is not local wall thickness. Probes
default to 60 seconds (maximum 120), 32 bodies and 12 planes; STEP inputs are
limited to 256 MiB and evidence to 2 MiB. Native OCC peak memory remains unknown.
The model receives at most 64 KiB of diagnostic text; omitted samples are explicit.

`preview_geometry_split` evaluates an axis-plane partition;
`create_geometry_revision` writes a new STEP plus `.revision.json` only after a
matching source-bound preview. Originals cannot be overwritten. New geometry
does not edit the active setup: re-inspect names and remap materials, boundaries,
interfaces and heat sources, then use normal mesh/setup confirmation. Partitioning
is not proof of mesh improvement. Generic CAD editing, arbitrary scripts and
automatic periodic-cell reduction are not enabled. A reduction must preserve the
requested quantities and satisfy physical, material and boundary assumptions.

Heat inputs distinguish `heatSources[].powerW` (whole-body total generation),
boundary `heatFlux.wPerM2`, and boundary `surfacePower.powerW` (selected surface
total). Unsupported heat-source fields such as `where` now produce a validation
error rather than being ignored. OpenFOAM surface total power must resolve to one
solid patch; its actual mesh area and resulting flux are returned before solving.
Ambiguous/missing areas block the mesh gate. CalculiX normalizes the total over
the selected face group. Global energy balance and iteration drift do not establish
accuracy; use suitable independent references and mesh/domain sensitivity.

Focused checks: `npm run test:physical-intent` (add `-- --solver` for isolated
OpenFOAM/CalculiX acceptance), `npm run test:resources`, `npm run test:preflight`,
`npm run test:geometry-evidence` (installed gmsh required), and
`npm run test:gui -- --preflight`.

**This computer's speed** is measured once (3D benchmark, ~1 minute, cached in
`data/calibration.json`), including a 2-process MPI test. Runs then use the
performance cores (`decomposePar`, `mpirun`, `reconstructPar`); if MPI does not
work, one core. The run panel shows seconds per iteration and the remaining time.

**Flow regime.** `auto` is checked, not assumed: Reynolds number in the ports
and in the narrowest pin gaps (or over a plate). Turbulent flow is solved with
k-ω SST: Spalding and Jayatilleke wall functions (valid at any y+, also on the
coupled metal–coolant interfaces), inlet turbulence from an intensity (default
5 %) and 7 % of the port or channel size. Verification adds the wall y+ and, for
a plate, the turbulent flat-plate correlation.

**Studies** run variants of a confirmed spec (port positions or diameters, flow
rates, coolants) one after another, with the same checks and metrics, into a
table filtered by a pressure-drop limit and sorted by temperature.

## Hand estimate (1D network)

`quick_estimate` answers "roughly how hot, roughly what pressure drop" in about a
second, before a mesh exists: a thermal network built from the spec with textbook
correlations (`src/engine/quick.ts`). It lists the network's resistances, so the user
sees what dominates (the ports, the film to still air, the TIM), and the Reynolds
numbers. Each value has a range. `verify_results` compares every finished run with
it ("Hand estimate (1D network)"): PASS inside the range, NOTE outside, with what
the network leaves out (e.g. a turbulent inlet jet). It is never a FAIL.

| Geometry | Network |
|---|---|
| layer stack | series t/k (k(T) exact), contacts, 1/h |
| plate in a flow | flat-plate correlation + plate conduction |
| lid stack (die, TIM, cover with insert) | TIM BLT/k, spreading in the cover (Lee et al. 1995), film coefficients, or still air: Yovanovich's small-body natural convection + radiation to black walls |
| pin-fin cold plate (`coverPlate`) | flow split between pin field and open side lanes at equal Δp; pin bank heat transfer (VDI/Gnielinski) with fin efficiency, Δp (Gaddis–Gnielinski) + endwall friction; base conduction and uncooled overhang; port losses |

Against the runs on the development machine (temperatures as % of the rise above
inlet or ambient):

| Case | Run | Hand estimate |
|---|---|---|
| Tutorial 1, TIM stack | 56.538 °C | 56.54 °C (exact) |
| Tutorial 2, plate in 1 m/s air (heated face, average) | 41.13 °C | 41.2 °C (+0.4 %) |
| Lid stack, h = 10 (CalculiX) | Tj 73.707 °C, R_jc 0.0727 K/W | 73.7 °C, 0.080 K/W (+10 %) |
| Lid stack in a closed box of still air (OpenFOAM, medium) | Tj 89.0 °C, h_eff 7.60 | 84.5 °C (−7 %), 8.15 |
| … black cover, radiation (coarse) | Tj 62.1 °C, 48 % radiated | 60.2 °C (−5 %), 46 % |
| Synthetic pin-fin plate, water 0.1 L/min, 2 W/cm² | surface avg / max 33.55 / 35.97 °C, Δp 256 Pa | 33.2 (−4 %) / 35.2 (−7 %), 263 Pa (+3 %) |
| … 20 W/cm² | 104.15 / 129.45 °C | 107 (+4 %) / 127 (−2 %) |
| … 1 L/min, turbulent jet (Re 12,000) | 58.8 / 78.7 °C, Δp 24.5 kPa | 57.3 (−5 %) / 65.1 (−25 %, NOTE: the jet), 25.5 kPa (+4 %) |

Only one pin-fin geometry has been compared so far; the user's 1192-pin plate is
the next one (on the Mac). Not covered yet: packages (substrate, lid foot), forced air
around a lid stack, CAD models other than cover-plate pin fins.

## Your own materials

The **Materials** panel (top bar) keeps the user's measured or data-sheet values with
where they come from: method, sample, date, temperature range. The library is
`data/materials.json` in the app folder, so every project sees it and it moves
with the installation. The assistant searches it first (`lookup_material`, marked
"your library") and saves values the user gives it (`save_material`, after reading
them back). Fluids use `save_fluid_material`; solids continue to use
`save_material`. Existing version-1 solid entries stay compatible.

**Materials → Add fluid…** creates reusable coolant data. Choose a constant
approximation or single-phase liquid temperature-dependent density, specific heat, conductivity and
dynamic viscosity. Each property accepts a constant, a temperature table, a
polynomial, or an exponential polynomial. Table rows are `temperatureC, value`
without a header, in the displayed SI units. Polynomial coefficients are in
ascending powers of `T°C − referenceTemperatureC`; the exponential option is
`exp(a0 + a1θ + …)`. The editor previews all four curves. Include the supplier
source URL, retrieval date, concentration (mass or volume %) and reference
pressure. **Use in setup…** prepares a message; it does not run a simulation.

The valid temperature interval is mandatory for curves. Nonpositive properties,
incomplete tables, >1% solver-fit errors and numerically ill-conditioned Kelvin
or enthalpy polynomials are rejected. OpenFOAM evaluates accepted properties at
the local fluid temperature; flow estimates use inlet properties and energy
checks use enthalpy flux. Each iteration's temperatures are recorded; an observed
excursion stops the run and fails property validity, even if later values return
inside the interval. This is monitoring, not a hard temperature clamp inside
OpenFOAM. Constant presets remain explicit 25 °C approximations; built-in air
retains its ideal-gas density. New fluid IDs cannot overwrite solids; replacing
an existing fluid requires Edit or an explicit tool replacement confirmation.
Applied fluid objects carry a source snapshot independent of future library edits.

**Cooling setup** in the workbench offers solid conduction, liquid cooling, forced air, natural
convection and a prescribed heat-transfer coefficient. It explains required
geometry and boundaries, lets air cases specify thermal radiation, and appends
the request to the current message draft. The assistant reviews the existing
setup and asks for missing operating data before changing or running it. Natural
convection uses air, gravity and buoyancy; a prescribed `h` does not solve airflow.

**Settings → Web research** enables `search_web` and `read_web_source` independently
of the selected model. Public search is enabled by default and uses Bing's public
feed without an API key. Optional Brave Search and public HTTPS SearXNG endpoints
are supported. Public-source HTML/text/PDF reads return URLs, retrieval dates and
bounded excerpts; use `nextCharacter` to continue long sources. PDF extraction
requires `pdftotext`; scanned PDFs need a text source. Service failures are shown
explicitly. Private-network URLs and authenticated redirects are blocked. Queries
go to the chosen search provider; Pi is instructed to send public-data queries,
not private case files or transcripts. Retrieved data must be checked against its
units, concentration and temperature range, then confirmed before saving. Web
settings live in `data/agent/web-research.json` with private file permissions;
saved search keys are not returned to the renderer. No material is auto-applied
and simulation confirmation gates remain unchanged.

Focused validation: `npm run test:fluids`, `npm run test:web` (add `-- --live`
for public search/HTML/PDF checks), and `node scripts/test-fluid-properties.ts
--solver` for isolated ESI field/energy/range acceptance. GUI checks use
`npm run test:gui -- --fluids`, `--cooling`, or `--research` after building.

- **Solid tables over temperature** are pasted as they are, from a spreadsheet (tabs), CSV
  or semicolons with decimal commas. The header names quantity and unit: `T (°C)` or
  `T (K)`, `k (W/mK)`, `E (GPa)` or `E (MPa)`, `nu`, `CTE (ppm/K)` or `CTE (1/K)`,
  `yield (MPa)`, `cp (J/kgK)` or `(J/gK)`. A k column becomes k(T) (both solvers); E
  and CTE become CalculiX's temperature table.
- **Plausibility checks** catch unit slips: cp in J/(g·K), density in g/cm³, E in MPa,
  CTE in 1/K, kelvin tables, decreasing temperatures. Errors block saving; warnings
  must be confirmed once.
- **`compare_materials`** swaps one material slot of the confirmed setup (the TIM,
  the cover, the plate alloy) for each candidate. It ranks them by hand estimate at
  once, then, after the user confirms, runs them all on the same mesh as a study:
  the table gets a Material column, the hand estimate per variant and the change
  against the baseline. Candidates keep the baseline's emissivity (the finish sets
  it).
- **Which property matters:** the hand estimate lists, per solid, how the headline
  temperature moves with its conductivity doubled or halved (tutorial 1: the TIM
  −5.95 / +11.9 K, copper −0.64 / +1.29 K; the lid stack in still air: no material
  above 0.11 K, because the air limits the heat flow).

`npm run test:materials` (real runs):

| Case | Result |
|---|---|
| Tutorial 1, TIM: BN TIM (k 5), the user's k(T) TIM (11.5–13 W/mK), typical grease (k 10) | 56.538 / 48.866 / 49.633 °C; each equal to the exact 1D value (k(T) within 0.012 K); Δ grease −6.905 K = estimate |
| Tutorial 3, cover ring: copper, AlSiC, stainless 304 (Cu–diamond insert, h = 10) | Tj 73.71 / 73.81 / 75.93 °C (estimate 73.71 / 73.83 / 74.25); warpage 0.63 / 0.091 / 0.68 µm, σ vM P99 73 / 13 / 100 MPa |

AlSiC's CTE (8 ppm/K) is close to the insert's (6.5), so the cover barely warps; the
temperature hardly changes, because still air limits the heat flow.

## Goals and guided optimisation

**Goals** (`spec.goals`): one objective (e.g. minimise the heated surface's maximum) and
limits (e.g. Δp ≤ 20 kPa, warpage ≤ 20 µm), on the study table's numbers. The review
card shows them, `verify_results` ends with a GOALS line (met, or missed by how much),
and study tables get a Limits column, the best row that meets every limit marked, and
a chart of the objective against the first limit (dots that meet every limit filled,
the others hollow; the allowed side shaded).

**`optimize`** searches the variables a study may change (ports, flow, inlet
temperature, coolant, a parametric shape's dimensions, materials) with few solver runs:

1. screening: up to 1000 candidates (a full grid when small, else a seeded Latin
   hypercube) through the hand estimate; invalid ones (ports outside the cavity,
   overlaps) drop out. Variables the hand estimate cannot see (a port's position
   along the plenum) are named;
2. the confirmed setup runs first, then a few good candidates far apart;
3. after each run the hand estimate is calibrated on the runs: a scale on each goal
   quantity's rise (or on Δp), plus the remaining residuals by inverse-distance
   weighting, exact at every run, which also carries what the network cannot see;
4. refinement: the calibrated model's best candidate among the screened ones and
   points around the best run (steps of ¼ to 1/32 of each range and a small cloud);
   it ends when the run budget is used or no candidate is predicted to gain.

It runs as a study (stop, study table, persistence), with a sentence per run on why
it was picked, and a report: best run with margins, runner-up, the trade-off.
Checked offline (`npm run check`) on the synthetic plate against a distorted "truth"
with an effect the network cannot see: within 0.05 K of a dense grid's optimum in
at most 7 runs. With real runs (`npm run test:optimize -- "" A B`; minimise the
surface max with Δp ≤ 200 Pa over flow 0.05–0.3 L/min and port Ø 1.5–2.8 mm): 5 runs
from 35.97 °C (baseline, Δp 256 Pa, over the limit) to 34.27 °C at 189.6 Pa; the last
pick was predicted at 34.27 °C. A 9-run brute-force grid's best within the limit was
35.89 °C.

## Verified results (OpenFOAM v2512, `chtMultiRegionSimpleFoam`)

| Tutorial | Check | Simulated | Reference |
|---|---|---|---|
| 01 TIM stack (100 W, 3 layers, 2 contact resistances) | temperature rise | 16.54 K | 16.54 K (1D series resistance) |
| | energy balance | 100 W in / 100 W out | — |
| 02 heated plate (1 m/s air, Re ≈ 6,400) | Nusselt number | 48.61 | 47.83–48.99 (laminar flat plate) |
| | energy balance | 0.31 % imbalance | < 1 % |

Synthetic STEP files (`scripts/dev/synthetic_step.py`, named like a CAD export):

| STEP case | Mesher | Check | Result |
|---|---|---|---|
| A TIM stack | box grid | rise vs 1D analytical (16.538 K) | 16.538 K, 0.00 % |
| B chip on spreader (3D spreading) | box grid medium vs fine | mesh convergence | +0.02 % |
| | tetrahedra vs box grid | independent meshers agree | +0.05 % |
| C copper + brass rod (curved) | tetrahedra | rise vs series resistance (25.503 K) | 25.474 K, −0.11 % |
| D finned heat sink in 2 m/s air, 5 W | box grid + fluid | energy balance | 0.021 %; R = 6.28 K/W; outlet +0.874 K = Q/(ṁ·cp) |
| E overlapping bodies | — | refused with the overlap volume | 125 mm³ reported |

CalculiX (`npm run test:calculix`):

| Case | Check | Result |
|---|---|---|
| A 1D stack (Si / grease / Cu), 25 W/cm² | rise vs q″·Σt/k | 8.079 K, −0.002 % |
| B Cu 1 mm / Si 0.5 mm bilayer, +100 K | Timoshenko curvature | −1.285 vs −1.284 1/m, +0.03 % |
| C 10 µm Cu film on 1 mm Si, +100 K | Timoshenko curvature; Stoney film stress | +0.1 %; −245.5 vs −255.3 MPa (−3.8 %, Stoney's thin-film error) |
| D lid stack (tutorial 3), 1 W, still air | energy balance; TIM vs BLT/k; coarse vs medium | 10⁻⁶ %; +0.07 %; warpage 0.626 vs 0.631 µm |
| E TIM gap 25 / 50 / 100 µm | TIM resistance slope vs 1/k | 0.1001 vs 0.1 K·mm²/W per µm |
| F plastic Cu film on Si, +100 K and back | film stress vs ∓σ_y; plastic strain vs closed form | −69.8 / +69.7 vs ∓70 MPa; −3.6 % |
| G lid stack, plastic Cu, 3 cycles at 4 W | runs, checks, shakedown verdict | 0.83 µm left at room; +0.76 % plastic strain per cycle |
| I SAC305 film creeping at 125 °C for 30 min | relaxed film stress vs closed form | not yet run (Mac) |
| J package: substrate, bumps, lid foot, adhesive | energy balance, package warpage; plastic cycles | not yet run (Mac) |

Coupled, OpenFOAM → CalculiX (`npm run test:coupled`):

| Case | Check | Result |
|---|---|---|
| A lid stack at h = 10, CalculiX alone vs coupled | same Tj, warpage, stress, BLT | 73.707 vs 73.708 °C; 0.6305 µm both; 65.84 MPa both |
| B lid stack in still air (closed box at 25 °C), coarse / medium | energy balance; TIM vs BLT/k; mapping | 0.14 / 0.006 %; +0.03 / −0.002 %; ≤ 0.04 % of the rise. Tj 90.5 / 89.0 °C, h_eff 7.43 / 7.60 W/m²K |
| C TIM gap 25 → 100 µm in still air | R_TIM slope vs 1/k | 0.0990; Tj +0.07 K |
| D still air + radiation, black cover (ε 0.9) | net radiation vs εσA(T⁴ − T_w⁴) | −0.8 %; 48 % of the heat radiated; Tj 62.1 °C |
| F Cu/Si bilayer from STEP, +100 K | bottom bow vs CalculiX-alone stack (−128.6 µm) | box grid −128.2 µm; tetrahedra −128.1 µm |
| E synthetic pin-fin cold plate, water, 2 W/cm² | temperatures carried exactly; checks | flatness 0.46 µm; 143,532 nodes in 144 s |

Turbulence (k-ω SST, `scripts/test-turbulence.ts`):

| Case | Check | Result |
|---|---|---|
| T flat plate, air 30 m/s, Re 1.9×10⁶ | Nu vs turbulent flat-plate band 2759–3543 | 3325; energy balance 0.036 % |
| J pin-fin plate, 1 L/min through Ø2 mm (Re 12,000) | coolant rise vs Q/(ṁ·cp) 2.746 K | 2.734 K (−0.4 %); Δp 24.5 kPa; jet slightly unsteady (note) |
| L same plate at 0.1 L/min, laminar vs SST | how much SST moves a laminar answer | −0.08 % (average), −0.2 % (max), Δp equal |

Lessons the checks caught while building this; each is now covered by a test:

- `turbulentTemperatureCoupledBaffleMixed` is superseded in v2512. With contact
  layers it converged cleanly to a chip temperature 11.7 K too low and did not
  conserve heat. The templates use `turbulentTemperatureRadCoupledMixed`.
- `linearUpwind` for energy undershot the inlet temperature at the plate's
  leading edge. The templates use the bounded `limitedLinear 1`.
- OpenFOAM ignores `controlDict` edits made within 10 s of the previous one,
  so stopping a run by editing `stopAt` failed on short runs. The engine
  creates a `STOP` file that the case's `abort` function object watches.
- On tetrahedra, the default Gauss gradient made the rod's conduction 5 % too
  strong (error in cells along the insulated curved wall). Tetrahedral cases
  use least-squares gradients: −0.11 %.
- Telling a face's outward side by probing just off it needs an offset well
  clear of OpenCASCADE's tolerance. A cylinder's vertices all sit on its seam, so
  the offset is scaled from the full bounding box.
- On prisms and tetrahedra (cold plates), `linearUpwind` lets the coolant dip
  up to 0.5 K below its inlet temperature in a few cells where a port jet meets
  the pins, on coarse and medium meshes alike. The bounded alternatives stalled:
  `limitedLinear` never converged, van Leer left an 8 % energy imbalance. The
  templates keep `linearUpwind`; a local undershoot under 10 % of the
  temperature span with balanced energy is reported as a note, not a failure.
- One poor tetrahedron in a cold-plate base ran away to −120 °C. The cause was
  too steep a size gradation under the floor (3 cells); it is now 6. Limiting
  the non-orthogonal correction instead cost accuracy and convergence on the
  curved rod.
- `wallHeatFlux` writes its volume field at every `writeControl` event despite
  `writeFields false`: a time folder every 10 iterations. It now executes every
  10 iterations and writes only at the end.
- Energy residuals plateau near 10⁻³ on unstructured meshes while temperatures
  are fixed to 10⁻⁶ K, so only flow residuals count towards convergence. A jet
  that never settles stops as "settled, flow slightly unsteady" with a note.

## Not done yet

- Side ports in a `coverPlate` cavity wall, arbitrary oblique fluid planes,
  and transition modelling.
- Boundary-layer grading in the box grid. Boundary-layer support for tetrahedral
  and extruded cold-plate meshes is described in the [roadmap](../ROADMAP.md).
- A signed distributable macOS bundle and a Docker runtime adapter.

## 瞬态计算

设置 `physics.time` 为 `{ kind: "transient", endTimeS, writeEveryS }` 即可做升温、冷却、功率脉冲或占空比工况（求解器 chtMultiRegionFoam）。`writeEveryS` 是最大写出间隔。若结束时刻不是间隔的整数倍，应用会缩短间隔，使最后一帧落在指定的结束时刻。热源可给出随时间变化的功率 `profile: [{ timeS, factor }]`（分段线性，最后一点之后保持不变）。

- 时间步自动调整：不超过总时长的 1/200、写出间隔和功率曲线最短一段的 1/5；有流体时还受 Courant 数限制，因此含冷却液或空气的瞬态计算步数较多、耗时较长。
- 结果：结束时刻的温度、每个零件在整个过程中的最高温度及其出现时刻（`peakTemperature`），报告中有各零件最高温度随时间变化的曲线。
- 能量平衡检查改为：整个过程中进入的热量 − 离开的热量 = 零件（和流体）中储存的热量。
- 暂不支持与翘曲/应力或 fvDOM 辐射一起做瞬态计算。

## 模型简化（去特征、闭合间隙、STL 导入）

- `find_features`：按类别和尺寸列出小特征（孔、圆角、倒角、Logo/文字等小细节、小零件），只测量不改文件；与用户确认后用 `simplify_geometry` 去除。
- `find_gaps` / `close_gaps`：找出零件之间的薄间隙（如芯片与盖板之间的建模间隙），经用户确认后用新零件填充（如 TIM，需指定材料）或延伸其中一个零件闭合。
- `inspect_stl` / `import_stl`：STL 不含单位，先显示按 mm、m、cm、µm、inch 解释时的尺寸，由用户确认单位后再导入；扫描数据可用 `remeshMm` 重新划分表面，并记录表面偏差和体积变化。
- 以上操作都只在 `cad/simplified/` 下生成新的 STEP 候选文件和 `.lineage.json` 来源记录，不改动当前设置；`adopt_geometry_candidate` 经用户在审核卡片中确认后才采用；`geometry_lineage` 显示已核验的修订链。来源缺失、记录无法读取或 SHA-256 不符时，会保留可核验的条目并说明历史在何处中断。

## 分析计划与验收（智能体判断）

- `set_analysis_plan`：与用户确认分析计划——工程问题、它决定什么、目标量（如 `maxTemperatureC`、`pressureDropPa`）的限值与精度要求，以及需要的证据（网格无关性研究、不确定度研究、与实测传感器的吻合程度）。桌面计划按会话保存版本，并在求解批准时绑定到本次 Case。修改计划不会使已确认的设置、网格或既有报告失效。
- `advise_setup`：按计划检查当前设置（自然对流是否开启重力、是否考虑辐射、瞬态问题、接触热阻、网格分辨率与边界层等），每条给出 必需/建议/可考虑 及理由。
- `check_acceptance`：按计划判定一次计算：每个目标的数值与不确定带、是否满足限值（满足 / 不满足 / 过于接近无法判定）、精度是否已证明，以及总体结论（通过、不满足、无法判定、证据不完整、不可用）。报告中新增“按分析计划验收”一节。
- 新技能：analysis-planning、scenario-setup、meshing-strategy、verification、report-writing。
- 智能体场景测试：`node scripts/eval-agent.ts` 用已配置的模型运行 5 个场景并按评分表打分（需在已配置模型的电脑上运行）；`--self-test` 用脚本化回答检查测试框架本身。

## 云端手动求解与原任务回传（P0）

仅支持当前任务已验收的 **OpenCFD OpenFOAM v2512 稳态热 Case**。先完成网格验收，再到 **Simulation Setup → Cloud solve (manual transfer)**：

1. 点 **Export cloud solve package**，选择新的包目录名。导出冻结原任务、网格、工况和输入摘要，包含原网格；本地 **Start solver** 仍是单独审批。
2. 第一版临时目标为 Google Colab：先点 **Save Colab notebook** 保存干净样板（构建内置，部署后也可用）；在 Finder 右键整个导出目录 →「压缩」得到 ZIP，在 [Colab](https://colab.research.google.com/) 的「文件 → 上传笔记本」打开 [cloud-solve-colab.ipynb](cloud-solve-colab.ipynb)，选 CPU，按格安装并核验官方 v2512、上传 ZIP、解包，再手动运行求解格。默认 1 核。不要使用「全部运行」。不挂载 Drive，不需要在应用提供 Google 凭据。
3. 也可手动上传整个包到已有 Linux v2512 服务器，在包目录按包内 README 执行 `source /usr/lib/openfoam/openfoam2512/etc/bashrc`（按实际安装位置调整），再执行 `python3 run-remote.py --cores 1`。
4. 下载包内 `return/` 目录。若下载的是 ZIP 或 tar.gz，先在本机解压。回到**原项目、原任务**，点 **Import cloud solve results**，选择 `return/` 或其中结果 manifest，等待输入身份、字段完整性及结果核验。
5. 核验通过后右侧预览会自动打开实际温度场。随后可以从 **Project & results** 重新打开，也可以在原会话发送 `/reportsim <runId>` 导出报告。此命令无需模型服务。重复导入复用同一返回身份；重开原任务仍可查看已保存结果。

导出、导入和查看均不启动本地求解、不自动出报告。原项目的 **Import earlier results** 和 **Export OpenFOAM package** 保留独立用途。串错任务、工况或输入改动、缺字段及求解失败会明确拒绝或保留失败状态，修正后可重新导入。瞬态、力学耦合与云端重划属于后续阶段。

Colab 运行时、上传文件和资源配额是临时的；完成后立即下载，断线或资源不足不等于完成。安装方式来自 [OpenCFD 官方说明](https://www.openfoam.com/download/openfoam-installation-on-linux)；临时机限制见 [Colab FAQ](https://research.google.com/colaboratory/faq.html)。样板的格式和命令结构可以离线检查，实际 Colab 环境和求解结果仍须在授权运行时验收。

### 本地保存位置与网格验证检查点

在 **Simulation Setup → Cloud solve (manual transfer) → Cloud return storage** 查看当前项目的结果目录。**Choose folder…** 可指定其他本机目录，**Use project default** 可恢复该项目的 `cases` 目录。选择对本项目后续回传生效，已有结果仍从原保存位置打开。正式求解使用自选目录时会保存完整回传包，同时在项目中登记可重开的算例。

通过 **Export Colab validation ZIP and notebook** 导出的检查点，在当前项目打开时，会从系统下载目录、导出目录或指定回传目录识别。关闭应用期间收到的 ZIP 会在重开项目后检查。校验通过后，原任务自动显示保存边界上的温度采样，记录保存在 **Project & results → Review-grid checkpoints**。要打开之前计算的文件，从原任务点 **Import existing checkpoint…**，选择检查点 ZIP。把原始 `thermal-review-grid.zip` 放在它旁边即可自动配对，也可在第二个文件选择器中单独选取。界面标明迭代数和收敛状态。

在右侧温度预览选择 **Continuous contours** 或 **Mesh temperatures**。检查点先显示抽样网格面的原始温度。首次打开连续云图时，ThermalSim 在本机用 ParaView 的 `pvpython` 从原始回传文件构建相连的边界表面，在同一边界分区内计算顶点温度。大型表面会为显示进行简化。生成后可切回网格视图或重开项目，无需再次运行仿真。普通热算例默认显示连续云图，切换网格视图可查看单元温度与边线；只有节点温度的旧结果会保留节点着色并标明数据来源。

## Google Colab CPU 作业（P1）

1. 在终端用 `uv tool install google-colab-cli` 安装 0.8 或更新的官方 CLI，并用 `colab sessions` 由 CLI 完成 Google 登录。[Google Colab CLI 安装和会话管理](https://github.com/googlecolab/google-colab-cli#installation)
2. 从原任务打开 **Simulation Setup → Cloud computation (Colab CLI)**，点 **Choose Colab CLI**，在原生选择器选中 `command -v colab` 返回的绝对路径。可选择已有的具名 Standard CPU 或 High-RAM CPU 会话，也可填写新名称和 CPU 类型，点 **Create Colab runtime** 后在确认框批准分配。High-RAM 取决于账号权限和容量，分配可能消耗配额或计算单元。创建回执丢失时用 **Reconcile Colab creation** 核对原名称和实例。同一名称的未决记录会阻止重复分配，其他名称仍可单独批准。会话归属、实测 CPU、RAM、可用磁盘和 OpenCFD OpenFOAM v2512 就绪状态会显示在面板中。
   - 若 v2512 未就绪，选择该实例后点 **Install OpenFOAM v2512**，核对确认框中的名称并批准。应用在该实例执行内置的 OpenCFD 安装脚本并重新检查。失败提示显示安装步骤、可用的退出码和已识别的原因。提示附有 `/tmp/thermal-openfoam-setup-*.log` 时，可在同一运行时查看受保护的安装日志。划网、上传和求解各沿用原有审批。
   - 仍可通过 **Colab session name → Choose CLI and connect** 按名称直连。**Save OpenFOAM v2512 setup script** 导出同一安装格，可在终端用 `colab exec -s <name> --timeout 900 -f "<保存路径>"` 手动运行。
3. 填写 CPU 核数、所需 RAM 和时限，点 **Prepare cloud solve** 冻结已验网格和工况。检查回执的目标、资源及传输量。费用未知。若 `colab usage` 可用，回执显示账号所有活跃实例的合计 CU/小时、实例数和采样时间。只有一个活跃实例时，还显示在本作业时限内维持采样费率的账号条件用量。点 **Approve and submit cloud solve** 单独授权上传该包并提交一次作业。 [Google Colab CLI 用量说明](https://github.com/googlecolab/google-colab-cli/blob/main/docs/04_automation_and_utility.md#5-compute-unit-usage-colab-usage)
4. 回到原任务可看到同一作业号及最近状态。断线后用 **Refresh cloud job status** 查询，若显示传输中断，可用 **Resume approved transfer** 续传。提交回执若丢失，**Resume same job** 使用同一运行时和作业 ID 恢复已批准的请求。**Cancel cloud job** 对该作业生效，Colab 会话仍可继续使用。临时运行时若已过期，需要原运行时仍可访问才能取回其远端文件。
   - 面板打开且连接正常时，作业状态稳定后，自动查询的等待时间从 2 秒递增至最多 30 秒。观察到阶段变化后恢复为 2 秒，等待取消回执时最多等待 5 秒。手动刷新和取消无需等到下一次自动查询。应用在所绑定的运行时按版本和 SHA-256 缓存作业管理程序，每次使用前校验，首次缺失或文件校验失败时重新安装。
5. 远端求解完成后，点 **Download and verify full results**。Colab 在后台准备同一作业的完整结果，应用会检查清单、分块及文件摘要，并在本机核验导入。界面关闭或断线后，可在原任务重新取回同一作业，从通过校验的块继续。通过后在原会话查看温度云图，或手动发送 `/reportsim <runId>`。同一已验网格有未结的云端求解时，本地 **Start solver** 会等待该作业处理完毕。

每次新批准本地求解、正式云求解或原地云求解时，应用会保存当前任务的工程计划版本。如果计划记录损坏，修复后再批准，已验网格会保留。已经批准的云作业按保存的版本恢复，完整结果导入时也使用该版本。

选定已就绪的 Colab 实例及本地已验收的稳态 Case 后，面板会按实时有效 CPU 配额、可用内存和各区域实测单元数自动推荐 MPI 进程数。可点 **Apply recommendation to solve resources**，也可直接手动填写 CPU 核数和 RAM，提交审批前会复核容量。若要实测对比，点 **Prepare MPI trial** 选择进程数和迭代数并检查总时限，再点 **Approve and start MPI trial**。每组在独立工作目录复用同一份网格和初始场。原任务保存迭代耗时、MPI 分解时间和可取的内存及磁盘指标。缺少区域计数时可手动选择正式求解资源，MPI 对比仍需各区域实测单元数。若显示本机证据问题，检查原已验 Case 后恢复或取消本次准备。若 Colab 连接中断，重连原实例后继续。正式计算仍需 **Approve and submit cloud solve** 的单独审批。

完整结果默认按 4 MiB 分块下载，恢复时复用已通过 SHA-256 校验的块。维护者可在具有本机 Docker 镜像的测试环境执行 `THERMAL_COLAB_TEST_IMAGE=python:3.13.12-slim-bookworm npm run test:cloud-colab-stream`，对同一份结果比较默认通道和实验性 SSH 命令模式。输出包含完整下载、中途断线和续传的字节、调用次数、耗时及本机 Node 进程峰值内存。

## 云端划网、温度预览与完整场（P2）

1. 在原任务导入 STEP、确认组件材料和热边界并估算网格粗细。**Simulation Setup → Cloud computation (Colab CLI)** 分别显示本机划网、目标机求解和本机查看结果的信息。本机的空闲内存及磁盘是采样值，估算只用于选档。已有的已验网格可以直接进入云端求解。
2. 对受支持的轴对齐盒体稳态 STEP，选择 **Cloud mesh resolution**。在 **Cloud mesh destination** 保留默认的 **Keep mesh on runtime for in-place solving**，点 **Prepare cloud mesh** 查看配方和资源，再点 **Approve and submit cloud mesh**。划网结束后，原任务接收严格网格检查和几何核验的回执。到 **Chat** 或 **Simulation Setup** 可查看实际网格数和目标运行时。此时可关闭并重开桌面。
   - 在同一任务点 **Prepare in-place cloud solve**，核对运行时、网格身份和资源，再点 **Approve and submit in-place cloud solve**。目标运行时须保留已验网格。该步骤仅上传求解配置，运行时核对原网格摘要后启动求解。
   - 若需要在本机使用网格，划网前可选 **Download mesh for local acceptance**。远端划网后点 **Download and check cloud mesh**，由本机复验，随后可从本地已验网格提交求解。复杂曲面、四面体或复杂端口也可以从本机已验收的网格进入原有云端求解流程。
3. 求解完成后，原任务优先接收轻量温度预览，按 XY、XZ、YZ 投影查看单元中心的采样点。最低、最高和算术平均温度来自所有区域的内部单元，表面温度及体积加权温度是不同指标。桌面最多取回 4,096 个点，预览包上限 1 MiB。预览保存在原任务，重开后仍可查看。
4. 需要完整结果时，在运行时仍在线时点 **Download and verify full results**。本机校验后可打开原生云图，手动发送 `/reportsim`。工程报告列出可取得的求解耗时、进程树 RSS 和求解工作目录磁盘占用采样最大值。共享内存页可能计入多个进程，两次采样之间的峰值也可能被略过。已有的完整场和报告可以离线打开。
5. 大规模求解前请核对完整回传大小及本地可用空间。分块缓存、组装和正式 Case 会占用额外磁盘；当前传输包上限为 20 GiB / 10,000 个文件。选择本机网格复验以及下载完整场后的本地核验和三维查看都需要本机内存。瞬态和热–结构耦合目前沿用各自已有流程。
