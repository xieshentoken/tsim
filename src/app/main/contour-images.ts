import { nativeImage } from "electron";
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import type { ContourImage } from "../shared/contours.ts";

/** The renderer supplies pixels, never a destination path. Only the native dialog chooses that. */
export async function saveContourImage(input: ContourImage, assertCurrent: (key: unknown) => void, choose: () => Promise<string | undefined>): Promise<string | undefined> {
	assertCurrent(input?.key);
	if (typeof input?.dataUrl !== "string" || input.dataUrl.length > 32 * 1024 * 1024 || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(input.dataUrl)) throw new Error("Invalid or oversized contour PNG.");
	const image = nativeImage.createFromDataURL(input.dataUrl), size = image.getSize();
	if (image.isEmpty() || size.width > 8192 || size.height > 8192 || size.width * size.height > 24000000) throw new Error("The contour image dimensions are unsupported.");
	const destination = await choose();
	if (!destination) return undefined;
	assertCurrent(input.key);
	const temp = `${destination}.${randomUUID()}.tmp`;
	try { writeFileSync(temp, image.toPNG(), { flag: "wx", mode: 0o600 }); renameSync(temp, destination); }
	finally { rmSync(temp, { force: true }); }
	return destination;
}
