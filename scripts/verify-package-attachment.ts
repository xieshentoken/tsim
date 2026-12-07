/** Explicit local acceptance of a user-selected ZIP. Never sends data to a model. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { attachmentTools } from "../src/agent/attachments/tools.ts";
const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("Usage: node scripts/verify-package-attachment.ts <ZIP> <new-evidence-directory>");
const source = realpathSync(input); mkdirSync(output, { recursive: true }); const root = realpathSync(output);
const sha = async (path: string) => { const hash = createHash("sha256"); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest("hex"); };
const originalHash = await sha(source), project = join(root, "project");
const store = new AttachmentStore(project, "zip-acceptance");
const began = Date.now(); const result = await store.import([source]); assert.deepEqual(result.errors, []);
const item = result.attachments[0]!; assert.equal(item.collection?.kind, "zip");
await store.prepare([item.id]); store.markSent([item.id]);
const snapshot = join(project, ".thermal", "attachments", "zip-acceptance", `${item.id}.package`);
assert.equal(await sha(join(snapshot, "archive.zip")), originalHash);
const manifest = JSON.parse(readFileSync(join(snapshot, "manifest.json"), "utf8"));
for (const file of manifest.files) assert.equal(await sha(join(snapshot, "files", file.path)), file.sha256, file.path);
const tools = attachmentTools(store) as ToolDefinition[];
const call = async (name: string, args: object) => (await tools.find(t => t.name === name)!.execute("local-acceptance", args, undefined, undefined, {} as never)).details as any;
const reads = [];
for (const ending of ["/README.md", "/mapping/materials.json", "/mapping/region_manifest.json", ".xlsx", "/thermophysicalProperties"]) {
 const file = manifest.files.find((f: {path:string}) => f.path.endsWith(ending));
 if (!file) { throw new Error(`Expected member missing: ${ending}`); }
 const page = await call("read_attachment_file", { id: item.id, path: file.path, maxCharacters: 20000 });
 assert.equal(page.readable, true); assert.ok(page.text.length > 0);
 reads.push({ path: file.path, totalCharacters: page.totalCharacters, pageCharacters: page.text.length, warnings: page.warnings });
}
const long = manifest.files.find((f: {path:string}) => f.path.endsWith("/validation/all_31626_output_pairs.csv"));
let start = 0, pages = 0; const digest = createHash("sha256");
for (;;) { const page = await call("read_attachment_file", { id: item.id, path: long.path, startCharacter: start, maxCharacters: 20000 }); assert.equal(page.readable, true); digest.update(page.text); pages++; if (page.nextCharacter === undefined) break; start = page.nextCharacter; }
const decodedHash = createHash("sha256").update(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(snapshot, "files", long.path)))).digest("hex");
assert.equal(digest.digest("hex"), decodedHash);
const cad = manifest.files.find((f:{kind:string,path:string})=> f.kind === "geometry" && /\.step$/i.test(f.path));
const geometry = await call("read_attachment_file", { id: item.id, path: cad.path }); assert.equal(geometry.readable, false); assert.equal(geometry.file.sha256, cad.sha256);
const folderStore = new AttachmentStore(project, "folder-acceptance");
const folderResult = await folderStore.import([join(snapshot, "files")]); assert.deepEqual(folderResult.errors, []); const folder = folderResult.attachments[0]!; folderStore.markSent([folder.id]);
const folderManifest = JSON.parse(readFileSync(join(project, ".thermal", "attachments", "folder-acceptance", `${folder.id}.package`, "manifest.json"), "utf8"));
assert.deepEqual(folderManifest.files, manifest.files);
assert.equal(await sha(source), originalHash);
const proof = { passed: true, source, originalHash, archiveBytes:item.bytes, expandedBytes:item.collection!.expandedBytes, files:manifest.files.length, allCopiedMemberHashes:true, folderEquivalent:true, reads, largeCsv:{path:long.path,bytes:long.bytes,pages,completeDecodedTextHashMatched:true,originalFileHashMatched:true},geometry:{path:cad.path,bytes:cad.bytes,hashMatched:true},modelCalls:0,solverCalls:0,elapsedMs:Date.now()-began,snapshot,project };
writeFileSync(join(root, "verification.json"), JSON.stringify(proof,null,2));
console.log(JSON.stringify({...proof, reads: reads.map(r=>({path:r.path,totalCharacters:r.totalCharacters,warnings:r.warnings.length}))},null,2));
