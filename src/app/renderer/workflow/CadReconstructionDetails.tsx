import type { CadRepairPlan } from "../../shared/cad-workflow.ts";
import type { ReconstructionResult } from "../../../engine/cad/reconstruction.ts";

const number = (n: number) => Number(n.toPrecision(7)).toLocaleString(undefined, { maximumSignificantDigits: 7 });

export function ReconstructionScope({ plan }: { plan: Extract<CadRepairPlan, { strategy: "edge-surface-reconstruction" }> }) {
	const { protection, protectionAttachment, generatedProtection } = plan;
	const conic = protection?.pairedConicTrims;
	const junction = protection?.pairedConicJunction;
	const exterior = protection?.exteriorGuideTrims;
	const gapSamples = protection?.gaps?.reduce((sum, group) => sum + group.rays.length, 0) ?? 0;
	const referenceGapSamples = protection?.referenceGaps?.reduce((sum, group) => sum + group.rays.length, 0) ?? 0;
	const naturalSamples = protection?.naturalInterfaces?.reduce((sum, row) => sum +
		row.charts.reduce((count, chart) => count + chart.rays.length, 0), 0) ?? 0;
	const occupancyChanges = protection?.occupancy?.filter(row => row.candidateStates?.some((state, i) => state !== row.states[i])).length ?? 0;
	return <>
		<div>
			<dt>{exterior ? "Correct approved exterior face trims" : junction ? "Reconstruct the approved corner" : conic ? "Reconstruct approved contact trim boundaries" : "Reconstruct shared edges and support surfaces"}</dt>
			<dd>{exterior ? exterior.schemaVersion === 2 ? "Both 2D trims on one original 3D edge" : `${exterior.rows.length} one-sided 2D trims along original 3D guides` :
				junction ? `Move vertex ${junction.movingCorner.vertexIndex} on instance ${junction.bodyIndices[1]}` : conic ? `${conic.facePairs.length} paired source contacts · ${conic.boundaryPairs.length} bound edge pairs` :
					`Whole geometry of ${plan.bodies.length === 1 ? "the selected instance" : "the selected instances"}`}</dd>
		</div>
		{plan.bodies.map(body => <div key={body.index}>
			<dt>{body.cadName} · body index {body.index}</dt>
			<dd>{body.instancePath.join(" / ")} · {body.failedFacesObserved} affected faces observed
				{!body.coverageComplete && " · partial diagnosis"}
				{generatedProtection ? " · STEP occurrence verified by native topology" :
					body.identity === "label-only" && " · source identity needs independent verification"}
			</dd>
		</div>)}
		{exterior && <div>
			<dt>Exterior trims in this plan</dt>
			<dd><ul>{exterior.rows.map(row => <li key={`${row.bodyIndex}:${row.edgeIndex}:${row.targetFaceIndex}`}>
				{row.sourceName} · native edge {row.edgeIndex} · editable trim on face {row.targetFaceIndex}
				{exterior.schemaVersion === 1 && ` · retained adjacent trim on face ${row.incidentFaceIndices.find(face => face !== row.targetFaceIndex)}`} · STEP #{row.sourceStepEdgeEntity}
				<span> · Guide <code title={row.sourceCurveSha256}>{row.sourceCurveSha256.slice(0, 12)}</code></span>
			</li>)}</ul></dd>
		</div>}
		{plan.pcurveException && <div>
			<dt>Authorized parameter-curve scope</dt>
			<dd>Only the two original face-side curves may be replaced. The original 3D edge, supports, endpoints, tolerances and contact geometry are protected.</dd>
		</div>}
		{junction && <div>
			<dt>Retained source guide</dt>
			<dd>{junction.instancePaths[0].join(" / ")} · edge {junction.retainedGuide.edgeIndex} on face {junction.retainedGuide.faceIndices[0]}</dd>
			<dt>Approved corner move, XYZ in mm</dt>
			<dd>{junction.movingCorner.originalPointMm.map(number).join(", ")} → {junction.movingCorner.approvedPointMm.map(number).join(", ")}</dd>
			<dt>Original edge intervals approved for reconnecting</dt>
			<dd><ul>{junction.movingCorner.incidentEdges.map(edge => <li key={edge.edgeIndex}>
				Edge {edge.edgeIndex} · faces {edge.faceIndices.join(" and ")} · {edge.cornerInterval.map(number).join(" to ")}
			</li>)}</ul></dd>
		</div>}
		{generatedProtection && <div>
			<dt>Protection generated from saved CAD measurements</dt>
			<dd>JSON SHA-256 <code title={generatedProtection.sha256}>{generatedProtection.sha256.slice(0, 12)}</code></dd>
			{generatedProtection.policy && <dd>Saved repair principle: {generatedProtection.policy.quote}</dd>}
			{generatedProtection.bodies.map(body => <dd key={body.bodyIndex}>
				{plan.bodies.find(item => item.index === body.bodyIndex)?.cadName} · {body.fits.length} measured fits ·
				{" "}faces failing native checks in the local trial: {body.failedFacesBefore} → {body.failedFacesAfter}
				{body.failedFacesAfter > 0 && <p>Whole-solid validity still has unresolved defects. The repair must pass STEP readback and assembly checks before a candidate can be published.</p>}
				<details>
					<summary>Measured fit and remaining defects</summary>
					<ul>
						{body.fits.map(fit => <li key={`fit-${fit.edgeIndex}:${fit.faceIndex}`}>
							Edge {fit.edgeIndex} on face {fit.faceIndex} · {number(fit.beforeMm * 1000)} → {number(fit.fittedMm * 1000)} µm
							{" "}· source tolerance {number(fit.toleranceMm * 1000)} µm
						</li>)}
						{body.deferred.map(row => <li key={`deferred-${row.edgeIndex}:${row.faceIndex}`}>
							Edge {row.edgeIndex} on face {row.faceIndex} · {row.reason}
						</li>)}
					</ul>
				</details>
			</dd>)}
		</div>}
		{(protectionAttachment || generatedProtection) && <div>
			<dt>Geometry protection</dt>
			<dd>
				{protectionAttachment && `${protectionAttachment.name} · `}{protection?.contacts?.length ?? 0} contact checks · {gapSamples} clearance samples · {protection?.overlapWindows?.length ?? 0} overlap windows · {protection?.occupancy?.length ?? 0} occupancy points
				{referenceGapSamples > 0 && ` · ${referenceGapSamples} face-referenced clearance samples`}
				{naturalSamples > 0 && ` · ${naturalSamples} signed samples for ${protection?.naturalInterfaces?.length} natural contours`}
				{occupancyChanges > 0 && ` · ${occupancyChanges} approved ownership changes`}
				{protection && <details open={conic ? true : undefined}>
					<summary>Protected contact and clearance scope</summary>
					<ul>
						{conic?.facePairs.map(({ faceIndices }, i) => <li key={`conic-contact-${i}`}>
							Source contact · instance {conic.bodyIndices[0]} face {faceIndices[0]} and instance {conic.bodyIndices[1]} face {faceIndices[1]}
						</li>)}
						{conic?.boundaryPairs.map((pair, i) => <li key={`conic-guide-${i}`}>
							Approved edge pair · {pair.map((guide, side) => <span key={side}>
								{side === 1 && " · "}instance {conic.bodyIndices[side]} edge {guide.edgeIndex} on faces {guide.faceIndices.join(" and ")} · <code title={guide.guideSha256}>{guide.guideSha256.slice(0, 12)}</code>
							</span>)}
						</li>)}
						{protection.contacts?.map((row, i) => <li key={`contact-${i}`}>
							Contact between instances {row.bodyIndices.join(" and ")}
							{row.axis !== undefined && ` · ${row.axis.toUpperCase()} = ${row.positionMm} mm`}
							{row.expectedFaceCount !== undefined && ` · ${row.expectedFaceCount} faces`}
							{row.expectedAreaMm2 !== undefined && ` · ${number(row.expectedAreaMm2)} mm²`}
						</li>)}
						{protection.gaps?.map((row, i) => <li key={`gap-${i}`}>
							Clearance between instances {row.bodyIndices.join(" and ")} · {row.axis.toUpperCase()} · {row.rays.length} samples · {number(row.minSeparationMm * 1000)}–{number(row.maxSeparationMm * 1000)} µm
						</li>)}
						{protection.referenceGaps?.map((row, i) => <li key={`reference-gap-${i}`}>
							Clearance between instances {row.bodyIndices.join(" and ")} · {row.rays.length} {row.axis.toUpperCase()} samples · {number(row.minSeparationMm * 1000)}–{number(row.maxSeparationMm * 1000)} µm. Instance {row.authorityBodyIndex} source face {row.authoritativeFaceIndex} defines the clearance where source face {row.conflictingFaceIndex} also crosses these rays.
							{row.junction && " Three additional stations measure the transition from overlap to clearance."}
						</li>)}
						{protection.overlapWindows?.map((row, i) => <li key={`overlap-${i}`}>
							Retain instance {row.bodyIndices[0]} and trim instance {row.bodyIndices[1]} within
							{` [${row.boundsMm.min.map(number).join(", ")}] to [${row.boundsMm.max.map(number).join(", ")}] mm`}
						</li>)}
						{protection.naturalInterfaces?.map((row, i) => <li key={`contour-${i}`}>
							Retain instance {row.bodyIndices[0]} at source faces {row.retainedFaceIndices.join(", ")}.
							Trim the connected duplicate material on instance {row.bodyIndices[1]} at source faces {row.trimmedFaceIndices.join(", ")}.
							{` ${row.charts.reduce((sum, chart) => sum + chart.rays.length, 0)} measured directional samples.`}
							{row.atlas && ` ${row.atlas.guides.length} measured guide intervals bind the local support reconstruction.`}
						</li>)}
					</ul>
				</details>}
			</dd>
		</div>}
	</>;
}

export function ReconstructionVerification({ result }: { result: ReconstructionResult }) {
	const { verification, bodyMapping } = result;
	const nameByIndex = new Map(bodyMapping.map(row => [row.sourceIndex, row.sourceName]));
	const names = (indices: number[]) => indices.map(index => nameByIndex.get(index)).join(" / ");
	return <>
		<p>Exact native and STEP readback checks passed on the reconstructed instances. Native tolerances preserved.</p>
		<p>{verification.protectedOccurrenceCount.toLocaleString()} other occurrences verified · {verification.occupancy.volumeAndBoundaryChecks} volume and boundary checks · {verification.occupancy.pointChecks} occupancy points</p>
		<ul>
			{verification.contacts.map((row, i) => <li key={`contact-${i}`}>
				{names(row.bodyIndices)} · {row.afterFaceCount} preserved contact faces · {number(row.planarVerification?.patches.reduce(
					(sum, patch) => sum + patch.afterAreaMm2, 0) ?? row.afterAreaMm2)} mm²
				{row.planarVerification && " · verified from closed planar boundaries"}
			</li>)}
			{verification.gaps.map((row, i) => <li key={`gap-${i}`}>{names(row.bodyIndices)} · {row.sampleCount} clearance samples · {number(row.afterMinMm * 1000)}–{number(row.afterMaxMm * 1000)} µm</li>)}
			{verification.referenceGaps?.map((row, i) => <li key={`reference-gap-${i}`}>{names(row.bodyIndices)} · {row.sampleCount} verified clearances following source face {row.authoritativeFaceIndex} of {nameByIndex.get(row.authorityBodyIndex)} · {number(row.afterMinMm * 1000)}–{number(row.afterMaxMm * 1000)} µm
				{row.junctionAfterSeparationsMm && " · Signed junction verified"}</li>)}
			{verification.overlapWindows.map((row, i) => <li key={`overlap-${i}`}>{names(row.bodyIndices)} · overlap window {i + 1} · {number(row.removedVolumeMm3)} mm³ removed · {row.afterFaceCount} shared faces · {number(row.afterAreaMm2)} mm²</li>)}
			{verification.naturalInterfaces?.map((row, i) => <li key={`contour-${i}`}>{names(row.bodyIndices)} · natural contour {i + 1}{row.method === "signed-native-ribbon" && " reconstructed on native supports"} · {number(row.removedVolumeMm3)} mm³ removed · {row.afterFaceCount} shared faces · {number(row.afterAreaMm2)} mm²</li>)}
			{verification.exteriorGuideTrims?.rows.map(row => <li key={`exterior-${row.binding.bodyIndex}:${row.binding.edgeIndex}:${row.binding.targetFaceIndex}`}>
				{row.binding.sourceName} · face {row.binding.targetFaceIndex} on edge {row.binding.edgeIndex} · 2D trim verified against original guide
				{ ` · readback deviation ${number(row.readbackResidualMm * 1_000)} µm` }
			</li>)}
			{verification.pairedConicJunction && <li>
				{nameByIndex.get(verification.pairedConicJunction.bodyIndices[1])} · vertex {verification.pairedConicJunction.movedVertexIndex} verified after STEP readback
			</li>}
			{verification.pairedConicTrims && <li>
				{names(verification.pairedConicTrims.bodyIndices)} · {verification.pairedConicTrims.contacts.length} verified source contacts · {verification.pairedConicTrims.boundaryPairs.length} reconstructed edge pairs
			</li>}
		</ul>
		<details>
			<summary>Source to candidate instance mapping</summary>
			<ul>{bodyMapping.map(row => <li key={row.instanceId}>{row.sourcePath.join(" / ")} → {row.candidatePath.join(" / ")}</li>)}</ul>
		</details>
	</>;
}
