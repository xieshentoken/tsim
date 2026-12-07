# Tutorial 2: Cooling a heated plate with air

**You will learn:** how air carries heat away from a solid (gas–solid heat
exchange), what a boundary layer is, and what the heat transfer coefficient h
and the Nusselt number mean.

**Setup:** a 100 mm long, 2 mm thick aluminium plate, heated from below with
200 W/m², in a 1 m/s stream of 25 °C air. Takes a minute or less to run.

## Step 1: Describe the question

Type: *"Aluminium plate, 100 mm long and 2 mm thick, heated from below at
200 W/m², air at 1 m/s and 25 °C flowing over it. What is the heat transfer
coefficient?"*

The assistant builds a **plate in a channel**: the plate sits flush with the
floor, with air flowing above it. The model is a 2D slice, which is enough
because nothing changes across the plate's width.

## Step 2: Check the assumptions

The review card shows choices the assistant made for you:

- **No gravity:** pure forced convection, so the result can be compared with
  the textbook flat-plate case.
- **Free-slip floor before the plate:** the boundary layer starts at the
  plate's front edge, as in the textbook case.
- **Laminar flow:** the Reynolds number is about 6,400, far below the
  turbulent limit of about 500,000.

## Step 3: Run

About 6,000 cells. Watch the run monitor: the plate temperature settles within
about 1,000 iterations, and the app stops the solver when it stops changing.

## Step 4: Read the checks

A laminar flat plate has a classic correlation: Nu = 0.664–0.680 · Re^½ · Pr^⅓.
The **flat-plate** check compares against it. Expect:

| | Value |
|---|---|
| Heat transfer coefficient h | about 12.4 W/(m²·K) |
| Nusselt number | about 48.6 (textbook range 47.8–49.0) |
| Hottest point | about 41.4 °C, at the plate's trailing edge |

The **energy balance** check confirms that the 0.2 W from the heater leaves
with the air.

## Step 5: Try it yourself

- Ask *"What if the air is at 4 m/s?"* h grows with √velocity: about 2 times higher.
- Ask *"Switch gravity on."* The textbook comparison no longer applies, and
  the check says so instead of passing.
- Ask *"Use a 0.5 mm plate."* The trailing edge gets hotter, because less heat
  spreads along the plate towards the leading edge, where cooling is strongest.
