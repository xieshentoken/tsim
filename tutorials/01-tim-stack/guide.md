# Tutorial 1: How much does the TIM matter?

**You will learn:** how heat flows through a stack of layers, what a contact
resistance does, and how the app checks a result against an exact answer.

**Setup:** a 20 × 20 mm silicon chip (0.5 mm), a BN-filled TIM (0.2 mm,
4.2 W/(m·K)) and a copper spreader (2 mm). The chip dissipates 100 W; the top
of the spreader sits on a cold plate at 40 °C. Takes a few seconds to run.

## Step 1: Describe the question

Type: *"100 W chip, 20 × 20 mm, 0.5 mm silicon, 0.2 mm TIM at 4.2 W/mK, 2 mm
copper on a 40 °C cold plate. How hot does the chip get?"*

The assistant builds a **layered stack**. No CAD file is needed for this shape.

## Step 2: Check the assumptions

The review card lists everything you did not say. Here that is the two contact
resistances (5 × 10⁻⁶ m²·K/W each, a typical pad value). If you have measured
values, give them now. Confirm when the card matches your setup.

## Step 3: Run

The assistant estimates the size (about 6,500 cells), writes the OpenFOAM case,
meshes it and runs it. Open **Case files → 0/chip/T** to see how your heat flux
became a boundary condition.

## Step 4: Read the checks

This stack has an exact answer: ΔT = q″ × (Σ t/k + Σ contact resistances).
The **1D thermal resistance** check compares against it. Expect:

| | Value |
|---|---|
| Chip temperature | 56.54 °C |
| Thermal resistance, chip to cold plate | 0.165 K/W |

If a check fails, the result is not trustworthy. The assistant explains why.

## Step 5: Try it yourself

- Ask *"What if the TIM is 8 W/mK?"* The TIM causes 72 % of the temperature
  rise, so doubling its conductivity lowers the chip by about 6 K.
- Ask *"What if the contact resistance is 10 times higher?"* The two
  interfaces then add 25 K, twice as much as the TIM itself (12 K): a good
  TIM can be wasted by poor contact.
