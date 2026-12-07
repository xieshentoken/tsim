import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { SimulationSpec } from "../../spec/schema.ts";
import { validateSpec } from "../../spec/validate.ts";
import { solverFor } from "../solver.ts";
import { checkSupported } from "../templates/case.ts";
import type { ExportFile } from "./files.ts";
import { remoteInstructions } from "./remote-instructions.ts";

export interface RemoteExportOptions { projectDir: string; spec: SimulationSpec; geometryWorkerPath: string; remoteRunnerPath?: string }

/** Also used by the application build; write:false never runs generated code. */
export async function bundleRemoteRunner(entryPath: string): Promise<Uint8Array> {
	// Packaged apps read the prebuilt asset and need no development compiler.
	const { build } = await import("esbuild");
	const result = await build({ entryPoints: [entryPath], bundle: true, write: false, platform: "node", format: "esm", target: "node22", logLevel: "silent",
		banner: { js: 'import { createRequire as __remoteCreateRequire } from "node:module"; const require = __remoteCreateRequire(import.meta.url);' },
	});
	if (result.outputFiles.length !== 1) throw new Error("The remote runner must be a single standalone JavaScript file.");
	return result.outputFiles[0].contents;
}

function stepSource(projectDir: string, path: string): string {
	if (isAbsolute(path) || path.split(/[\\/]/).some(p => p === ".." || !p)) throw new Error("Remote export requires a project-relative STEP path.");
	const project = realpathSync(projectDir);
	let source = project;
	for (const part of path.split(/[\\/]/)) {
		source = join(source, part);
		if (lstatSync(source).isSymbolicLink()) throw new Error("Remote export cannot follow a linked STEP file or directory.");
	}
	if (!source.startsWith(project + sep) || !/\.(step|stp)$/i.test(source) || !lstatSync(source).isFile()) throw new Error("The remote geometry source must be a project STEP file.");
	return source;
}

/** Pure export planning: no temporary files, CAD worker, runtime or solver calls. */
export async function buildRemoteExport(options: RemoteExportOptions): Promise<ExportFile[]> {
	checkSupported(options.spec);
	const issues = validateSpec(options.spec).filter(i => i.level === "error");
	if (issues.length) throw new Error("Complete the specification before export: " + issues.map(i => `${i.path}: ${i.message}`).join("; "));
	if (options.spec.boundaries.some(b => b.where.kind === "cadPatch")) throw new Error("Remote meshing export cannot transfer a project-bound CAD heating patch. Prepare and check the mesh locally, then use the solver-ready export.");
	if (options.spec.runtime.version !== "v2512") throw new Error("Remote export supports the tested ESI/OpenCFD OpenFOAM v2512 specification only.");
	const solver = solverFor(options.spec);
	if (solver === "calculix") throw new Error("This specification is a CalculiX-only job, not an OpenFOAM case.");
	const spec = structuredClone(options.spec);
	const files: ExportFile[] = [];
	if (spec.geometry.kind === "cad") {
		files.push({ path: "cad/model.step", source: stepSource(options.projectDir, spec.geometry.file) });
		spec.geometry.file = "cad/model.step";
	}
	// In a packaged app the prebuilt runner is a sibling of worker.py. Source
	// checkouts can construct the same standalone asset without writing to disk.
	const workerDir = dirname(resolve(options.geometryWorkerPath));
	const prebuilt = options.remoteRunnerPath ?? join(workerDir, "remote-runner.mjs");
	if (existsSync(prebuilt)) files.push({ path: "remote-runner.mjs", source: prebuilt });
	else {
		if (options.remoteRunnerPath) throw new Error("The packaged remote runner is missing. Rebuild the application resources before exporting.");
		const entry = join(workerDir, "..", "export", "remote-cli.ts");
		if (!existsSync(entry)) throw new Error("The packaged remote runner is missing. Rebuild the application resources before exporting.");
		files.push({ path: "remote-runner.mjs", content: await bundleRemoteRunner(entry) });
	}
	if (spec.geometry.kind === "cad") {
		for (const name of ["worker.py", "geometry_diagnostics.py", "geometry_revisions.py", "overlap_repair.py", "preview_tessellation.py", "worker_progress.py", "model_cache.py", "overlap_workspace.py", "overlap_inspection.py", "mesh_interfaces.py", "mesh_partition_diagnostics.py", "tet_boundary_refinement.py", "msh_ascii.py", "gmsh_failure.py", "geometry_memory.py", "cover_planform.py", "surface_patches.py", "thermal_domains.py"]) {
			const source = name === "worker.py" ? resolve(options.geometryWorkerPath) : join(workerDir, name);
			if (!lstatSync(source).isFile() || lstatSync(source).isSymbolicLink()) throw new Error("A required remote CAD worker module is missing or linked: " + name);
			files.push({ path: "worker/" + name, source });
		}
	}
	files.push({ path: "spec.json", content: JSON.stringify(spec, null, 2) + "\n" },
		{ path: "requirements.txt", content: spec.geometry.kind === "cad" ? "# Gmsh includes the OpenCASCADE CAD kernel.\ngmsh==4.15.2\n" : "# This parametric job does not need Python packages.\n" },
		{ path: "README.md", content: remoteInstructions(spec.geometry.kind === "cad", solver === "coupled") },
		{ path: "Allmesh", content: '#!/usr/bin/env bash\nset -euo pipefail\ncd -- "$(dirname -- "$0")"\nexec node ./remote-runner.mjs mesh "$@"\n', executable: true },
		{ path: "Allrun", content: '#!/usr/bin/env bash\nset -euo pipefail\ncd -- "$(dirname -- "$0")"\nexec node ./remote-runner.mjs run "$@"\n', executable: true });
	return files;
}
