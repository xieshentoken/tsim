import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { relative } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { GeometryWorkerError } from "./worker-process.ts";

const tag = Type.Integer({ minimum: 1, maximum: 0x7fffffff });
const xyz = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
const bounds = Type.Tuple([Type.Number(), Type.Number(), Type.Number(), Type.Number(), Type.Number(), Type.Number()]);
const arc = Type.Object({ tag, lengthMm: Type.Number({ exclusiveMinimum: 0 }) });
const surface = Type.Object({
	tag, boundsMm: bounds, centroidMm: xyz, areaMm2: Type.Number({ minimum: 0 }),
	elementCount: Type.Integer({ minimum: 0 }), nodeCount: Type.Integer({ minimum: 0 }),
	region: Type.Optional(Type.String({ maxLength: 120 })), projectedPort: Type.Optional(Type.String({ maxLength: 120 })),
	adjacentRegions: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 2 })),
	twoShortArcs: Type.Optional(Type.Tuple([arc, arc])),
});
const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const evidence = Type.Object({
	sourceSha256: digest,
	log: Type.Optional(Type.Object({ sha256: digest, bytes: Type.Integer({ minimum: 0, maximum: 2 * 1024 * 1024 }), truncated: Type.Boolean() })),
	messages: Type.Optional(Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 16 })),
	entities: Type.Optional(Type.Array(Type.Object({ dim: Type.Integer({ minimum: 0, maximum: 3 }), tag, boundsMm: bounds }), { maxItems: 16 })),
	nodes: Type.Optional(Type.Array(Type.Object({ tag: Type.Integer({ minimum: 1 }), xyzMm: xyz }), { maxItems: 16 })),
	surfaces: Type.Optional(Type.Array(surface, { maxItems: 16 })),
	surfacesTruncated: Type.Optional(Type.Boolean()),
	captureError: Type.Optional(Type.String({ maxLength: 1000 })),
});

type NativeEvidence = Static<typeof evidence>;
type FailureSurface = Static<typeof surface>;
export type GmshFailureEvidence = Omit<NativeEvidence, "log"> & {
	command: "extrude" | "mesh";
	log?: NonNullable<NativeEvidence["log"]> & { file: string };
};

export type GmshRefinementTarget = FailureSurface & { twoShortArcs: [Static<typeof arc>, Static<typeof arc>] };
export interface GmshLocalRefinement {
	sourceSha256: string;
	surfaces: GmshRefinementTarget[];
}

export function isGmshRefinementTarget(row: unknown): row is GmshRefinementTarget {
	return Value.Check(surface, row) && row.nodeCount === 2 && row.elementCount === 0 && row.areaMm2 > 0 &&
		!!row.region && !!row.twoShortArcs && row.twoShortArcs[0].tag < row.twoShortArcs[1].tag;
}

export function readGmshFailure(error: GeometryWorkerError, projectDir: string, sourceSha256?: string): GmshFailureEvidence | undefined {
	if (error.command !== "mesh" && error.command !== "extrude") return;
	const raw = error.details.gmshFailure;
	if (!Value.Check(evidence, raw) || raw.sourceSha256 !== sourceSha256) return;
	const { log, ...details } = raw;
	const result: GmshFailureEvidence = { ...details, command: error.command };
	if (!log) return result;
	const nativeLog = error.jobFile.replace(/\.job\.json$/, ".out.gmsh.log");
	const file = relative(projectDir, nativeLog);
	try {
		if (!/^\.thermal\/geometry\/(mesh|extrude)-[a-zA-Z0-9]+\/\1\.out\.gmsh\.log$/.test(file) ||
			realpathSync(nativeLog) !== nativeLog) throw new Error("The Gmsh log path changed.");
		const fd = openSync(nativeLog, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || stat.size !== log.bytes ||
				createHash("sha256").update(readFileSync(fd)).digest("hex") !== log.sha256) throw new Error("The Gmsh log could not be verified.");
		} finally { closeSync(fd); }
		return { ...result, log: { ...log, file } };
	} catch (problem) {
		return { ...result, captureError: [result.captureError, problem instanceof Error ? problem.message : String(problem)].filter(Boolean).join(" ") };
	}
}
