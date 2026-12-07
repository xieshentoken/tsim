function createReviewCheckpointFixture({ fixture, emit, surface }) {
	let custom;
	let watchStatus = {};
	const pendingContinuous = [];
	const rows = fixture.contents.reviewGridCheckpoints ??= [];
	const status = scope => ({ destination: custom ?? `/fixture/projects/${scope.project}/cases`,
		defaultDestination: `/fixture/projects/${scope.project}/cases`, usingProjectDefault: !custom,
		checkpoints: rows.filter(row => row.project === scope.project && row.taskId === scope.taskId), ...watchStatus });
	const receive = row => {
		if (rows.some(existing => existing.id === row.id)) return;
		rows.push(row);
		emit("agent", { kind: "reviewGridCheckpoint", project: row.project, taskId: row.taskId, checkpoint: row });
	};
	return { receive, releaseContinuous() { pendingContinuous.splice(0).forEach(resolve => resolve()); }, updateStatus(scope, next) {
		watchStatus = next;
		emit("agent", { kind: "reviewGridCheckpointStatusChanged", ...scope });
	}, async call(name, args, failure) {
		const [scope, meshSha256, useDefault] = args;
		if (name === "reviewGridCheckpointStatus") return status(scope);
		if (name === "chooseReviewGridReturnDirectory") { custom = useDefault ? undefined : "/fixture/custom cloud returns"; return status(scope); }
		if (name === "exportReviewGridColab") return { folder: "/fixture/colab", archive: "/fixture/colab/input.zip", notebook: "/fixture/colab/run.ipynb", sha256: "a".repeat(64), bytes: 100, cells: 7369000 };
		if (name === "importReviewGridCheckpoint") {
			await new Promise(resolve => setTimeout(resolve, 250));
			const checkpoint = { ...scope, id: "checkpoint-25", title: "7.37 M review-grid checkpoint", meshSha256, cells: 7369000,
				iteration: 25, createdAt: "2026-12-02T12:00:00Z", converged: false, validationStatus: "unconverged", path: status(scope).destination + "/checkpoint-25" };
			receive(checkpoint);
			return { ...status(scope), importedCheckpoint: checkpoint };
		}
		if (name === "openReviewGridCheckpoint") {
			const checkpoint = rows.find(row => row.id === meshSha256 && row.project === scope.project);
			if (!checkpoint) throw new Error("Saved checkpoint not found");
			return { checkpoint, view: { workflowScope: scope, reviewGridCheckpoint: checkpoint,
				request: { runId: checkpoint.id, field: "T", display: "surface" }, bundle: surface(undefined, fixture.reviewCheckpointSurface),
				regionKinds: Object.fromEntries((fixture.reviewCheckpointSurface?.patches ?? [{ region: "plate", regionKind: "solid" }]).map(patch => [patch.region, patch.regionKind])) } };
		}
		if (name === "checkpointContinuousSurface") {
			if (failure === "continuous:hold") await new Promise(resolve => pendingContinuous.push(resolve));
			const bundle = surface(undefined, fixture.reviewCheckpointContinuousSurface ?? fixture.reviewCheckpointSurface);
			bundle.previewNote = "Connected boundary surface fixture";
			bundle.previewWarnings = ["Synthetic mode-switch fixture. Native full-topology generation is verified by backend tests."];
			return bundle;
		}
		throw new Error("Unexpected checkpoint fixture method");
	} };
}
module.exports = { createReviewCheckpointFixture };
