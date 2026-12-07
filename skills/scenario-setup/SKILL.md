---
name: scenario-setup
description: Choose the physics for a thermal scenario - which parts and fluids to model, forced or natural convection, laminar or turbulent, radiation, steady or transient, contact resistances, symmetry and what to leave out - with the reasons the user can check. Read it when building or reviewing a setup.
---

# Scenario setup

Model what the question needs and say what is left out. Every choice below is a decision for `record_decision` when it is not forced by the user's data.

## Heat paths first

Sketch the path from the heat source to the final sink (coolant, ambient air, a fixed-temperature mount). The parts on that path need their real conductivity and contacts; parts off it can often be simplified or dropped (`find_features`, `simplify_geometry`).

## Fluids

- **Forced flow** (pump, fan, inlet velocity): `flowRegime: "auto"` picks laminar or k-ω SST from the Reynolds number; keep `laminar` only when the user knows it. Coolant properties from the library at the expected temperature.
- **Natural convection** (no inlet, the gas or liquid moves by buoyancy): gravity on with the real "down" direction (ask how the part is mounted); the enclosure must be large enough that the walls do not choke the plume. Consider radiation: it often carries 20–50 % of the heat at these temperatures; it needs an emissivity per surface finish.
- **Convective boundary instead of a fluid**: a film coefficient h is acceptable when the user has one or the question is insensitive to it; say where the number comes from and offer an uncertainty range for it.

## Solids and contacts

- Every joint between parts is a contact: soldered or sintered ≈ none; bonded with a known bond line → a TIM layer or contact resistance; pressed or screwed → 1e-5 to 1e-4 m²K/W unless measured. Perfect contact is the optimistic assumption; record it if used.
- Anisotropic materials (graphite sheets, laminates, PCBs) need orthotropic k with the through-plane axis per body.
- Thin layers (TIMs, bond lines) can be modelled as layers (box grid) or as contact resistances (tetrahedral meshes cannot resolve 50 µm layers cheaply).

## Time

- Steady when the question is about the operating temperature and the power is constant.
- Transient when the question is about a pulse, a warm-up, a duty cycle or a time to reach a temperature: `physics.time` transient with a power profile per source. With flow the Courant number limits the time step; keep the simulated time as short as the question allows.

## Before review

Call `advise_setup` and work through its items with the user. State the assumptions the review card lists (values not given by the user) and which of them could move the answer; they are the inputs for `uncertainty_study`.
