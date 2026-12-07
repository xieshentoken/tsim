/**
 * Files the app ships besides its code. From source they are read in place;
 * a packaged app has them in Contents/Resources (outside the asar archive, so
 * Python can read the geometry worker).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tutorial } from "../shared/api.ts";

export interface Resources {
	geometryWorker: string;
	remoteRunner?: string;
	exportProtectedRoot?: string;
	tutorials: string;
	skills: string;
	spreaderScript: string;
	spreaderExamples: string;
	computerUse?: { workerPath: string; helperPath: string };
	/** The app's version (Electron's app.getVersion()), for report provenance. */
	appVersion?: string;
}

const referenceTutorial = /^<!-- tutorial: reference -->\r?\n/;

export function resolveResources(packaged: boolean, resourcesPath: string, repoRoot: string): Resources {
	const base = packaged ? resourcesPath : repoRoot;
	// A child Node process needs real files, including its production dependencies.
	const packagedCad = join(base,"cad-runtime","worker.py");
	const workerRoot = packaged && repoRoot.endsWith(".asar") ? `${repoRoot}.unpacked` : repoRoot;
	return {
		geometryWorker: packaged && existsSync(packagedCad) ? packagedCad : join(base, packaged ? "worker.py" : "src/engine/cad/worker.py"),
		remoteRunner: join(base, packaged ? "remote-runner.mjs" : "dist/app/remote-runner.mjs"),
		exportProtectedRoot: packaged ? join(base,"..","..") : base,
		tutorials: join(base, "tutorials"),
		skills: join(base, "skills"),
		spreaderScript: join(base, packaged ? "spreader-runtime" : "dist/app/spreader-runtime", "spreader/py/spreader.py"),
		spreaderExamples: join(base, packaged ? "spreader-runtime/examples" : "examples/graded-spreader"),
		computerUse: process.platform === "darwin" ? {
			workerPath: join(workerRoot, "dist/app/computer-use-worker.mjs"),
			helperPath: join(base, packaged ? "computer-use/pi-computer-use.app" : "dist/app/computer-use/pi-computer-use.app"),
		} : undefined,
	};
}

export function loadTutorials(dir: string): Tutorial[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.sort()
		.filter((id) => existsSync(join(dir, id, "guide.md")))
		.map((id) => {
			const source = readFileSync(join(dir, id, "guide.md"), "utf8");
			const guide = source.replace(referenceTutorial, "");
			return { id, title: /^#\s+(.+)$/m.exec(guide)?.[1] ?? id, guide, ...(guide !== source && { reference: true as const }) };
		});
}

/** The first quoted request in a guide, e.g. *"100 W chip, ..."*, is what the user is meant to type. */
export function tutorialPrompt(t: Tutorial): string {
	if (t.reference) throw new Error("Follow this guide directly in your current task.");
	const quoted = /\*"([^"]+)"\*/.exec(t.guide)?.[1]?.replace(/\s+/g, " ");
	return `[Guided mode: tutorial "${t.title}". Explain each step briefly before doing it, and use explain_case_file to show what the generated files mean.]\n\n${quoted ?? t.title}`;
}
