/** Real small STEP evidence, with no production CAD, meshing or solver calls. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { parseGeometryProbe } from "../src/engine/cad/diagnostics.ts";

const root = resolve(import.meta.dirname, "..");
const envScript = process.env.THERMAL_GMSH_ENV ?? join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
if (!existsSync(envScript)) throw new Error("This test requires the installed gmsh runtime.");
const dir = mkdtempSync(join(tmpdir(), "thermal-geometry-evidence-"));
const file = join(dir, "analytic.step");
const digest = () => createHash("sha256").update(readFileSync(file)).digest("hex");
const worker = new GeometryWorker(envScript);
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-4 * Math.max(1, expected), `${actual} != ${expected}`);
try {
	execFileSync("bash", ["-c", '. "$1"; exec "${GMSH_PYTHON:-python3}" -I -B "$2" "$3"', "fixture", envScript, join(root, "scripts/dev/geometry-evidence-fixtures.py"), file], { stdio: "pipe" });
	const before = digest();
	const result = await worker.probe({ file, sections: [{ axis: "x", positionMm: 5 }, { axis: "y", positionMm: 10 }, { axis: "z", positionMm: 15 }, { axis: "z", positionMm: 5 }] }, dir);
	assert.equal(result.totals.bodies, 2, JSON.stringify(result.bodies));
	const box = result.bodies.find(b => Math.abs(b.volumeMm3 - 6000) < 1)!;
	assert.ok(box); close(box.bboxMinExtentMm, 10); assert.equal(box.faceCount, 6); assert.equal(box.boundaryShellCount, 1);
	const hollow = result.bodies.find(b => b.index !== box.index)!;
	assert.equal(hollow.boundaryShellCount, 2, "closed cavity adds a boundary shell, not a second solid");
	close(hollow.volumeMm3, 1000 - 4 / 3 * Math.PI * 8);
	const section = (axis: string, pos: number, body: number) => result.sections.find(s => s.axis === axis && s.positionMm === pos && s.bodyIndex === body)!;
	close(section("x", 5, box.index).areaMm2, 600); close(section("y", 10, box.index).areaMm2, 300); close(section("z", 15, box.index).areaMm2, 200);
	close(section("z", 5, hollow.index).areaMm2, 100 - Math.PI * 4);
	assert.equal(section("z", 15, hollow.index).areaMm2, 0);
	assert.equal(result.source.sha256, before); assert.equal(digest(), before);
	assert.ok(result.limitations.some(v => /not local wall thickness/.test(v)));
	const selected = await worker.probe({ file, bodyIndices: [box.index] }, dir);
	assert.equal(selected.bodies.length, 1); assert.equal(selected.limits.bodiesTruncated, true);
	const edge = await worker.probe({ file, bodyIndices: [box.index], sections: [{ axis: "z", positionMm: 0 }] }, dir);
	close(edge.sections[0].areaMm2, 200); close(edge.bodies[0].volumeMm3, 6000);
	console.log("ok  analytic x/y/z sections, cavity topology, bounded selection and source provenance");
	await assert.rejects(worker.probe({ file, sections: Array.from({ length: 13 }, () => ({ axis: "z", positionMm: 2 })) }, dir), /At most/);
	await assert.rejects(worker.probe({ file, sections: [{ axis: "z", positionMm: NaN }] }, dir), /finite/);
	await assert.rejects(worker.probe({ file, bodyIndices: [999] }, dir), /does not exist/);
	await assert.rejects(worker.probe({ file }, dir, { timeoutMs: NaN }), /positive finite/);
	const controller = new AbortController(); controller.abort();
	await assert.rejects(worker.probe({ file }, dir, { signal: controller.signal }), /Stopped/);
	await assert.rejects(worker.probe({ file }, dir, { timeoutMs: 1 }), /timed out/);
	const during = new AbortController(); const pending = worker.probe({ file }, dir, { signal: during.signal }); setTimeout(() => during.abort(), 5);
	await assert.rejects(pending, /Stopped/);
	assert.equal(digest(), before);
	assert.throws(() => parseGeometryProbe({ ...result, bodies: [{ ...box, volumeMm3: "invalid" }] }), /Malformed/);
	for (const signed of [0, -1e-23]) {
		const measured = parseGeometryProbe({ ...selected, bodies: [{ ...selected.bodies[0], volumeMm3: signed }] });
		assert.equal(measured.bodies[0].volumeMm3, signed, "Diagnostic signed measurements must not be converted to abs or hidden as a schema error.");
	}
	assert.throws(() => parseGeometryProbe({ ...result, sections: [{ ...result.sections[0], bodyIndex: 999 }] }), /Malformed/);
	assert.equal(JSON.stringify(parseGeometryProbe({ ...result, internalPath: "/private/secret-fixture", source: { ...result.source, internalPath: "/private/secret-fixture" } })).includes("secret-fixture"), false);
	const fakeScript = join(dir, "malformed.py");
	writeFileSync(fakeScript, 'import json,sys\nj=json.load(open(sys.argv[2]))\njson.dump({"requestId":j["requestId"],"ok":True,"result":({"bodies":2,"cacheHit":True} if sys.argv[1]=="prepare" else {"schemaVersion":1})},open(j["out"],"w"))\n');
	await assert.rejects(new GeometryWorker(envScript, { script: fakeScript }).probe({ file }, dir), /Malformed/);
	writeFileSync(fakeScript, 'import json,sys\nj=json.load(open(sys.argv[2]))\njson.dump({"requestId":j["requestId"],"ok":True,"result":({"bodies":2,"cacheHit":True} if sys.argv[1]=="prepare" else "x"*(2*1024*1024))},open(j["out"],"w"))\n');
	await assert.rejects(new GeometryWorker(envScript, { script: fakeScript }).probe({ file }, dir), /2 MiB/);
	console.log("ok  invalid input/output, timeout and cancellation rejected; STEP unchanged");
} finally { rmSync(dir, { recursive: true, force: true }); }
