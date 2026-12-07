import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import type { CaseExportFinding } from "../../app/shared/case-export.ts";
import type { ExportFile } from "./files.ts";
import type { MeshReport } from "../types.ts";
import { resolveFaceContacts } from "../foam/face-contact.ts";
import { assertMaterialMeshAcceptance } from "../cad/material-mesh-acceptance.ts";

interface Region { name: string; kind: "solid" | "fluid" }
interface Scan { text: string; object?: string; cls?: string; count?: number; keys: Set<string>; includes: Array<{ value: string; etc: boolean }> }
const REGION = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const TIME = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const LIBS = new Set(["utilityFunctionObjects", "fieldFunctionObjects", "sampling"]);
const error = (findings: CaseExportFinding[], message: string) => findings.push({ level: "error", message });

async function present(path: string): Promise<boolean> { try { await lstat(path); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; } }

/** Only the project's own cases, without a symlink beneath the project boundary. */
async function checked(project: string, caseDir: string, resident: boolean): Promise<string> {
	const lexical = relative(resolve(project), resolve(caseDir));
	if (isAbsolute(lexical) || lexical === ".." || lexical.startsWith(".." + sep)) throw new Error("Case export must stay inside the current project.");
	const parts = lexical.split(sep);
	if (resident ? parts.length !== 8 || parts[0] !== ".thermal" || parts[1] !== "simulation-workflow" ||
		parts[3] !== "cloud" || parts[4] !== "jobs" || parts[6] !== "mesh-approval" || !parts[7]
		: parts.length !== 2 || parts[0] !== "cases" || !parts[1])
		throw new Error("Select a generated Case in this project's approved folder.");
	let path = resolve(project);
	for (const part of parts) { path = join(path, part); if ((await lstat(path)).isSymbolicLink()) throw new Error(`Case export refuses a linked path: ${path}`); }
	const root = await realpath(project), actual = await realpath(path);
	if (!actual.startsWith(root + sep)) throw new Error("Case export resolved outside the project.");
	return actual;
}

async function filePath(root: string, path: string): Promise<string> {
	const rel = relative(root, path);
	if (isAbsolute(rel) || rel.startsWith(".." + sep) || rel === ".." || !rel) throw new Error("Case export path escaped its boundary.");
	let current = root;
	for (const part of rel.split(sep)) {
		current = join(current, part);
		if ((await lstat(current)).isSymbolicLink()) throw new Error(`Case export refuses a linked path: ${rel}`);
	}
	return path;
}

async function json(root: string, rel: string, findings: CaseExportFinding[]): Promise<Record<string, any> | undefined> {
	const path = join(root, rel);
	if (!await present(path)) { error(findings, `${rel}: required record is missing.`); return; }
	await filePath(root, path);
	const st = await lstat(path);
	if (!st.isFile() || !st.size || st.size > 16 * 1024 * 1024) { error(findings, `${rel}: expected a nonempty regular JSON record no larger than 16 MB.`); return; }
	try { const value = JSON.parse(await readFile(path, "utf8")); if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("expected an object"); return value; }
	catch (e) { error(findings, `${rel}: invalid JSON (${(e as Error).message}).`); }
}

/** Streaming checks keep large restart fields out of the main process heap. */
async function scan(path: string, rel: string, findings: CaseExportFinding[], signal?: AbortSignal): Promise<Scan> {
	const result: Scan = { text: "", keys: new Set(), includes: [] };
	let block = false, library = "", stack = "", malformed = false, directive = false, unsafe = false;
	const strip = (line: string) => {
		let rest = line, out = "";
		while (rest) {
			if (block) { const end = rest.indexOf("*/"); if (end < 0) break; block = false; rest = rest.slice(end + 2); }
			else {
				const multi = rest.indexOf("/*"), single = rest.indexOf("//");
				if (single >= 0 && (multi < 0 || single < multi)) { out += rest.slice(0, single); break; }
				if (multi < 0) { out += rest; break; }
				out += rest.slice(0, multi); rest = rest.slice(multi + 2); block = true;
			}
		}
		return out;
	};
	const input = createReadStream(path);
	const lines = createInterface({ input, crlfDelay: Infinity });
	try {
		for await (const raw of lines) {
			signal?.throwIfAborted();
			if (raw.length > 2 * 1024 * 1024 || raw.includes("\0")) { malformed = true; break; }
			const line = strip(raw);
			if (result.text.length < 128 * 1024) result.text += line.slice(0, 128 * 1024 - result.text.length) + "\n";
			for (const key of ["dimensions", "internalField", "boundaryField"]) if (new RegExp(`\\b${key}\\b`).test(line)) result.keys.add(key);
			if (/\b(?:coded\w*|codeStream)\b|#\s*(?:code|calc|eval|exec)/.test(line)) directive = true;
			if (/(?:^|[\s"'(])\/(?![/*])[^\s;)]/.test(line) || /(?:^|[\s"'])~\//.test(line) || /\$(?!(?:FOAM_CASE|FOAM_ETC)(?:\/|\b))\{?[A-Z_][A-Z0-9_]*\}?\//.test(line)) unsafe = true;
			if (/(?:^|[\s"'(<\/])\.\.(?:\/|\\)/.test(line)) unsafe = true;
			const beforeIncludes = result.includes.length;
			for (const match of line.matchAll(/#\s*(includeEtc|include|includeIfPresent)\s+(?:"([^"]+)"|<([^>]+)>|([^\s;]+))/g)) result.includes.push({ value: match[2] ?? match[3] ?? match[4], etc: match[1] === "includeEtc" });
			if (/#\s*(?:includeEtc|include|includeIfPresent)\b/.test(line) && result.includes.length === beforeIncludes) directive = true;
			for (const match of line.matchAll(/\b(?:file|fileName|tableFile|dataFile)\s+(?:"([^"]+)"|([^;\s]+))\s*;/g)) {
				const value = match[1] ?? match[2];
				if (value !== "$FOAM_CASE/STOP") result.includes.push({ value: value.startsWith("$") ? value : "$FOAM_CASE/" + value, etc: false });
			}
			if (/#[A-Za-z]/.test(line) && !/#\s*(?:includeEtc|include|includeIfPresent)\b/.test(line)) directive = true;
			if (/\blibs\s*(?:\(|$)/.test(line)) library += line.slice(line.indexOf("libs"));
			else if (library) library += " " + line;
			if (library.includes(")")) {
				const names = /\blibs\s*\(([^)]*)\)/.exec(library)?.[1].match(/[^\s"]+/g) ?? [];
				if (!names.length || names.some(name => !LIBS.has(name.replace(/^lib/, "").replace(/\.(so|dylib)$/, "")))) error(findings, `${rel}: a custom or unknown library is required; only the app's standard OpenFOAM libraries are portable here.`);
				library = "";
			}
			if (library.length > 8192) { malformed = true; break; }
			for (const char of line.replace(/"(?:\\.|[^"\\])*"/g, "")) {
				if ("({[".includes(char)) stack += char;
				else if (")}]".includes(char)) { const wanted = { ")": "(", "}": "{", "]": "[" }[char]; if (stack.at(-1) !== wanted) malformed = true; else stack = stack.slice(0, -1); }
			}
			if (stack.length > 256) { malformed = true; break; }
		}
	} finally { lines.close(); input.destroy(); }
	const header = /\bFoamFile\s*\{([^}]+)\}/.exec(result.text)?.[1];
	result.object = header && /\bobject\s+"?([^\s";]+)"?\s*;/.exec(header)?.[1];
	result.cls = header && /\bclass\s+([^\s;]+)\s*;/.exec(header)?.[1];
	if (!header || !/\bformat\s+ascii\s*;/.test(header) || !result.object || !result.cls || malformed || stack || block || library) error(findings, `${rel}: incomplete or unsupported OpenFOAM ASCII syntax/header; binary files need conversion in a separate copy before export.`);
	result.count = header ? Number(/^\s*(\d+)\s*\(/.exec(result.text.slice(result.text.indexOf("}") + 1))?.[1] ?? NaN) : NaN;
	if (directive) error(findings, `${rel}: custom code or an unsupported dictionary directive prevents a self-contained solver export.`);
	if (unsafe) error(findings, `${rel}: an absolute or external environment path prevents a portable export.`);
	return result;
}

function allrun(start: "fresh" | "resume", time: string, end: number, regions: Region[]): string {
	const dicts = ["system/decomposeParDict", ...regions.map(r => `system/${r.name}/decomposeParDict`)];
	return `#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "\${BASH_SOURCE[0]}")"
case "\${WM_PROJECT_VERSION:-}" in 2512|v2512) ;; *) echo 'Load ESI/OpenCFD OpenFOAM v2512 before running this case.' >&2; exit 1;; esac
NP="\${NP:-1}"
END_TIME="\${END_TIME:-${end}}"
[[ "$NP" =~ ^[1-9][0-9]{0,5}$ ]] || { echo 'NP must be an integer from 1 to 999999.' >&2; exit 1; }
[[ "$END_TIME" =~ ^[0-9]+([.][0-9]+)?$ ]] || { echo 'END_TIME must be a positive decimal iteration/time value.' >&2; exit 1; }
for utility in foamDictionary foamListTimes checkMesh chtMultiRegionSimpleFoam; do command -v "$utility" >/dev/null || { echo "Missing OpenFOAM utility: $utility" >&2; exit 1; }; done
CURRENT_TIME='${time}'
${start === "resume" ? 'CURRENT_TIME="$(foamListTimes -withZero -latestTime | tail -n 1)"' : "# Fresh runs always start from the packaged initial fields."}
[[ "$CURRENT_TIME" =~ ^[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?$ ]] || { echo 'Cannot determine a complete numeric restart time.' >&2; exit 1; }
awk -v end="$END_TIME" -v start="$CURRENT_TIME" 'BEGIN { exit !(end > start) }' || { echo 'END_TIME must exceed the current start time; set END_TIME explicitly to continue.' >&2; exit 1; }
START_INDEX=0
if [[ -f "$CURRENT_TIME/uniform/time" ]]; then START_INDEX="$(foamDictionary "$CURRENT_TIME/uniform/time" -entry index -value)"; fi
[[ "$START_INDEX" =~ ^[0-9]+$ ]] || { echo 'The restart time has an invalid iteration index.' >&2; exit 1; }
# OpenFOAM retains its global iteration index in uniform/time. Ensure the
# requested final iteration is written, including when END_TIME was changed.
WRITE_INTERVAL="$(awk -v end="$END_TIME" -v start="$CURRENT_TIME" -v stepIndex="$START_INDEX" 'BEGIN { n=end-start; n=stepIndex+(n==int(n) ? n : int(n)+1); if(n<1 || n>2147483647) exit 1; printf "%.0f", n }')"
rm -f -- STOP
foamDictionary system/controlDict -entry startFrom -set ${start === "fresh" ? "startTime" : "latestTime"} >/dev/null
foamDictionary system/controlDict -entry startTime -set "$CURRENT_TIME" >/dev/null
foamDictionary system/controlDict -entry endTime -set "$END_TIME" >/dev/null
foamDictionary system/controlDict -entry writeControl -set timeStep >/dev/null
foamDictionary system/controlDict -entry writeInterval -set "$WRITE_INTERVAL" >/dev/null
checkMesh -allRegions > log.checkMesh 2>&1
if (( NP > 1 )); then
  for dict in ${dicts.map(path => `'${path}'`).join(" ")}; do foamDictionary "$dict" -entry numberOfSubdomains -set "$NP" >/dev/null; done
  decomposePar -allRegions -force -time "$CURRENT_TIME" > log.decomposePar 2>&1
  mpirun -np "$NP" chtMultiRegionSimpleFoam -parallel 2>&1 | tee log.solver
  reconstructPar -allRegions -latestTime > log.reconstructPar 2>&1
else
  chtMultiRegionSimpleFoam 2>&1 | tee log.solver
fi
`;
}

export async function buildSolverExport({ projectDir, caseDir, start, signal, residentMesh }: {
	projectDir: string; caseDir: string; start: "fresh" | "resume"; signal?: AbortSignal; residentMesh?: MeshReport;
}): Promise<{ files: ExportFile[]; findings: CaseExportFinding[]; label: string }> {
	signal?.throwIfAborted();
	if (start !== "fresh" && start !== "resume") throw new Error("Select fresh or resume for a solver export.");
	if (residentMesh && start !== "fresh") throw new Error("A retained mesh requires fresh solver fields.");
	const root = await checked(projectDir, caseDir, !!residentMesh), label = basename(root);
	const files: ExportFile[] = [], findings: CaseExportFinding[] = [];
	const meta = await json(root, ".thermal/case.json", findings), mesh = residentMesh ?? await json(root, ".thermal/mesh.json", findings);
	if (meta?.spec?.interfaces?.some((i: { resistance?: { kind?: string } }) => i.resistance?.kind === "faceContactResistance")) {
		if (start !== "fresh" || residentMesh) {
			error(findings, "Face contact resistance export requires locally verified mesh geometry and fresh initial fields; resume and resident-mesh recipes need separate face-field validation.");
			return { files, findings, label };
		}
		try { await resolveFaceContacts(root, meta.spec, meta.plan, signal, true); }
		catch (cause) {
			signal?.throwIfAborted();
			error(findings, `Face contact export verification failed: ${cause instanceof Error ? cause.message : String(cause)}`);
			return { files, findings, label };
		}
	}
	if (meta?.solver === "calculix" || meta?.plan?.mesher === "calculix") error(findings, "This is a CalculiX-only case, not an OpenFOAM solver case.");
	const regions: Region[] = Array.isArray(meta?.plan?.regions) ? meta.plan.regions : [];
	if (!regions.length || regions.some(r => !r || typeof r.name !== "string" || !REGION.test(r.name) || [".", ".."].includes(r.name) || !["solid", "fluid"].includes(r.kind)) || new Set(regions.map(r => r.name)).size !== regions.length) {
		error(findings, ".thermal/case.json: missing or unsafe region definitions."); return { files, findings, label };
	}
	if (meta?.spec?.mesh?.cadBoundaryRefinement) {
		try { await assertMaterialMeshAcceptance(root, meta.spec, regions.map(region => region.name), signal); }
		catch (cause) { signal?.throwIfAborted(); error(findings, cause instanceof Error ? cause.message : String(cause)); return { files, findings, label }; }
	}
	if (meta?.spec?.runtime?.version !== "v2512" && meta?.spec?.runtime?.version !== "2512") error(findings, ".thermal/case.json: only ESI/OpenCFD OpenFOAM v2512 is validated for this export.");
	if (mesh?.checkMeshPassed !== true || !Array.isArray(mesh.regions) || regions.some(r => !mesh.regions.some((m: Region & { cells?: number }) => m && m.name === r.name && m.kind === r.kind && Number.isFinite(m.cells) && m.cells! > 0))) error(findings, ".thermal/mesh.json: a passed mesh check for every declared region is required.");
	for (const rel of [".thermal/run.json", ".thermal/coupled-run.json"]) if (await present(join(root, rel))) {
		const record = await json(root, rel, findings);
		if (record && (["queued", "meshing", "running"].includes(record.state) || (rel.includes("coupled") && record.stage !== "done"))) error(findings, `${rel}: the source calculation must be stopped before export.`);
	}
	const scans = new Map<string, Scan>();
	const addTree = async (rel: string, dest = rel): Promise<void> => {
		signal?.throwIfAborted();
		if (residentMesh && /(?:^|\/)polyMesh(?:\/|$)/.test(rel)) { error(findings, "The local resident mesh recipe contains topology."); return; }
		const path = join(root, rel);
		if (!await present(path)) { error(findings, `${rel}: required export directory/file is missing.`); return; }
		await filePath(root, path);
		const st = await lstat(path);
		if (st.isDirectory()) { for (const name of (await readdir(path)).sort()) await addTree(`${rel}/${name}`, `${dest}/${name}`); return; }
		if (!st.isFile() || !st.size) { error(findings, `${rel}: empty or unsupported file.`); return; }
		if (/\.(?:so|dylib|dll)(?:\.|$)|(?:^|\/)dynamicCode(?:\/|$)/.test(rel)) { error(findings, `${rel}: compiled/custom libraries are not transferable in this export.`); return; }
		if (basename(rel) === "decomposeParDict") return;
		files.push({ path: dest, source: path }); scans.set(dest, await scan(path, rel, findings, signal));
	};
	await addTree("constant"); await addTree("system");
	const requireFile = (rel: string, object?: string) => {
		const parsed = scans.get(rel);
		if (!parsed) error(findings, `${rel}: required case file is missing.`);
		else if (object && parsed.object !== object) error(findings, `${rel}: FoamFile object must be '${object}'.`);
		return parsed;
	};
	for (const rel of ["system/fvSchemes", "system/fvSolution", "system/controlDict", "constant/regionProperties", "constant/g"]) requireFile(rel, basename(rel));
	const expected = (kind: Region["kind"]) => regions.filter(r => r.kind === kind).map(r => r.name).sort().join(" ");
	const rp = scans.get("constant/regionProperties")?.text ?? "";
	for (const kind of ["fluid", "solid"] as const) {
		const names = new RegExp(`\\b${kind}\\s*\\(([^)]*)\\)`).exec(rp)?.[1].trim().split(/\s+/).filter(Boolean).sort().join(" ");
		if (names !== expected(kind)) error(findings, `constant/regionProperties: ${kind} names do not match .thermal/case.json.`);
	}
	for (const region of regions) {
		signal?.throwIfAborted();
		for (const name of ["fvSchemes", "fvSolution"]) requireFile(`system/${region.name}/${name}`, name);
		requireFile(`constant/${region.name}/thermophysicalProperties`, "thermophysicalProperties");
		if (region.kind === "fluid") requireFile(`constant/${region.name}/turbulenceProperties`, "turbulenceProperties");
		if (residentMesh) continue;
		const counts: Record<string, number | undefined> = {};
		for (const name of ["points", "faces", "owner", "neighbour", "boundary"]) {
			const rel = `constant/${region.name}/polyMesh/${name}`, parsed = requireFile(rel, name);
			counts[name] = parsed?.count;
			if (!Number.isSafeInteger(parsed?.count) || parsed!.count! < (name === "neighbour" ? 0 : 1)) error(findings, `${rel}: invalid or empty OpenFOAM mesh list.`);
		}
		if (counts.owner !== counts.faces || (counts.neighbour ?? Infinity) > (counts.faces ?? -1)) error(findings, `constant/${region.name}/polyMesh: inconsistent face/owner/neighbour counts.`);
	}
	let selectedTime = "0";
	if (start === "resume") {
		const times = (await readdir(root)).filter(name => TIME.test(name) && Number.isFinite(Number(name)) && Number(name) > 0).sort((a, b) => Number(b) - Number(a));
		if (!times.length) error(findings, "No positive serial reconstructed time directory is available; processor* results alone cannot be exported for resume.");
		else selectedTime = times[0];
	}
	const sourceTime = start === "fresh" ? "0.orig" : selectedTime;
	await addTree(sourceTime, selectedTime);
	for (const region of regions) {
		const required = region.kind === "fluid" ? ["T", "U", "p", "p_rgh", "alphat", "nut", ...(meta?.turbulent ? ["k", "omega"] : [])] : ["T", "p"];
		if (/\bradiation\s+(?:on|true|yes)\s*;/.test(scans.get(`constant/${region.name}/radiationProperties`)?.text ?? "")) required.push("IDefault");
		for (const name of required) {
			const rel = `${selectedTime}/${region.name}/${name}`, parsed = requireFile(rel, name);
			if (parsed && !["dimensions", "internalField", "boundaryField"].every(key => parsed.keys.has(key))) error(findings, `${sourceTime}/${region.name}/${name}: incomplete field dictionaries.`);
		}
	}
	for (const [rel, parsed] of scans) for (const inc of parsed.includes) {
		signal?.throwIfAborted();
		if (inc.value.split(/[\\/]/).includes("..") || isAbsolute(inc.value)) { error(findings, `${rel}: include escapes the package: ${inc.value}`); continue; }
		if (inc.etc || inc.value.startsWith("$FOAM_ETC/")) { findings.push({level:"warning",message:`${rel}: uses the target v2512 installation's standard include '${inc.value}'.`}); continue; }
		const target = inc.value.startsWith("$FOAM_CASE/") ? inc.value.slice(11) : relative(".", join(dirname(rel), inc.value)).split(sep).join("/");
		if (!scans.has(target)) error(findings, `${rel}: include '${inc.value}' is not present in the exported package.`);
	}
	const control = scans.get("system/controlDict")?.text ?? "";
	if (!/^\s*application\s+chtMultiRegionSimpleFoam\s*;/m.test(control)) error(findings, "system/controlDict: expected the app's chtMultiRegionSimpleFoam solver.");
	const end = Number(/^\s*endTime\s+([^;\s]+)\s*;/m.exec(control)?.[1]);
	if (!Number.isFinite(end) || end <= 0) error(findings, "system/controlDict: endTime must be a finite positive value.");
	if (Number(/^\s*deltaT\s+([^;\s]+)\s*;/m.exec(control)?.[1]) !== 1) error(findings, "system/controlDict: this steady solver export requires the app's deltaT 1 iteration convention.");
	const originalControl = files.find(f => f.path === "system/controlDict");
	if (originalControl?.source) {
		let content = await readFile(originalControl.source, "utf8");
		for (const [key, value] of [["startFrom", start === "fresh" ? "startTime" : "latestTime"], ["startTime", selectedTime]]) {
			const pattern = new RegExp(`(^[ \\t]*${key}\\s+)[^;]+;`, "m");
			if (!pattern.test(content)) error(findings, `system/controlDict: ${key} entry is missing.`);
			else content = content.replace(pattern, `$1${value};`);
		}
		delete originalControl.source; originalControl.content = content;
	}
	for (const path of ["system/decomposeParDict", ...regions.map(r => `system/${r.name}/decomposeParDict`)]) files.push({path,content:"FoamFile\n{ version 2.0; format ascii; class dictionary; object decomposeParDict; }\nnumberOfSubdomains 1;\nmethod scotch;\n"});
	files.push({path:"Allrun",content:allrun(start, selectedTime, Number.isFinite(end) && end > 0 ? end : 4000,regions),executable:true});
	files.push({path:"README.md",content:`# OpenFOAM solver case: ${label}\n\nTarget: ESI/OpenCFD OpenFOAM v2512, chtMultiRegionSimpleFoam. Other releases and Foundation editions have not been validated. Load that environment and run ./Allrun. Default: one process. Parallel example: NP=8 END_TIME=6000 ./Allrun. NP adjusts only this exported copy's decomposition dictionaries.\n\nStart mode: ${start}; selected source time: ${sourceTime}; exported time: ${selectedTime}. ${start === "fresh" ? "Initial fields come from 0.orig and are packaged as 0; prior solution times are excluded." : "Only the latest serial reconstructed time is included. All declared regions must have complete fields; no reconstruction command was run during export. Set END_TIME greater than the current/latest time to continue."}\n\nThe Allrun script removes STOP, rechecks the mesh on the destination, sets the requested endTime, and runs the solver. It does not automatically apply ThermalSim's convergence, thermal-range, or verification policies; assess numerical convergence, heat balance and material validity independently. The source case was not modified. This package omits local run records, logs, processor directories, dynamic libraries and prior result times.\n\n${meta?.coupled ? "This was a coupled thermal/stress case. Only its OpenFOAM heat-transfer stage is included; CalculiX stress generation, temperature mapping and mechanics are not exported.\n\n" : ""}The export checks file structure and the saved checkMeshPassed record; it does not execute checkMesh, mesh generation or a solver on the source computer. Source STEP files and ThermalSim are unnecessary to solve this already meshed case; remeshing requires a separate geometry/job handoff. A read-only manifest records the packaged inputs.\n`});
	findings.push({level:"info",message:`Prepared ${start} solver files for ESI/OpenCFD v2512 without changing the source or executing a solver/mesher.`});
	if (meta?.coupled) findings.push({level:"warning",message:"Only the coupled case's OpenFOAM heat-transfer stage is included; CalculiX stress is excluded."});
	if (start === "resume" && Number.isFinite(end) && end <= Number(selectedTime)) findings.push({level:"warning",message:`The source endTime (${end}) is not beyond ${selectedTime}; set END_TIME to a larger value when running Allrun.`});
	return {files,findings,label};
}
