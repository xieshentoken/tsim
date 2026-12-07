/**
 * This computer: CPU, cores and memory, and the solver speed measured on it.
 *
 * The speed comes from a short benchmark (see LocalEngine.calibrate): a 3D
 * heated plate in a water channel, ~56k cells, run for 40 iterations on one
 * core and, if MPI works, on two. The result is cached per machine and
 * OpenFOAM version in <home>/data/calibration.json.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import type { Timing } from "./estimate.ts";

export interface MachineProfile {
	cpu: string;
	logicalCores: number;
	/** Cores worth running the solver on: Apple's performance cores, else physical cores. */
	performanceCores: number;
	memoryGB: number;
	platform: NodeJS.Platform;
}

function sysctl(name: string): number | undefined {
	try {
		const v = Number(execFileSync("sysctl", ["-n", name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
		return Number.isFinite(v) && v > 0 ? v : undefined;
	} catch {
		return undefined;
	}
}

/** Physical cores on Linux from /proc/cpuinfo (core id per physical package); logical count if unknown. */
function linuxPhysicalCores(): number | undefined {
	try {
		const info = readFileSync("/proc/cpuinfo", "utf8");
		const cores = new Set<string>();
		let pkg = "0";
		for (const line of info.split("\n")) {
			const [k, v] = line.split(":").map((s) => s?.trim());
			if (k === "physical id") pkg = v;
			if (k === "core id") cores.add(`${pkg}:${v}`);
		}
		return cores.size > 0 ? cores.size : undefined;
	} catch {
		return undefined;
	}
}

export function machineProfile(): MachineProfile {
	const list = cpus();
	const logical = list.length || 1;
	let perf: number | undefined;
	if (process.platform === "darwin") perf = sysctl("hw.perflevel0.physicalcpu") ?? sysctl("hw.physicalcpu");
	else if (process.platform === "linux") perf = linuxPhysicalCores();
	return {
		cpu: list[0]?.model?.trim() || "unknown CPU",
		logicalCores: logical,
		performanceCores: Math.max(1, Math.min(logical, perf ?? logical)),
		memoryGB: Number((totalmem() / 1e9).toFixed(1)),
		platform: process.platform,
	};
}

/** What the benchmark measured. */
export interface Calibration {
	key: string;
	measuredAt: string;
	benchmarkCells: { fluid: number; solid: number };
	/** Seconds per iteration on 1 and (if it ran) 2 processes. */
	serialSecondsPerIteration: number;
	parallelSecondsPerIteration?: number;
	/** Why parallel runs are not available, if they are not. */
	parallelProblem?: string;
	timing: Timing;
}

export const machineKey = (m: MachineProfile, runtime: string) => `${m.cpu} | ${m.logicalCores} threads | ${runtime}`;

export function loadCalibration(file: string | undefined, key: string): Calibration | undefined {
	if (!file || !existsSync(file)) return undefined;
	try {
		const all = JSON.parse(readFileSync(file, "utf8")) as Record<string, Calibration>;
		return all[key];
	} catch {
		return undefined;
	}
}

export function saveCalibration(file: string, c: Calibration): void {
	let all: Record<string, Calibration> = {};
	try {
		if (existsSync(file)) all = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		all = {};
	}
	all[c.key] = c;
	writeFileSync(file, JSON.stringify(all, null, 2));
}

/** Per-cell cost of a solid cell relative to a fluid one (one energy equation vs. the coupled flow). */
export const SOLID_COST_RATIO = 1 / 30;

/**
 * Timing from the benchmark. Parallel speed-up beyond two processes is modelled: each process
 * keeps the efficiency measured with two (cases with millions of cells scale at least as well
 * as the small benchmark), and the model stops at the performance cores.
 */
export function timingFrom(m: MachineProfile, serial: number, cells: { fluid: number; solid: number }, parallel?: number): Timing {
	const fluid = serial / (cells.fluid + cells.solid * SOLID_COST_RATIO);
	const speedup = [1];
	if (parallel && parallel > 0) {
		const efficiency = Math.min(1, Math.max(0.5, serial / parallel / 2));
		for (let n = 2; n <= m.performanceCores; n++) speedup.push(Number((n * efficiency).toFixed(2)));
	}
	return {
		fluid,
		solid: fluid * SOLID_COST_RATIO,
		speedup,
		source: parallel
			? `measured on this computer (1 and 2 processes; ${m.performanceCores} cores modelled)`
			: "measured on this computer (1 process; parallel runs unavailable)",
	};
}

/**
 * Before any benchmark: one core of a 2-core ARM Linux VM (Neoverse-N1), measured on a 126k-cell
 * pin-fin case, and serial runs only, since nothing has shown yet that MPI works on this computer.
 */
export function defaultTiming(_m: MachineProfile): Timing {
	return { fluid: 5e-6, solid: 5e-6 * SOLID_COST_RATIO, speedup: [1], source: "not measured yet (typical values; one core until parallel runs are tested)" };
}

/** Records that parallel runs failed on this computer, so later estimates and runs use one core. */
export function markParallelBroken(file: string | undefined, key: string, problem: string): void {
	const c = loadCalibration(file, key);
	if (!file || !c) return;
	saveCalibration(file, { ...c, parallelProblem: problem, parallelSecondsPerIteration: undefined, timing: { ...c.timing, speedup: [1], source: "measured on this computer (1 process; parallel runs failed)" } });
}
