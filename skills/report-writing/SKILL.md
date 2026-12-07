---
name: report-writing
description: Write the narrative of a simulation report from the draft's citable values - the answer to the question first, the acceptance verdict, what the numbers mean, the evidence behind them and the model's limitations - in the user's language. Use it for explanation after a completed, verified run. The desktop user requests the report with /report.
---

# Report writing

The report is read by someone who did not follow the conversation. Lead with the answer.

1. **Call `draft_report`** and read the verdict line, the groups of citable values and the checks' notes.
2. **Summary (3–5 sentences)**: the question, the answer with its key numbers as `{{key}}` citations, and the acceptance verdict in the plan's words ("passes with {{acceptance.maxTemperatureC.margin}} margin", "too close to call"). If the verdict is inconclusive or incomplete, the summary says so and what would settle it.
3. **Discussion**: what drives the result (the dominant resistance in the heat path, flow regime, where the heat goes), how accurate it is (mesh error and uncertainty values cited from their groups), agreement with measurements if any. Differences between cited values are allowed; any other number must be cited or a correctly rounded input.
4. **Recommendations**: the decision the plan asked for, and the next step if the evidence is incomplete.
5. **Limitations**: what the model leaves out (radiation, contact resistances assumed, temperature-dependent properties, simplified geometry with its lineage), stated plainly without hedging every sentence.

Rules: no number without a citation or an input it comes from; never restate the setup tables; never call a design safe when the verdict is not accepted; write in the report's language (English or Chinese) consistently.

In a managed desktop task, use the saved verified run and its bound plan. Ask the user to enter /report to publish.
