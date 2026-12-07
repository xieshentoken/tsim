/** Content-checked mesh reuse. Every copied mesh still passes the ordinary OpenFOAM checks. */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { SimulationSpec } from "../../spec/schema.ts";
import type { MeshPlan } from "../templates/blockmesh.ts";
import type { CaseMeta } from "../analysis.ts";
import { readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import { accelerationRoot, geometryIdentity, sha256, valueHash, writeJsonAtomic } from "./dataset.ts";
import { MAX_NATIVE_BYTES, meshFiles, meshFingerprint } from "./foam-fields.ts";

export interface MeshCacheEntry { schemaVersion: 1; key: string; meshHash: string; plan: MeshPlan; files: Array<{ path: string; sha256: string; size: number }>; createdAt: string }
export async function meshReuseKey(projectDir: string, spec: SimulationSpec, options: { strictMesh?: boolean; localRefinement?: unknown } = {}): Promise<string> {
	const source = await geometryIdentity(projectDir, spec);
	return valueHash({ schemaVersion: 1, source, geometry: spec.geometry, fluidDomain: spec.fluidDomain, exteriorAir: spec.exteriorAir, mesh: spec.mesh, interfaces: spec.interfaces,
		materialKinds: Object.fromEntries(Object.entries(spec.materials).map(([name, material]) => [name, material.kind])),
		boundaries: spec.boundaries.map(b => ({ id: b.id, where: b.where, kind: b.condition.kind })), runtime: spec.runtime, strictMesh: !!options.strictMesh, localRefinement: options.localRefinement });
}
const entryDir = (projectDir: string, key: string) => { if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid mesh cache key."); return join(accelerationRoot(projectDir), "meshes", key); };
export async function loadMeshCache(projectDir: string, key: string, signal?: AbortSignal): Promise<MeshCacheEntry | undefined> {
	const folder = entryDir(projectDir, key); if (!existsSync(folder)) return;
	const entry = JSON.parse((await readNativeMeshFile(join(folder, "mesh-cache.json"), 16 * 1024 ** 2, signal)).toString()) as MeshCacheEntry;
	if (entry.schemaVersion !== 1 || entry.key !== key || !entry.plan?.regions?.length || !entry.files?.length || !/^[a-f0-9]{64}$/.test(entry.meshHash)) throw new Error("Mesh cache metadata is invalid.");
	for (const f of entry.files) {
		if (!/^constant\/(?:[A-Za-z0-9_-]+\/)?polyMesh\/[A-Za-z0-9_.-]+$/.test(f.path)) throw new Error("Invalid cached mesh path.");
		const bytes = await readNativeMeshFile(join(folder, f.path), MAX_NATIVE_BYTES, signal); if (bytes.length !== f.size || sha256(bytes) !== f.sha256) throw new Error("Cached mesh content changed.");
	}
	if (await meshFingerprint(folder, entry.plan.regions.map(r => r.name), signal) !== entry.meshHash) throw new Error("Cached mesh topology hash differs.");
	return entry;
}
export async function applyMeshCache(projectDir: string, caseDir: string, entry: MeshCacheEntry, signal?: AbortSignal): Promise<void> {
	const folder = entryDir(projectDir, entry.key);
	for (const f of entry.files) {
		const bytes = await readNativeMeshFile(join(folder, f.path), MAX_NATIVE_BYTES, signal); if (sha256(bytes) !== f.sha256) throw new Error("Mesh cache changed during copying.");
		const dest = join(caseDir, f.path); mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, bytes, { flag: "wx" });
	}
	writeJsonAtomic(join(caseDir, ".thermal", "mesh-reuse.json"), { schemaVersion: 1, key: entry.key, meshHash: entry.meshHash, reused: true, checkedAgain: false });
}
export async function validateReusedMesh(caseDir: string, meta: CaseMeta, signal?: AbortSignal): Promise<boolean> {
	const file = join(caseDir, ".thermal", "mesh-reuse.json"); if (!existsSync(file)) return false;
	const entry = JSON.parse(readFileSync(file, "utf8")) as { schemaVersion: number; meshHash: string; reused: boolean };
	if (entry.schemaVersion !== 1 || !entry.reused || await meshFingerprint(caseDir, meta.plan.regions.map(r => r.name), signal) !== entry.meshHash) throw new Error("Copied mesh failed its content check; prepare a fresh Case.");
	return true;
}
export async function saveMeshCache(projectDir: string, caseDir: string, meta: CaseMeta, signal?: AbortSignal): Promise<void> {
	const keyFile = join(caseDir, ".thermal", "mesh-cache-key.json"); if (!existsSync(keyFile)) return;
	const { key } = JSON.parse(readFileSync(keyFile, "utf8")) as { key: string }, folder = entryDir(projectDir, key);
	if (existsSync(folder)) return;
	const stage = `${folder}.tmp-${randomUUID()}`; mkdirSync(stage, { recursive: true });
	try {
		const files: MeshCacheEntry["files"] = [];
		for (const path of await meshFiles(caseDir, meta.plan.regions.map(r => r.name))) {
			const bytes = await readNativeMeshFile(join(caseDir, path), MAX_NATIVE_BYTES, signal), dest = join(stage, path);
			mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, bytes, { flag: "wx", mode: 0o400 }); files.push({ path, size: bytes.length, sha256: sha256(bytes) });
		}
		const block = join(caseDir, "system", "blockMeshDict");
		const entry: MeshCacheEntry = { schemaVersion: 1, key, meshHash: await meshFingerprint(caseDir, meta.plan.regions.map(r => r.name), signal), plan: { ...meta.plan, ...(existsSync(block) ? { blockMeshDict: readFileSync(block, "utf8") } : {}) }, files, createdAt: new Date().toISOString() };
		writeFileSync(join(stage, "mesh-cache.json"), JSON.stringify(entry), { flag: "wx", mode: 0o400 }); renameSync(stage, folder);
	} catch (e) { rmSync(stage, { recursive: true, force: true }); throw e; }
}
