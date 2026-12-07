import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { ensureHome, homeLayout } from "../../src/platform/home.ts";

let root: string | undefined;

/** Refuse inherited app data, provider credentials and native overrides in collaboration fixtures. */
export function collaborationTestHome(): string {
	if (root) return root;
	const supplied = process.env.THERMAL_HOME;
	const parent = realpathSync(process.platform === "darwin" ? "/private/tmp" : "/tmp");
	if (!supplied || dirname(supplied) !== parent ||
		!/^thermal-collaboration-tests-[A-Za-z0-9]+$/.test(basename(supplied)) || realpathSync(supplied) !== supplied ||
		process.env.PI_OFFLINE !== "1" || Object.keys(process.env).some(key => /^THERMAL_(?:GMSH|OPENFOAM|CALCULIX)|API_KEY$|^PI_CODING_AGENT_DIR$/.test(key))) {
		throw new Error("Run collaboration fixtures through npm run test:collaboration.");
	}
	const stat = lstatSync(supplied);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
		throw new Error("The collaboration fixture needs an owned mode-0700 temporary home.");
	}
	ensureHome(homeLayout(supplied));
	return root = supplied;
}
