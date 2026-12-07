/**
 * Runs the graded-spreader optimiser (src/engine/spreader/py/spreader.py) in the app's Python 3.12
 * with the pinned NumPy/SciPy runtime, and the CalculiX check of a design.
 *
 * The Python is the CAD runtime's (gmsh-env.sh sets GMSH_PYTHON), started in isolated mode; the
 * numeric packages come from <home>/runtime/numeric (src/engine/topology/runtime.ts). Progress is
 * read from the JSON lines the optimiser prints. Aborting writes STOP into the output folder, so the
 * optimiser ends after the current iteration and still writes its best design; it is killed if it
 * has not ended 30 s later.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { totalmem } from "node:os";
import { childEnv, type Home } from "../../platform/home.ts";
import { findCalculix, shellQuote, type RuntimeAdapter } from "../runtime.ts";
import { appNumericEnvironment } from "../topology/runtime.ts";

export const SPREADER_SCRIPT = fileURLToPath(new URL("./py/spreader.py", import.meta.url));

export interface SpreaderRuntime {
	/** Shell prefix that provides the Python (sourcing gmsh-env.sh), or none: python3 on PATH. */
	envScript?: string;
	env: NodeJS.ProcessEnv;
	calculix?: RuntimeAdapter;
	/** Why the optimiser cannot run here, if it cannot. */
	problem?: string;
	script?: string;
}

export function findSpreaderRuntime(home: Home, script = SPREADER_SCRIPT): SpreaderRuntime {
	const env = appNumericEnvironment(home, childEnv(home));
	const envScript = [process.env.THERMAL_GMSH_ENV, join(home.runtime, "gmsh", "gmsh-env.sh")].find((p): p is string => !!p && existsSync(p));
	const problem = !existsSync(script) ? "The graded-spreader Python files are missing from this build."
		: !env.THERMAL_NUMERIC_PYTHON_DIR ? env.THERMAL_NUMERIC_RUNTIME_ERROR ?? "Set up the app's NumPy/SciPy runtime to run a graded-spreader design."
		: undefined;
	return { envScript, env: { ...env, OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" }, calculix: findCalculix(home), script, problem };
}

export interface SpreaderEvent {
	event: string;
	[key: string]: unknown;
}

export async function runSpreaderPython(rt: SpreaderRuntime, args: string[], opts: { outDir: string; signal?: AbortSignal; onEvent?: (e: SpreaderEvent) => void; timeoutMs?: number }): Promise<SpreaderEvent[]> {
	if (rt.problem) throw new Error(rt.problem);
	mkdirSync(opts.outDir, { recursive: true });
	opts.signal?.throwIfAborted();
	const python = `${rt.envScript ? `. ${shellQuote(rt.envScript)} >/dev/null 2>&1 && ` : ""}exec "\${GMSH_PYTHON:-python3}" -I -B ${[rt.script ?? SPREADER_SCRIPT, ...args].map(shellQuote).join(" ")}`;
	const events: SpreaderEvent[] = [];
	const { code, output } = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
		const child = spawn("bash", ["-c", python], { stdio: ["ignore", "pipe", "pipe"], env: rt.env });
		let pending = "", output = "";
		let killTimer: NodeJS.Timeout | undefined;
		let stopError: Error | undefined;
		const onAbort = () => {
			if (killTimer) return;
			try { writeFileSync(join(opts.outDir, "STOP"), "stop requested\n", { flag: "wx" }); }
			catch (cause) { stopError = new Error("Could not save the spreader stop request.", { cause }); child.kill(); return; }
			killTimer = setTimeout(() => child.kill("SIGKILL"), 30_000);
			killTimer.unref();
		};
		const limit = setTimeout(() => { onAbort(); }, opts.timeoutMs ?? 60 * 60_000);
		limit.unref();
		if (opts.signal?.aborted) onAbort(); else opts.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			pending += chunk.toString();
			if (pending.length > 1024 * 1024) { stopError = new Error("The spreader worker sent an oversized event."); child.kill(); return; }
			let end: number;
			while ((end = pending.indexOf("\n")) >= 0) {
				const line = pending.slice(0, end); pending = pending.slice(end + 1);
				try {
					const e = JSON.parse(line) as SpreaderEvent;
					if (e && typeof e.event === "string") {
						if (e.event === "error") events.unshift(e);
						else if (e.event !== "iteration") events.push(e);
						try { opts.onEvent?.(e); } catch { /* Progress delivery is independent of computation. */ }
					}
				} catch { output = (output + line + "\n").slice(-20_000); }
			}
		});
		child.stderr.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-20_000); });
		const cleanup = () => {
			clearTimeout(limit); if (killTimer) clearTimeout(killTimer);
			opts.signal?.removeEventListener("abort", onAbort);
		};
		child.on("error", cause => { cleanup(); reject(cause); });
		child.on("close", (c) => {
			cleanup();
			if (stopError) reject(stopError);
			else resolve({ code: c, output });
		});
	});
	const error = events.find((e) => e.event === "error");
	if (error) throw new Error(String(error.message));
	if (code !== 0) throw new Error(`The spreader optimiser stopped with exit code ${code}.\n${output.trim().slice(-3000)}`);
	if (!events.some(e => e.event === (args[0] === "verify" ? "verify" : "done"))) throw new Error("The spreader worker exited without a final receipt.");
	return events;
}

export interface VerifyComparison {
	label: string;
	refine: number;
	cells: number;
	levels: number;
	quantisationMaxRelK: number;
	dies: Array<{ id: string; calculixMaxC: number; fvFineMaxC: number; fvDesignMaxC: number; differenceK: number }>;
	/** Largest |CalculiX − FV (refined)| over the dies, K. */
	worstK: number;
	/** Largest |FV (design grid) − FV (refined)|: the design grid's discretisation error, K. */
	gridErrorK: number;
	meshConverged: boolean;
	toleranceK: number;
	verdict: "agrees" | "check";
	note: string;
}

/** Parses NODE PRINT NT blocks of a CalculiX .dat file: node → temperature. */
export function parseNodeTemperatures(dat: string): Map<number, number> {
	const out = new Map<number, number>();
	let inBlock = false;
	for (const line of dat.split("\n")) {
		if (/temperatures for set/i.test(line)) {
			inBlock = /temperatures for set\s+NTOP\b/i.test(line);
			if (inBlock) out.clear();
			continue;
		}
		const p = line.trim().split(/\s+/);
		if (inBlock && p.length === 2 && /^\d+$/.test(p[0]) && Number.isFinite(Number(p[1]))) out.set(Number(p[0]), Number(p[1]));
	}
	return out;
}

export function compareVerification(expected: { label: string; referenceC: number; refine: number; cells: number; levels: number; quantisationMaxRelK: number; dieNodes: Record<string, number[]>; fvFine: { dies: Array<{ id: string; maxSurfaceC: number }> }; fvDesignGrid: { dies: Array<{ id: string; maxSurfaceC: number }> } }, temps: Map<number, number>): VerifyComparison {
	const dies = Object.entries(expected.dieNodes).map(([id, nodes]) => {
		if (!nodes.length) throw new Error(`No verification nodes were selected for die '${id}'.`);
		let ccx = -Infinity;
		for (const node of nodes) {
			const t = temps.get(node);
			if (t === undefined || !Number.isFinite(t)) throw new Error(`CalculiX temperature is missing for die '${id}', node ${node}.`);
			ccx = Math.max(ccx, t);
		}
		const fine = expected.fvFine.dies.find((d) => d.id === id)?.maxSurfaceC;
		const coarse = expected.fvDesignGrid.dies.find((d) => d.id === id)?.maxSurfaceC;
		if (fine === undefined || coarse === undefined || !Number.isFinite(fine) || !Number.isFinite(coarse))
			throw new Error(`Finite-volume comparison values are missing for die '${id}'.`);
		return { id, calculixMaxC: ccx, fvFineMaxC: fine, fvDesignMaxC: coarse, differenceK: ccx - fine };
	});
	const worstK = Math.max(...dies.map((d) => Math.abs(d.differenceK)));
	const gridErrorK = Math.max(...dies.map((d) => Math.abs(d.fvDesignMaxC - d.fvFineMaxC)));
	// 1 % of the largest rise above the coolant, at least 0.1 K.
	const tol = Math.max(0.1, 0.01 * (Math.max(...dies.map((d) => d.fvFineMaxC)) - expected.referenceC));
	const verdict = worstK <= tol ? "agrees" : "check";
	return {
		label: expected.label, refine: expected.refine, cells: expected.cells, levels: expected.levels, quantisationMaxRelK: expected.quantisationMaxRelK,
		dies, worstK, gridErrorK, verdict, toleranceK: tol, meshConverged: expected.refine > 1 && gridErrorK <= tol,
		note: verdict === "agrees"
			? `CalculiX (finite elements) and the optimiser's finite volumes agree within ${worstK.toFixed(2)} K on the refined grid; the design grid itself is off by ${gridErrorK.toFixed(2)} K.`
			: `CalculiX and the finite volumes differ by ${worstK.toFixed(2)} K (tolerance ${tol.toFixed(2)} K): check the deck (verify/job.inp, log.ccx) before trusting the design's numbers.`,
	};
}

/** Bound the unstructured direct-solver check before allocating its deck. */
export function checkVerificationCapacity(cells: number, memoryBytes = totalmem()): void {
	const limit = Math.min(650_000, Math.floor(memoryBytes * 0.55 / (24 * 1024)));
	if (!Number.isSafeInteger(cells) || cells <= 0 || cells > limit)
		throw new Error(`This CalculiX check requests ${cells.toLocaleString("en")} cells; the current estimate allows ${limit.toLocaleString("en")}. Choose a lower refinement or a coarser design grid.`);
}

export async function runCalculixCheck(rt: SpreaderRuntime, dir: string, signal?: AbortSignal): Promise<VerifyComparison> {
	if (!rt.calculix) throw new Error("CalculiX is not installed in this app's runtime folder; run scripts/setup/setup-runtime.sh.");
	const res = await rt.calculix.run(`"$CCX" -i job`, { cwd: dir, logFile: join(dir, "log.ccx"), signal });
	if (res.code !== 0 || !existsSync(join(dir, "job.dat"))) throw new Error(`CalculiX failed (exit ${res.code}); see ${join(dir, "log.ccx")}.\n${res.output.slice(-1500)}`);
	const expected = JSON.parse(readFileSync(join(dir, "expected.json"), "utf8"));
	const cmp = compareVerification(expected, parseNodeTemperatures(readFileSync(join(dir, "job.dat"), "utf8")));
	writeFileSync(join(dir, "comparison.json"), JSON.stringify(cmp, null, 1));
	return cmp;
}
