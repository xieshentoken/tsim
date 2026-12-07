# ThermalSim roadmap: from requirements to report

Agreed 2026-11-21. Goal: a complete simulation-analysis workflow driven by the user's
requirements and the built-in agent's judgement (with its skills): model repair →
mapping data onto model components → meshing → simulation → verification → report.

## Where the app stands (source of 2026-11-21)

| Stage | Exists | Missing |
|---|---|---|
| Model repair | Inspection (signed volumes, overlaps); bounded overlap trims, trim-curve reprojection, edge/surface reconstruction; protection manifests; candidate STEP → user approval → adoption; revision lineage; split preview; ChatGPT STEP handoff | Coolant extraction from internal channels (`internalChannels` is refused); defeaturing (fillets, holes, logos, threads); approved closing of measured contact gaps; STL/scan input (schema only) |
| Meshing | Box grid, Gmsh tetrahedra, extruded prisms for cover plates, conformal multi-region meshes with strict `checkMesh`, Gmsh retry, resource estimates | Boundary layers (`mesh.boundaryLayers` exists, no mesher uses it); local refinement chosen by the agent; automated mesh-independence study; hex-dominant mesher for large fluid domains |
| Mapping | Body → material by CAD name, roles, solid and fluid libraries, spreadsheet → part/material proposals, body heat sources, contact resistances, faces by extreme side / whole exterior / surface rectangle | Face picking in the viewer → named face groups that survive repairs; anisotropic k (schema allows, engine refuses); sensor probes (`outputs.probes` never written); mapping from CAD metadata; mapping tables in/out; power maps |
| Analysis | Steady CHT (laminar, k-ω SST), natural convection, fvDOM radiation, CalculiX warpage/stress (plasticity, creep, cycles), hand estimate, checks, studies, material comparison, optimisation, remote export | Transient (refused); RVE effective conductivity (refused); validation against test data and calibration; uncertainty ranges |
| Report | Manual contour-image save, case export | Everything: report model, automatic figures, HTML/PDF/Word, narrative checked against data |
| Cross-cutting | — | Tests (none in the package); skills beyond CAD preparation and desktop control; explicit plan/report stages; a log of the agent's decisions |

## Phases

| Phase | Deliverables | Done when |
|---|---|---|
| **0. Foundation** | Offline checks for the new code; benchmark cases runnable by script; `requirements.md`; explicit workflow stages and a decision log | `npm run check` passes offline; `npm run bench` runs every benchmark and compares with reference values |
| **1. Report MVP** | Report data model filled from stored results only; HTML with automatic figures, PDF; agent narrative validated against the data; study/optimisation sections; a Report step | Each benchmark yields a report whose numbers match the engine's |
| **2. Mapping and fluid regions** | Viewer face picking → named face groups bound to geometry identity; probes; internal-channel coolant extraction (approved); orthotropic k with per-body axes; mapping tables in/out | A closed-channel cold plate runs from STEP alone; a tilted heater face can be picked; a sensor table yields measured-vs-simulated rows |
| **3. Mesh credibility** | Boundary layers; agent-proposed refinement zones; automated 3-level mesh-independence study with discretisation error on target quantities; optional snappyHexMesh | The report states the mesh error of each target quantity |
| **4. Analysis breadth** | Transient; validation vs test data and calibration via the optimiser; RVE effective k saved as a library material; uncertainty ranges | Measured-vs-simulated with calibrated contact resistance; RVE k inside analytic bounds |
| **5. Repair extensions** | Defeaturing by feature class/size (approved); approved contact-gap closing; STL import with unit confirmation | A detailed or scanned part meshes after reviewed simplification, with lineage |
| **6. Agent judgement** | Skills: meshing strategy, scenario setup, verification/interpretation, report writing; analysis-plan step (requirements → goals and acceptance criteria); scripted scenario tests that grade decisions | The agent picks setup, mesh and checks on the benchmarks unprompted |

## Phase 0 status (2026-11-21)

| Item | Status |
|---|---|
| Roadmap saved | Done (this file) |
| Offline checks: `npm run check` | Done: 73 checks. 57 ported from the October suite (all still pass against the new code after one fix below), 1 new for provider-safe schemas, 8 for modules new in this source (export and package path safety, temperature-dependent fluids, surface power, preflight, contact inventory, CSV/XLSX documents, memory budget), 7 for workflow stages, the decision log and its tools. The harness now runs every check and lists all failures |
| Benchmarks: `npm run bench` | Done: 7 cases, each through generate → mesh → solve → checks → numbers, references labelled analytic / correlation / recorded. Fast (5, about 2.5 min here): TIM stack (1D exact), heated plate (flat-plate correlation), lid stack in CalculiX, chip on spreader (STEP, 1D upper bound), overlapping STEP refused. Slow (2, about 11 min here): pin-fin cold plate (energy balance exact), heat sink assembly in forced air (energy balance exact). All pass |
| Workflow stages and decision log | Done: `src/workflow/stages.ts` (derived read-only, adds no gate), `src/workflow/decisions.ts` (per task, append-only, evidence required for the agent), tools `workflow_status` and `record_decision`, the user's confirmations logged automatically (review, mesh choice, studies, workflow-card approvals), stage strip in the Simulation Setup card. *The strip and the card logging are not yet seen in a window.* |
| `requirements.md` | Done, for this source |

Found and fixed while building the foundation:

- **DeepSeek regression.** `prepare_conformal_mesh` declares XYZ points and index pairs as tuples; DeepSeek rejects the whole tool list for that (the October bug, back through a new file). Fixed centrally: every tool schema is made provider-safe at registration (`src/agent/tool-schema.ts`); a check proves the converted schemas accept and reject the same arguments.
- **CalculiX could not start on a fresh Linux install.** Ubuntu's `ccx` links Open MPI, which `scripts/setup/linux/calculix.sh` skipped. The runtime is now self-contained (Open MPI shipped with it, relocated with `OPAL_PREFIX`).

Not covered yet (candidates for phase 1 alongside the report): the main-process smoke test of the old suite (`app-host-smoke`) was not ported, because the host changed too much; the CAD repair pipeline (Python workers) has no benchmark of its own yet.

## Phase 1 status (2026-11-21): report MVP

| Item | Status |
|---|---|
| Report data model (`src/report/model.ts`), filled only from stored results (`collect.ts`): case and mesh records, the engine's checks and metrics recomputed from the case files, the spec, the decision log; a run with a failed check gets no report | Done |
| Setup in words (`describe.ts`): geometry, materials with sources, heat loads, boundaries, contacts, physics, assumptions; every spec number whose field name carries a unit becomes a citable input | Done |
| Narrative held to the data (`narrative.ts`): `{{key}}` citations, literals must be correct roundings (≥ 2 significant figures for "260"-style numbers) of a value, or of a difference or % change between values of one quantity; unit conversions (kPa, µm, W/cm², ΔK from °C); anything else refuses the report and lists the nearest values | Done |
| HTML (`render.ts`): one self-contained file (inline CSS and figures, CSP with no scripts), every string escaped, A4 print styles; English or Chinese headings | Done |
| Figures: temperature on the solid surfaces from two fixed views (2D cases: the whole section with the fluid), displacement and von Mises for stress runs, rendered with the existing Skia snapshot renderer | Done; checked as PNGs |
| Study reports: table of the shown columns, goal judgement per row, the app's goal chart as static markup, the optimisation report; each variant's changed inputs citable | Done; chart checked as PNG |
| Storage (`store.ts`): `<project>/reports/<id>/` written once (staged, then renamed), listed newest first; the decision log records each report | Done |
| Tools `draft_report`, `generate_report`; system-prompt guidance; Report stage done when a report exists for the current run; "Write report…" in the stage strip | Done |
| Project panel → Reports: Open (system browser), Save PDF… (hidden sandboxed window without JavaScript, `printToPDF`, A4) | Built; *the PDF path and the panel need a window (Mac)* |
| `@napi-rs/canvas` moved to runtime dependencies (report figures load it in the main process) | Done |
| Checks: `npm run check` 77 (narrative rules, setup text, escaping, no report for a failed check, nothing written for a rejected narrative, no overwrite, tools and the Report stage) | Pass |
| Benchmarks: every case writes a report and checks it: every engine metric in report.json with the identical value, printed exactly in the HTML, figures rendered; a study case (three TIM conductivities, analytic 1D references, goals) checks its report table | See the latest `npm run bench -- --all` |

Found while building it: unit-named inputs whose name is the unit alone (`wPerM2`, `wPerMK`) were not citable (fixed, checked); a study report did not include the variants' own inputs, so "k from 2 to 10 W/mK" was refused (now citable); 2D figures showed only the thin plate (now the whole section).

Not in this MVP: Word (DOCX) output; mesh-independence numbers (phase 3); measured-vs-simulated tables (phase 2/4); editing a report after it is written (write a new one).

## Phase 2 status: mapping and fluid regions (started 2026-11-21)

Five parts: (1) sensor probes and measured vs simulated; (2) orthotropic conductivity; (3) CAD face groups with picking; (4) internal-channel coolant extraction; (5) mapping tables in and out.

| Item | Status |
|---|---|
| **1. Sensors.** `outputs.probes` written by the solver (a `probes` function object per region); sensors read after a run without solving (`postProcess` per region, kept in the case's `.thermal/sensors.json`); CalculiX-only runs take the nearest node and state its distance and part; a Sensors check (pass within the stated uncertainty, a note beyond it or outside the model, never a failure); the `probeTemperature` metric | Done. Verified against the exact 1D profile of tutorial 1, at a mesh vertex, off the mesh lines, on the heated face and on an interface: every point within 0.0004 K |
| Sensor tables (`src/spec/sensors.ts`): CSV/TSV/semicolon text or an attached spreadsheet; columns by header; units from the headers (m/cm/in → mm, K/°F → °C) or given by the user; a table whose units cannot be told is refused | Done |
| Tool `read_sensors` (attachment, pasted table, or listed points), logged in the decision log; system-prompt guidance | Done |
| Report: a "Measured vs simulated" table (same keys as the results, so they cannot disagree), measured values, differences and RMS citable in the narrative | Done |
| Checks: `npm run check` 86 (9 new); bench `tim-stack` now has two spec probes and two post-run sensors against the analytic profile, Sensors must pass | Pass |
| **2. Orthotropic conductivity.** `orthotropic` (in-plane, through-plane, axis) and full `tensor` materials; a CAD body may turn its material's axis (`Body.throughPlaneAxis`); `src/spec/anisotropy.ts` (tensor, Jacobi principal axes, k along z, equivalent isotropic plate) | Done |
| OpenFOAM: `constAnIso` in a cartesian coordinate system per region, `directionalSolidThermo` (n·K·n from `Anialpha`) on every patch of an anisotropic region | Done. Exact against the 1D answer with the axis along z, x and −y and for a diagonal tensor (≤ 0.0003 K) |
| CalculiX: `*CONDUCTIVITY, TYPE=ANISO` in the model's axes | Done. Exact with the axis along z and x (0.002 %) |
| Hand estimate along the heat path (k_zz; spreading covers as the equivalent isotropic plate √(kxy·kz), t·√(kxy/kz)); 1D and TIM checks apply when z is a principal axis, otherwise not applicable; validation of axes, tensors and body axes; report materials table with axes; system-prompt guidance | Done |
| Check "Anisotropic conduction at walls" | Done: pass for axis-aligned box geometries, a note otherwise (see below) |
| `npm run check` 92; bench `tim-orthotropic` (OpenFOAM) and `tim-orthotropic-calculix`, both analytic | Pass (fast bench 8/8) |

| **3. CAD face groups.** `geometry.faceGroups` (id, evidence id + SHA-256, description), selected with `{ kind: 'faceGroup', id }`; evidence in `.thermal/face-groups/<id>.json`: the faces' type, area, centroid, outward normal and display triangles, bound to the file's hash (`src/engine/cad/face-groups.ts`) | Done |
| Worker: `faces` lists every B-rep face (body, ordinal, type, area, centroid, normal, triangles, chord deviation); the preview carries face ranges per body; the tetrahedral mesher's `faces` rule claims surfaces whose edge midpoints lie on the group's triangles with the same normal (bounding-box prefilter), placed before the plane rules, and reports the group's meshed and covered area | Done |
| Area check after meshing: the meshed outer area plus the part that touches another part must equal the picked area within 1 %; otherwise the mesh is refused (faces moved or changed by a repair) | Done |
| Tools `find_faces` (facing direction, body, box, type, area, largest, picks) and `save_face_group` (expectCount; refuses picks made on another file); system-prompt guidance; decision log; report names the group | Done |
| Viewer: "Pick faces" in the geometry preview (click toggles a face, orange highlight, a panel to name it), sent to the assistant as a chat message with the picks | Built; the mapping from triangles to faces is checked against the worker's face list on three fixtures (centroids agree to 1e-9 mm). *Not yet seen in a window (Mac)* |
| `npm run check` 97; bench `face-group-slope`: the sloped top of a wedge (not selectable by bodyFace) picked by its normal takes exactly q″ × 20·√(20² + 5²) mm² (20.61553 W); the same group meshes on a byte-different copy of the file and is refused on a re-shaped block | Pass |

| **4. Internal-channel coolant.** `fluidDomain { kind: 'internalChannels', hostBody, material, ports: [{ id, centerMm, normal, diameterMm }] }`; ports selected with `{ kind: 'port', id }` | Done |
| Extraction in the tetrahedral mesher: a box around the host minus the host, a short plug cut out of each port (a quarter diameter inside the opening, 25 % wider); the pieces that do not touch the box are the coolant, meshed conformally with the parts; refused when the cavity still reaches the outside (a leak or a missing port) or a port closes no opening; the coolant volume in the mesh notes | Done |
| Tool `find_channel_ports` (round openings on flat outer faces that lead into a cavity); pipe-flow regime from the port Reynolds number; sizing eight cells across the narrowest port at medium resolution; system-prompt guidance; the hand estimate says why it has no network | Done |
| Regions with faces above 60° non-orthogonality get the limited correction (0.5) after checkMesh, with a mesh note | Done |
| `npm run check` 101; bench `channel-plate`: ports found exactly, coolant volume equals the plate's box minus its material and the two mouths (3145.65 vs 3145.68 mm³), coolant rise = Q/(ṁ·cp) (6.9 K, analytic 6.909), energy balance and physical bounds pass, a leak and a misplaced port refused | Pass |

| **5. Mapping tables.** `export_mapping`: one row per CAD body with the setup's part, role, material (k, density, cp) and the part's power, as CSV in the project's `exports/` (UTF-8 with BOM for Excel); `import_mapping`: CSV/TSV/semicolon or an attached spreadsheet, units from the headers (g/cm³, kJ/(kg·K), mW, …; a numeric column without a unit is refused), rows matched to the file's bodies by name or '*' pattern, materials by exact id or name (no fuzzy matching) or from the row's own k, ρ, cp (provenance: the table and row), body heat loads; preview first, apply only without problems (`src/spec/mapping-table.ts`, `src/agent/mapping-tools.ts`) | Done |
| Refusals: names not in the file, bodies no row covers, unknown or ambiguous materials, rows of one part that no single pattern covers, conflicting powers, boundaries/interfaces/hosts that name parts the table drops | Done |
| `npm run check` 106 (5 new); round trip on the heat-sink STEP (export, edit with g/cm³ and mW, import, apply) | Pass |

Phase 2 is complete: a closed-channel cold plate runs from STEP alone (`channel-plate`), a tilted heater face can be picked (`face-group-slope`; viewer picking still to be seen on the Mac), and a sensor table yields measured-vs-simulated rows (`tim-stack`, report section).

Found while building part 5: headers such as `k [W/(m·K)]` carry nested brackets; the first version dropped those columns silently (now the name ends at the first bracket and the unit runs to the last), and a material defined on several rows took the last row as its source (now the first).

Found while building part 4:

- **Gmsh's renumbering after a boolean on the outside-plus-channel region fails** on curved channel walls ("Could not fix wire in surface …"), whether the port is capped by a disc or a plug; the boolean itself is sound. Extraction runs with `Geometry.OCCBooleanPreserveNumbering = 0` and restores it.
- **A sliver of wall in a port mouth breaks the solid's solution.** With the cap 2 % inside the opening, the plate's mesh had 77° faces and its temperature diverged; a quarter diameter fixes the mesh.
- **The full non-orthogonal correction is not bounded on 60–70° tetrahedra.** With the flow frozen (pure conduction), the plate's temperature fell below every boundary value and diverged in 12 iterations; the limited correction (0.5) is stable. It is now applied per region from checkMesh's own numbers.
- **Synthetic CAD can be the problem.** Square bore ends left half-disc faces that broke later booleans, and joint balls of the bore's radius met the bores tangentially, a seam that meshed into one bad cell that alone made the run diverge. The fixture now has wider balls; real drilled channels need similar care, and the checks above name what failed.
- **Bends at Re ≈ 2000 on a coarse mesh:** `linearUpwind` left the coolant 1.9 K below its inlet in a U-turn (the bounds check fails, rightly); `limitedLinear` stayed bounded but lost 12 % of the energy. linearUpwind stays; such flows need a finer mesh, which the guidance says.

Found while building part 3:

- A picked face partly covered by another part (a spreader's top under a chip) is no longer a fault: the covered part is counted as an interface and named in the mesh notes (800 mm² outer surface, 100 mm² against the chip).
- The mean normal of a closed curved face (a cylinder wall) cancels out; such faces are listed as "curved, no single direction" instead of an arbitrary one.

Found while building part 2:

- **ESI's coupled patches take |kappa| for an anisotropic solid** with `kappaMethod solidThermo`: a TIM with k = (4.2, 4.2, 4.2) solved as 7.27 W/mK (√3·4.2), every orientation gave the same wrong answer, and nothing warned. `kappaMethod directionalSolidThermo; alphaAni Anialpha;` on the anisotropic side fixes it (exact afterwards).
- **OpenFOAM's insulated walls are not insulated for an axis oblique to the wall.** Zero gradient sets ∂T/∂n = 0, but the off-diagonal flux n·K·t ∂T/∂t still crosses the face. A TIM tilted 30° solved as a laterally unbounded slab: hottest point 45.94 °C against 46.58 °C in CalculiX, whose insulated faces carry no heat. Aligned sheets and pads are unaffected; the walls check flags the rest and suggests a CalculiX cross-check.


Found while building it: ESI v2512 `probes` only interpolate with `fixedLocations true`; with `false` they silently take the containing cell's value (0.74 K off mid-TIM) and log "InterpolationScheme entry will be ignored". `postProcess -region` loads every function in its dictionary, so each region gets its own.

## Phase 3 status: mesh credibility (started 2026-11-22)

| Item | Status |
|---|---|
| `mesh.refinement`: one factor that scales the cells across every length in every mesher (blockMesh, box grid, tetrahedra, extruded layers, CalculiX), and the user's cell size | Done |
| Mesh-independence study (`src/engine/mesh-study.ts`, tool `mesh_study`): the confirmed setup on three meshes (1/r, 1, r with r = 1.5; narrowed to ≥ 1.3, or shifted to two coarser meshes, when the finer one would exceed maxCells; 2D cases count cells with the square); Richardson extrapolation and Roache's GCI per target quantity (Celik et al. 2008): observed order, extrapolated value, the error of each level (Fs 1.25; formal order with Fs 3 for oscillatory convergence or an order outside 0.5–4); differences below the metrics' 4 significant figures are reported as such | Done. Reproduces Celik's worked example (p 1.53, φext 6.1685, GCI 2.2 %) |
| The study's result in the Mesh resolution check of every run of the setup (pass when every quantity's error ≤ 5 %) and in its reports: a "Mesh independence" section, errors citable (`{{mesh.<quantity>.error}}`), listed for the agent right after the results | Done |
| Boundary-layer grading (`mesh.boundaryLayers`): tetrahedra next to the coolant's walls from a third of its cell size, growing over three cells (gmsh distance threshold restricted to the coolant); extruded layers crowded toward floor and cover | Done |
| Refinement zones (`mesh.refinementZones`: boxes with a cell size and a reason, tetrahedral meshes), counted in the cell estimate; agent guidance to propose them from evidence | Done |
| `npm run check` 112; bench `plate-mesh-study` (slow): heated plate on three 2D meshes, average surface temperature monotonic with order 1.14, extrapolated 41.22 °C, 0.69 % error on the setup's mesh, the report states every quantity's error and the check uses the study; fast bench 10/10 | Pass |
| snappyHexMesh | Not started (optional) |

Done-when met: the report states the mesh error of each target quantity.

Found while building it:

- The metrics carry 4–5 significant figures; on the chip-on-spreader study the two finer meshes agreed to them, which gave an "order" of 4.75 and an error of 1.7e-16. Unresolved differences are now bounded by that precision (53.2 ± 0.027 °C) instead.
- The closed-channel plate's default coarse mesh is far from mesh-independent for the plate temperature: with boundary-layer grading and a refined bend region (131 015 instead of 24 768 cells) the hottest point fell from 47.45 to 42.82 °C and the pressure drop rose from 12.2 to 14.8 Pa; the coolant rise (an energy balance) stayed exact. The bench checks only the rise. A mesh study is the way to state this to the user.
- That finer case stopped at the 4000-iteration limit with residuals at 8.5e-4. Fixed: the limit now grows with the square root of the cell count above 25 000 cells, at most six times (`iterationLimit`, 9200 for that case).

## Phase 4 status: analysis breadth (started 2026-11-22)

| Item | Status |
|---|---|
| **Calibration against test data** (`src/engine/calibrate.ts`, tool `calibrate`): one uncertain input within bounds, each candidate a full run (adaptive study): the bounds, their (geometric) middle, then the minimum of the RMS² parabola, up to a run budget; sensors from `outputs.probes` or the last run's `read_sensors`; result: the calibrated value, the range consistent with the sensors' uncertainty, each sensor's residual; the study report shows the best run's measured-vs-simulated table | Done. Bench `tim-calibration`: synthetic data made with a chip–TIM contact of 2e-5 m²K/W (the setup assumes 5e-6) recovered exactly in 4 runs, consistent range 1.975e-5–2.024e-5, residuals ≤ 0.3 mK |
| **RVE effective conductivity** (`src/engine/rve.ts`, worker `rve`, tool `rve_study`): a matrix cube with randomly placed equal spheres (seeded), x, y, z conduction runs, k from the heat through the RVE and the interior temperature gradient (planes at L/4 and 3L/4), Wiener and Hashin–Shtrikman bounds, Maxwell–Garnett; saved to the user's library as an isotropic `rveResult` material with the directions' scatter in its provenance | Done. Bench `rve-epoxy-alumina` (slow): epoxy 0.2 + 19.6 vol% alumina 30 W/(m·K): k = 0.354 / 0.392 / 0.370, all within HS 0.343–4.39 |
| Iteration limit scaled with mesh size (phase-3 finding) | Done |
| **Transient runs**: `physics.time` transient with chtMultiRegionFoam (Euler, PIMPLE, final solvers, no under-relaxation; explicit solid coupling, since the implicit one needs one Cp); adjustable steps capped at 1/200 of the run, the write interval and a fifth of the shortest power-profile segment, Courant 0.8 in the flow (the solids' diffusion number does not limit implicit Euler); heat sources with a power profile (Function1 table); histories at every step; Converged = the end time reached; an energy balance over the run (∫ in − out = stored, `src/engine/transient.ts`); `peakTemperature` (per part, with its time); a history figure in the report | Done. Bench `slab-transient`: mean 54.054 °C (exact 54.0537), heated face 55.763 (series solution 55.772), stored heat exact to 4e-9 %; `tim-pulse`: 5.05 J in a 50 ms pulse, balance 0.44 %, the chip's peak at the end of the pulse |
| **Uncertainty ranges** (`src/engine/uncertainty.ts`, tool `uncertainty_study`): uncertain inputs with ± or % and a reason; the baseline and each input low and high (2n + 1 runs); per target quantity value ± U, contributions u = |y(+) − y(−)|/2 ranked, root sum of squares with the mesh error when a mesh study exists (GUM, first order, one at a time), asymmetry flagged; an "Uncertainty" section in the reports of the setup, every number citable | Done. Bench `tim-uncertainty`: TIM k ±10 % → ±1.2025 K, chip–TIM contact ±50 % → ±0.625 K, combined ±1.3552 K, all equal to the exact 1D values |
| Runs that settle at the noise level: low residuals but temperatures oscillating by a fraction of a per mille of their spread now stop as settled (over 500 and 1000 iterations alike), with the wander stated | Done. The graded channel plate (131 015 cells) had settled to ±8 mK long before its 9200-iteration limit (42.816 °C at 9200 vs 42.821 at 4000); it now stops as settled after 1503 iterations at 42.819 °C, the Converged check passing with the ±0.012 K wander stated |
| `npm run check` 120 | Pass |

Done-when met: measured-vs-simulated with a calibrated contact resistance; RVE k inside analytic bounds.

Found while building it:

- Face-to-face k of an RVE whose particles keep off the faces fell 1.8 % below the Hashin–Shtrikman lower bound: the particle-free skin at the faces is a series resistance. Measuring the gradient between interior planes removes it (k 0.337 → 0.354 along x).
- A periodic RVE (particles crossing the faces) is valid geometry, and plain gmsh reads all 42 bodies back, but the app's import chain lost a quarter of them and produced a spurious overlap. Not pursued (the interior gradient makes it unnecessary); worth understanding before importing user STEP files with many cut pieces.
- Directions of a 24-particle RVE differ by 10 %: sampling scatter, not anisotropy, so the saved material is isotropic at the mean.
- Implicit Euler in the solids is stable at any diffusion number, but `maxDi 100` held a 0.2 s slab run to 3264 steps; with the limit off and the step capped for accuracy it took 211 steps for the same answer.
- With flow, the Courant limit sets the step: tutorial 2 in 1 m/s air needs about 2e-4 s steps (10 000 for 2 s, over an hour on the 2-core VM). The guidance tells the agent to keep transients with flow as short as the question allows.

## Phase 5 status: repair extensions (started 2026-11-23)

Built as a self-contained set (`src/engine/cad/simplify.py` on OCP 8, `src/engine/cad/simplify.ts`, `src/agent/simplify-tools.ts`), so it does not touch the existing overlap / curve / reconstruction repair workflows. Every operation measures first and writes nothing (`find_*`, `inspect_stl`); writing makes a NEW STEP under `cad/simplified/` with `<file>.lineage.json` (operation, limits, source SHA-256, what was removed or added, volumes before and after, parent lineage); only `adopt_geometry_candidate` changes the setup, after the user approves it in the review card, and records it as an assumption pointing at the lineage file.

| Item | Status |
|---|---|
| **Defeaturing by class and size** (`find_features`, `simplify_geometry`): holes (concave full-circle cylinders, with blind bottoms, countersinks and drill tips), fillets and rounds (cylinder/torus blends), chamfers (narrow oblique strips, with their corner pieces), small details (logos, text, pads, pockets: clusters of small faces on a larger face), small bodies (with the bodies they touch); removal by `BRepAlgoAPI_Defeaturing`, each body one valid solid, every requested face confirmed gone in the algorithm's history, faces merged afterwards; a feature whose removal fails or whose filling would overlap another body stays and is reported | Done. Bench `plate-defeatured`: 3 holes, 4 rounded edges, the chamfer ring, the logo and a label removed → exactly the 40 × 30 × 4 mm box (4800 mm³, 6 faces), meshed as an exact hex grid, heated face 39.139 °C = 20 + qL/k. A hole with a screw in it stays ("filling it would overlap SCREW by 21.2 mm³"); the pin-fin base's countersunk holes go, the pins stay |
| **Approved contact-gap closing** (`find_gaps`, `close_gaps`): facing parallel flat faces within a maximum gap, the gap region as the intersection of the two faces' prisms, its area, and any body inside it (blocks closing); `fill` adds a named body exactly filling the gap (needs a material on adoption), `extendA`/`extendB` grows one part across it; checked: no overlaps afterwards, the parts touch | Done. Bench `gap-tim-fill`: 0.1 mm × 400 mm² gap between die and spreader filled with a 4 W/(m·K) TIM body, die bottom 28.351 °C = the 1D series stack |
| **STL import with unit confirmation** (`inspect_stl`, `import_stl`): binary or ASCII, welded, closed / manifold / consistently oriented / one shell checked, size shown in mm, m, cm, µm and in, the unit required from the user (`unitsConfirmedByUser: true`); coplanar triangles merged into single faces, sewn into one solid; optional `remeshMm` (gmsh reparametrisation) for scans, with the surface deviation measured both ways and the volume change | Done. A 20 × 20 × 2 mm plate exported in metres → 6 faces, 800 mm³. Bench `scanned-rod-stl`: 29 280-triangle noisy rod remeshed to 1 mm (2253 faces, −0.41 % volume, ≤ 0.044 mm deviation), mean temperature within 0.7 % of 1D (the remeshing narrows the rod) |
| **Lineage** (`geometry_lineage`): the chain of candidates back to the original model; a candidate whose bytes changed after it was written is refused | Done |
| Boundary-rule matching in the tetrahedral mesher: flat faces in an extreme plane (body sides, domain faces, ports) no longer run an inside test per face (0.07 s per call on a 2253-face body); channel ports ignore the normal's sign anyway | Done: meshing the imported rod 358 s → 4 s. Benefits every detailed STEP |
| `npm run check` 126 | Pass |

Found while building it:

- `BRepAlgoAPI_Defeaturing` can return a valid solid that silently kept some requested faces (a chamfer ring whose corner pieces were not requested). The history must confirm every face deleted; the chamfer's corner cones now belong to the chamfer feature.
- Writing located shapes through XDE stores them as instances of unnamed products, which read back as "SOLID": placements are baked in so each body is one named product.
- gmsh's oriented boundary signs do not give outward normals for OCC volumes (they agree with an inside test about half the time); not usable as a shortcut.
- The tetrahedral meshing time was dominated by the inside test above, not by gmsh.

Not done: scanned data is only remeshed, not smoothed or hole-filled (an open or self-touching STL is refused with the counts of open, non-manifold and flipped edges); gaps between curved faces are reported only where facing faces are flat.

## Phase 6 status: agent judgement (started 2026-11-24)

| Item | Status |
|---|---|
| **Analysis plan** (`src/workflow/analysis-plan.ts`, tool `set_analysis_plan`): the question, the decision it informs, target quantities (the study summary's: `maxTemperatureC`, `maxSurfaceC`, `pressureDropPa`, …) with limits and required accuracy (± or % of the rise), and the evidence needed (mesh study required / auto / no, uncertainty required / ifClose / no, validation against sensors as an RMS). Kept beside the spec in `.thermal/analysis-plan.json`, every version, so editing it does not invalidate the confirmed setup, the mesh or the studies; recorded in the decision log; the Plan stage is done when a plan exists | Done |
| **Acceptance** (`acceptanceVerdict`, tool `check_acceptance`, report section "Acceptance against the plan"): per target the value with its band (the uncertainty study's combined U, else the mesh study's error), the limit passed / failed / too close to call, the accuracy shown / not met / not yet shown; overall accepted, fails, inconclusive, incomplete (evidence missing, including an uncertainty study when a margin is under three mesh errors or 5 % of the rise) or rejected (checks failed); every number citable in the report; the report draft tells the agent to state the verdict | Done. Bench `tim-stack` judges its run against three plans: ±0.5 K without a mesh study → incomplete; ≤ 70 °C → accepted with 13.46 K margin (exact); ≤ 55 °C → fails by 1.54 K |
| **Setup advice** (`src/agent/judgement.ts`, tool `advise_setup`): deterministic rules from the draft and the plan, each required / recommended / consider with its reason and the spec change: buoyancy without an inlet, radiation in natural convection, laminar forced flow, a time question on a steady setup, contact resistances, resolution for a tight accuracy, boundary layers for coolant targets, hexahedra for box-shaped parts, the evidence the plan needs, validation when measurements exist, inputs the user did not give | Done |
| **Skills** (`skills/`): analysis-planning, scenario-setup, meshing-strategy, verification, report-writing (the app's skill loader lists them; the system prompt points to them by stage) | Done; content to be refined from scenario results |
| **Scripted scenario tests**: offline (`scripts/checks/judgement.ts`): six setups graded on the advice they must and must not get, every acceptance outcome, plan versions, the report section, and the rubric graders on careful and careless transcripts. Live (`node scripts/eval-agent.ts`, `scripts/eval/`): five scenarios (TIM stack to ±0.5 K, natural convection in a sealed box, a 50 ms pulse, an STL in metres, a detailed plate to simplify) run the real agent with the app's tools and engines and a cooperative scripted user, grade its tool calls, final answer, setup and plan, and record the scores in `<home>/data/eval/`; `--self-test` checks the harness with Pi's faux provider (scripted model answers) | Offline: pass. Harness self-test: 100 % on the scripted STL transcript through the real tools. **The live scenarios need a configured model: run them on the Mac** |
| `npm run check` 132 | Pass |

Done-when ("the agent picks setup, mesh and checks on the benchmarks unprompted") is measured by `scripts/eval-agent.ts`; it has not been run with a real model yet (none is configured on the development VM).

