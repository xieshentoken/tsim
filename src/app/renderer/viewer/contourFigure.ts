import type { ViewPayload } from "../../shared/api.ts";
import type { ContourSettings } from "../../shared/contours.ts";

/** Add provenance to the actual rendered pixels, including the vtk legend. */
export async function contourFigure(dataUrl: string, payload: ViewPayload, settings: ContourSettings, range: [number, number], deformationScale: number, speedRange?:[number,number]): Promise<string> {
	const image = new Image(); image.src = dataUrl; await image.decode();
	const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height + (speedRange ? 180 : 150);
	const ctx = canvas.getContext("2d"); if (!ctx) throw new Error("Could not prepare the contour image.");
	const dark = settings.background === "dark";
	ctx.fillStyle = dark ? "#15171a" : "#f4f7fb"; ctx.fillRect(0,0,canvas.width,canvas.height);
	ctx.drawImage(image,0,speedRange ? 130 : 100);
	ctx.fillStyle = dark ? "#f2f4f7" : "#1d2228";
	const info = payload.bundle.fields?.find(f => f.id === settings.field);
	ctx.font = "600 24px system-ui";
	ctx.fillText(speedRange ? "Solid temperature (°C) + in-plane streamlines, full |U| (m/s)" : `${info?.label ?? "Temperature"} (${info?.unit ?? "°C"}) · ${settings.display === "slice" ? "Section" : "Surface"}`,24,34,canvas.width-48);
	ctx.font = "16px system-ui";
	ctx.fillText(`Run: ${payload.request.runId} · Result time / step: ${payload.bundle.time}`,24,60,canvas.width-48);
	ctx.fillText(`Scale: ${range.map(n=>Number(n.toPrecision(6))).join(" – ")} ${info?.unit ?? "°C"}${settings.range ? " (fixed; outside values use end colours)" : " (visible data)"}`,24,84,canvas.width-48);
	if (speedRange) ctx.fillText(`Speed |U|: ${speedRange.map(n=>Number(n.toPrecision(6))).join(" – ")} m/s${settings.flowScale?.range ? " (fixed; end colours outside range)" : " (sampled fluid section)"}`,24,108,canvas.width-48);
	const detail = settings.display !== "surface" ? `Plane ${settings.axis.toUpperCase()} = ${settings.positionMm !== undefined ? `${Number(settings.positionMm.toPrecision(10))} mm` : `${settings.fraction}% of model bounds`}` : "Surface point values";
	ctx.fillText(`${detail} · ${settings.bands ? `${settings.bands} colour bands` : "Continuous colour"}${deformationScale > 0 ? ` · Deformation ×${Number(deformationScale.toPrecision(4))}` : ""}`,24,canvas.height-20,canvas.width-48);
	return canvas.toDataURL("image/png");
}
