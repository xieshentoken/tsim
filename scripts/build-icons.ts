/** Deterministic macOS icon assets derived from the retained original logo. */
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function buildAppIcon(source: string, output: string) {
	const image = await loadImage(source);
	const master = createCanvas(1024, 1024);
	const context = master.getContext("2d");
	// Flat Electron Dock icons need their own transparent margin and rounded silhouette.
	const inset = 100;
	const size = 1024 - 2 * inset;
	context.beginPath();
	context.roundRect(inset, inset, size, size, 184);
	context.clip();
	context.drawImage(image, inset, inset, size, size);
	writeFileSync(join(output, "app-icon.png"), master.toBuffer("image/png"));
	if (process.platform !== "darwin") return;
	const temporary = mkdtempSync(join(tmpdir(), "thermal-icon-"));
	try {
		const iconset = join(temporary, "ThermalSim.iconset");
		mkdirSync(iconset);
		for (const base of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
			const pixels = base * scale;
			const canvas = createCanvas(pixels, pixels);
			canvas.getContext("2d").drawImage(master, 0, 0, pixels, pixels);
			writeFileSync(join(iconset, `icon_${base}x${base}${scale === 2 ? "@2x" : ""}.png`), canvas.toBuffer("image/png"));
		}
		execFileSync("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", join(output, "app-icon.icns")]);
	} finally { rmSync(temporary, { recursive: true, force: true }); }
}
