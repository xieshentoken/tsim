---
name: analysis-planning
description: Turn the user's requirements into an analysis plan before any setup work - the engineering question, the decision it informs, target quantities with limits and required accuracy, and the evidence needed (mesh study, uncertainty, sensors). Read it at the start of every new analysis and whenever the user's goal changes.
---

# Analysis planning

A run answers a question. Before building anything, agree with the user what the question is and how good the answer must be; every later choice (physics, mesh, studies, report) follows from that.

## 1. Draw the requirements out

Ask only what is missing, in one short message:

- **The question and the decision.** "Does the chip stay below 85 °C at 15 W?" decides a design; "Which pad is better?" ranks options; "How hot does it get during a 50 ms pulse?" asks for a peak in time.
- **Target quantities.** Map the user's words to result quantities: junction / hottest point → `maxTemperatureC`; heated surface of a cold plate → `maxSurfaceC`, `avgSurfaceC`, `spreadK`; coolant → `coolantRiseK`, `pressureDropPa`; package resistances → `rJaKW`, `rJcKW`, `rTimKmm2W`; mechanics → `warpageUm`, `maxVonMisesMPa`.
- **Limits.** A maximum or minimum the design must meet (a junction limit, an allowed pressure drop). Use the user's numbers; never invent a limit.
- **Accuracy.** How exact the number must be: ± K, or % of the temperature rise. A ranking needs the difference between options to exceed the accuracy; a pass/fail needs the margin to exceed it. When the user has no view, propose one from the decision (e.g. ±1 K when the margin is a few kelvin) and say it is a proposal.
- **Evidence.** `meshStudy`: `auto` (when a target has an accuracy) or `required` for anything reported externally. `uncertainty`: `ifClose` by default, `required` when inputs are poorly known (a TIM's k from a datasheet range, an assumed contact resistance) and a limit matters. `validation.maxRmsK` when the user has measured temperatures (e.g. the thermocouples' uncertainty).

## 2. Confirm and record

Show the plan in plain words (question, each target with its limit and accuracy, the evidence and roughly what it costs in runs), ask the user to agree, then call `set_analysis_plan` with `agreedWithUser: true`. A changed goal later is a new plan version, not an edit.

## 3. Use it

- Call `advise_setup` after the plan and again before `review_spec`; discuss each required/recommended item with the user and `record_decision` for the ones you follow or set aside.
- After a verified run call `check_acceptance` and answer with its verdict: accepted, fails, inconclusive (too close to call or accuracy not shown), incomplete (evidence missing) or rejected (checks failed). Never call a design safe while the verdict is inconclusive or incomplete; say what would settle it (a mesh study, an uncertainty study, a measurement).

## Examples

- "Will this module stay under 100 °C on our cold plate at 2 L/min?" → `maxSurfaceC` max 100 with accuracy ±1 K (or the junction via a resistance if they give one), `pressureDropPa` reported or with the pump's limit; meshStudy auto, uncertainty ifClose.
- "Compare pad A and pad B" → the quantity that differs (`maxTemperatureC` or `rTimKmm2W`) with an accuracy finer than the expected difference; a study with both pads; meshStudy required.
- "Our thermocouples read 62 °C, does the model agree?" → the measured location as a sensor, `validation.maxRmsK` from the thermocouple accuracy; calibrate only an input that is genuinely uncertain.
