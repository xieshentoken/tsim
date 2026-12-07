import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { AttachmentStore } from "../../../agent/attachments/store.ts";
import {
	CollaborationError, draftInput, fingerprintBasis, maxExcerptCharacters, schemaVersion,
	type DraftInput, type FingerprintBasis,
} from "../../../collaboration/contracts.ts";
import { maxBrowserStepBytes, maxBrowserStepMiB } from "../../../collaboration/cad.ts";
import { checkJson, hashJson } from "../../../collaboration/json.ts";
import { LIBRARY } from "../../../spec/library.ts";
import { draftConstants, entry, object } from "../../../collaboration/validation/targets.ts";
import type { CollaborationOptions, CollaborationSelection } from "../../shared/collaboration.ts";

type Draft = FingerprintBasis["draft"];
type Shared = DraftInput["shared"];
type Setting = Shared["settings"][number];
type Reference = Shared["references"][number];

const safeId = (id: unknown): id is string =>
	typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) && !["__proto__", "constructor", "prototype"].includes(id);
const boundedText = (value: string) => value.trim().slice(0, 240);
const builtin = (id: string) => LIBRARY.find(item => item.id === id)?.material;
const attachmentPath = (projectDir: string, taskId: string) => join(projectDir, ".thermal", "attachments", taskId);
const settingId = (setting: Setting) => setting.kind === "heatSourcePower" ? setting.heatSourceId
	: setting.kind === "boundaryTemperature" ? setting.boundaryId : setting.slotId;
const settingKey = (kind: Setting["kind"], id: string) => `${kind}:${id}`;

function uniqueSettings(draft: Draft): Setting[] {
	const settings: Setting[] = [];
	const sources = Array.isArray(draft.heatSources) ? draft.heatSources : [];
	for (const source of sources) {
		const record = object(source);
		if (safeId(record?.id) && typeof record.powerW === "number") {
			settings.push({ kind: "heatSourcePower", heatSourceId: record.id, powerW: record.powerW });
		}
	}
	const boundaries = Array.isArray(draft.boundaries) ? draft.boundaries : [];
	for (const boundary of boundaries) {
		const record = object(boundary);
		const condition = object(record?.condition);
		if (safeId(record?.id) && (condition?.kind === "inlet" || condition?.kind === "fixedTemperature") && typeof condition.temperatureC === "number") {
			settings.push({ kind: "boundaryTemperature", boundaryId: record.id, condition: condition.kind, temperatureC: condition.temperatureC });
		}
	}
	for (const [slotId, material] of Object.entries(object(draft.materials) ?? {})) {
		if (!safeId(slotId) || !draftConstants(material)) continue;
		const source = object(object(material)?.source);
		const sourceId = source?.kind === "library" && safeId(source.libraryId) && builtin(source.libraryId) ? source.libraryId : slotId;
		settings.push({ kind: "materialSlot", slotId, materialId: sourceId });
	}
	const keyCounts = new Map<string, number>();
	for (const setting of settings) {
		const key = settingKey(setting.kind, settingId(setting));
		keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
	}
	return settings.filter(setting => keyCounts.get(settingKey(setting.kind, settingId(setting))) === 1);
}

function selectableMaterials(draft: Draft): Shared["materials"] {
	return Object.entries(object(draft.materials) ?? {}).flatMap(([slotId, value]) => {
		const name = object(value)?.name;
		const values = draftConstants(value);
		return safeId(slotId) && typeof name === "string" && name.trim() && values
			? [{ slotId, name: boundedText(name), ...values }]
			: [];
	});
}

export function shareOptions(projectDir: string, taskId: string, draft: Draft): CollaborationOptions {
	const references = existsSync(attachmentPath(projectDir, taskId)) ? new AttachmentStore(projectDir, taskId).list().attachments : [];
	return {
		settings: uniqueSettings(draft).map(setting => {
			const id = settingId(setting);
			switch (setting.kind) {
				case "heatSourcePower": return { kind: setting.kind, id, label: `Heat source ${id}`, value: `${setting.powerW} W` };
				case "boundaryTemperature": return { kind: setting.kind, id, label: `${setting.condition === "inlet" ? "Inlet" : "Fixed temperature"} ${id}`, value: `${setting.temperatureC} °C` };
				case "materialSlot": return { kind: setting.kind, id, label: `Material slot ${id}`, value: setting.materialId };
			}
		}),
		materials: selectableMaterials(draft).map(({ slotId, name }) => ({ id: slotId, name })),
		references: references.filter(item => item.characters > 0),
	};
}

function lookupSelection<T>(selection: readonly string[], available: ReadonlyMap<string, T>): T[] {
	if (new Set(selection).size !== selection.length) throw new CollaborationError("VALIDATION_FAILED");
	return selection.map(id => {
		const match = available.get(id);
		if (!match) throw new CollaborationError("NOT_SHARED");
		return match;
	});
}

function readReference(
	store: AttachmentStore, { id, startCharacter, maxCharacters }: CollaborationSelection["references"][number],
): Reference {
	const result = store.collaborationExcerpt(id, startCharacter, maxCharacters);
	if (!result.text.trim() || result.text.length > maxExcerptCharacters) throw new Error("Choose a range that contains attachment text.");
	const location = `Characters ${startCharacter + 1}–${startCharacter + result.text.length}`;
	const title = boundedText(result.attachment.name);
	const contentHash = hashJson({ title, source: result.sourceHash, extraction: result.textHash, location, text: result.text });
	return { referenceId: id, title, contentHash, excerpts: [{ location, text: result.text }] };
}

export function selectedDraft(projectDir: string, draft: Draft, selection: CollaborationSelection): DraftInput {
	const settings = uniqueSettings(draft);
	const materials = selectableMaterials(draft);
	if (new Set(selection.references.map(item => item.id)).size !== selection.references.length) throw new CollaborationError("VALIDATION_FAILED");
	const references = selection.references.length ? new AttachmentStore(projectDir, selection.target.taskId) : undefined;
	return checkJson(draftInput, {
		schemaVersion, kind: selection.kind, instructions: selection.instructions.trim(),
		shared: {
			settings: lookupSelection(selection.settings.map(setting => settingKey(setting.kind, setting.id)),
				new Map(settings.map(setting => [settingKey(setting.kind, settingId(setting)), setting]))),
			materials: lookupSelection(selection.materialIds, new Map(materials.map(material => [material.slotId, material]))),
			references: references ? selection.references.map(item => readReference(references, item)) : [],
		},
	});
}

function selectedReferences(projectDir: string, taskId: string, shared: Shared): FingerprintBasis["selectedReferences"] {
	if (!shared.references.length) return [];
	try {
		if (!existsSync(attachmentPath(projectDir, taskId))) throw new Error("The task's attachments are missing.");
		const store = new AttachmentStore(projectDir, taskId);
		return shared.references.map(reference => {
			const match = reference.excerpts.length === 1 && /^Characters ([1-9]\d*)–([1-9]\d*)$/.exec(reference.excerpts[0].location ?? "");
			if (!match) throw new Error("Unknown saved excerpt location.");
			const startCharacter = Number(match[1]) - 1;
			const { contentHash } = readReference(store, {
				id: reference.referenceId, startCharacter, maxCharacters: Number(match[2]) - startCharacter,
			});
			return { referenceId: reference.referenceId, contentHash };
		});
	} catch (error) { throw new CollaborationError("REVISION_CONFLICT", { cause: error }); }
}


/** Hash the task's single CAD input, without reading or naming it in the shared request. */
function cadFiles(projectDir: string, draft: Draft): FingerprintBasis["cadFiles"] {
	const geometry = object(draft.geometry);
	if (geometry?.kind !== "cad" || geometry.file === undefined) return [];
	if (typeof geometry.file !== "string" || !/\.(step|stp|stl)$/i.test(geometry.file)) {
		throw new Error("The task's CAD input must be a project STEP or STL file.");
	}
	try {
		const file = resolve(projectDir, geometry.file);
		const local = relative(projectDir, file);
		if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep) || realpathSync(file) !== file) {
			throw new Error("CAD input is outside the project or linked.");
		}
		const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const before = fstatSync(fd, { bigint: true });
			if (!before.isFile() || before.nlink !== 1n || before.size < 1n) throw new Error("Invalid CAD input.");
			if (before.size > BigInt(maxBrowserStepBytes)) throw new Error("The CAD input exceeds the collaboration size limit.");
			const sha = createHash("sha256");
			const buffer = Buffer.allocUnsafe(64 * 1024);
			let bytes = 0;
			while (true) {
				const count = readSync(fd, buffer, 0, buffer.length, null);
				if (!count) break;
				bytes += count;
				if (bytes > maxBrowserStepBytes) throw new Error("The CAD input grew beyond the collaboration size limit.");
				sha.update(buffer.subarray(0, count));
			}
			const after = fstatSync(fd, { bigint: true });
			const visible = lstatSync(file, { bigint: true });
			if (before.size !== BigInt(bytes) || before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
				before.ctimeNs !== after.ctimeNs || after.dev !== visible.dev || after.ino !== visible.ino ||
				after.ctimeNs !== visible.ctimeNs || realpathSync(file) !== file) throw new Error("The CAD input changed while reading.");
			return [{ fileId: hashJson(local), contentHash: sha.digest("hex") }];
		} finally { closeSync(fd); }
	} catch (error) {
		throw new Error(`The task's CAD input is missing, linked, changed while reading, or exceeds ${maxBrowserStepMiB} MiB.`, { cause: error });
	}
}

function relatedMaterials(draft: Draft, shared: Shared): FingerprintBasis["relatedMaterials"] {
	// A slot's recorded library source can be shared by selecting that slot. Other library IDs are never looked up.
	return Object.fromEntries(shared.settings.flatMap(setting => {
		if (setting.kind !== "materialSlot" || setting.materialId === setting.slotId) return [];
		const source = object(object(entry(draft.materials, setting.slotId))?.source);
		if (source?.kind !== "library" || source.libraryId !== setting.materialId) return [];
		const material = builtin(setting.materialId);
		return material ? [[setting.materialId, material]] : [];
	}));
}

export function replaceDraft(basis: FingerprintBasis, updated: Record<string, unknown>, shared: Shared): FingerprintBasis {
	const { draft } = checkJson(fingerprintBasis, { ...basis, draft: updated });
	return checkJson(fingerprintBasis, { ...basis, draft, relatedMaterials: relatedMaterials(draft, shared) });
}

export function currentBasis(projectDir: string, taskId: string, draft: Draft, shared: Shared): FingerprintBasis {
	return checkJson(fingerprintBasis, {
		draft, relatedMaterials: relatedMaterials(draft, shared), cadFiles: cadFiles(projectDir, draft),
		modelMapping: { geometry: draft.geometry ?? null, fluidDomain: draft.fluidDomain ?? null },
		selectedReferences: selectedReferences(projectDir, taskId, shared),
	});
}
