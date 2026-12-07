import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { cadRevisionFile, maxCadCandidateBodies, type CadRevision } from "../../../collaboration/cad.ts";
import { automaticStepOf, stepBytesMatch } from "../../../collaboration/step-artifact.ts";
import type { CandidateResult, FingerprintBasis } from "../../../collaboration/contracts.ts";
import type { Engines } from "../../../engine/engines.ts";
import { readCandidateStep, writeNewStep } from "../../../engine/cad/candidate-file.ts";
import { inspectBrowserStepFile } from "../../../engine/cad/browser-candidate-file.ts";
import { projectGeometryDirectory, projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { GeometrySplitApplied } from "../../../engine/cad/revisions.ts";
import type { InspectResult } from "../../../engine/cad/inspection-result.ts";
import type { GeometryProbeResult } from "../../../engine/cad/diagnostics.ts";
import { cadContacts } from "../../../collaboration/cad-mapping.ts";

export type CadEngine = Pick<Engines, "inspectCadInventory" | "probeCadTopology" | "previewGeometrySplit" | "applyGeometrySplit">;
const operationTimeout = 60_000;
const minFeatureMm = 0.01;

export function originalStep(basis: FingerprintBasis) {
	const geometry = basis.draft.geometry;
	if (!geometry || typeof geometry !== "object" || Array.isArray(geometry) || geometry.kind !== "cad" ||
		geometry.format !== "step" || typeof geometry.file !== "string" || basis.cadFiles.length !== 1) return undefined;
	return { file: geometry.file, sha256: basis.cadFiles[0].contentHash };
}

export function saveOriginalStep(projectDir: string, source: NonNullable<ReturnType<typeof originalStep>>, destination: string) {
	const file = projectStepFile(projectDir, source.file);
	const { bytes } = readCandidateStep(file, source);
	writeNewStep(destination, bytes);
}

function inspectedBoxes(
	inventory: InspectResult, topology: GeometryProbeResult, artifact: Pick<ReturnType<typeof readCandidateStep>, "sizeBytes" | "sha256" | "units">,
): CadRevision["bodies"] {
	if (inventory.geometryIssues?.length) {
		const first = inventory.geometryIssues[0];
		throw new Error(`Non-positive signed CAD volume: '${first.cadName}' has ${first.volumeMm3} mm³.`);
	}
	if (inventory.overlapCheck?.complete !== true) {
		throw new Error(`STEP overlap checking is incomplete: ${inventory.overlapCheck?.reason ?? "No complete result is available."}`);
	}
	if (inventory.overlaps.length) {
		const first = inventory.overlaps[0];
		throw new Error(`'${first.a}' and '${first.b}' overlap by ${first.volumeMm3} mm³.`);
	}
	if (inventory.lengthUnit !== artifact.units || topology.source.lengthUnit !== artifact.units ||
		topology.source.sha256 !== artifact.sha256 || topology.source.sizeBytes !== artifact.sizeBytes) {
		throw new Error("The inspected STEP units or file identity do not match the candidate.");
	}
	if (inventory.bodies.length < 1 || inventory.bodies.length > maxCadCandidateBodies ||
		topology.totals.bodies !== inventory.bodies.length || topology.limits.bodiesTruncated) {
		throw new Error(`This CAD handoff accepts one to ${maxCadCandidateBodies} fully inspected rectangular solids.`);
	}
	const names = new Set<string>();
	const bodies: CadRevision["bodies"] = inventory.bodies.map(body => {
		const { cadName, minMm, maxMm, volumeMm3, thinnestMm } = body;
		if (!cadName.trim() || cadName.length > 240 || /[\x00-\x1f\x7f*]/.test(cadName) || names.has(cadName)) {
			throw new Error("Every solid must have a distinct, exact CAD name without wildcard characters.");
		}
		names.add(cadName);
		const evidence = topology.bodies.find(item => item.index === body.index);
		const extents = maxMm.map((coordinate, axis) => coordinate - minMm[axis]);
		const boxVolume = extents.reduce((product, extent) => product * extent, 1);
		if (!body.boxShaped || !evidence || evidence.cadName !== cadName || evidence.faceCount !== 6 || evidence.boundaryShellCount !== 1 ||
			!Number.isFinite(boxVolume) || !Number.isFinite(volumeMm3) || volumeMm3 <= 0 || Math.abs(boxVolume - volumeMm3) > boxVolume * 1e-7) {
			throw new Error(`'${cadName}' is not an inspected six-face rectangular solid. Re-export with planar box faces.`);
		}
		if (thinnestMm < minFeatureMm) throw new Error(`'${cadName}' is smaller than the ${minFeatureMm} mm minimum extent for this CAD handoff.`);
		return { cadName, minMm, maxMm, volumeMm3, thinnestMm, boxShaped: true };
	});
	const featureTolerance = 1e-9 * Math.max(...bodies.flatMap(body => body.maxMm.map((v, axis) => v - body.minMm[axis])));
	for (let axis = 0; axis < 3; axis++) {
		const coordinates = bodies.flatMap(body => [body.minMm[axis], body.maxMm[axis]]).sort((a, b) => a - b);
		const span = coordinates.at(-1)! - coordinates[0];
		const tolerance = Math.max(featureTolerance, 1e-9 * span);
		if (coordinates.some((value, index) => index > 0 && value - coordinates[index - 1] > tolerance &&
			value - coordinates[index - 1] < minFeatureMm)) {
			throw new Error(`The candidate has a gap or offset smaller than ${minFeatureMm} mm. Review the exported model dimensions.`);
		}
	}
	cadContacts(bodies); // Reject overlapping bounds that are significant to the rectilinear mesher.
	return bodies;
}

function syncPath(path: string, directory = false) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0));
	try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Work in a disposable project-owned folder; expose a revision only after fresh local CAD checks. */
export async function inspectCadCandidate(options: {
	projectDir: string;
	candidate: CandidateResult;
	basis: FingerprintBasis;
	engine: CadEngine;
	pickedFile?: string;
	receivedStep?: Buffer;
	browserStep?: string;
	assertCurrent(): void;
}): Promise<CadRevision> {
	const { projectDir, candidate, basis, engine, pickedFile, receivedStep, browserStep, assertCurrent } = options;
	if (candidate.proposal.kind !== "cad") throw new Error("Choose a CAD candidate.");
	const { cad } = candidate.proposal;
	const source = originalStep(basis);
	const file = cadRevisionFile(candidate);
	const folder = posix.dirname(file);
	const parent = projectGeometryDirectory(projectDir, posix.dirname(folder));
	const final = join(parent, posix.basename(folder));
	const work = join(parent, `.stage-${randomUUID()}`);
	const staged = join(work, "revision.step");
	const stagedRel = relative(projectDir, staged);
	const opts = { timeoutMs: operationTimeout, prepareTimeoutMs: operationTimeout };
	mkdirSync(work, { mode: 0o700 });
	try {
		assertCurrent();
		if (existsSync(final)) throw new Error("This candidate already has a saved STEP. Refresh it, or submit a new candidate if validation did not finish.");
		let split: GeometrySplitApplied | undefined;
		let browserArtifact: Awaited<ReturnType<typeof inspectBrowserStepFile>> | undefined;
		if (cad.kind === "downloadedStep") {
			if (cad.browserJob) {
				if (!browserStep || pickedFile || receivedStep) throw new Error("The retained browser STEP is unavailable.");
				browserArtifact = await inspectBrowserStepFile(browserStep, cad, staged);
				assertCurrent();
			} else if (automaticStepOf(candidate.proposal)) {
				if (pickedFile || !receivedStep || !stepBytesMatch(receivedStep, cad)) {
					throw new Error("The automatically received STEP is missing or no longer matches its receipt.");
				}
				writeNewStep(staged, receivedStep);
			} else {
				if (!pickedFile || receivedStep) throw new Error("Select the downloaded file through Manual import.");
				const imported = readCandidateStep(pickedFile, cad);
				if (imported.sha256 === source?.sha256) throw new Error("The selected STEP is identical to the original. Choose a new revision.");
				writeNewStep(staged, imported.bytes);
			}
		} else {
			if (pickedFile || receivedStep || !source) throw new Error("Set the original STEP in the task before validating a plane split.");
			const original = readCandidateStep(projectStepFile(projectDir, source.file), source);
			const sourceInventory = await engine.inspectCadInventory(source.file, opts);
			assertCurrent();
			if (sourceInventory.bodies.length >= maxCadCandidateBodies) {
				throw new Error(`A split must produce at most ${maxCadCandidateBodies} rectangular solids.`);
			}
			const sourceTopology = await engine.probeCadTopology(source.file, opts);
			inspectedBoxes(sourceInventory, sourceTopology, original);
			assertCurrent();
			const { axis, positionMm, bodyIndices } = cad;
			const preview = await engine.previewGeometrySplit({ file: source.file, axis, positionMm, ...(bodyIndices ? { bodyIndices } : {}) }, opts);
			assertCurrent();
			if (preview.source.sha256 !== source.sha256 || preview.after.bodies > maxCadCandidateBodies ||
				preview.before.bodies !== sourceInventory.bodies.length || preview.pieces.some(piece => piece.volumeMm3 <= 0)) {
				throw new Error("The proposed split changed the source identity or exceeds the rectangular solid limits.");
			}
			split = await engine.applyGeometrySplit({ previewId: preview.previewId, sourceSha256: source.sha256, outputFile: stagedRel }, opts);
		}
		const artifact = browserArtifact ?? readCandidateStep(staged, split ? { sha256: split.outputSha256 } : cad.kind === "downloadedStep" ? cad : undefined);
		const inventory = await engine.inspectCadInventory(stagedRel, opts);
		assertCurrent();
		if (inventory.bodies.length > maxCadCandidateBodies) throw new Error(`A candidate may contain at most ${maxCadCandidateBodies} solids.`);
		const topology = await engine.probeCadTopology(stagedRel, opts);
		const bodies = inspectedBoxes(inventory, topology, artifact);
		if (split && (split.after.bodies !== bodies.length ||
			Math.abs(topology.totals.volumeMm3 - split.after.volumeMm3) > split.after.volumeMm3 * 1e-7)) {
			throw new Error("The new STEP did not preserve the measured split body count and total volume.");
		}
		assertCurrent();
		if (browserArtifact) await inspectBrowserStepFile(staged, artifact);
		else readCandidateStep(staged, artifact);
		assertCurrent();
		chmodSync(staged, 0o400);
		syncPath(staged);
		if (split) {
			const sidecar = `${staged}.revision.json`;
			if (!lstatSync(sidecar).isFile()) throw new Error("The split did not save its provenance.");
			chmodSync(sidecar, 0o400);
			syncPath(sidecar);
		}
		syncPath(work, true);
		if (existsSync(final)) throw new Error("This candidate already has a saved STEP. No file was overwritten.");
		renameSync(work, final);
		syncPath(parent, true);
		return {
			kind: "cadRevision", file, sha256: artifact.sha256, sizeBytes: artifact.sizeBytes, units: artifact.units,
			source: cad.kind, testedPairs: inventory.overlapCheck!.testedPairs, bodies,
			...(split ? { sourceSha256: split.source.sha256, sourceBodyCount: split.before.bodies,
				volumeRelativeDifference: split.volumeRelativeDifference } : {}),
		};
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** Native dialog tickets are in memory and bound to the exact local result and baseline. */
export function cadPickerTickets(now = Date.now) {
	const tickets = new Map<string, { key: string; expires: number }>();
	return {
		issue(key: string): string {
			for (const [id, ticket] of tickets) if (ticket.expires <= now()) tickets.delete(id);
			if (tickets.size >= 8) throw new Error("Close the other STEP import dialog before trying again.");
			const id = randomUUID();
			tickets.set(id, { key, expires: now() + 5 * 60 * 1000 });
			return id;
		},
		consume(id: string, key: string): void {
			const ticket = tickets.get(id);
			tickets.delete(id);
			if (!ticket || ticket.key !== key || ticket.expires <= now()) {
				throw new Error("The STEP import ticket expired or the task changed. Refresh the candidate and try again.");
			}
		},
		cancel(id: string): void { tickets.delete(id); },
	};
}
