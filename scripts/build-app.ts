/**
 * Builds the Electron app into dist/app:
 *   main.mjs      main process (ESM); node_modules stay external and ship with the app
 *   preload.cjs   sandboxed preload (must be CommonJS)
 *   renderer/     index.html, app.js, app.css (everything bundled, no Node)
 *
 * Usage: node scripts/build-app.ts [--dev]
 */
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildAppIcon } from "./build-icons.ts";
import { bundleRemoteRunner } from "../src/engine/export/remote-bundle.ts";
import { stageComputerUseAssets } from "./lib/computer-use-assets.ts";

const root = join(import.meta.dirname, "..");
const out = join(root, "dist", "app");
const dev = process.argv.includes("--dev");
mkdirSync(join(out, "renderer"), { recursive: true });
await build({
	entryPoints: [join(root, "src/engine/planar-flow-worker.ts")],
	outfile: join(out, "planar-flow-worker.mjs"),
	bundle: true, platform: "node", format: "esm", target: "node24", packages: "external",
	logLevel: "warning",
});
writeFileSync(join(out,"remote-runner.mjs"), await bundleRemoteRunner(join(root,"src/engine/export/remote-cli.ts")));

// The extension package and its dependencies ship in this app's node_modules.
// Only the worker's app code is bundled; jiti preserves upstream asset paths.
await build({
	entryPoints: [join(root, "src/agent/computer-use/worker.ts")],
	outfile: join(out, "computer-use-worker.mjs"),
	bundle: true, platform: "node", format: "esm", target: "node24", packages: "external",
	logLevel: "warning",
});
if (process.platform === "darwin") await stageComputerUseAssets(join(out, "computer-use"));

await build({
	entryPoints: [join(root, "src/agent/attachments/package-worker.ts")],
	outfile: join(out, "attachment-package-worker.mjs"),
	bundle: true, platform: "node", format: "esm", target: "node24", packages: "external",
	logLevel: "warning",
});

await build({
	entryPoints: [join(root, "src/documents/worker.ts")],
	outfile: join(out, "attachment-worker.mjs"),
	bundle: true, platform: "node", format: "esm", target: "node24", packages: "external",
	logLevel: "warning",
});

await build({
	entryPoints: {
		"chatgpt-mcp": join(root, "src/integrations/chatgpt/mcp-entry.ts"),
		"chatgpt-tunnel": join(root, "src/integrations/chatgpt/tunnel-entry.ts"),
	},
	outdir: out, bundle: true, platform: "node", format: "esm", target: "node24", packages: "external",
	outExtension: { ".js": ".mjs" }, logLevel: "warning",
});

await build({
	entryPoints: [join(root, "src/app/main/main.ts")],
	outfile: join(out, "main.mjs"),
	loader: { ".ipynb": "text" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	packages: "external",
	sourcemap: true,
	logLevel: "warning",
});

await build({
	entryPoints: [join(root, "src/app/preload/preload.ts")],
	outfile: join(out, "preload.cjs"),
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node24",
	external: ["electron"],
	logLevel: "warning",
});

await build({
	entryPoints: [join(root, "src/app/renderer/main.tsx")],
	outfile: join(out, "renderer", "app.js"),
	bundle: true,
	platform: "browser",
	format: "esm",
	target: "chrome140",
	jsx: "automatic",
	minify: !dev,
	sourcemap: dev,
	define: { "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production") },
	loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
	assetNames: "assets/[name]-[hash]",
	logLevel: "warning",
});
for (const script of ["historical_section.py", "section_measurement.py", "checkpoint_surface.py", "checkpoint_continuous.py"])
	copyFileSync(join(root, "src/engine/foam", script), join(out, script));
// Stage the real-file CAD/native helpers for packagers to copy outside asar.
const cadRuntime=join(out,"cad-runtime");mkdirSync(cadRuntime,{recursive:true});
for(const name of readdirSync(join(root,"src/engine/cad")).filter(name=>name.endsWith(".py")))
	copyFileSync(join(root,"src/engine/cad",name),join(cadRuntime,name));
copyFileSync(join(root,"src/engine/cad/native_material_points.cpp"),join(cadRuntime,"native_material_points.cpp"));
copyFileSync(join(root,"src/engine/foam/contact_native_faces.cpp"),join(cadRuntime,"contact_native_faces.cpp"));
copyFileSync(join(root, "src/app/renderer/index.html"), join(out, "renderer", "index.html"));
copyFileSync(join(root, "src/app/renderer/assets/app-logo.png"), join(out, "renderer", "app-logo.png"));
const reviewRuntime = join(out, "review-grid-runtime");
mkdirSync(reviewRuntime, { recursive: true });
for (const name of ["componentPressure.H", "build-component-cht.py"])
	copyFileSync(join(root, "src/engine/export/review-grid-runtime", name), join(reviewRuntime, name));
const spreaderRuntime = join(out, "spreader-runtime");
for (const [from, to, names] of [
	["src/engine/spreader/py", "spreader/py", ["acceptance.py", "conduction.py", "designs.py", "law.py", "setup.py", "spreader.py"]],
	["src/engine/topology/py", "topology/py", ["mma.py"]],
	["examples/graded-spreader", "examples", ["gan-welded-insert.json", "compact-welded-inserts.json", "single-die-layers.json", "single-die-layered-insert.json"]],
] as const) {
	mkdirSync(join(spreaderRuntime, to), { recursive: true });
	for (const name of names) copyFileSync(join(root, from, name), join(spreaderRuntime, to, name));
}
await buildAppIcon(join(root, "src/app/renderer/assets/app-logo.png"), join(out, "renderer"));

for (const f of ["main.mjs", "preload.cjs", "renderer/app.js", "renderer/app.css"]) {
	console.log(`${f.padEnd(18)} ${(statSync(join(out, f)).size / 1024).toFixed(0).padStart(6)} KB`);
}
