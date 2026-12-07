/** Immutable ZIP/folder import and sent-only member tools. No model or solver calls. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import JSZip from "jszip";
import ExcelJS from "exceljs";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { inspectPackageZip } from "../src/agent/attachments/package-zip.ts";
import { attachmentTools } from "../src/agent/attachments/tools.ts";
import { savedAttachments, attachmentNote, promptHash } from "../src/app/main/attachment-prompt.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-package-test-"))), source = join(root, "sources"), project = join(root, "project");
mkdirSync(source);
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const zip = new JSZip(), text = "部件🔧,k W/(m·K)\n铜,398\n".repeat(2500);
zip.file("资料/long.csv", text); zip.file("README.md", "# Material reference\nCopper at room temperature.\n");
zip.file("case/constant/thermophysicalProperties", "FoamFile { version 2.0; }\n");
zip.file("CAD/part.STEP", "ISO-10303-21;\nEND-ISO-10303-21;\n");
zip.file("scripts/do-not-run.sh", `touch '${join(root, "MUST-NOT-EXIST")}'`);
zip.file("nested.zip", Buffer.from([0x50, 0x4b, 0, 0])); zip.file("empty", "");
const workbook = new ExcelJS.Workbook(); workbook.addWorksheet("材料").addRows([["Material", "k W/(m·K)"], ["铜", 398]]);
zip.file("材料.xlsx", await workbook.xlsx.writeBuffer());
const archive = join(source, "assembly.zip"), data = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }); writeFileSync(archive, data);
let store = new AttachmentStore(project, "task-a");
const imported = await store.import([archive]); assert.deepEqual(imported.errors, []);
const item = imported.attachments[0]!; assert.equal(item.collection?.files, 8);
assert.equal(hash(readFileSync(archive)), hash(data));
assert.throws(() => store.listFiles(item.id), /not been sent/);
await assert.rejects(store.readFile(item.id, "README.md"), /not been sent/);
await store.prepare([item.id]); assert.throws(() => store.listFiles(item.id), /not been sent/);
store = new AttachmentStore(project, "task-a"); assert.deepEqual(store.list(), { taskId: "task-a", attachments: imported.attachments });
assert.equal((await store.import([archive])).attachments.length, 1);
store.markSent([item.id]); assert.throws(() => new AttachmentStore(project, "other").listFiles(item.id), /not been sent/);
assert.equal(store.listFiles(item.id, 0, 2).nextIndex, 2); assert.equal(store.listFiles(item.id, 0, 50, "CAD/").total, 1);
assert.throws(() => store.listFiles(item.id, -1), /Invalid/);
await assert.rejects(store.readFile(item.id, "../README.md"), /unsafe/);
await assert.rejects(store.readFile(item.id, "not-in-package"), /not in/);
let collected = "", start = 0;
for (;;) { const page = await store.readFile(item.id, "资料/long.csv", start, 4001); collected += page.text; if (page.nextCharacter === undefined) break; start = page.nextCharacter; }
assert.equal(collected, text);
assert.match((await store.readFile(item.id, "材料.xlsx")).text!, /398/);
assert.match((await store.readFile(item.id, "case/constant/thermophysicalProperties")).text!, /FoamFile/);
assert.equal((await store.readFile(item.id, "empty")).text, "");
const cad = await store.readFile(item.id, "CAD/part.STEP"); assert.equal(cad.readable, false); assert.equal(cad.file.sha256, hash("ISO-10303-21;\nEND-ISO-10303-21;\n")); assert.ok(existsSync(join(project, cad.projectFile)));
assert.deepEqual(await store.readSentSource(item.id, "CAD/part.STEP"), { name: "CAD/part.STEP", extension: "step", bytes: cad.file.bytes, sha256: cad.file.sha256, projectFile: cad.projectFile });
assert.equal((await store.readSentSource(item.id, "资料/long.csv")).text, text);
await assert.rejects(store.readSentSource(item.id), /exact file path/);
assert.equal((await store.readFile(item.id, "nested.zip")).readable, false);
assert.match((await store.readFile(item.id, "scripts/do-not-run.sh")).text!, /touch/); assert.ok(!existsSync(join(root, "MUST-NOT-EXIST")));
assert.match(attachmentNote([item]), /list_attachment_files/);
assert.equal(savedAttachments({ hash: promptHash("test"), files: store.listSent() })?.files[0]?.collection?.files, 8);
assert.ok(attachmentTools(store).some(t => t.name === "read_attachment_file"));
console.log("ok ZIP originals, directories, Chinese names, spreadsheets, extensionless text, full pagination, binary geometry, no script execution, sent-only scope and history");

const snapshot = join(project, ".thermal", "attachments", "task-a", `${item.id}.package`);
const folderStore = new AttachmentStore(project, "folders");
const folderImport = await folderStore.import([join(snapshot, "files")]); assert.deepEqual(folderImport.errors, []);
const folder = folderImport.attachments[0]!; folderStore.markSent([folder.id]);
assert.deepEqual(folderStore.listFiles(folder.id).files, store.listFiles(item.id).files);
writeFileSync(join(snapshot, "files", "README.md"), "changed");
await assert.rejects(store.readFile(item.id, "README.md"), /changed|hash/);
assert.match((await folderStore.readFile(folder.id, "README.md")).text!, /Material reference/);
const pending = new AttachmentStore(project, "remove"); const removable = (await pending.import([archive])).attachments[0]!; pending.remove(removable.id); assert.ok(existsSync(archive));
assert.equal(readdirSync(join(project, ".thermal", "attachments", "remove")).length, 1);
const linked = join(source, "linked"); mkdirSync(linked); symlinkSync(archive, join(linked, "escape.zip"));
const badStore = new AttachmentStore(project, "bad"); assert.match((await badStore.import([linked])).errors[0]!.message, /symbolic link/);
assert.equal(readdirSync(join(project, ".thermal", "attachments", "bad")).length, 0);
const collision = new JSZip(); collision.file("A.txt", "a"); collision.file("a.txt", "b"); const collisionData = await collision.generateAsync({ type: "nodebuffer" }); assert.throws(() => inspectPackageZip(collisionData), /colliding/);
const parentAlias = new JSZip(); parentAlias.file("Case/a.txt", "a", {createFolders:false}); parentAlias.file("case/b.txt", "b", {createFolders:false});
const aliasData = await parentAlias.generateAsync({type:"nodebuffer"}); assert.throws(() => inspectPackageZip(aliasData), /colliding/);
const recursive = new AttachmentStore(project, "recursive"); assert.match((await recursive.import([project])).errors[0]!.message, /itself/);
const one = new JSZip(); one.file("ok.txt", "test", { createFolders: false });
const plain = await one.generateAsync({ type: "nodebuffer", compression: "STORE" }), central = plain.indexOf(Buffer.from([0x50,0x4b,0x01,0x02]));
for (const name of ["../bad", "/badxx", "a\\bxxx", "C:xxxx"]) {
 const unsafe = Buffer.from(plain); unsafe.write(name, 30, 6); unsafe.write(name, central + 46, 6); assert.throws(() => inspectPackageZip(unsafe), /unsafe/);
}
const encrypted = Buffer.from(plain); encrypted.writeUInt16LE(1, central + 8); assert.throws(() => inspectPackageZip(encrypted), /Encrypted/);
const symlink = Buffer.from(plain); symlink.writeUInt32LE((0xa1ff * 65536) >>> 0, central + 38); assert.throws(() => inspectPackageZip(symlink), /links/);
const oversized = Buffer.from(plain); oversized.writeUInt32LE(512 * 1024 * 1024 + 1, central + 24); assert.throws(() => inspectPackageZip(oversized), /expansion/);
const corrupt = Buffer.from(plain); corrupt[36] = corrupt[36]! ^ 0xff; const corruptPath = join(source, "corrupt.zip"); writeFileSync(corruptPath, corrupt);
assert.match((await badStore.import([corruptPath])).errors[0]!.message, /CRC/);
const control = new AbortController(); const cancelled = badStore.import([archive], control.signal); setTimeout(() => control.abort(), 5); await assert.rejects(cancelled, /cancel|abort/i);
assert.equal(readdirSync(join(project, ".thermal", "attachments", "bad")).length, 0);
console.log("ok folder snapshot independence, removal, traversal, case collisions, links, encryption, expansion limit, CRC and cancellation cleanup");

const dist = join(root, "dist"); mkdirSync(dist); symlinkSync(join(import.meta.dirname, "..", "node_modules"), join(root, "node_modules"));
for (const [entry, file] of [["src/agent/attachments/store.ts", "store.mjs"], ["src/agent/attachments/package-worker.ts", "attachment-package-worker.mjs"], ["src/documents/worker.ts", "attachment-worker.mjs"]]) {
 await build({ entryPoints: [join(import.meta.dirname, "..", entry!)], outfile: join(dist, file!), bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent" });
}
const { AttachmentStore: BuiltStore } = await import(join(dist, "store.mjs"));
const built = new BuiltStore(project, "built"); const builtImport = await built.import([archive]); assert.deepEqual(builtImport.errors, []); const builtId = builtImport.attachments[0].id;
built.markSent([builtId]); assert.match((await built.readFile(builtId, "材料.xlsx")).text, /398/);
console.log("ok relocated bundled package worker and nested document worker");
rmSync(root, { recursive: true, force: true });
