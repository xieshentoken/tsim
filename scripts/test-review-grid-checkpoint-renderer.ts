import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import type { AgentEvent, ThermalApi, ViewPayload } from "../src/app/shared/api.ts";
import type { ReviewGridCheckpoint, ReviewGridCheckpointStatus } from "../src/app/shared/review-grid-checkpoint.ts";
import { checkpointPayloadMatches, latestReviewGridCheckpoint, observeReviewGridCheckpoints } from "../src/app/renderer/workspace/reviewGridCheckpointSelection.ts";
import { selectionOwns } from "../src/app/renderer/workspace/viewportSelection.ts";

const scope = { project: "project-a", taskId: "task-a" };
const checkpoint = (id: string, createdAt = "2026-12-02T12:00:00Z"): ReviewGridCheckpoint => ({
	...scope, id, title: "Review-grid checkpoint", meshSha256: "a".repeat(64), cells: 7_369_000,
	iteration: 25, createdAt, converged: false, validationStatus: "unconverged", path: "/fixture/project/cases/checkpoint",
});
const first = checkpoint("one");
const second = checkpoint("two", "2026-12-02T13:00:00Z");
const foreign = { ...second, project: "project-b", id: "foreign" };
assert.equal(latestReviewGridCheckpoint([first, foreign, second], scope)?.id, second.id);
const olderCopiedLater = { ...first, id: "older-copy", createdAt: "2026-12-02T23:00:00Z", inputFingerprint: "inputs", iteration: 25 };
const newerIteration = { ...second, inputFingerprint: "inputs", iteration: 50 };
assert.equal(latestReviewGridCheckpoint([newerIteration, olderCopiedLater], scope)?.id, newerIteration.id,
	"Within the same mesh and inputs, copying iteration 25 later must not replace iteration 50.");
assert.equal(latestReviewGridCheckpoint([newerIteration, { ...olderCopiedLater, inputFingerprint: "other-inputs" }], scope)?.id, olderCopiedLater.id,
	"Different input fingerprints retain date-based selection.");
const payload = { request: { runId: "checkpoint-one" }, workflowScope: scope, reviewGridCheckpoint: first, bundle: { patches: [] } } as unknown as ViewPayload;
assert.ok(checkpointPayloadMatches(payload, first, scope));
assert.ok(selectionOwns({ kind: "checkpoint", checkpointId: first.id }, payload));
assert.equal(checkpointPayloadMatches({ ...payload, bundle: { ...payload.bundle, preview: "mesh" } }, first, scope), false);
assert.equal(checkpointPayloadMatches({ ...payload, workflowScope: { ...scope, taskId: "wrong" } }, first, scope), false);
const otherTask = { ...first, taskId: "other-task" };
assert.ok(checkpointPayloadMatches({ ...payload, reviewGridCheckpoint: otherTask }, otherTask, scope),
	"Explicit selection of a saved checkpoint from another task uses active viewport scope while preserving checkpoint ownership.");
assert.equal(selectionOwns({ kind: "checkpoint", checkpointId: second.id }, payload), false);

function deferred<T>() {
	let complete!: (value: T) => void;
	return { promise: new Promise<T>(resolve => { complete = resolve; }), resolve: (value: T) => complete(value) };
}
const status = (checkpoints: ReviewGridCheckpoint[]): ReviewGridCheckpointStatus => ({ destination: "/fixture/project/cases", defaultDestination: "/fixture/project/cases", usingProjectDefault: true, checkpoints });
let listener: ((event: AgentEvent) => void) | undefined;
let intent = 0, changed = 0;
const opened: { id: string; intent: number }[] = [];
const errors: unknown[] = [];
let waiting = deferred<ReviewGridCheckpointStatus>();
const api: Pick<ThermalApi, "reviewGridCheckpointStatus" | "onAgentEvent"> = {
	reviewGridCheckpointStatus: async () => waiting.promise,
	onAgentEvent: callback => { listener = callback; return () => { listener = undefined; }; },
};
const callbacks = () => ({ intent: () => intent, changed: () => { changed++; }, failed: (error: unknown) => errors.push(error),
	open: async (row: ReviewGridCheckpoint, expectedIntent: number) => { opened.push({ id: row.id, intent: expectedIntent }); } });
let stop = observeReviewGridCheckpoints(api, scope, callbacks);
intent = 1;
waiting.resolve(status([first, second, foreign]));
await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
assert.deepEqual(opened, [{ id: second.id, intent: 0 }], "Restoration carries the original navigation token, allowing a newer manual selection to win.");
listener?.({ kind: "reviewGridCheckpoint", ...scope, checkpoint: second });
listener?.({ kind: "reviewGridCheckpoint", ...scope, checkpoint: first });
listener?.({ kind: "reviewGridCheckpoint", project: "project-b", taskId: scope.taskId, checkpoint: foreign });
assert.equal(opened.length, 1, "Duplicate, older and foreign notifications cannot reclaim the view.");
stop();
waiting = deferred<ReviewGridCheckpointStatus>();
stop = observeReviewGridCheckpoints(api, scope, callbacks);
listener?.({ kind: "reviewGridCheckpoint", ...scope, checkpoint: second });
waiting.resolve(status([first]));
await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
assert.equal(opened.length, 2, "A late initial snapshot cannot replace a newer real-return event.");
assert.deepEqual(opened[1], { id: second.id, intent: 1 });
stop();
waiting = deferred<ReviewGridCheckpointStatus>();
stop = observeReviewGridCheckpoints(api, scope, callbacks);
stop();
waiting.resolve(status([first]));
await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
assert.equal(opened.length, 2, "An old project/task observation cannot display a late callback after cleanup.");
assert.equal(errors.length, 0);
assert.equal(changed, 2);

const temporary = mkdtempSync(join(resolve(".scratch"), "review-checkpoint-renderer-test-"));
try {
	const output = join(temporary, "render.mjs");
	const compiled = await build({ stdin: { contents: `
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReviewGridCheckpointSummary } from "./src/app/renderer/workspace/ReviewGridCheckpointSummary.tsx";
import { ReviewGridCheckpointEntries } from "./src/app/renderer/project/ReviewGridCheckpointEntries.tsx";
import { ReviewGridColabControls } from "./src/app/renderer/workflow/ReviewGridColabControls.tsx";
import { CloudReturnDirectoryControls } from "./src/app/renderer/workflow/CloudReturnDirectoryControls.tsx";
export const render = checkpoint => [
 renderToStaticMarkup(React.createElement(ReviewGridCheckpointSummary, { checkpoint })),
 renderToStaticMarkup(React.createElement(ReviewGridCheckpointEntries, { checkpoints: [checkpoint], disabled: false, onOpen() {} })),
 renderToStaticMarkup(React.createElement(ReviewGridColabControls, { api: {}, scope: checkpoint, meshSha256: checkpoint.meshSha256, cells: checkpoint.cells, disabled: false, onPending() {} })),
 renderToStaticMarkup(React.createElement(CloudReturnDirectoryControls, { api: {}, scope: checkpoint, disabled: false, onPending() {} }))
];`, resolveDir: resolve("."), loader: "tsx" }, bundle: true, format: "esm", platform: "node", packages: "external", jsx: "automatic", write: false });
	writeFileSync(output, compiled.outputFiles[0].contents);
	const rendered = (await import(pathToFileURL(output).href)).render(first) as string[];
	assert.match(rendered[0], /Unconverged validation result/);
	assert.match(rendered[0], /iteration 25/);
	assert.match(rendered[1], /Open checkpoint/);
	assert.match(rendered[1], /Unconverged/);
	assert.match(rendered[1], /7,369,000/);
	assert.match(rendered[2], /Import existing checkpoint/);
	assert.match(rendered[2], /without running the simulation again/);
	assert.match(rendered[2], /choose that input ZIP when prompted/);
	assert.doesNotMatch(rendered[2], /folder containing both/);
	assert.match(rendered[3], /project&#x27;s results folder by default/);
	assert.match(rendered[3], /Choose folder/);
	assert.match(rendered[3], /Use project default/);
} finally { rmSync(temporary, { recursive: true, force: true }); }
console.log("PASS checkpoint scope, restoration, event ordering, late cleanup, validation labels, persistent entries and native return controls (provider-free renderer test)");
