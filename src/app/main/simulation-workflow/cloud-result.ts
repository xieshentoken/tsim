import { createReadStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { metrics, verify, type CaseMeta } from "../../../engine/analysis.ts";
import { latestMinMax, latestResiduals, readDat } from "../../../engine/results.ts";
import type { MeshReport } from "../../../engine/types.ts";

/** Read the actual reconstructed field, without loading million-cell fields into the heap. */
export async function temperatureField(file: string, cells: number): Promise<{ min: number; max: number }> {
	const input = createReadStream(file), lines = createInterface({ input, crlfDelay: Infinity });
	let prefix = "", internalComplete = false, isInternal = false, count = 0, min = Infinity, max = -Infinity, boundarySeen = false;
	let waiting: "kind" | "list" | "count" | "open" | "values" | "uniform" | "semicolon" | undefined;
	let declared = 0, block = false;
	const add = (token: string) => {
		const value = Number(token);
		if (!Number.isFinite(value) || value <= 0 || value > 1e7) throw new Error("The temperature field contains invalid values.");
		min = Math.min(min, value); max = Math.max(max, value);
	};
	try {
		for await (const raw of lines) {
			if (raw.length > 4 * 1024 * 1024 || raw.includes("\0")) throw new Error("Unsupported temperature field encoding.");
			if (!internalComplete && prefix.length < 128 * 1024) prefix += raw + "\n";
			let line = "", rest = raw;
			while (rest) {
				if (block) { const end = rest.indexOf("*/"); if (end < 0) break; block = false; rest = rest.slice(end + 2); }
				else { const multi = rest.indexOf("/*"), single = rest.indexOf("//");
					if (single >= 0 && (multi < 0 || single < multi)) { line += rest.slice(0, single); break; }
					if (multi < 0) { line += rest; break; } line += rest.slice(0, multi); rest = rest.slice(multi + 2); block = true; }
			}
			if (/#\s*[A-Za-z]|\b(?:coded\w*|codeStream|libs)\b/.test(line)) throw new Error("Returned fields may not contain executable code or external includes.");
			for (const token of line.match(/[^\s();]+|[();]/g) ?? []) {
				if (!waiting) {
					if (token === "boundaryField") boundarySeen = true;
					if (token === "internalField" || token === "value" && boundarySeen) {
						isInternal = token === "internalField";
						if (isInternal && internalComplete) throw new Error("Duplicate temperature internal field.");
						waiting = "kind"; count = 0;
					}
					continue;
				}
				if (waiting === "kind") { if (token === "uniform") waiting = "uniform"; else if (token === "nonuniform") waiting = "list"; else throw new Error("Unsupported temperature field."); }
				else if (waiting === "uniform") { add(token); waiting = "semicolon"; }
				else if (waiting === "list") { if (token !== "List<scalar>" && token !== "scalarField") throw new Error("Temperature is not a scalar field."); waiting = "count"; }
				else if (waiting === "count") { declared = Number(token); if (!Number.isSafeInteger(declared) || declared < 0 || declared > 100_000_000 || isInternal && declared !== cells) throw new Error("Temperature field cell count differs from the checked mesh."); waiting = "open"; }
				else if (waiting === "open") { if (token !== "(") throw new Error("Malformed temperature field."); waiting = "values"; }
				else if (waiting === "semicolon") { if (token !== ";") throw new Error("Malformed temperature field terminator."); if (isInternal) internalComplete = true; waiting = undefined; }
				else if (token === ")") { if (count !== declared) throw new Error("The temperature field is truncated."); waiting = "semicolon"; }
				else { if (++count > declared) throw new Error("The temperature field has extra values."); add(token); }
			}
		}
	} finally { lines.close(); input.destroy(); }
	if (!internalComplete || waiting || !boundarySeen || !Number.isFinite(min) || !/\bformat\s+ascii\s*;/.test(prefix) || !/\bclass\s+volScalarField\s*;/.test(prefix) || !/\bobject\s+T\s*;/.test(prefix))
		throw new Error("A complete OpenFOAM ASCII temperature field is required.");
	return { min, max };
}

/** Stream the original checked mesh extent without allocating its point cloud. */
async function checkedRegionBounds(file: string) {
	const input = createReadStream(file), lines = createInterface({ input, crlfDelay: Infinity });
	const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
	let count = 0;
	try {
		for await (const raw of lines) {
			const row = /^\s*\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)\s*$/.exec(raw);
			if (!row) continue;
			const point = row.slice(1).map(Number);
			if (!point.every(Number.isFinite)) throw new Error("The frozen mesh point list is invalid.");
			for (let axis = 0; axis < 3; axis++) { min[axis] = Math.min(min[axis], point[axis]); max[axis] = Math.max(max[axis], point[axis]); }
			count++;
		}
	} finally { lines.close(); input.destroy(); }
	if (!count) throw new Error("The frozen region has no readable mesh point extent.");
	return { min, max };
}

/** Recompute strict native convergence and engineering checks; remote success/metrics are never authority. */
export async function verifyCloudResult(caseDir: string, finalTime: string, meta: CaseMeta, mesh: MeshReport) {
	const iteration = Number(finalTime);
	if (!/^[0-9]+$/.test(finalTime) || !Number.isSafeInteger(iteration) || iteration < 100 || !meta.monitors?.residuals.length)
		throw new Error("The returned result lacks a complete steady convergence window.");
	const logInput = createReadStream(join(caseDir, "log.solver")), logLines = createInterface({ input: logInput, crlfDelay: Infinity });
	let ended = false, logTime: number | undefined;
	try {
		for await (const line of logLines) {
			if (line.trim() === "trapFpe: Floating point exception trapping enabled (FOAM_SIGFPE).") continue;
			if (line.length > 4 * 1024 * 1024 || /FOAM (?:FATAL|ERROR)|Floating point exception|\bsigFpe\b|signal\s*\(?8\b|segmentation fault|\bnan\b|\binf\b/i.test(line))
				throw new Error("The remote solver did not leave a clean completion log.");
			if (/^End\s*$/.test(line)) ended = true;
			const time = /^Time = ([0-9]+)\s*$/.exec(line); if (time) { logTime = Number(time[1]); ended = false; }
		}
	} finally { logLines.close(); logInput.destroy(); }
	if (!ended || logTime !== iteration) throw new Error("The solver completion log and reconstructed result time disagree.");
	const checkInput = createReadStream(join(caseDir, "log.checkMesh")), checkLines = createInterface({ input: checkInput, crlfDelay: Infinity });
	let checkedRegion: string | undefined, meshEnd = false, topology = false, geometry = false;
	const regionCells = new Map<string, number>(), passed = new Set<string>();
	try {
		for await (const line of checkLines) {
			if (/FOAM FATAL|Failed\s+[1-9][0-9]*\s+mesh checks/.test(line)) throw new Error("The target mesh checks failed.");
			if (/Enabling all .*topology checks/.test(line)) topology = true;
			if (/Enabling all geometry checks/.test(line)) geometry = true;
			const region = /^Mesh stats\s+([A-Za-z0-9_.-]+)/.exec(line); if (region) checkedRegion = region[1];
			const count = /^\s*cells:\s*([0-9]+)/.exec(line); if (count && checkedRegion) regionCells.set(checkedRegion, Number(count[1]));
			if (/^Mesh OK\.\s*$/.test(line) && checkedRegion) passed.add(checkedRegion);
			if (/^End\s*$/.test(line)) meshEnd = true;
		}
	} finally { checkLines.close(); checkInput.destroy(); }
	if (!meshEnd || !topology || !geometry || passed.size !== meta.plan.regions.length || meta.plan.regions.some(region =>
		!passed.has(region.name) || regionCells.get(region.name) !== mesh.regions.find(row => row.name === region.name)?.cells))
		throw new Error("The target strict mesh checks do not match every frozen region and cell count.");
	let maxResidual = 0, flowResidual = 0;
	for (const monitor of meta.monitors.residuals) {
		const table = readDat(caseDir, monitor.region, monitor.name), last = table?.rows.at(-1), residuals = latestResiduals(table);
		if (!last || iteration - Number(last[0]) < 0 || iteration - Number(last[0]) > 10 || !Object.keys(residuals).length)
			throw new Error("A complete final residual monitor is required for every region.");
		for (const [field, value] of Object.entries(residuals)) {
			if (!Number.isFinite(value) || value < 0) throw new Error("The returned residual monitor is invalid.");
			maxResidual = Math.max(maxResidual, value);
			if (field !== "h") flowResidual = Math.max(flowResidual, value);
		}
	}
	if (flowResidual > 1e-3 || maxResidual > 1e3) throw new Error("The returned fields have not passed strict residual convergence.");
	const temperatures = meta.monitors.patchAverage.filter(m => m.field === "T");
	if (!temperatures.length) throw new Error("Temperature convergence monitors are missing.");
	for (const monitor of temperatures) {
		const rows = readDat(caseDir, monitor.region, monitor.name)?.rows ?? [], last = rows.at(-1);
		const before = [...rows].reverse().find(row => Number(row[0]) <= Number(last?.[0]) - 100);
		if (!last || !before || iteration - Number(last[0]) < 0 || iteration - Number(last[0]) > 10 ||
			![Number(last[1]), Number(before[1])].every(Number.isFinite) || Math.abs(Number(last[1]) - Number(before[1])) >= 1e-4)
			throw new Error("The returned temperatures have not passed the native 100-iteration stability check.");
	}
	for (const region of meta.plan.regions) {
		const cells = mesh.regions.find(r => r.name === region.name)?.cells;
		if (!Number.isSafeInteger(cells) || !cells || cells < 1) throw new Error("The checked region cell count is unavailable.");
		const field = await temperatureField(join(caseDir, finalTime, region.name, "T"), cells);
		const monitor = meta.monitors.minMax.find(m => m.region === region.name);
		const extrema = monitor && latestMinMax(readDat(caseDir, monitor.region, monitor.name));
		const bounds = await checkedRegionBounds(join(caseDir, "constant", region.name, "polyMesh/points"));
		const inRegion = (point: number[]) => point.every((value, axis) => value >= bounds.min[axis] - 1e-7 && value <= bounds.max[axis] + 1e-7);
		if (!extrema || !extrema.maxAt || !extrema.minAt || !inRegion(extrema.maxAt) || !inRegion(extrema.minAt) || Math.abs(extrema.min - field.min) > 1e-3 || Math.abs(extrema.max - field.max) > 1e-3)
			throw new Error("The reported hotspot or temperature range disagrees with the reconstructed fields.");
	}
	const facts = { converged: true, iterations: iteration, maxResidual, flowResidual, meshOk: mesh.checkMeshPassed, meshProblems: mesh.problems };
	const verification = verify(caseDir, meta, facts), values = metrics(caseDir, meta, meta.spec.outputs.metrics);
	if (!verification.length || verification.some(check => check.status === "fail") || !values.length || values.some(value => !Number.isFinite(value.value)))
		throw new Error("The returned result failed the local native engineering verification.");
	return { facts, verification, metrics: values };
}

/** Returned fields may be opened by native post-processing later, so refuse executable directives. */
export async function validateCloudField(file: string, object: string): Promise<void> {
	const input = createReadStream(file), lines = createInterface({ input, crlfDelay: Infinity });
	let prefix = "", block = false, stack = "", internal = false, boundary = false;
	try {
		for await (const raw of lines) {
			if (raw.length > 4 * 1024 * 1024 || raw.includes("\0")) throw new Error("Unsupported returned field encoding.");
			let rest = raw, line = "";
			while (rest) {
				if (block) { const end = rest.indexOf("*/"); if (end < 0) break; block = false; rest = rest.slice(end + 2); }
				else { const multi = rest.indexOf("/*"), single = rest.indexOf("//");
					if (single >= 0 && (multi < 0 || single < multi)) { line += rest.slice(0, single); break; }
					if (multi < 0) { line += rest; break; } line += rest.slice(0, multi); rest = rest.slice(multi + 2); block = true; }
			}
			if (prefix.length < 64 * 1024) prefix += line + "\n";
			if (/#\s*[A-Za-z]|\b(?:coded\w*|codeStream|libs)\b/.test(line)) throw new Error("Returned fields may not contain executable code or external includes.");
			if (/\binternalField\b/.test(line)) internal = true;
			if (/\bboundaryField\b/.test(line)) boundary = true;
			for (const token of line.replace(/"(?:\\.|[^"\\])*"/g, "").match(/[(){}\[\]]/g) ?? []) {
				if ("({[".includes(token)) stack += token;
				else { const expected = { ")": "(", "}": "{", "]": "[" }[token]; if (stack.at(-1) !== expected) throw new Error("The returned field is incomplete."); stack = stack.slice(0, -1); }
				if (stack.length > 256) throw new Error("The returned field nesting is invalid.");
			}
		}
	} finally { lines.close(); input.destroy(); }
	const header = /\bFoamFile\s*\{([^}]+)\}/.exec(prefix)?.[1] ?? "";
	if (block || stack || !internal || !boundary || !/\bformat\s+ascii\s*;/.test(header) ||
		!new RegExp(`\\bobject\\s+${object.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*;`).test(header) || !/\bclass\s+vol(?:Scalar|Vector|SphericalTensor|SymmTensor|Tensor)Field\s*;/.test(header))
		throw new Error("A complete reconstructed OpenFOAM ASCII field is required.");
}
