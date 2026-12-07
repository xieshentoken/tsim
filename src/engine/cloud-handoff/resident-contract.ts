import { createHash } from "node:crypto";
import { z } from "zod";
import type { SimulationSpec } from "../../spec/schema.ts";
import { surfacePowerEvidence } from "../surface-power.ts";
import type { MeshPlan, StructuredBlock, StructuredBoundaryTile, Vec } from "../templates/blockmesh.ts";

export type CloudJobMode = "mesh" | "resident-mesh" | "resident-solve" | "mpi-trial";
export interface ResidentSource { meshJobId: string; receiptSha256: string }

export const RESIDENT_MESH_RECEIPT_MAX_BYTES = 512 * 1024;
export const RESIDENT_MESH_RECEIPT_NAME = "mesh-receipt.json";
const maxMeshBytes = 20 * 1024 ** 3;
const identifier = /^[A-Za-z_]\w{0,79}$/;
const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const coreFiles = ["points", "faces", "owner", "neighbour", "boundary"];
const meshFiles = new Set([...coreFiles, "cellZones", "faceZones", "pointZones", "pointRegionAddressing",
	"faceRegionAddressing", "cellRegionAddressing", "boundaryRegionAddressing"]);

interface ExpectedPatch {
	type: string;
	tiles: StructuredBoundaryTile[];
	mapsTo?: { region: string; patch: string };
	thermal?: boolean;
}
export interface ResidentMeshPolicy {
	regions: Array<{ name: string; kind: "solid" | "fluid"; cells: number; min: Vec; max: Vec; blocks: StructuredBlock[]; patches: Array<ExpectedPatch & { name: string }> }>;
	interfaces: Array<[string, string]>;
}

export function residentMeshPolicy(plan: MeshPlan, spec: SimulationSpec): ResidentMeshPolicy {
	const thermal = new Set(["fixedTemperature", "heatFlux", "surfacePower", "convective", "inlet", "opening"]);
	const policy: ResidentMeshPolicy = {
		regions: plan.regions.map(region => {
			const geometry = plan.structuredGeometry?.[region.name];
			if (!geometry?.blocks?.length || !identifier.test(region.name))
				throw new Error("The native mesh plan lacks exact regional box-grid evidence.");
			const roles = Object.fromEntries(region.patches.map(name => [name, {
				type: plan.patchTypes[name], ...(spec.boundaries.some(b => b.id === name && thermal.has(b.condition.kind)) && { thermal: true }),
			}])) as Record<string, Omit<ExpectedPatch, "tiles">>;
			for (const [a, b] of plan.interfaces) {
				if (region.name !== a && region.name !== b) continue;
				const other = region.name === a ? b : a;
				roles[region.name + "_to_" + other] = { type: "mappedWall", mapsTo: { region: other, patch: other + "_to_" + region.name } };
			}
			const patches = Object.entries(roles).map(([name, role]) => {
				const tiles = geometry.patches[name];
				if (!identifier.test(name) || !role.type || !tiles?.length)
					throw new Error("An approved box-grid boundary has no exact geometry or patch role.");
				return { name, ...role, tiles };
			});
			if (patches.length !== Object.keys(geometry.patches).length) throw new Error("The box-grid plan has an unapproved patch.");
			return { name: region.name, kind: region.kind, cells: region.cells, min: geometry.min, max: geometry.max,
				blocks: geometry.blocks, patches };
		}),
		interfaces: plan.interfaces,
	};
	// This is also the native restriction that total power resolve to one solid patch.
	surfacePowerEvidence(spec, plan);
	if (policy.regions.length > 128 || policy.regions.reduce((n, r) => n + r.patches.length, 0) > 1024)
		throw new Error("The retained grid exceeds the bounded mesh evidence format.");
	return policy;
}

const id = z.string().regex(identifier);
const digest = z.string().regex(sha256);
const jobId = z.string().regex(uuid);
const pos = z.number().finite().positive();
const count = pos.int().max(Number.MAX_SAFE_INTEGER);
const point = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const region = z.object({ name: id, kind: z.enum(["solid", "fluid"]), cells: count, min: point, max: point, points: count, faces: count }).strict();

const receiptSchema = z.object({
	format: z.literal("thermal-cloud-resident-mesh-v1"),
	openfoam: z.literal("OpenCFD-v2512"),
	geometry: z.literal("exact-structured-box-grid"),
	jobId,
	handoffId: jobId,
	inputFingerprint: digest,
	destinationIdentity: digest,
	setupFingerprint: digest,
	recipeHash: digest,
	checkMeshSha256: digest,
	cells: count,
	meshBytes: count.max(maxMeshBytes),
	regions: z.array(region).min(1).max(128),
	quality: z.object({ mode: z.literal("strict"), passed: z.literal(true), exitCode: z.literal(0), problems: z.tuple([]),
		regions: z.array(z.object({ name: id, status: z.literal("passed"), cells: count, findings: z.tuple([]) }).strict()).min(1).max(128),
	}).strict(),
	patches: z.array(z.object({ region: id, name: id, type: z.enum(["patch", "wall", "symmetry", "empty", "mappedWall"]), faces: count, areaM2: pos }).strict()).min(1).max(1024),
	interfaces: z.array(z.object({ regions: z.tuple([id, id]), faces: count }).strict()).max(512),
	files: z.array(z.object({ path: z.string().max(512), bytes: count.min(32).max(maxMeshBytes), sha256: digest }).strict()).min(5).max(1536),
}).strict();
export type ResidentMeshReceipt = z.infer<typeof receiptSchema>;

type ReceiptIdentity = Pick<ResidentMeshReceipt, "jobId" | "handoffId" | "inputFingerprint" | "destinationIdentity" | "setupFingerprint" | "recipeHash">;

function close(actual: number, expected: number, scale: number): boolean {
	return Math.abs(actual - expected) <= 256 * Number.EPSILON * scale;
}

function checkPolicy(receipt: ResidentMeshReceipt, policy: ResidentMeshPolicy): void {
	if (policy.regions.length !== receipt.regions.length || policy.interfaces.length !== receipt.interfaces.length ||
		policy.regions.reduce((total, r) => total + r.patches.length, 0) !== receipt.patches.length)
		throw new Error("The retained grid differs from the approved mesh layout.");
	for (const expected of policy.regions) {
		const row = receipt.regions.find(r => r.name === expected.name);
		const scale = Math.max(...[...expected.min, ...expected.max].map(Math.abs), 1e-6);
		if (!row || row.kind !== expected.kind || row.cells !== expected.cells ||
			!row.min.every((v, i) => close(v, expected.min[i], scale)) || !row.max.every((v, i) => close(v, expected.max[i], scale)))
			throw new Error("The retained region bounds or cell count differ from the approved layout.");
		for (const patch of expected.patches) {
			const measured = receipt.patches.find(p => p.region === expected.name && p.name === patch.name);
			let faces = 0, area = 0;
			for (const tile of patch.tiles) {
				const axes = ([0, 1, 2] as const).filter(axis => axis !== tile.axis);
				faces += axes.reduce<number>((n, axis) => n * tile.divisions[axis], 1);
				area += axes.reduce<number>((n, axis) => n * (tile.max[axis] - tile.min[axis]), 1);
			}
			if (!measured || measured.type !== patch.type || measured.faces !== faces || Math.abs(measured.areaM2 - area) > area * 1e-9)
				throw new Error("The retained patch type, face count, or measured area differs from the approved layout.");
		}
	}
	for (const [a, b] of policy.interfaces) {
		if (!receipt.interfaces.some(({ regions }) => regions[0] === a && regions[1] === b))
			throw new Error("The retained mesh lacks an approved conformal interface.");
	}
}

/** Use the exact returned UTF-8 bytes as the solve-and-recovery identity. */
export function checkedResidentMeshReceipt(raw: unknown, expected: ReceiptIdentity & { policy?: ResidentMeshPolicy }): { receipt: ResidentMeshReceipt; sha256: string } {
	if (typeof raw !== "string" || !raw.length || Buffer.byteLength(raw) > RESIDENT_MESH_RECEIPT_MAX_BYTES)
		throw new Error("The retained mesh receipt exceeds the permitted size or has an invalid encoding.");
	const parsed = receiptSchema.safeParse(JSON.parse(raw));
	if (!parsed.success) throw new Error("The retained mesh receipt is invalid or incomplete.");
	const receipt = parsed.data;
	const { policy, ...identity } = expected;
	if (Object.entries(identity).some(([key, value]) => receipt[key as keyof ReceiptIdentity] !== value))
		throw new Error("The retained mesh receipt does not match the approved job and runtime.");
	const regions = new Map(receipt.regions.map(r => [r.name, r]));
	const patches = new Map(receipt.patches.map(p => [p.region + "/" + p.name, p]));
	const files = new Set(receipt.files.map(f => f.path));
	if (regions.size !== receipt.regions.length || patches.size !== receipt.patches.length || files.size !== receipt.files.length ||
		receipt.cells !== receipt.regions.reduce((n, row) => n + row.cells, 0) || receipt.meshBytes !== receipt.files.reduce((n, file) => n + file.bytes, 0) ||
		receipt.quality.regions.length !== regions.size || new Set(receipt.quality.regions.map(r => r.name)).size !== regions.size ||
		receipt.quality.regions.some(r => regions.get(r.name)?.cells !== r.cells) ||
		receipt.regions.some(r => r.min.some((lo, axis) => lo >= r.max[axis]) || !coreFiles.every(file => files.has(`constant/${r.name}/polyMesh/${file}`))) ||
		receipt.patches.some(p => !regions.has(p.region)))
		throw new Error("The retained mesh receipt has inconsistent counts or files.");
	for (const file of files) {
		const [, name, entry] = /^constant\/([A-Za-z_]\w*)\/polyMesh\/([A-Za-z]+)$/.exec(file) ?? [];
		if (!regions.has(name) || !meshFiles.has(entry)) throw new Error("The retained mesh contains an unexpected file.");
	}
	const paired = new Set<string>();
	for (const { regions: [a, b], faces } of receipt.interfaces) {
		const names = [`${a}/${a}_to_${b}`, `${b}/${b}_to_${a}`];
		if (a === b || names.some(name => paired.has(name) || patches.get(name)?.type !== "mappedWall" || patches.get(name)?.faces !== faces))
			throw new Error("The retained mesh has inconsistent interface evidence.");
		names.forEach(name => paired.add(name));
	}
	if (receipt.patches.some(p => p.type === "mappedWall" && !paired.has(p.region + "/" + p.name)))
		throw new Error("The retained mesh has an unpaired mapped boundary.");
	if (policy) checkPolicy(receipt, policy);
	return { receipt, sha256: createHash("sha256").update(raw).digest("hex") };
}
