/** Small real native mesh/T ZIPs shared by engine and backend acceptance tests. */
import { createHash } from "node:crypto";
import JSZip from "jszip";
import { stable } from "../../src/engine/export/snapshot.ts";
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const header = (object: string, kind: string) => `FoamFile\n{ version 2.0; format ascii; class ${kind}; object ${object}; }\n`;
export function checkpointFixture(iteration = 1) {
	const grid = new JSZip(), checkpoint = new JSZip();
	const inputs = new Map<string, string>(), fields = new Map<string, string>();
	const regions = [{ name: "solid_a", kind: "solid", cells: 2 }, { name: "air", kind: "fluid", cells: 2 }];
	for (const region of regions) {
		const prefix = `constant/${region.name}/polyMesh/`;
		inputs.set(prefix + "points", header("points", "vectorField") + "5\n(\n(0 0 0)\n(0.002 0 0)\n(0.001 0.0005 0)\n(0.002 0.002 0)\n(0 0.002 0)\n)\n");
		inputs.set(prefix + "faces", header("faces", "faceList") + "2\n(\n5(0 1 2 3 4)\n5(4 3 2 1 0)\n)\n");
		inputs.set(prefix + "owner", header("owner", "labelList") + "2\n(\n0\n1\n)\n");
		inputs.set(prefix + "boundary", header("boundary", "polyBoundaryMesh") + `2\n(\nwall {type mappedWall; nFaces 1; startFace 0; sampleRegion ${region.name === "air" ? "solid_a" : "air"};}\nouter {type wall; nFaces 1; startFace 1;}\n)\n`);
		fields.set(`${iteration}/${region.name}/T`, header("T", "volScalarField") + `dimensions [0 0 0 1 0 0 0];\ninternalField nonuniform List<scalar>\n2\n(\n300\n310\n)\n;\nboundaryField {wall {type fixedValue; value nonuniform List<scalar>\n1\n(\n${region.name === "air" ? 400 : 350}\n)\n;} outer {type zeroGradient;}}\n`);
	}
	inputs.set(".thermal/mesh.json", JSON.stringify({ cells: 4, regions }));
	const purpose = "independent-review-grid-computational-validation";
	inputs.set(".thermal/review-grid-validation.json", JSON.stringify({ purpose, sourceMeshSha256: "a".repeat(64), thermalSpecSha256: "b".repeat(64), sourceSha256: "d".repeat(64), formalResultAdoption: false }));
	inputs.set(".thermal/cad-source.json", JSON.stringify({ sha256: "d".repeat(64) }));
	const digestRows = (values: Map<string, string>) => [...values].map(([path, data]) => ({ path, bytes: Buffer.byteLength(data), sha256: sha(data), executable: false }));
	const files = digestRows(inputs);
	const base = { sourceMeshSha256: "a".repeat(64), specSha256: "b".repeat(64), purpose, files };
	const fingerprint = sha(stable(base));
	const manifest = JSON.stringify({ schemaVersion: 1, format: "thermal-review-grid-validation-v1", inputFingerprint: fingerprint, ...base });
	grid.file("validation-input-manifest.json", manifest);
	for (const [path, data] of inputs) grid.file(path, data, { createFolders: false });
	const cm = { schemaVersion: 1, format: "thermal-review-checkpoint-v1", latestTime: String(iteration), inputFingerprint: fingerprint, inputManifestSha256: sha(manifest), files: digestRows(fields) };
	checkpoint.file("checkpoint-manifest.json", JSON.stringify(cm));
	for (const [path, data] of fields) checkpoint.file(path, data, { createFolders: false });
	return {grid,checkpoint,inputs,fields,fingerprint,manifest,cm};
}
