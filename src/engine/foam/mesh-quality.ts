import type { CommandResult } from "../runtime.ts";

export interface StrictMeshRegion {
	name: string;
	status: "passed" | "failed" | "incomplete";
	cells?: number;
	failedChecks?: number;
	metrics?: { maxNonOrthogonalityDeg?: number; maxSkewness?: number; minDeterminant?: number; minVolumeM3?: number };
	findings: string[];
}

export interface StrictMeshQuality {
	mode: "strict";
	passed: boolean;
	exitCode: number;
	regions: StrictMeshRegion[];
	problems: string[];
}

export const STRICT_CHECK_MESH = "checkMesh -allRegions -allTopology -allGeometry";

const failureLine = (line: string) => line.includes("***") || /\bFOAM (?:FATAL (?:IO )?)?ERROR\b/i.test(line);
const failedSummary = /^Failed (\d+) mesh checks?\.$/;

function parseRegion(name: string, lines: string[], diagnosticOutput: boolean): StrictMeshRegion {
	const findings = lines.filter(failureLine);
	const checkFile = `/checkMesh_${name}.json"`;
	const nonempty = lines.filter(line => line && !(diagnosticOutput && line.startsWith('Writing mesh data to "') && line.endsWith(checkFile)));
	const cellLines = lines.flatMap(line => /^cells:\s+(\d+)\s*$/.exec(line)?.[1] ?? []);
	const cells = Number(cellLines[0]);
	const measured = cellLines.length === 1 && Number.isSafeInteger(cells) && cells > 0;
	const summaries = lines.filter(line => line === "Mesh OK." || failedSummary.test(line));
	const summary = summaries.length === 1 && summaries[0] === nonempty.at(-1) ? summaries[0] : undefined;
	const failedChecks = Number(summary?.match(failedSummary)?.[1]);
	const failed = Number.isSafeInteger(failedChecks) && failedChecks > 0;
	const topology = lines.indexOf("Checking topology...");
	const geometry = lines.indexOf("Checking geometry...");
	const extendedTopology = lines.indexOf("Topological cell zip-up check OK.");
	const extendedGeometry = lines.findIndex(line => /^Cell determinant \(wellposedness\)\s*:/.test(line));
	const complete = measured && topology >= 0 && extendedTopology > topology && extendedTopology < geometry && extendedGeometry > geometry;
	const status = failed || findings.length ? "failed" : summary === "Mesh OK." && complete ? "passed" : "incomplete";
	if (failed) findings.push(summary!);
	if (!complete) findings.push("Expected mesh stats and the extended topology and geometry results.");
	if (!summary) findings.push("No complete final checkMesh summary.");
	const output = lines.join("\n");
	const metric = (pattern: RegExp) => {
		const match = pattern.exec(output);
		const value = match ? Number(match[1]) : NaN;
		return Number.isFinite(value) ? value : undefined;
	};
	const metrics = {
		maxNonOrthogonalityDeg: metric(/Mesh non-orthogonality Max:\s*([-+\d.eE]+)/),
		maxSkewness: metric(/Max skewness\s*=\s*([-+\d.eE]+)/),
		minDeterminant: metric(/Cell determinant \(wellposedness\)\s*:\s*minimum:\s*([-+\d.eE]+)/),
		minVolumeM3: metric(/(?:Min volume\s*=|Minimum negative volume:)\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/),
	};
	return { name, status, findings, ...(measured ? { cells } : {}), ...(failed ? { failedChecks } : {}), metrics };
}

/** OpenFOAM v2512 can return exit code zero even when one or more checks fail. */
export function parseStrictMeshQuality(result: CommandResult, expectedRegions: string[], diagnosticOutput = false): StrictMeshQuality {
	const lines = result.output.split(/\r?\n/).map(line => line.trim());
	const problems: string[] = [];
	if (result.code !== 0) problems.push(`Extended checkMesh exited with code ${result.code}; see log.checkMesh.`);
	const enabledTopology = "Enabling all (cell, face, edge, point) topology checks.";
	const enabledGeometry = "Enabling all geometry checks.";
	const firstSection = lines.findIndex(line => /^Mesh stats(?:\s|$)/.test(line));
	const header = firstSection >= 0 ? lines.slice(0, firstSection) : lines;
	if (!header.includes(enabledTopology) || !header.includes(enabledGeometry))
		problems.push("Extended topology and geometry checks were not both reported.");
	const declared = header.flatMap(line => /^Using all regions:\s*\(([^)]*)\)$/.exec(line)?.[1].trim().split(/\s+/) ?? []);
	const expected = new Set(expectedRegions);
	if (!expected.size || expected.size !== expectedRegions.length || declared.length !== expected.size ||
		new Set(declared).size !== expected.size || declared.some(name => !expected.has(name)))
		problems.push("checkMesh did not declare exactly the expected regions.");
	if (lines.filter(Boolean).at(-1) !== "End" || lines.filter(line => line === "End").length !== 1)
		problems.push("checkMesh did not finish with its final End marker.");
	const end = lines.indexOf("End");
	const sections = new Map<string, string[][]>();
	let section: string[] | undefined;
	for (const [index, line] of lines.entries()) {
		if (index === end) section = undefined;
		const name = /^Mesh stats\s+(\S+)$/.exec(line)?.[1];
		if (name !== undefined && (end < 0 || index < end)) {
			section = [];
			const prior = sections.get(name) ?? [];
			prior.push(section);
			sections.set(name, prior);
		} else if (section) {
			section.push(line);
		} else if (failureLine(line) || failedSummary.test(line)) {
			problems.push(line);
		}
	}
	for (const name of sections.keys()) {
		if (!expected.has(name)) problems.push(`Unexpected checkMesh region '${name}'.`);
	}
	const regions = expectedRegions.map(name => {
		const parts = sections.get(name) ?? [];
		const region: StrictMeshRegion = parts.length === 1 ? parseRegion(name, parts[0], diagnosticOutput) : {
			name, status: "incomplete", findings: [parts.length ? "Duplicate checkMesh results." : "Missing checkMesh results."],
		};
		if (region.status !== "passed")
			problems.push(`Extended checkMesh for region '${name}': ${region.findings.join(" ")}`);
		return region;
	});
	return { mode: "strict", passed: problems.length === 0, exitCode: result.code, regions, problems };
}
