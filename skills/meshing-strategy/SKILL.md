---
name: meshing-strategy
description: Pick the mesher, resolution, local refinement and boundary layers for a setup from its geometry, physics and the accuracy in the analysis plan, read the mesh options and checkMesh, and plan the mesh-independence study. Read it before choose_mesh and when a mesh fails or a result looks mesh-sensitive.
---

# Meshing strategy

The mesh is fine enough when the mesh study shows the target quantities' mesh error below the plan's accuracy. Choose a starting mesh that is likely to get there in one study.

## Mesher

- **Box-shaped bodies only** (stacks, blocks, layered packages): `mesher: "auto"` gives an exact hexahedral grid; thin layers are resolved exactly and far fewer cells are needed. If inspection shows every body box-shaped and the setup says `gmsh`, switch.
- **Cold plates with a cover on pin tips**: `auto` uses the extruded prism mesh (`extrudedHex` roughly halves the cells).
- **Everything else**: gmsh tetrahedra. Small features (fillets, small holes, logos) force tiny cells: offer `find_features` / `simplify_geometry` when they are far from the heat path.

## Resolution and refinement

- `coarse` for a first look or a big model on a small machine, `medium` as the default for numbers that matter, `fine` when the plan's accuracy is tight (≤ 1 %, ≤ 0.5 K) and the budget allows.
- Refine where the gradients are: refinement zones over a small heat source (a die on a large spreader), `mesh.refinement` to scale the whole mesh, and `boundaryLayers: true` for forced coolant or air whenever wall heat transfer or pressure drop is a target.
- `choose_mesh` shows the options with time and memory on this computer; prefer the option that leaves room for a three-level mesh study within the user's time.

## When meshing fails

Read the message and the failure evidence (`diagnose_case`) before retrying: an overlap or invalid solid is a CAD problem (cad-preparation skill), a periodic surface or overlapping facets is a sizing problem (the mesher retries with other sizing on its own), and non-orthogonality above about 70° in fluids hurts accuracy even when checkMesh passes.

## Mesh study

`mesh_study` runs three meshes (ratio about 1.5), reports each quantity's observed order, extrapolated value and mesh error (GCI). Read the convergence: monotonic is usable; oscillatory or unreliable order means the error estimate is rough, so say so; unchanged means the quantity does not depend on the mesh. If the error of the setup's mesh exceeds the plan's accuracy, use the finer mesh (or the extrapolated value with its error) and say which.
