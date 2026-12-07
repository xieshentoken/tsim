# Tutorial 3: Warpage and stress of a lidded die

**You will learn:** how a stack of materials with different expansion
coefficients warps and stresses itself when it heats up, what bond-line
thickness (BLT) and TIM resistance mean, and why still air limits how much power
a part can take. This tutorial uses CalculiX, the app's solver for deformation
and stress. Runs take about a minute.

**Setup:** a 10 × 10 × 0.5 mm silicon die dissipating 1 W, a 50 µm layer of
thermal grease (10 W/mK), and a 30 × 30 × 2 mm copper cover. Directly above the
die the cover holds a copper–diamond insert (750 W/mK). The whole part sits in
still air at 25 °C.

## Step 1: Describe the question

Type: *"A 10 × 10 mm silicon die, 0.5 mm thick, at 1 W, under a 30 × 30 × 2 mm
copper lid with a copper–diamond insert above the die; 50 µm of thermal grease
(10 W/mK) in the gap; still air at 25 °C. How much does the lid warp, what are
the stresses, and what are the thermal resistances?"*

The assistant builds a **lid stack**: die, TIM gap and cover, all centred. It
looks up typical material properties, including the mechanical ones warpage
needs: Young's modulus E, Poisson's ratio ν and the expansion coefficient (CTE).

## Step 2: Check the assumptions

The review card lists what was assumed:

- **Still air** is one film coefficient, h = 10 W/m²K, on every outer face. It
  combines natural convection and radiation.
- **The grease** is modelled as a very soft solid bonded to both sides. A grease
  carries almost no load, so the die and the cover barely constrain each other
  through it.
- **Stress-free at 25 °C:** all deformation comes from heating above room
  temperature.
- **Free support:** the part is held only so it cannot fly away; it warps
  freely.

## Step 3: Run and check

The assistant writes the CalculiX case: about 10,000 quadratic bricks, with two
through the grease. The run takes a minute or two. The checks then confirm:

- **Energy balance:** the 1 W that goes in leaves through the outer faces.
- **TIM as 1D conduction:** the grease behaves as BLT/k = 5 K·mm²/W.
- **Stresses within the elastic range:** no part exceeds its yield strength.

## Step 4: Read the results

- **Junction temperature about 74 °C,** a junction-to-ambient resistance of
  about 49 K/W. Almost all of it is the still air. The whole part sheds only
  about h × its surface area, 0.02 W/K, so a few watts would already be far too
  hot.
- **TIM resistance 5 K·mm²/W** and **junction-to-case resistance about
  0.07 K/W:** small next to the air.
- **BLT** grows from 50 to about 51 µm in operation: the grease and cover expand
  more than the die.
- **Cover warpage** of about 0.6 µm peak-to-valley, bowl-shaped. The insert
  expands less than the copper around it (CTE 6.5 against 17 ppm/K).
- **von Mises stress** peaks along the insert's edge in the cover (about
  65 MPa at the 99th percentile). The maximum sits at the insert's corners. An
  elastic model has no finite limit at a sharp corner, so compare designs with
  the 99th percentile.

Ask: *"Show the vertical displacement on the deformed shape"* and use **Show**
and **Deformed shape** in the viewer.

## Step 5: Try it yourself

- **Gap sizes:** *"Compare gaps of 25, 50 and 100 µm."* The study table shows
  the TIM resistance growing as BLT/k, while the junction temperature barely
  moves: in still air the air dominates. A heat sink on the cover would change
  that.
- **Stainless steel cover:** *"Use stainless steel 304 for the cover ring."*
  Its conductivity is 16 W/mK against copper's 390, so heat spreads less.
- **Assembly temperature:** *"The lid was attached at 150 °C."* With a
  stress-free temperature above the operating temperature, the part warps the
  other way.
- **Compute the air instead of assuming h:** *"Compute the still air around
  it."* The assistant puts the part in a closed box of air at 25 °C, like the
  JEDEC still-air chamber. OpenFOAM computes the natural convection, then
  CalculiX takes the temperatures for warpage and stress. The run takes 2–15
  minutes. Natural convection alone gives h ≈ 7.6 W/m²K here, so the junction
  ends up about 15 K hotter than with h = 10. The h = 10 value also covers
  radiation, which bare copper hardly gives off.
