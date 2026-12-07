import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertFaceContacts, contactFaceKey, faceContactValues } from "../../spec/face-contact.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import type { MeshPlan } from "../templates/blockmesh.ts";
import { num } from "./dict.ts";
import { readBoundary, verifySplitInterfaces } from "./mesh-interfaces.ts";
import { FoamAsciiList, readNativeMeshFile } from "./poly-mesh-ascii.ts";

/** Actual polygon geometry, in native patch order. No nearest-face or centroid-only matching. */
export async function readContactPatchFaces(caseDir: string, region: string, patchName: string, signal?: AbortSignal): Promise<Array<Array<[number, number, number]>>> {
	const meshDir = join(caseDir, "constant", region, "polyMesh");
	const boundary = readBoundary((await readNativeMeshFile(join(meshDir, "boundary"), 4 * 1024 * 1024, signal)).toString());
	const patch = boundary.get(patchName);
	if (!patch?.count || patch.type !== "mappedWall") throw new Error(`Missing mapped contact patch ${region}/${patchName}.`);
	const faces = new FoamAsciiList((await readNativeMeshFile(join(meshDir, "faces"), 512 * 1024 * 1024, signal)).toString(), "faces", /^faceList$/, 50_000_000);
	if (patch.first + patch.count > faces.count) throw new Error(`Contact patch ${patchName} exceeds the face list.`);
	const selected: number[][] = [];
	const needed = new Map<number, [number, number, number] | undefined>();
	for (let i = 0; i < faces.count; i++) {
		if (i % 10000 === 0) signal?.throwIfAborted();
		const count = faces.label();
		if (count < 3 || count > 64) throw new Error("Unsupported contact mesh polygon size.");
		faces.require("(");
		const labels: number[] = [];
		for (let j = 0; j < count; j++) {
			const label = faces.label();
			if (i >= patch.first && i < patch.first + patch.count) { labels.push(label); needed.set(label, undefined); }
		}
		faces.require(")");
		if (labels.length) selected.push(labels);
	}
	faces.finish();
	const points = new FoamAsciiList((await readNativeMeshFile(join(meshDir, "points"), 512 * 1024 * 1024, signal)).toString(), "points", /^vectorField$/, 20_000_000);
	for (let i = 0; i < points.count; i++) {
		if (i % 10000 === 0) signal?.throwIfAborted();
		points.require("(");
		const point: [number, number, number] = [points.scalar(), points.scalar(), points.scalar()];
		points.require(")");
		if (needed.has(i)) needed.set(i, point);
	}
	points.finish();
	if ([...needed.values()].some(p => p === undefined)) throw new Error("Contact face references an unavailable mesh point.");
	return selected.map(face => face.map(label => needed.get(label)!));
}

function uncomment(text: string) { return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, value => value.replace(/[^\n]/g, " ")); }

function patchBlock(text: string, name: string) {
	const plain = uncomment(text);
	if (/#/.test(plain)) throw new Error("Face contact fields cannot contain external dictionary directives.");
	const match = new RegExp(`(\\b${name}\\s*\\{)([^{}]*)(\\})`, "g");
	const blocks = [...plain.matchAll(match)];
	if (blocks.length !== 1) throw new Error(`Expected one generated temperature condition for ${name}.`);
	return blocks[0];
}

/** A face contact case always launches from the validated initial fields. */
export async function assertFaceContactStartTime(caseDir: string, spec: SimulationSpec, signal?: AbortSignal) {
	if (!spec.interfaces.some(i => i.resistance.kind === "faceContactResistance")) return;
	const text = uncomment(await readFile(join(caseDir, "system", "controlDict"), { encoding: "utf8", signal }));
	const from = [...text.matchAll(/\bstartFrom\s+([^;]+);/g)], time = [...text.matchAll(/\bstartTime\s+([^;]+);/g)];
	if (/#/.test(text) || from.length !== 1 || from[0][1].trim() !== "startTime" || time.length !== 1 || Number(time[0][1]) !== 0)
		throw new Error("Face contact resistance requires a fresh run from startTime 0; latest-time restarts require separate face-field validation.");
}

async function writeContactField(path: string, content: string, signal?: AbortSignal) {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { flag: "wx", mode: 0o600, signal });
		signal?.throwIfAborted();
		await rename(temporary, path);
	} finally { await rm(temporary, { force: true }); }
}

/** Verify both reciprocal geometries before changing any fields; each side gets its own order. */
export async function resolveFaceContacts(caseDir: string, spec: SimulationSpec, plan: MeshPlan, signal?: AbortSignal, verifyOnly = false): Promise<void> {
	const contacts = spec.interfaces.filter(i => i.resistance.kind === "faceContactResistance");
	if (!contacts.length) return;
	const frozen = JSON.parse(await readFile(join(caseDir, ".thermal", "cad-source.json"), "utf8"));
	if (frozen.schemaVersion !== 1 || spec.geometry.kind !== "cad" || frozen.projectFile !== spec.geometry.file || !/^[a-f0-9]{64}$/.test(frozen.sha256))
		throw new Error("Face contact resistance requires the frozen STEP identity of this case.");
	assertFaceContacts(spec, frozen.sha256);
	await verifySplitInterfaces(caseDir, plan, signal);
	const changes = new Map<string, string>();
	for (const contact of contacts) {
		if (contact.resistance.kind !== "faceContactResistance") continue;
		const values = faceContactValues(contact.resistance);
		for (const [region, neighbour] of [contact.between, [...contact.between].reverse()]) {
			const patch = `${region}_to_${neighbour}`;
			const geometry = await readContactPatchFaces(caseDir, region, patch, signal);
			const used = new Set<string>();
			const ordered = geometry.map(vertices => {
				const key = contactFaceKey(vertices);
				if (used.has(key)) throw new Error(`Duplicate mesh face geometry on ${region}/${patch}.`);
				used.add(key);
				const value = values.get(key);
				if (value === undefined) throw new Error(`Uncovered or changed contact face on ${region}/${patch}; no resistance fallback is allowed.`);
				return value;
			});
			if (used.size !== values.size) throw new Error(`Face contact coverage differs from ${region}/${patch}: ${values.size} supplied, ${used.size} actual.`);
			const thickness = `nonuniform List<scalar> ${ordered.length}\n(\n${ordered.map(num).join("\n")}\n)`;
			for (const time of ["0.orig", "0"]) {
				const path = join(caseDir, time, region, "T");
				const text = changes.get(path) ?? (await readNativeMeshFile(path, 512 * 1024 * 1024, signal)).toString();
				const block = patchBlock(text, patch);
				const thicknessEntries = [...block[2].matchAll(/\bthicknessLayer\s+([^;]+);/g)];
				const kappaEntries = [...block[2].matchAll(/\bkappaLayer\s+([^;]+);/g)];
				if (thicknessEntries.length !== 1 || kappaEntries.length !== 1 || /\b(?:thicknessLayers|kappaLayers|useImplicit)\b/.test(block[2]) ||
					[...block[2].matchAll(/\btype\s+([^;]+);/g)].length !== 1 || !/\btype\s+compressible::turbulentTemperatureRadCoupledMixed\s*;/.test(block[2]) ||
					[...block[2].matchAll(/\bTnbr\s+([^;]+);/g)].length !== 1 || !/\bTnbr\s+T\s*;/.test(block[2]))
					throw new Error(`Invalid generated face contact condition on ${region}/${patch}.`);
				if (verifyOnly) {
					const compact = (s: string) => s.replace(/\s/g, "");
					if (compact(thicknessEntries[0][1]) !== compact(thickness) || compact(kappaEntries[0][1]) !== "uniform1")
						throw new Error(`Face contact fields are unresolved or changed on ${region}/${patch}; verify the mesh again before solving.`);
				} else {
					const content = block[2].replace(/\bthicknessLayer\s+[^;]+;/, `thicknessLayer ${thickness};`).replace(/\bkappaLayer\s+[^;]+;/, "kappaLayer uniform 1;");
					changes.set(path, text.slice(0, block.index) + block[1] + content + block[3] + text.slice(block.index! + block[0].length));
				}
			}
		}
	}
	for (const [path, content] of changes) { signal?.throwIfAborted(); await writeContactField(path, content, signal); }
}
