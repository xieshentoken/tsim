import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readNativeMeshFile } from "./poly-mesh-ascii.ts";
import { readBoundary } from "./mesh-interfaces.ts";

const validName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const meshFiles = ["points", "faces", "owner", "neighbour", "boundary"];

/** Enumerate the actual supported layout in the existing fingerprint order.
 * A split native case may retain its unsplit five-file parent polyMesh.
 * Neither a saved receipt nor a file count establishes that layout.
 */
export async function candidateMeshFileInventory(caseDir: string, regions: readonly string[], signal?: AbortSignal): Promise<string[]> {
	if (!regions.length || new Set(regions).size !== regions.length || regions.some(region => !validName.test(region))) {
		throw new Error("Candidate regions must be unique legal native region names.");
	}
	const directory = async (path: string) => {
		signal?.throwIfAborted();
		const canonical = await realpath(path);
		const stat = await lstat(path);
		if (canonical !== resolve(path) || !stat.isDirectory()) {
			throw new Error("Candidate mesh directories must be real local directories without links.");
		}
	};
	const meshDirectory = async (path: string, parent = false) => {
		await directory(path);
		const entries = await readdir(path, { withFileTypes: true });
		const byName = new Map(entries.map(entry => [entry.name, entry]));
		if (parent && byName.has("polyMesh")) {
			throw new Error("Expected the unsplit native mesh directly in constant/polyMesh.");
		}
		for (const file of meshFiles) {
			if (!byName.get(file)?.isFile()) {
				throw new Error(`Expected a regular native ${file} file in ${path}.`);
			}
		}
	};
	await directory(caseDir);
	await directory(join(caseDir, "constant"));
	await directory(join(caseDir, "system"));
	const entries = await readdir(join(caseDir, "constant"), { withFileTypes: true });
	if (entries.some(entry => entry.isSymbolicLink())) {
		throw new Error("Candidate constant entries cannot be symbolic links.");
	}
	const directories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
	const hasParent = directories.includes("polyMesh") && !regions.includes("polyMesh");
	const actual = directories.filter(name => !(hasParent && name === "polyMesh")).sort();
	if (JSON.stringify(actual) !== JSON.stringify([...regions].sort())) {
		throw new Error("Candidate constant directories do not exactly match its declared regions.");
	}
	const files = ["candidate-mesh.json", "constant/regionProperties", "system/controlDict"];
	if (hasParent) {
		await meshDirectory(join(caseDir, "constant/polyMesh"), true);
		files.push(...meshFiles.map(file => `constant/polyMesh/${file}`));
	}
	for (const region of regions) {
		await directory(join(caseDir, "constant", region));
		await meshDirectory(join(caseDir, "constant", region, "polyMesh"));
		files.push(...meshFiles.map(file => `constant/${region}/polyMesh/${file}`));
	}
	// Digest/signature readers validate each file's canonical path, metadata and
	// link count. Do not repeat those per-file stats during metadata polling.
	return files;
}

export function candidateFileInventoryMatches(expected: readonly string[], checkedFiles: unknown): boolean {
	if (!Array.isArray(checkedFiles) || checkedFiles.length !== expected.length) return false;
	const paths = new Set(expected);
	const seen = new Set<string>();
	for (const row of checkedFiles) {
		if (!row || typeof row.file !== "string" || !paths.has(row.file) || seen.has(row.file)) return false;
		seen.add(row.file);
	}
	return seen.size === paths.size;
}

async function digestFile(file: string, signal: AbortSignal) {
	if (await realpath(file) !== resolve(file)) throw new Error("Candidate mesh files cannot be symbolic links.");
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = await handle.stat({ bigint: true });
		if (!before.isFile() || before.nlink !== 1n) throw new Error("Expected a regular candidate file without hard links.");
		const hash = createHash("sha256"), buffer = Buffer.alloc(1024 * 1024);
		while (true) { signal.throwIfAborted(); const { bytesRead } = await handle.read(buffer); if (!bytesRead) break; hash.update(buffer.subarray(0, bytesRead)); }
		const after = await handle.stat({ bigint: true });
		if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error("Candidate file changed while hashing.");
		const signature = [after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs].join(":");
		if (await candidateFileSignature(file) !== signature) throw new Error("The candidate file was replaced while hashing.");
		return { hash: hash.digest("hex"), signature };
	} finally { await handle.close(); }
}
export async function candidateMeshSnapshot(caseDir: string, regions: string[], signal: AbortSignal) {
	const hash = createHash("sha256");
	const files: Array<{ file: string; signature: string }> = [];
	const include = async (file: string) => { const measured = await digestFile(join(caseDir, file), signal); hash.update(file + measured.hash); files.push({ file, signature: measured.signature }); };
	const inventory = await candidateMeshFileInventory(caseDir, regions, signal);
	for (const file of inventory) await include(file);
	const boundaries: Array<{ region: string; name: string; faces: number; neighbour?: string }> = [];
	for (const region of regions) {
		const boundaryText = (await readNativeMeshFile(join(caseDir, "constant", region, "polyMesh", "boundary"), 2 * 1024 * 1024, signal)).toString("utf8");
		if (/[#$]/.test(boundaryText.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ""))) throw new Error("Candidate boundaries must be static local dictionaries.");
		const patches = readBoundary(boundaryText);
		for (const patch of patches.values()) {
			if (!validName.test(patch.name)) throw new Error("Invalid candidate patch name.");
			const neighbour = patch.name.startsWith("pair_") ? patch.name.slice(5) : patch.sampleRegion;
			boundaries.push({ region, name: patch.name, faces: patch.count, ...(neighbour && { neighbour }) });
		}
	}
	for (const patch of boundaries.filter(p => p.neighbour)) {
		const other = boundaries.find(p => p.region === patch.neighbour && p.neighbour === patch.region);
		if (!other || !patch.faces || patch.faces !== other.faces) throw new Error(`Interface patch ${patch.region}/${patch.name} has no reciprocal boundary with matching face count.`);
	}
	const finalInventory = await candidateMeshFileInventory(caseDir, regions, signal);
	if (JSON.stringify(finalInventory) !== JSON.stringify(inventory)) {
		throw new Error("Candidate mesh directory layout changed while hashing.");
	}
	return { hash: hash.digest("hex"), boundaries, files };
}

export async function candidateFileSignature(file: string): Promise<string> {
	if (await realpath(file) !== resolve(file)) throw new Error("Candidate files cannot be links.");
	const stat = await lstat(file, { bigint: true });
	if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Expected a regular candidate file.");
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}
