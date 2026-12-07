/** Open a verified native result through the real Electron build and IPC in an isolated app home. */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const source = process.argv[2];
if (!source) throw new Error("Supply the verified spreader run directory from test:spreader-pi-native.");
const manifest = JSON.parse(readFileSync(join(source, "run.json"), "utf8"));
assert.match(manifest.id, /^[a-f0-9]{32}$/);
assert.equal(manifest.verification?.verdict, "agrees");
const home = mkdtempSync(join(tmpdir(), "thermalsim-spreader-desktop-"));
const saved = join(home, "projects", "default", "spreader", "runs", manifest.id);
mkdirSync(saved, { recursive: true });
for (const name of ["run.json", "figure-temperature.png", "figure-filler.png", "recipe.csv", "inserts.dxf", "summary.md"])
	copyFileSync(join(source, name), join(saved, name));

const root = resolve(import.meta.dirname, "..");
const { _electron } = await import(process.env.THERMAL_PLAYWRIGHT_MODULE || "playwright");
const app = await _electron.launch({
	executablePath: join(root, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
	args: [join(root, "dist/app/main.mjs")],
	env: { ...process.env, THERMAL_HOME: home },
});
try {
	const page = await app.firstWindow();
	const errors = [];
	page.on("pageerror", error => errors.push(error.message));
	await page.getByRole("button", { name: "Project & results", exact: true }).click();
	const drawer = page.getByRole("complementary", { name: "Project", exact: true });
	await drawer.getByRole("tab", { name: /^Results/ }).click();
	const panel = drawer.getByRole("region", { name: "Graded heat spreaders" });
	await panel.getByText(manifest.title, { exact: true }).waitFor();
	assert.ok((await panel.textContent()).includes(manifest.maxC.toFixed(2)));
	await panel.getByText(/CalculiX agrees/).waitFor();
	await panel.getByRole("button", { name: "Recipe CSV" }).waitFor();
	await panel.getByRole("button", { name: "Insert DXF" }).waitFor();
	for (const name of ["Temperature", "Filler fraction"]) {
		await panel.getByRole("button", { name, exact: true }).click();
		const image = panel.getByRole("img", { name: `${name} for ${manifest.title}` });
		await image.waitFor();
		await page.waitForFunction(img => img.complete && img.naturalWidth > 100, await image.elementHandle());
	}
	assert.deepEqual(errors, []);
	const screenshot = join(home, "graded-spreader-desktop.png");
	await page.screenshot({ path: screenshot });
	console.log(JSON.stringify({ home, screenshot, verified: manifest.id, figures: ["temperature", "filler"], paths: ["recipe.csv", "inserts.dxf"] }));
} finally {
	await app.close();
}
