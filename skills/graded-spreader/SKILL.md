---
name: graded-spreader
description: Design where the filler goes in a composite heat spreader (e.g. diamond in copper) under dies of given power and footprint, for a filler budget and a process (powder layering, laser-welded inserts, layered inserts); build the composite law k(φ) from RVE runs and Hasselman–Johnson, run the design, read it against the baselines and verify it with CalculiX. Read it before spreader_material_law, design_graded_spreader or verify_graded_spreader.
---

# Graded heat-spreader design

For a custom design, build a law with `spreader_material_law`, then call `design_graded_spreader`.
For an included example, use `list_spreader_examples` followed by `design_spreader_example`
with its ID. Both routes open ThermalSim's native confirmation before calculation.
Use the returned run ID for `verify_graded_spreader`. Results open under **Project & results → Results
→ Graded heat spreaders**.

## 1. What to ask the user first

- **Plate**: length, width, thickness (mm); dies sit on the top face; coordinates from a plate corner.
- **Dies**: power (W), footprint (rectangle or circle), and how the power is spread: uniform, a
  hotspot (position, Gaussian width, share of the power) or a power-map CSV in the project.
- **Cooling**: where the heat leaves. A cold plate under the spreader is a bottom film coefficient
  with the TIM folded in: h = 1 / (R_TIM,area + 1/h_coldplate). Without real cooling the design is
  meaningless; do not guess it silently.
- **Budget**: how much filler the plate may hold (mean φ, volume or mass of diamond).
  The highest uniform grade is also calculated as a separate reference.
- **Process**: `layers` (powder layering), `inserts` (laser-welded inserts), `layeredInserts`
  (a powder-layered insert, welded in) or `free` (ideal grading, only as a bound). Ask for the
  process limits: available powder grades, layer thicknesses and the largest φ step between
  layers, pocket corner radius (milling tool), margins and gaps for welding, seam width and its
  conductivity, insert depth. Every default you leave in becomes an "Assumption" line in the
  summary; read those lines back to the user.
- Optional: a CTE limit under a die (die CTE + allowed mismatch) when solder or die-attach fatigue
  matters.

## 2. The material law (`spreader_material_law`)

- Hasselman–Johnson with an interface conductance h_c. For diamond–copper: particle size 50–300 µm;
  h_c of order 1e7 W/(m²·K) for bare copper on diamond, up to ~1e8 with a carbide-forming
  interlayer (Cr, Ti, B, Zr). If k_d(1 − k_m/(a h_c)) ≤ k_m, diamond lowers k; the law says so.
- **RVE runs**: `rve_study` with `interfaceConductanceWPerM2K` at two or three loadings (its random
  packing reaches a volume fraction of about 0.35). Pass finished and verified study IDs with the
  same phase conductivities, particle size and interface conductance. The law fits the effective h_c and
  reports the fit error and the φ range it covers. Above the covered range it is an extrapolation:
  say so, and ask for a measured k near the highest grade (laser flash) as a `points` entry.
- Presets `copper` and `diamond` are typical values, not the user's material. Override what is known.

## 3. Reading a design

The summary always lists: base plate, the same filler spread evenly, the design, the ideal free
grading (bound), the constant-|∇T| rule, and φmax everywhere. Report:
- the gain over the same filler spread evenly (the value of grading),
- the gap to the free-grading reference,
- the gap to φmax everywhere and how much more filler that takes (the value of more budget).
Temperatures are the hottest die surfaces; the figures show top-layer cell centres (slightly cooler).
Inserts whose best composition is the base material are omitted (no pocket, no seam).

## 4. Verify before quoting numbers

`verify_graded_spreader` (refine 2) re-solves the saved run on a refined grid and with CalculiX.
"agrees" means the two solvers match within max(0.1 K, 1 % of the rise); quote the design-grid
error it reports. "check" usually means a sharp hotspot on a coarse grid: rerun the design with
`resolution: "fine"` before concluding.

## 5. What the model leaves out

Steady conduction only; isotropic composite; perfect contact between layers and between insert and
base except the modelled weld seam; no die-attach or TIM layer above the spreader (add its
resistance by hand or run a full simulation of the chosen design); no thermal stress (the CTE
limit is a proxy). For a final check of a chosen design in its real package, build it as a
normal multi-body simulation.
