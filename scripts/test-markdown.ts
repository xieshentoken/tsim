import assert from "node:assert/strict";
import { normalizeMathDelimiters } from "../src/app/renderer/markdown/mathDelimiters.ts";

const literal = String.raw;
let passed = 0;
function check(source: string, expected = source) { assert.equal(normalizeMathDelimiters(source), expected); passed++; }
check(literal`Inline \(R = L/(kA)\).`, "Inline $R = L/(kA)$.");
check(literal`\[\frac{\Delta T}{Q}\]`, "\n\n$$\n\\frac{\\Delta T}{Q}\n$$\n\n");
for (const source of [
	literal`$x^2$ and $$y^2$$`,
	"```latex\n" + literal`\(literal\) and $x$` + "\n```\n",
	"~~~text\n" + literal`\[literal\]` + "\n~~~\n",
	"`" + literal`\(literal\)` + "`",
	"``" + literal`\(literal\) with a ` + "`backtick`" + " ``",
	"```text\n" + literal`\(a partially streamed code fence\)`,
	literal`Partially streamed \(\frac{1}{`,
	literal`Escaped \\(literal\\)`,
	"    " + literal`literal = "\(not math\)"` + "\n",
	"\t" + literal`literal = "\[not math\]"` + "\n",
	"> ```python\n> " + literal`\(not math\)` + "\n> ```",
	"- Example:\n\n        " + literal`\(not math\)` + "\n",
]) check(source);
check("```\n" + literal`\(code\)` + "\n```\n" + literal`\(formula\)`, "```\n" + literal`\(code\)` + "\n```\n$formula$");
check("- A list paragraph:\n\n    " + literal`\(Q = kA\)`, "- A list paragraph:\n\n    $Q = kA$");
// Unmatched backticks are prose in CommonMark; a later closing tick makes the span literal.
check("An unfinished `span " + literal`\(x\)`, "An unfinished `span $x$");
console.log(passed + " math-delimiter behavior checks passed");
