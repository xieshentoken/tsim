// Fixture for the collaboration drawer only. No host, provider or browser launch.
const { randomBytes, randomUUID } = require("node:crypto");
const createdAt = "2026-11-13T00:00:00.000Z";
const baseFingerprint = "1".repeat(64);
const contentHash = "2".repeat(64);
const attachmentText = "Fixture public excerpt. Private material test suffix.";
const explanation = 'Fixture explanation. <img src="https://example.invalid/untrusted.png"> [Outside link](https://example.invalid/)';
const cadManifest = { kind: "downloadedStep", fileName: "revised-fixture.step", sizeBytes: 15120, sha256: "5".repeat(64) };
const automaticSource = { sourceSha256: "6".repeat(64), sourceSizeBytes: 15442 };
const browserSource = { sizeBytes: 108 * 1024 * 1024, sha256: "7".repeat(64) };
const browserCandidate = { sizeBytes: browserSource.sizeBytes + 80, sha256: "8".repeat(64) };
const cadMaterials = [{ id: "aluminum", name: "Aluminum" }, { id: "copper", name: "Copper" }];
const cadContacts = {
	pairs: [["Heater", "Sink"]],
	faces: [{ cadName: "Heater", side: "xMax" }, { cadName: "Sink", side: "xMin" }],
};
const cadBodies = [
	{ cadName: "Heater", minMm: [0, 0, 0], maxMm: [10, 20, 2], volumeMm3: 400, thinnestMm: 2, boxShaped: true },
	{ cadName: "Sink", minMm: [10, 0, 0], maxMm: [30, 20, 2], volumeMm3: 800, thinnestMm: 2, boxShaped: true },
];
const document = {
	id: "fixture-document", name: "Fixture reference.txt", extension: "txt",
	bytes: attachmentText.length, characters: attachmentText.length,
	warnings: [], createdAt, status: "pending",
};

module.exports = function collaborationFixture(project, taskList) {
	let connection = { status: "unconfigured" };
	let preview;
	let published;
	let candidate;
	let validation;
	let decision = "none";
	let continuation;
	let browserStep;
	let powerW = 5;

	const currentPower = () => ({ kind: "heatSourcePower", heatSourceId: "fixture-heater", powerW });
	const item = () => ({
		binding: published.binding, kind: published.snapshot.kind, createdAt,
		status: published.status, candidateCount: candidate ? 1 : 0,
	});
	const owns = target => published && target.project === project && target.taskId === published.target.taskId;
	const isActive = target => target.project === project && target.taskId === taskList().activeId;
	const find = (target, requestId) => {
		if (!owns(target) || requestId !== published.binding.requestId) throw new Error("Unknown fixture handoff");
	};
	const matchingResult = (target, requestId, resultId) => {
		find(target, requestId);
		if (!candidate || candidate.resultId !== resultId) throw new Error("Unknown fixture candidate");
	};
	const findBrowserStep = (target, binding) => {
		find(target, binding.requestId);
		if (published.snapshot.kind !== "cad" || binding.requestRevision !== published.binding.requestRevision) throw new Error("Fixture CAD revision changed");
	};
	const requireBrowserStart = (target, binding) => {
		findBrowserStep(target, binding);
		if (connection.status !== "connected" || !isActive(target) || published.status !== "published" ||
			connection.shared?.requestId !== binding.requestId || connection.shared.requestRevision !== binding.requestRevision) {
			throw new Error("Authorize the current fixture revision first");
		}
	};
	const browserActive = () => browserStep && ["uploading", "uncertain", "awaitingReturn", "receiving"].includes(browserStep.status);
	const requireDecisionTarget = (target, binding, resultId) => {
		matchingResult(target, binding.requestId, resultId);
		if (!isActive(target) || published.status !== "published" || decision !== "none") throw new Error("Fixture result is blocked");
	};
	const adopt = (target, binding, resultId, reviewedWarnings, mapping) => {
		requireDecisionTarget(target, binding, resultId);
		if (!validation || (candidate.proposal.kind === "setup" && reviewedWarnings !== true)) throw new Error("Review fixture warnings first");
		if (candidate.proposal.kind === "cad" && !mapping) throw new Error("Select the CAD mapping first");
		decision = "applied";
		if (candidate.proposal.kind === "setup") powerW = candidate.proposal.changes[0].powerW;
		return decision;
	};
	const continueSimulation = (target, binding, resultId, instructions, correctionAttemptId) => {
		matchingResult(target, binding.requestId, resultId);
		if (!isActive(target) || decision !== "applied" || (continuation && !continuation.retryable && !continuation.canCorrect)) throw new Error("Fixture continuation is blocked");
		if (continuation?.canCorrect && (!instructions?.trim() || correctionAttemptId !== continuation.attemptId)) throw new Error("Fixture corrections and the prior attempt are required");
		continuation = { attemptId: randomUUID(), status: "pending", stage: "dispatch", active: true };
	};
	const saveCadValidation = (binding, resultId) => {
		const { sha256, sizeBytes } = candidate.proposal.cad;
		const links = { ...binding, resultId, validatorVersion: 1, requestContentHash: contentHash, candidateContentHash: contentHash };
		return validation = {
			validation: {
				...links, kind: "cad", status: "ready", issues: [], changes: [{
					kind: "cadRevision", file: `.thermal/cad-candidates/${binding.requestId}/${resultId}/revision.step`,
					sha256, sizeBytes, units: "mm", source: "downloadedStep", testedPairs: 1, bodies: cadBodies,
				}],
			},
			manifest: { ...links, files: { "record.json": contentHash, "explanation.md": contentHash, "revision.step": sha256 } },
			explanationMarkdown: candidate.proposal.markdown,
		};
	};

	return {
		saveCadDraft() {
			const binding = {
				schemaVersion: 1, projectId: "3".repeat(64), taskId: "4".repeat(64),
				requestId: randomUUID(), requestRevision: 1, baseFingerprint,
			};
			published = {
				binding, target: { project, taskId: taskList().activeId }, status: "draft",
				snapshot: { ...binding, kind: "cad", createdAt, contentHash, instructions: "Return a revised STEP from the browser attachment.",
					shared: { settings: [], materials: [], references: [] } },
			};
			candidate = validation = continuation = browserStep = undefined;
			decision = "none";
		},
		receive(automatic = false) {
			if (!published) throw new Error("Publish the fixture handoff before injecting its result");
			if (automatic && (published.snapshot.kind !== "cad" || !connection.shared?.autoStep)) throw new Error("Authorize STEP transfer first");
			candidate = {
				...published.binding, resultId: randomUUID(), contentHash, idempotencyKey: "fixture-submission",
				status: "received", receivedAt: createdAt,
				proposal: published.snapshot.kind === "cad" ? {
					kind: "cad", cad: { ...cadManifest, ...(automatic ? { automatic: automaticSource } : {}) }, markdown: "Fixture revision", evidence: [], assumptions: [], unresolvedIssues: [],
				} : {
					kind: "setup", markdown: explanation, evidence: [],
					assumptions: ["Fixture operating range requires review."], unresolvedIssues: [],
					changes: [{ ...currentPower(), powerW: powerW + 3 }],
				},
			};
			if (automatic) connection.shared.autoStepStatus = { state: "received", resultId: candidate.resultId };
		},
		setAutomaticStepStatus(value) {
			if (!connection.shared?.autoStep) throw new Error("Authorize STEP transfer first");
			connection.shared.autoStepStatus = value;
		},
		setBrowserStepStatus(status) {
			const next = { uploading: ["uncertain", "awaitingReturn"], awaitingReturn: ["receiving"], receiving: ["received"] };
			if (!next[browserStep?.status]?.includes(status)) throw new Error("Invalid fixture browser transfer transition");
			if (status === "received") {
				const resultId = randomUUID();
				candidate = {
					...published.binding, resultId, contentHash, idempotencyKey: browserStep.nonce, status: "received", receivedAt: createdAt,
					proposal: { kind: "cad", cad: { ...cadManifest, ...browserCandidate, browserJob: browserStep.nonce },
						markdown: "Browser STEP fixture revision", evidence: [], assumptions: [], unresolvedIssues: [] },
				};
				browserStep = { ...browserStep, status, candidate: { ...browserCandidate, resultId } };
			} else browserStep = { ...browserStep, status };
		},
		setContinuation(value) {
			if (!continuation?.active) throw new Error("Start the fixture continuation before updating it");
			continuation = { attemptId: continuation.attemptId, ...value };
		},
		overview() {
			return {
				connection, project, ...taskList(),
				options: {
					settings: [{ kind: "heatSourcePower", id: "fixture-heater", label: "Heat source fixture-heater", value: `${powerW} W` }],
					materials: [], references: [document],
				},
			};
		},
		connectionState() { return connection; },
		authorizeConnection() {
			if (connection.status !== "awaitingAuthorization") throw new Error("Connect the fixture before authorizing");
			connection = { ...connection, status: "connected" };
		},
		configure(config) { return connection = { config, status: "disconnected" }; },
		connect() { return connection = { ...connection, status: "awaitingAuthorization" }; },
		disconnect() { return connection = { config: connection.config, status: "disconnected" }; },
		shareConnection(target, binding, allowAutomaticStep) {
			find(target, binding.requestId);
			return connection = { ...connection, shared: { requestId: binding.requestId, requestRevision: binding.requestRevision,
				...(allowAutomaticStep ? { autoStep: automaticSource, autoStepStatus: { state: "ready" } } : {}),
			} };
		},
		clearConnectionShare() { return connection = { ...connection, shared: undefined }; },
		preview(selection) {
			if (!isActive(selection.target)) throw new Error("Fixture task changed");
			const references = selection.references.map(({ id, startCharacter, maxCharacters }) => ({
				referenceId: id, title: document.name, contentHash,
				excerpts: [{ location: "Fixture excerpt", text: attachmentText.slice(startCharacter, startCharacter + maxCharacters) }],
			}));
			const draft = {
				schemaVersion: 1, kind: selection.kind, instructions: selection.instructions,
				shared: { settings: selection.settings.length ? [currentPower()] : [], materials: [], references },
			};
			preview = { id: randomUUID(), draft, baseFingerprint, target: selection.target };
			return { id: preview.id, draft, baseFingerprint };
		},
		publish(previewId) {
			if (!preview || previewId !== preview.id) throw new Error("Unknown fixture preview");
			const binding = { schemaVersion: 1, projectId: "3".repeat(64), taskId: "4".repeat(64), requestId: randomUUID(), requestRevision: 1, baseFingerprint };
			published = { binding, target: preview.target, status: "published", snapshot: { ...preview.draft, ...binding, createdAt, contentHash } };
			preview = undefined;
			candidate = validation = continuation = browserStep = undefined;
			decision = "none";
			return binding;
		},
		publishSavedDraft(target, binding) {
			findBrowserStep(target, binding);
			if (!isActive(target) || published.status !== "draft") throw new Error("Fixture CAD draft cannot be published");
			published.status = "published";
			return binding;
		},
		list(target) { return { requests: owns(target) ? [item()] : [] }; },
		details(target, requestId) {
			find(target, requestId);
			const active = isActive(target);
			return {
				request: item(), snapshot: published.snapshot, targetState: active ? "active" : "inactive",
				cadSourceAvailable: published.snapshot.kind === "cad" && decision === "none",
				...(published.snapshot.kind === "cad" && decision === "none" ? { cadAutomaticStep: { state: "available", sizeBytes: automaticSource.sourceSizeBytes } } : {}),
				blockedReason: !active ? "Open the original task to use this handoff." : published.status === "cancelled" ? "This handoff is no longer shared." :
					published.status === "draft" ? "This draft was not published." : undefined,
				revisions: [{ revision: 1, createdAt, contentHash }],
				candidates: candidate ? [{
					resultId: candidate.resultId, kind: candidate.proposal.kind, revision: 1, receivedAt: createdAt,
					validation: validation?.validation.status, decision,
				}] : [],
			};
		},
		result(target, requestId, resultId) {
			matchingResult(target, requestId, resultId);
			return { candidate, validation, decision, continuation, ...(validation?.validation.kind === "cad" ? { cadMaterials, cadContacts } : {}) };
		},
		saveCadSource(target, binding) {
			find(target, binding.requestId);
			if (!isActive(target) || published.snapshot.kind !== "cad" || published.status !== "published") throw new Error("No original CAD file available");
			return true;
		},
		browserStepPreview(target, binding) {
			requireBrowserStart(target, binding);
			return { fileName: "browser-fixture.step", ...browserSource };
		},
		browserStepState(target, binding) {
			findBrowserStep(target, binding);
			return browserStep;
		},
		startBrowserStep(target, binding, { url, profile, confirmed }) {
			requireBrowserStart(target, binding);
			if (confirmed !== true || browserActive()) throw new Error("Fixture browser transfer cannot start");
			return browserStep = {
				nonce: randomBytes(12).toString("hex"), status: "uploading", source: browserSource,
				target: { url, profile }, expiresAt: Date.now() + 45 * 60 * 1000,
			};
		},
		cancelBrowserStep(target, binding, nonce) {
			findBrowserStep(target, binding);
			if (!browserActive() || browserStep.nonce !== nonce) throw new Error("Fixture browser transfer cannot be cancelled");
			return browserStep = { ...browserStep, status: "cancelled" };
		},
		importCad(target, binding, resultId) {
			requireDecisionTarget(target, binding, resultId);
			if (candidate.proposal.kind !== "cad" || candidate.proposal.cad.automatic || candidate.proposal.cad.browserJob) throw new Error("Not a manual CAD candidate");
			return saveCadValidation(binding, resultId);
		},
		importBrowserCadModel(target, binding, resultId) {
			requireDecisionTarget(target, binding, resultId);
			if (!candidate.proposal.cad?.browserJob || browserStep?.status !== "received") throw new Error("Not a received browser STEP");
			return { path: `cad/thermalsim-${resultId}.step`, units: "mm", ...browserCandidate, reused: false };
		},
		validate(target, binding, resultId) {
			requireDecisionTarget(target, binding, resultId);
			if (candidate.proposal.kind === "cad") {
				if (!candidate.proposal.cad.automatic && !candidate.proposal.cad.browserJob) throw new Error("Select the downloaded STEP for a manual CAD candidate.");
				return saveCadValidation(binding, resultId);
			}
			const links = { ...binding, resultId, validatorVersion: 1, requestContentHash: contentHash, candidateContentHash: contentHash };
			validation = {
				validation: {
					...links, kind: "setup", status: "ready",
					changes: [{ kind: "heatSourcePower", heatSourceId: "fixture-heater", unit: "W", before: powerW, after: candidate.proposal.changes[0].powerW }],
					issues: [{ severity: "warning", code: "DECLARED_ASSUMPTIONS", field: "proposal.assumptions", message: "Review fixture assumptions." }],
				},
				manifest: { ...links, files: { "record.json": contentHash, "explanation.md": contentHash } },
				explanationMarkdown: explanation,
			};
			return validation;
		},
		adopt,
		continueSimulation,
		adoptAndContinue(target, binding, resultId, reviewedWarnings) {
			adopt(target, binding, resultId, reviewedWarnings);
			continueSimulation(target, binding, resultId);
		},
		revoke(target, binding) {
			find(target, binding.requestId);
			published.status = "cancelled";
		},
	};
};
