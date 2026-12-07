import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointContourCache } from "../src/app/main/checkpoint-contour-cache.ts";
import { saveCheckpoint } from "../src/app/main/review-checkpoint-results.ts";
import { buildContinuousCheckpointSurface } from "../src/engine/checkpoint-continuous-surface.ts";
import { checkpointFixture } from "./lib/checkpoint-fixture.ts";

const dir = await realpath(await mkdtemp(join(tmpdir(),"thermal-contour-cache-")));
const scope = {project:"contour-test",taskId:"task_a"};
try {
	const fixture = checkpointFixture();
	const grid = join(dir,"thermal-review-grid.zip"), fields = join(dir,"thermal-checkpoint.zip");
	await writeFile(grid,await fixture.grid.generateAsync({type:"nodebuffer"}));
	await writeFile(fields,await fixture.checkpoint.generateAsync({type:"nodebuffer"}));
	const {checkpoint} = await saveCheckpoint(dir,{...scope,title:"Contour cache test",cells:4,meshSha256:"a".repeat(64),
		sourceSha256:"d".repeat(64),specSha256:"b".repeat(64)},grid,fields,new AbortController().signal,async()=>{});
	let calls = 0;
	const service = () => new CheckpointContourCache(async options => {
		calls++;
		return buildContinuousCheckpointSurface(options);
	});
	const cache = service();
	const read = (c:CheckpointContourCache) => c.open(dir,scope.project,checkpoint.id);
	const first = read(cache);
	assert.equal(read(cache),first);
	const data = await first;
	assert.equal(data.time,"1");
	assert.ok(data.patches[0].positionsMm instanceof Float32Array);
	assert.equal(calls,1);
	await cache.close();
	assert.deepEqual(await read(service()),data);
	assert.equal(calls,1,"A new service should reopen the verified disk cache.");
	const output = join(checkpoint.path,"continuous-temperature-v1.bin");
	const file = await readFile(output);
	file[file.length-1] ^= 255;
	await writeFile(output,file);
	assert.deepEqual(await read(service()),data);
	assert.equal(calls,2,"Corrupt derived output must regenerate from the source.");
	await assert.rejects(service().open(dir,"another-project",checkpoint.id),/Invalid saved checkpoint/);
	const input = join(checkpoint.path,"thermal-checkpoint.zip");
	await writeFile(input,"incomplete");
	await assert.rejects(read(service()));
	assert.equal(calls,3,"Changed input must not return old cached geometry.");
	console.log("PASS verified on-demand continuous contours, concurrent reuse, durable cache, corruption recovery and source/project checks.");
} finally { await rm(dir,{recursive:true,force:true}); }
