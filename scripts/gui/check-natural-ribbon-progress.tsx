/** Exercise both progress event adapters and the actual renderer components. */
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { meshToolProgress } from "../../src/agent/mesh-progress.ts";
import { MeshToolState } from "../../src/app/renderer/chat/MeshToolState.tsx";
import { CadRepairCard } from "../../src/app/renderer/workflow/CadRepairCard.tsx";
import type { CadRepairView } from "../../src/app/shared/cad-workflow.ts";
import { meshProgressFrom, type MeshProgressUpdate } from "../../src/app/shared/mesh-progress.ts";
import type { GeometryProgress } from "../../src/engine/cad/worker-process.ts";

const phase = "reconstruction-natural-interface";
const privateMarker = "/private/source/assembly.step";
const view = {
	stage: "repairing",
	plan: {
		id: "progress-fixture", sourceFile: "model.step", sourceSha256: "0".repeat(64),
		specHash: "1".repeat(64), workflowRevision: 0, probeEvidenceId: "probe",
		description: "Verifying the approved repair", strategy: "edge-surface-reconstruction",
		bodies: [], cadValidityEvidenceId: "validity", evidenceHashes: { probe: "2".repeat(64), validity: "3".repeat(64) },
		settings: { status: "review_required_before_adoption", boundaries: [], heatSources: [], interfaces: [] },
	},
} satisfies CadRepairView;
const events: MeshProgressUpdate[] = [];
const pi = meshToolProgress(update => {
	const progress = meshProgressFrom(update.details);
	assert.ok(progress);
	events.push(progress);
});
const event = (details: Record<string, unknown>): GeometryProgress => ({
	phase, elapsedMs: 61_000, details: { ...details, rawDiagnostic: privateMarker, note: privateMarker, bodyIndices: [38, 46] },
});

for (const completedRays of [0, 712, 1659]) {
	const raw = event({ method: "verify-reconstructed-signed-rays", completedRays, totalRays: 1659 });
	const progress = meshProgressFrom({ meshProgress: { ...raw, note: privateMarker } });
	assert.ok(progress);
	assert.deepEqual(progress.naturalInterface, { method: "verify-reconstructed-signed-rays", completedRays, totalRays: 1659 });
	assert.equal(progress.note, undefined);

	// The Pi adapter emits a normalized update, which the main process parses again.
	pi(raw);
	const normalized = events.at(-1)!;
	assert.deepEqual(normalized.naturalInterface, progress.naturalInterface);

	const expected = `${completedRays.toLocaleString()} of ${(1659).toLocaleString()} rays verified`;
	const card = renderToStaticMarkup(<CadRepairCard view={view} disabled={false} stopping={false}
		progress={progress} onAction={async () => undefined} />);
	const tool = renderToStaticMarkup(<MeshToolState item={{
		kind: "tool", id: "fixture", name: "prepare_conformal_mesh", state: "running",
		meshProgress: { ...normalized, receivedAt: performance.now() },
	}} />);
	for (const rendered of [card, tool]) {
		assert.ok(rendered.includes(expected));
		assert.ok(rendered.includes('role="status"'));
		assert.ok(!rendered.includes(privateMarker));
	}
	pi(raw);
}
assert.equal(events.length, 3, "Repeated updates should not be shown again.");

const negativeCases = [
	{ method: "unexpected-feature", completedRays: 0, totalRays: 1659 },
	{ method: "verify-duplicate-rays", completedRays: 1660, totalRays: 1659 },
	{ method: "verify-duplicate-rays", completedRays: -1, totalRays: 1659 },
	{ method: "verify-duplicate-rays", completedRays: .5, totalRays: 1659 },
	{ method: "verify-duplicate-rays", completedRays: 0, totalRays: 4097 },
	{ method: "anchor-custody", status: "maybe" },
];
for (const details of negativeCases) {
	const raw = event(details);
	assert.equal(meshProgressFrom({ meshProgress: raw }), undefined);
	pi(raw);
}
assert.equal(events.length, 3, "Unknown or invalid detailed updates should not reach Pi.");
assert.equal(meshProgressFrom({ meshProgress: event({ method: "signed-native-ribbon" }) })?.naturalInterface, undefined);
assert.equal(meshProgressFrom({ meshProgress: { ...event({ method: "duplicate-shell", status: "running" }), phase: "mesh-check" } })?.naturalInterface, undefined);

for (const [method, running, complete] of [
	["duplicate-shell", "Checking the closed overlap volume", "Closed overlap volume verified"],
	["anchor-custody", "Checking original anchors", "Original anchors verified"],
] as const) {
	for (const [status, label] of [["running", running], ["complete", complete]] as const) {
		const progress = meshProgressFrom({ meshProgress: event({ method, status }) });
		assert.ok(progress);
		const html = renderToStaticMarkup(<CadRepairCard view={view} disabled={false} stopping={false}
			progress={progress} onAction={async () => undefined} />);
		assert.ok(html.includes(label));
	}
}
console.log("CAD repair and Pi tool rows display initial, intermediate and complete signed counts. Invalid and private details are rejected.");
