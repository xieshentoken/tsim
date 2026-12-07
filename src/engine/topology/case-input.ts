import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import { SimulationSpec } from "../../spec/schema.ts";
import { inspectedSource, type InspectedSource } from "../cad/inspection-cache.ts";
import { projectStepFile } from "../cad/project-diagnostics.ts";
import { topologyJobFromCase } from "./project-case-input.ts";

export interface TopologyDomainJob extends Record<string, unknown> {
	file: string;
	bodies: Array<{ index: number; region: string }>;
	fluidRegion: string;
	/** Worker outline is in metres; STEP, ports and heat rectangles are in mm. */
	outline: { kind: "auto"; margin: number } | { kind: "rectangle"; min: [number, number]; max: [number, number] };
	ports: Array<{ id: string; center: [number, number]; diameter: number; role: "inlet" | "outlet" }>;
	heat: Array<{ kind: "rectangle"; xMin: number; xMax: number; yMin: number; yMax: number; powerW: number }
		| { kind: "bodyBottom"; region: string; powerW?: number; wPerM2?: number }>;
	kBase: number;
	kRib: number;
	flowLpm: number;
	inletC: number;
	fluid: { density: number; viscosity: number; cp: number; conductivity: number };
}

export interface TopologyCaseOption {
	selection: string;
	title: string;
	synthetic: boolean;
	supported: boolean;
	reasons: string[];
	summary: string[];
	warnings: string[];
}

export interface PreparedTopologyInput {
	selection: string;
	title: string;
	synthetic: boolean;
	projectRoot: string;
	sourceStepRelativePath?: string;
	sourceStepPath: string;
	sourceStepSha256: string;
	caseId?: string;
	caseMetadataSha256?: string;
	job: TopologyDomainJob;
	summary: string[];
	warnings: string[];
	bindingSha256: string;
}

export const TOPOLOGY_DEMO_SELECTION = "demo:pin-fin-35";
export interface TopologyInputOptions { resourceRoot?: string }
const sourceResourceRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const topologyDigest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const commonWarnings = ["2D depth-averaged study estimate. Candidates still require independent CNC protected-zone checks, strict 3D mesh checks, and thermal-performance verification."];
// Frozen v1 identity bytes; these are never presented in the interface.
const bindingCommonWarnings = ["二维深度平均研究估算；候选仍需独立 CNC 保护区检查、严格三维网格和热性能验证。"];

/** No links below the canonical project root, including Case metadata and CAD evidence. */
export function topologyProjectFile(projectRoot: string, path: string, maxBytes: number): { file: string; text: string } {
	if (!path || isAbsolute(path) || /[\\\x00-\x1f]/.test(path) || path.split("/").some(p => !p || p === "." || p === ".."))
		throw new Error("Topology input must use a plain relative path within the current project.");
	let file = projectRoot;
	const parts = path.split("/");
	for (let i = 0; i < parts.length; i++) {
		file = join(file, parts[i]);
		const info = lstatSync(file);
		if (info.isSymbolicLink() || (i < parts.length - 1 ? !info.isDirectory() : !info.isFile()))
			throw new Error("Topology Case and evidence paths must be regular project files without symbolic links.");
		if (i === parts.length - 1 && info.size > maxBytes) throw new Error("Topology metadata exceeds the supported size limit.");
	}
	return { file, text: readFileSync(file, "utf8") };
}

function finish(value: Omit<PreparedTopologyInput, "bindingSha256">, source: InspectedSource, evidence: string[] = [],
	bindingCopy: Partial<Pick<PreparedTopologyInput, "title" | "summary" | "warnings">> = {}): PreparedTopologyInput {
	return { ...value, bindingSha256: topologyDigest(JSON.stringify({ ...value, ...bindingCopy, sourceSize: source.size, evidence })) };
}

export async function prepareTopologyInput(projectDir: string, selection: string, options: TopologyInputOptions = {}): Promise<PreparedTopologyInput> {
	const projectRoot = realpathSync(projectDir);
	const resourceRoot = realpathSync(options.resourceRoot ?? sourceResourceRoot);
	if (!lstatSync(projectRoot).isDirectory()) throw new Error("Select an existing project directory.");
	if (selection === TOPOLOGY_DEMO_SELECTION) {
		const demo = join(resourceRoot, "examples/topology-pin-fin-35");
		const text = readFileSync(join(demo, "domain-job.json"), "utf8");
		const source = await inspectedSource(join(demo, "plate.step"));
		const job: TopologyDomainJob = { ...JSON.parse(text), file: source.path,
			// These are the original reduced model's water constants, now explicit in the fixture.
			fluid: { density: 997, viscosity: 8.9e-4, cp: 4180, conductivity: 0.6 } };
		return finish({ selection, title: "Synthetic example · 35-pin cold plate (40 × 30 mm)", synthetic: true, projectRoot,
			sourceStepPath: source.path, sourceStepSha256: source.sha256, job,
			summary: ["Built-in synthetic STEP: 35 pins, Ø2 × 3 mm, on a 3 mm base plate.", "60 W over a 10 × 10 mm heated area; water at 0.3 L/min, 25 °C; k = 200 W/(m·K).", "Fixed water properties: ρ 997 kg/m³, μ 0.00089 Pa·s, cp 4180 J/(kg·K), k 0.6 W/(m·K)."],
			warnings: [...commonWarnings, "Synthetic demonstration conditions do not represent the current project's actual model or setup."] }, source, [topologyDigest(text)], {
			title: "合成示例 · 35 针肋冷板（40 × 30 mm）",
			summary: ["应用内置合成 STEP，35 根 Ø2 × 3 mm 针，3 mm 底板。", "60 W / 10 × 10 mm 受热区；0.3 L/min 水，25 °C；k = 200 W/(m·K)。", "固定水物性：ρ 997 kg/m³，μ 0.00089 Pa·s，cp 4180 J/(kg·K)，k 0.6 W/(m·K)。"],
			warnings: [...bindingCommonWarnings, "合成演示条件，不代表当前项目的实际模型或工况。"],
		});
	}
	if (!selection.startsWith("case:") || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,239}$/.test(selection.slice(5)))
		throw new Error("Choose a source returned by list_topology_cases.");
	const caseId = selection.slice(5);
	const { text } = topologyProjectFile(projectRoot, `cases/${caseId}/.thermal/case.json`, 4 * 1024 * 1024);
	const meta: unknown = JSON.parse(text);
	if (!meta || typeof meta !== "object" || !("spec" in meta) || !Value.Check(SimulationSpec, meta.spec))
		throw new Error("Case metadata has no valid saved SimulationSpec.");
	const spec = meta.spec;
	if ("turbulent" in meta && meta.turbulent === true) throw new Error("This saved Case uses a turbulent closure; the current 2D laminar model cannot reproduce its cooling conditions.");
	if (spec.mechanics) throw new Error("Coupled mechanical conditions are not supported by the 2D thermal topology study.");
	if (spec.geometry.kind !== "cad" || spec.geometry.format !== "step" || spec.fluidDomain?.kind !== "coverPlate")
		throw new Error("Only a saved STEP Case with a coverPlate coolant domain is supported.");
	const file = projectStepFile(projectRoot, spec.geometry.file);
	const source = await inspectedSource(file);
	const converted = await topologyJobFromCase(projectRoot, spec, source, resourceRoot);
	return finish({ selection, title: spec.title, synthetic: false, projectRoot, caseId,
		sourceStepRelativePath: relative(projectRoot, source.path).split(sep).join("/"), sourceStepPath: source.path,
		sourceStepSha256: source.sha256, caseMetadataSha256: topologyDigest(text), job: converted.job,
		summary: converted.summary, warnings: [...commonWarnings, ...converted.warnings] }, source, converted.evidence,
		{ summary: converted.bindingSummary, warnings: [...bindingCommonWarnings, ...converted.bindingWarnings] });
}

/** Listing preserves project files; missing CAD inventory is inspected in a temporary directory. */
export async function listTopologyCases(projectDir: string, options: TopologyInputOptions = {}): Promise<TopologyCaseOption[]> {
	const root = realpathSync(projectDir);
	// The built-in example model is not distributed; offer it only when present.
	const demoDir = join(options.resourceRoot ?? sourceResourceRoot, "examples/topology-pin-fin-35");
	const selections = existsSync(join(demoDir, "plate.step")) ? [TOPOLOGY_DEMO_SELECTION] : [];
	const cases = join(root, "cases");
	const info = lstatSync(cases, { throwIfNoEntry: false });
	if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error("Project Case folder must be a regular directory.");
	if (info) for (const item of readdirSync(cases, { withFileTypes: true })) {
		if (!item.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,239}$/.test(item.name)) continue;
		selections.push(`case:${item.name}`);
	}
	const result: TopologyCaseOption[] = [];
	for (const selection of selections) {
		try {
			const input = await prepareTopologyInput(root, selection, options);
			result.push({ selection, title: input.title, synthetic: input.synthetic, supported: true,
				reasons: [], summary: input.summary, warnings: input.warnings });
		} catch (error) {
			result.push({ selection, title: selection.slice(selection.indexOf(":") + 1), synthetic: selection === TOPOLOGY_DEMO_SELECTION,
				supported: false, reasons: [error instanceof Error ? error.message : String(error)], summary: [], warnings: [] });
		}
	}
	return result;
}
