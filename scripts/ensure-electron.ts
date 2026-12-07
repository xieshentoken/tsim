/**
 * npm can finish `npm install` without Electron's binary: its postinstall step
 * is skipped when install scripts are blocked, leaving node_modules/electron/dist
 * missing and path.txt empty. Run before launching; downloads it if needed.
 *
 * Usage: node scripts/ensure-electron.ts [--check]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dirname, "..", "node_modules", "electron");
const pathTxt = join(dir, "path.txt");
const executable = existsSync(pathTxt) ? readFileSync(pathTxt, "utf8").trim() : "";
const installed = executable !== "" && existsSync(join(dir, "dist", executable));

if (installed) {
	console.log(`Electron binary present: dist/${executable}`);
} else if (process.argv.includes("--check")) {
	console.log("Electron binary missing: run `node scripts/ensure-electron.ts` (downloads about 100 MB).");
	process.exit(1);
} else {
	console.log("Electron binary missing; downloading it (about 100 MB)…");
	execFileSync(process.execPath, [join(dir, "install.js")], { stdio: "inherit" });
}
