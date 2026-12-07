import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { openfoamPathProblem } from "../platform/home.ts";
import type { SimulationSpec } from "../spec/schema.ts";
import { UnsupportedError } from "./templates/blockmesh.ts";

export function caseDirectory(projectDir: string, spec: SimulationSpec, caseKey?: string): string {
	const hash = createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 8);
	const slug = spec.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-|-$/g, "") || "case";
	if (caseKey && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(caseKey)) throw new Error("Invalid case allocation key.");
	const dir = join(projectDir, "cases", `${slug}-${hash}${caseKey ? `-${caseKey}` : ""}`);
	const problem = openfoamPathProblem(dir);
	if (problem) throw new UnsupportedError(problem);
	return dir;
}

/** Ordinary generation replaces its working case. A continuation gets an exclusively allocated case. */
export function initializeCaseDirectory(dir: string, caseKey?: string): void {
	if (caseKey) {
		mkdirSync(dirname(dir), { recursive: true });
		mkdirSync(dir);
	} else {
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true });
	}
}
