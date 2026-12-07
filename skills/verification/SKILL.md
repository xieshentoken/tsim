---
name: verification
description: Decide whether a finished run's numbers can be trusted and what they mean for the user's question - read the verification checks, judge against the analysis plan, compare with the hand estimate and measurements, and choose the next study. Read it after every run before reporting numbers.
---

# Verification and interpretation

A number is a result only when the run passed its checks and the evidence the plan asks for exists.

## 1. The run's own checks (`verify`, `diagnose_case`)

- **Converged** (residuals and settled targets) and **Energy balance** (heat in = heat out, or stored for transients) must pass. A failing energy balance means lost heat: a wrong boundary, a leaky interface, a diverging solver; never report around it.
- **Mesh quality** notes (non-orthogonality, skewness) and **Temperatures physically possible** (no temperature above the hottest source can explain, below the coldest sink).
- **Hand estimate**: the 1D network estimate brackets the answer for simple heat paths. A result far outside it needs an explanation (spreading, convection, a contact the estimate leaves out) before it is believed.

## 2. Against the plan (`check_acceptance`)

Quote its verdict:
- **accepted**: every target met with the evidence the plan asks for;
- **fails**: a limit is exceeded beyond the band, or the sensors disagree;
- **inconclusive**: too close to call (the margin is inside the band) or the accuracy is not met; propose the study that would settle it (finer mesh, uncertainty study over the inputs that dominate, a measurement);
- **incomplete**: evidence missing (mesh study, uncertainty study, sensor readings); run it or explain why it is not needed and change the plan with the user;
- **rejected**: checks failed; diagnose first.

## 3. Interpretation

Explain what drives the result: which resistance in the heat path dominates (a TIM, spreading in a thin plate, the film coefficient), what a 10 % change in the main input would do (the uncertainty study's contributions show it), and what the model leaves out (radiation, contact pressure, temperature-dependent properties). With measurements, check sensor positions before blaming materials; calibrate only one genuinely uncertain input and report the calibrated value with its consistent range.

## 4. Next step

Pick the cheapest step that changes the decision: a mesh study when the accuracy is unshown, an uncertainty study when the margin is small, a parameter study or `optimize` when the user wants a better design, a report when the verdict is clear.
