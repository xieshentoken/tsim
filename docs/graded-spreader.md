# Graded heat-spreader designer — design and status

The v4 designer combines a steady conduction model, a Hasselman–Johnson material law and process
constraints for powder layers and laser-welded inserts. It uses the app's existing numerical runtime.

## 1. Question it answers

Given dies (power, footprint, power distribution) on a composite heat-spreader plate and its
cooling, **where should the filler go** (e.g. diamond in copper) so the hottest die runs coolest,
for a given amount of filler (the cost) and what the process can make? And what is that worth
compared with spreading the same filler evenly, with an ideal grading, and with φmax everywhere?

Standalone: it neither reads nor changes the project's simulation setup.

## 2. Workflow and tools

| Step | Tool | Output |
|---|---|---|
| Composite law k(φ), CTE(φ), ρc(φ) | `spreader_material_law` | `spreader/laws/<name>.json` |
| (Optional) RVE points with an interface | `rve_study` + `interfaceConductanceWPerM2K` | study with k at one loading |
| List or run examples | `list_spreader_examples` and `design_spreader_example` | Four saved examples under `examples/graded-spreader/` |
| Design | `design_graded_spreader` | `spreader/runs/<id>/` with a summary, numerical results, PNG figures and eligible CSV or DXF exports |
| Check | `verify_graded_spreader` | `spreader/runs/<id>/checks/<check-id>/` with the CalculiX deck, logs and comparison |

In Chat, ask Pi to list the graded heat-spreader examples or run the GaN welded-insert example.
Review the materials, hotspot, cooling and process inputs in the native confirmation, then confirm.
In **Project & results → Results → Graded heat spreaders**, click **Temperature** or **Filler
fraction** to open the plot. **Recipe CSV** and **Insert DXF** reveal eligible output files in Finder.
Ask Pi to verify the saved run with its ID. A new run can reuse the same display name.

The included examples cover the 265 W GaN stage, the compact rectangular/round die plate,
and the 150 W single-die plate in powder layers and layered-insert variants. The GaN example
preserves the 40% Gaussian hotspot and the two-GaN insert group from the original case.

Skill: `skills/graded-spreader/SKILL.md`. Code: `src/engine/spreader/` (TS: law, problem, run,
outputs; Python: `py/conduction.py`, `py/setup.py`, `py/designs.py`, `py/law.py`, `py/spreader.py`),
`src/agent/spreader-tools.ts`. The optimiser reuses `src/engine/topology/py/mma.py` and the pinned
NumPy/SciPy runtime of the topology work, so this patch applies **after** the topology patches.

## 3. Material law (`law.ts`)

- Hasselman–Johnson (spheres, radius a, interface conductance h_c), α = k_m/(a h_c). α = 0 is
  Maxwell–Garnett (= HS lower bound); k_d(1−α) = k_m is the critical size at which the filler does
  nothing; below it the filler lowers k. Moved into `rve.ts` (shared with the RVE text).
- Fit: one parameter, the effective h_c, by weighted least squares on the relative error (golden
  section in log h_c) to points from `rve_study` (mean of directions, weight from the scatter)
  and/or measured values. Reports RMS and worst error, the φ range covered and
  "extrapolated above" — HJ is dilute-type and the RVE generator packs only to φ ≈ 0.35, while
  diamond–copper runs at 0.5–0.7, so a measured point near the top grade is asked for.
- CTE: Turner (bulk-modulus weighted); ρc: rule of mixtures; recipe: filler mass fraction.
- Presets `copper` (390 W/(m·K), 17 ppm/K, 140 GPa) and `diamond` (1500, 1.0, 442) are labelled
  assumptions.
- `rve_study` gained an optional particle–matrix contact resistance (spec interface
  `contactResistance`, 1/h_c). With it, its text compares with Hasselman–Johnson instead of the
  Hashin–Shtrikman bounds (which assume perfect contact and would flag every run "OUTSIDE").

## 4. Conduction model and adjoint (`py/conduction.py`, `py/setup.py`)

- Steady 3D conduction, cell-centred finite volumes on a tensor grid (z = 0 cooled bottom, z = t
  die side). Series half-cell conductances; film faces G_b = A/(d/k + 1/h), h = ∞ fixed T.
- Grid: edges snapped to die footprints, layer planes and the insert depth; fine spacing over the
  dies (die/12 or t/4 for `medium`) growing ×1.2 to the coarse spacing (plate/50, ≤ 2 mm).
- Heat input: footprint (rectangle/circle), optional power-map CSV (relative, over the die's box)
  and Gaussian hotspots, sampled 6×6 per cell and scaled to the exact power.
- Solver: direct LU below 20 000 cells; above, **CG with a two-level column preconditioner**
  (exact tridiagonal solve along each z column + a coarse 2D problem with one unknown per column,
  factorised; applied symmetrically). 115 k cells: 0.5 s vs 12 s for SuperLU; ~40–60 iterations
  independent of the k contrast.
- Goal: smooth maximum (p-norm, p = 8 then 16) of the die-side top-cell rise, or the power-weighted
  mean (Tong's J_qT). Adjoint K λ = ∂J/∂T (K symmetric: same preconditioner), gradient
  ∂J/∂k_c from the face conductances. Reported: the hottest die **surface** (top cell + flux × dz/2 / k).
- Overlapping or out-of-range fields are clipped in the goal with consistent gradient masks.

## 5. Designs (`py/designs.py`) — what the process can make

| Process | Variables | Limits |
|---|---|---|
| `layers` (powder layering) | φ per layer (thicknesses fixed, from the die side) | adjacent step ≤ maxStep (linear rows); grades |
| `inserts` (laser-welded) | per insert (default one per die, or groups): four edges, optional depth, φ | covers its dies + dieMargin; edgeMargin; gap to neighbours along the axis where the dies are further apart (linear rows); corner radius; grades |
| `layeredInserts` | as inserts, φ per insert layer | fixed depth |
| `free` | φ per cell, 3D Helmholtz filter (1 mm in plan, 0.25 mm through) | the bound |

- Inserts are rounded rectangles; their plan indicator is a smoothed signed distance (ε = 0.6 cell),
  averaged over 4×4 samples per cell; depth enters as the exact cell fraction. The weld seam is a
  band of width w on the outline over the insert depth with conductivity k_seam (default 0.5 mm,
  300 W/(m·K), an assumption: copper fusion zone). Edge gradients: central differences of the
  indicator (no extra solves) chained with the adjoint.
- After the optimisation: compositions rounded to the user's grades (enumeration up to 64
  combinations, else greedy) and the geometry polished with MMA; inserts whose composition is the
  base are dropped (no pocket, no seam); the sharp outline is fitted back into the budget.
- Baselines in every run: base plate, uniform φ at the same budget, φmax everywhere, the free
  bound (unless `compareFree: false`) and the constant-|∇T| rule (Tong 2018).

## 6. Verification (`verify` command, `run.ts`)

The design is rebuilt on a grid refined r times (r = 2 default), solved again, and a CalculiX deck
is written: C3D8 per cell, one material per conductivity level (exact for layers/inserts, 64
quantile bins for free grading), DFLUX on the top faces, FILM per face (h × covered fraction),
fixed temperatures as *BOUNDARY, NODE PRINT of the top nodes. Agreement: max(0.1 K, 1 % of the
rise) between CalculiX's hottest die node and the refined finite-volume surface estimate; the
design grid's own error is reported too.

## 7. Results on the dev VM (2026-12-03)

- 30 × 30 × 2 mm, one 5 × 5 mm 150 W die, bottom h = 2·10⁴, mean φ 0.2: base 80.2 °C, uniform
  72.4, layers 69.9 (0.5/0.3/0/0), insert φ 0.7 16 × 16 mm through 59.8, free bound 59.6,
  constant-|∇T| 59.6, φmax everywhere 58.5 (3.5× the diamond). 3–18 s each.
- 40 × 30 × 2 mm, two 120 W GaN dies (one with a 40 % hotspot) + 25 W driver, mean φ 0.15,
  grades 0/0.4/0.5/0.6/0.65 (die surface °C): base 125.3, uniform 116.5, layers (maxStep 0.35)
  111.5, welded insert under both GaN dies 96.87 (no insert under the driver), free bound 96.2,
  φmax everywhere 95.2. 63–79 k cells, 75–100 s including the free bound.
- 20 × 16 × 1.5 mm, 60 W square die + 30 W round die with a hotspot, mean φ 0.2, grades
  0/0.3/0.5/0.65: inserts φ 0.65 and 0.3, 64.56 °C against the bound 64.28. The first version of the
  grade rounding only kept combinations that fit the budget at the continuous geometry, dropped the
  second insert and left that die hottest (65.35 °C); the rounding now shrinks inserts into the
  budget before scoring a combination, and drops φ = 0 inserts before the geometry polish.
- CalculiX check: 27 k-cell layered plate 71.093 vs 71.102 °C (finite volumes); inserts with a
  hotspot, refine 2: within 0.05 K, design-grid error 0.07 K (refine 1 on the coarse grid: 0.37 K,
  correctly flagged "check").
- Lessons: lateral concentration under the dies is worth far more than through-thickness grading
  for bottom-cooled plates (the layered stack recovers ~1/4 of the gain of an insert); with a
  limited budget the inserts go to φmax and the budget sets their size; the process limits of
  welded inserts cost < 1 K against ideal grading in all three cases.

## 8. Not covered (next steps)

- Transient / pulsed dies (Ogawa 2024: ρc(φ) matters; the law already carries ρc).
- Anisotropic composites, contact resistance between layers or at the insert interface (beyond the
  seam), die-attach/TIM above the spreader, thermal stress (CTE limit is a proxy; a CalculiX
  thermo-mechanical check of the chosen design is the natural extension).
- STEP export of the insert geometry for a full multi-body simulation (DXF today).
- No UI panel: results are files plus the chat summary.

## 9. Tests

- `scripts/test-spreader.py` (numeric runtime): 1D slab and series stack exact; CG = direct to
  1e-10 K; exact source powers; grid snapping and grading; adjoint vs finite differences for every
  design and goal (≤ 2·10⁻⁴; free/layers ≤ 1.3·10⁻⁵); CTE gradient; each mode beats the uniform
  plate at equal filler, keeps budget, grades, step, margins and gaps; free bound ≤ inserts; files.
- `scripts/test-spreader.ts` (`npm run test:spreader`): law limits and fit, RVE interface option,
  request checks, DXF/CSV/summary, CalculiX parsing and verdict; with `THERMAL_HOME` also the
  Python suite and the three tools end to end (power-map CSV, CTE limit, layered and insert
  designs, figures, CalculiX check with refine 2).
- After `npm run build:app`, `npm run test:spreader-pi-native` exercises the registered Pi tools
  with the bundled worker and the 504,000-cell GaN CalculiX check. The separate desktop acceptance
  opens the resulting PNG figures through Electron IPC. macOS acceptance bands (recorded locally, not distributed)
