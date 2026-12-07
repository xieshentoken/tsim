/** Read-only OpenCFD v2512 fresh-run checks. No runtime commands or Case writes. */
import { basename, join } from "node:path";
import { lstat, readdir, realpath } from "node:fs/promises";
import type { CaseMeta } from "./analysis.ts";
import { readNativeMeshFile } from "./foam/poly-mesh-ascii.ts";
import { readBoundary } from "./foam/mesh-interfaces.ts";
import { fieldPatch, foamBlock, foamValue, readFoamDictionary, type FoamDictionary } from "./foam/read-dictionary.ts";
import { FIELD_DIMENSIONS } from "./acceleration/contracts.ts";

export interface SolverPrecheckIssue {
	code: string;
	severity: "error" | "warning";
	stage: "fields" | "coupling" | "decomposition" | "inputs";
	message: string;
	region?: string;
	file?: string;
	patch?: string;
	evidence: string;
	recommendation: string;
}
export interface SolverPrecheckResult {
	schemaVersion: 1;
	applicable: boolean;
	passed: boolean;
	checkedAt: string;
	/** Case directory identity only; never an absolute user path. */
	caseDir: string;
	requestedCores?: number;
	effectiveCores: number;
	decomposition: { mode: "regenerate" | "retain"; state: "serial" | "ready-to-decompose" | "retained-complete" | "stale-partial"; processors: number[] };
	issues: SolverPrecheckIssue[];
	attemptId?: string;
	fingerprint?: string;
	inputsHash?: string;
}

const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const identifier = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const bytesLimit = 256 * 1024 * 1024;

function checkField(dict: FoamDictionary, name: string, cells: number): FoamDictionary {
	const header = foamBlock(dict, "FoamFile");
	if (foamValue(header, "format") !== "ascii" || foamValue(header, "object") !== name ||
		foamValue(header, "class") !== `vol${name === "U" ? "Vector" : "Scalar"}Field`) throw new Error(`Expected native ASCII ${name} field header.`);
	const dimensions = foamValue(dict, "dimensions");
	if (!dimensions || dimensions.replace(/\s+/g, "") !== (name === "IDefault" ? "[10-30000]" : FIELD_DIMENSIONS[name as keyof typeof FIELD_DIMENSIONS]?.replace(/\s+/g, ""))) throw new Error(`Invalid dimensions for ${name}.`);
	const internal = dict.find(entry => entry.key === "internalField")?.value;
	if (!internal || internal.some(token => typeof token !== "string")) throw new Error(`Missing internalField for ${name}.`);
	const tokens = internal as string[], components = name === "U" ? 3 : 1;
	let values: string[];
	if (tokens[0] === "uniform") {
		values = tokens.slice(1).filter(token => !["(", ")"].includes(token));
		if (components === 3 && (tokens[1] !== "(" || tokens.at(-1) !== ")")) throw new Error("Invalid uniform vector.");
		if (values.length !== components) throw new Error(`Invalid uniform ${name}.`);
	} else {
		if (tokens[0] !== "nonuniform" || tokens[1] !== `List<${components === 3 ? "vector" : "scalar"}>` || !/^\d+$/.test(tokens[2]) ||
			Number(tokens[2]) !== cells || tokens[3] !== "(" || tokens.at(-1) !== ")") throw new Error(`Invalid nonuniform ${name} cell count/type.`);
		values = tokens.slice(4, -1).filter(token => !["(", ")"].includes(token));
		if (values.length !== cells * components) throw new Error(`Incomplete nonuniform ${name}.`);
	}
	if (values.some(value => !number.test(value) || !Number.isFinite(Number(value)))) throw new Error(`Nonfinite or malformed ${name} value.`);
	return foamBlock(dict, "boundaryField");
}

export async function solverPrecheck(options: { caseDir: string; signal?: AbortSignal; decomposition?: "regenerate" | "retain" }): Promise<SolverPrecheckResult> {
	const { caseDir, signal } = options;
	const result: SolverPrecheckResult = { schemaVersion: 1, applicable: true, passed: false, checkedAt: new Date().toISOString(),
		caseDir: basename(caseDir), effectiveCores: 1, decomposition: { mode: options.decomposition ?? "regenerate", state: "serial", processors: [] }, issues: [] };
	const issue = (entry: Omit<SolverPrecheckIssue, "severity"> & { severity?: SolverPrecheckIssue["severity"] }) => result.issues.push({ severity: "error", ...entry, evidence: entry.evidence.replaceAll(caseDir, result.caseDir) });
	const text = async (file: string) => (await readNativeMeshFile(join(caseDir, file), bytesLimit, signal)).toString("utf8");
	const dictionary = async (file: string) => readFoamDictionary(await text(file));
	let meta: CaseMeta & { solver?: string };
	try {
		meta = JSON.parse(await text(".thermal/case.json"));
		if (meta.solver === "calculix" || meta.plan?.mesher === "calculix") { result.applicable = false; result.passed = true; return result; }
		if (!meta.spec || !Array.isArray(meta.plan?.regions) || !meta.plan.regions.length || meta.plan.regions.some(region => !identifier.test(region.name) || region.name === "." || region.name === ".." || !["fluid", "solid"].includes(region.kind))) throw new Error("Missing native OpenFOAM region plan.");
		if (new Set(meta.plan.regions.map(region => region.name)).size !== meta.plan.regions.length) throw new Error("Duplicate native regions.");
		result.requestedCores = meta.spec.execution?.cores;
		result.effectiveCores = meta.cores ?? 1;
		if (!Number.isSafeInteger(result.effectiveCores) || result.effectiveCores < 1 || (result.requestedCores !== undefined && (!Number.isSafeInteger(result.requestedCores) || result.requestedCores < 1))) throw new Error("Invalid solver process count.");
	} catch (error) {
		signal?.throwIfAborted();
		issue({ code: "case_metadata", stage: "inputs", file: ".thermal/case.json", message: "Native Case metadata is unavailable.", evidence: String(error), recommendation: "Review or prepare the confirmed native Case." });
		return result;
	}
	const { effectiveCores: cores } = result;
	if (result.requestedCores !== undefined && result.requestedCores !== cores) issue({ code: "effective_cores", severity: "warning", stage: "decomposition", file: ".thermal/case.json", message: "The generated Case uses the resource-limited process count.", evidence: `Requested ${result.requestedCores}; effective ${cores}.`, recommendation: "Review the effective count; decomposition must match it." });
	const regions = meta.plan.regions;
	const folders = await readdir(caseDir, { withFileTypes: true });
	const boundaries = new Map<string, ReturnType<typeof readBoundary>>();
	const temperature = new Map<string, FoamDictionary>();
	let mesh: { regions?: Array<{ name: string; cells: number }> } = {};
	try { mesh = JSON.parse(await text(".thermal/mesh.json")); } catch (error) { signal?.throwIfAborted(); issue({ code: "mesh_record", stage: "inputs", file: ".thermal/mesh.json", message: "Saved mesh region counts are unavailable.", evidence: String(error), recommendation: "Restore the checked mesh evidence before launch." }); }
	try {
		const control = await dictionary("system/controlDict"), from = foamValue(control, "startFrom");
		if (!["latestTime", "firstTime", "startTime"].includes(from ?? "") || from === "startTime" && Number(foamValue(control, "startTime")) !== 0) throw new Error("Fresh native launch retains only time 0; startFrom must select it.");
		// Mirror the launcher's existing cleanup exactly. Scientific/signed time names
		// are valid Foam times but are not removed by that cleanup; never assume 0.
		const retained = folders.filter(entry => entry.isDirectory() && number.test(entry.name) && entry.name !== "0" && !/^\d+(\.\d+)?$/.test(entry.name));
		if (from === "latestTime" && retained.some(entry => Number(entry.name) >= 0) || from === "firstTime" && retained.some(entry => Number(entry.name) <= 0)) throw new Error(`Retained native time directories can override time 0: ${retained.map(entry => entry.name).join(", ")}.`);
	} catch (error) { signal?.throwIfAborted(); issue({ code: "start_time", stage: "inputs", file: "system/controlDict", message: "The solver start controls do not select the fresh time-0 fields.", evidence: String(error), recommendation: "Review startFrom/startTime against the confirmed fresh-run mode." }); }
	try {
		const dict = await dictionary("constant/regionProperties"), value = dict.find(entry => entry.key === "regions")?.value;
		if (!value || value.some(token => typeof token !== "string")) throw new Error("Missing native regions list.");
		const tokens = value as string[], declared = new Map<string, string>();
		if (tokens[0] !== "(" || tokens.at(-1) !== ")") throw new Error("Malformed native regions list.");
		let cursor = 1;
		while (cursor < tokens.length - 1) {
			const kind = tokens[cursor++];
			if (!["fluid", "solid"].includes(kind) || tokens[cursor++] !== "(") throw new Error("Unsupported native region group.");
			while (cursor < tokens.length && tokens[cursor] !== ")") {
				const name = tokens[cursor++];
				if (!identifier.test(name) || declared.has(name)) throw new Error("Invalid or duplicate native region name.");
				declared.set(name, kind);
			}
			if (tokens[cursor++] !== ")") throw new Error("Incomplete native region group.");
		}
		if (declared.size !== regions.length || regions.some(region => declared.get(region.name) !== region.kind)) throw new Error(`Native regions ${JSON.stringify([...declared])} differ from the saved region plan.`);
	} catch (error) { signal?.throwIfAborted(); issue({ code: "native_regions", stage: "inputs", file: "constant/regionProperties", message: "The native solver region list differs from the confirmed Case.", evidence: String(error), recommendation: "Review fluid/solid region names against the saved native mesh and Case plan." }); }
	for (const region of regions) {
		const file = `constant/${region.name}/polyMesh/boundary`;
		try { boundaries.set(region.name, readBoundary(await text(file))); }
		catch (error) { signal?.throwIfAborted(); issue({ code: "native_boundary", stage: "coupling", region: region.name, file, message: "The native mesh boundary cannot be read.", evidence: String(error), recommendation: "Review the saved native boundary; retain the original mesh." }); }
		const fields = region.kind === "fluid" ? ["T", "U", "p", "p_rgh", "alphat", "nut", ...(meta.turbulent ? ["k", "omega"] : [])] : ["T", "p"];
		try { const radiation = await dictionary(`constant/${region.name}/radiationProperties`); if (["on", "true", "yes"].includes(foamValue(radiation, "radiation") ?? "")) fields.push("IDefault"); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") { signal?.throwIfAborted(); issue({ code: "radiation_dictionary", stage: "fields", region: region.name, file: `constant/${region.name}/radiationProperties`, message: "Radiation settings cannot be checked.", evidence: String(error), recommendation: "Review the region radiation dictionary." }); } }
		for (const name of fields) {
			const file = `0/${region.name}/${name}`;
			try {
				const cells = mesh.regions?.find(row => row.name === region.name)?.cells;
				if (!Number.isSafeInteger(cells) || cells! < 1) throw new Error("Missing checked region cell count.");
				const field = checkField(await dictionary(file), name, cells!);
				if (name === "T") temperature.set(region.name, field);
				const boundary = boundaries.get(region.name);
				for (const patch of boundary?.values() ?? []) {
					const condition = fieldPatch(field, patch.name);
					if (!condition || !foamValue(condition, "type")) issue({ code: "field_patch_missing", stage: "fields", region: region.name, file, patch: patch.name, message: `The ${name} field has no condition for native patch ${patch.name}.`, evidence: `Native patch has ${patch.count} faces.`, recommendation: "Review the field patch name against the actual native mesh boundary." });
				}
				for (const entry of field) if (!entry.quoted && !boundary?.has(entry.key)) issue({ code: "field_patch_unknown", stage: "fields", region: region.name, file, patch: entry.key, message: `The ${name} field names a missing native patch.`, evidence: entry.key, recommendation: "Review the field name and actual mesh boundary together." });
			} catch (error) { signal?.throwIfAborted(); issue({ code: (error as NodeJS.ErrnoException).code === "ENOENT" ? "field_missing" : "field_invalid", stage: "fields", region: region.name, file, message: `Required ${name} field is missing or invalid.`, evidence: String(error), recommendation: "Restore or review this region field in the confirmed Case, then check again." }); }
		}
	}
	for (const [region, patches] of boundaries) for (const patch of patches.values()) {
		const condition = fieldPatch(temperature.get(region) ?? [], patch.name), type = condition && foamValue(condition, "type");
		const mapped = patch.type?.startsWith("mapped") || patch.sampleRegion !== undefined || patch.samplePatch !== undefined;
		const coupled = /(?:Temperature|temperature).*Coupled|turbulentTemperature.*Mixed/.test(type ?? "");
		if (!mapped && !coupled) continue;
		const neighbour = patch.sampleRegion, target = patch.samplePatch;
		const reverse = neighbour && target ? boundaries.get(neighbour)?.get(target) : undefined;
		const reverseField = neighbour && target ? fieldPatch(temperature.get(neighbour) ?? [], target) : undefined;
		if (!mapped || !coupled || !neighbour || !target || !reverse || reverse.sampleRegion !== region || reverse.samplePatch !== patch.name || !reverse.type?.startsWith("mapped") || !/Temperature.*Coupled|turbulentTemperature.*Mixed/.test(reverseField && foamValue(reverseField, "type") || "") || (foamValue(condition ?? [], "Tnbr") ?? "T") !== "T")
			issue({ code: "coupling_reciprocal", stage: "coupling", region, file: `constant/${region}/polyMesh/boundary`, patch: patch.name, message: "The mapped mesh patch and temperature coupling are not reciprocal.", evidence: `${region}/${patch.name} -> ${neighbour ?? "missing region"}/${target ?? "missing patch"}; T type ${type ?? "missing"}; reverse ${reverse?.sampleRegion ?? "missing"}/${reverse?.samplePatch ?? "missing"}.`, recommendation: "Review sampleRegion/samplePatch on both mesh sides and the matching T boundary entries; preserve existing geometry." });
	}
	for (const [left, right] of meta.plan.interfaces ?? []) if (!boundaries.get(left) || !boundaries.get(right) || ![...boundaries.get(left)!.values()].some(patch => patch.sampleRegion === right && patch.count > 0)) issue({ code: "interface_missing", stage: "coupling", region: left, file: `constant/${left}/polyMesh/boundary`, message: "A planned coupled region interface is absent from the native mesh.", evidence: `${left} <-> ${right}`, recommendation: "Review the two native region boundaries against the confirmed interface plan." });
	// The native launcher freshly decomposes all regions. Retained decompositions are
	// checked separately; partial old folders must never be silently trusted or erased.
	for (const region of [undefined, ...regions.map(row => row.name)]) {
		const file = `system/${region ? `${region}/` : ""}decomposeParDict`;
		try { const dict = await dictionary(file), count = foamValue(dict, "numberOfSubdomains") ?? ""; if (!/^\d+$/.test(count) || Number(count) !== cores) throw new Error(`numberOfSubdomains=${count}; effective cores=${cores}.`); }
		catch (error) { signal?.throwIfAborted(); if (cores > 1 || (error as NodeJS.ErrnoException).code !== "ENOENT") issue({ code: "decomposition_count", stage: "decomposition", region, file, message: "The decomposition dictionary does not match the effective solver process count.", evidence: String(error), recommendation: "Review outer and per-region numberOfSubdomains against the generated Case's effective cores; do not start MPI yet." }); }
	}
	const processors = folders.filter(entry => /^processor\d+$/.test(entry.name)).sort((a, b) => Number(a.name.slice(9)) - Number(b.name.slice(9)));
	result.decomposition.processors = processors.map(entry => Number(entry.name.slice(9)));
	let complete = processors.length === cores && processors.every((entry, index) => entry.isDirectory() && entry.name === `processor${index}`);
	if (processors.length) for (const entry of processors) for (const region of regions) {
		for (const meshFile of ["boundary", "points", "faces", "owner", "neighbour", "cellProcAddressing", "faceProcAddressing", "pointProcAddressing", "boundaryProcAddressing"]) {
			try {
				const path = join(caseDir, entry.name, "constant", region.name, "polyMesh", meshFile), info = await lstat(path);
				if (!info.isFile() || info.nlink !== 1 || !info.size || await realpath(path) !== path) throw new Error("Invalid decomposed mesh file.");
			}
			catch (error) { signal?.throwIfAborted(); complete = false; }
		}
		for (const field of region.kind === "fluid" ? ["T", "U", "p", "p_rgh", "alphat", "nut", ...(meta.turbulent ? ["k", "omega"] : [])] : ["T", "p"]) {
			try { await dictionary(`${entry.name}/0/${region.name}/${field}`); } catch (error) { signal?.throwIfAborted(); complete = false; }
		}
	}
	if (processors.length && !complete || result.decomposition.mode === "retain" && cores > 1 && !complete) {
		result.decomposition.state = "stale-partial";
		issue({ code: "decomposition_stale", stage: "decomposition", file: ".", message: "Existing processor folders are incomplete or disagree with the effective count.", evidence: `Effective cores ${cores}; processor indices [${result.decomposition.processors.join(", ")}].`, recommendation: "Preserve and review the stale decomposition. A separate confirmed fresh preparation may replace it." });
	} else if (processors.length) {
		result.decomposition.state = "retained-complete";
		if (result.decomposition.mode === "regenerate") issue({ code: "decomposition_regenerate", severity: "warning", stage: "decomposition", file: ".", message: "Complete existing decomposition will be regenerated by the approved fresh start.", evidence: `${processors.length} complete processor folders.`, recommendation: "Retain original results separately if needed before approving a fresh solve." });
	} else result.decomposition.state = cores > 1 ? "ready-to-decompose" : "serial";
	result.passed = !result.issues.some(entry => entry.severity === "error");
	return result;
}

export function assertSolverPrecheck(result: SolverPrecheckResult): void {
	if (!result.passed) throw new Error(`Solver precheck blocked launch: ${result.issues.filter(issue => issue.severity === "error").map(issue => `${issue.file ?? "Case"}${issue.region ? ` [${issue.region}]` : ""}: ${issue.message}`).join(" ")}`);
}
