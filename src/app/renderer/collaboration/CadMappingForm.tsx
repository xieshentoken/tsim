import { Select, SelectOption } from "../ui/Select.tsx";
import { useState } from "react";
import type { CadMapping } from "../../../collaboration/cad-mapping.ts";
import type { CollaborationResult } from "../../shared/collaboration.ts";
import type { CadRevisionEvidence } from "./CadEvidence.tsx";

const sideLabel = { xMin: "X min", xMax: "X max", yMin: "Y min", yMax: "Y max", zMin: "Z min", zMax: "Z max" } as const;

type BodyChoice = { materialId: string; powerW: string };
type BoundaryChoice = { id: number; faceId: string; temperatureC: string };
const emptyBody = { materialId: "", powerW: "" };
const firstBoundary = { id: 0, faceId: "", temperatureC: "" };

export function CadMappingForm({ revision, materials, contacts, disabled, reviewRequired, onAdopt }: {
	revision: CadRevisionEvidence;
	materials: NonNullable<CollaborationResult["cadMaterials"]>;
	contacts: NonNullable<CollaborationResult["cadContacts"]>;
	disabled: boolean;
	reviewRequired: boolean;
	onAdopt: (mapping: CadMapping) => void;
}) {
	const [bodies, setBodies] = useState<Record<number, BodyChoice>>({});
	const [boundaries, setBoundaries] = useState<BoundaryChoice[]>([firstBoundary]);
	const [confirmedContacts, setConfirmedContacts] = useState<number[]>([]);
	const exteriorFaces = revision.bodies.flatMap(body =>
		(Object.keys(sideLabel) as Array<keyof typeof sideLabel>).flatMap(side =>
			contacts.faces.some(face => face.cadName === body.cadName && face.side === side) ? [] : [{ cadName: body.cadName, side }],
		),
	);
	const materialIds = new Set(materials.map(material => material.id));
	const bodyMapping = revision.bodies.flatMap(({ cadName }, index) => {
		const { materialId } = bodies[index] ?? emptyBody;
		return materialIds.has(materialId) ? [{ cadName, materialId }] : [];
	});
	const heatSources = revision.bodies.flatMap(({ cadName }, index) => {
		const power = bodies[index]?.powerW.trim();
		return power ? [{ cadName, powerW: Number(power) }] : [];
	});
	const boundaryMapping = boundaries.flatMap(boundary => {
		const face = boundary.faceId && exteriorFaces[Number(boundary.faceId)];
		const temperatureC = Number(boundary.temperatureC);
		return face && boundary.temperatureC.trim() && Number.isFinite(temperatureC) && temperatureC > -273.15
			? [{ ...face, temperatureC }] : [];
	});
	const canAdopt = bodyMapping.length === revision.bodies.length &&
		boundaryMapping.length > 0 && boundaryMapping.length === boundaries.length &&
		new Set(boundaries.map(boundary => boundary.faceId)).size === boundaries.length &&
		heatSources.every(({ powerW }) => Number.isFinite(powerW) && powerW > 0) &&
		confirmedContacts.length === contacts.pairs.length;

	function setBody(index: number, change: Partial<BodyChoice>) {
		setBodies(choices => ({ ...choices, [index]: { ...emptyBody, ...choices[index], ...change } }));
	}

	function setBoundary(id: number, change: Partial<Omit<BoundaryChoice, "id">>) {
		setBoundaries(choices => choices.map(choice => choice.id === id ? { ...choice, ...change } : choice));
	}

	return <form aria-label="Map revised CAD for simulation" onSubmit={event => {
		event.preventDefault();
		if (disabled || reviewRequired || !canAdopt) return;
		onAdopt({ bodies: bodyMapping, boundaries: boundaryMapping, heatSources, interfaces: contacts.pairs.map(between => ({ between })) });
	}}>
		<fieldset className="dialog-fields" disabled={disabled}>
			<h4>Map revised CAD for simulation</h4>
			<p className="muted small">Assign materials and thermal conditions to the inspected solids. The new setup uses steady solid conduction; outer faces without a temperature are insulated. Adoption requires a new mesh and simulation review.</p>
			<fieldset className="handoff-choices">
				<legend>Solids</legend>
				{materials.length === 0 && <p className="handoff-message small">No solid materials are available. Define a solid material in the task and create a new handoff.</p>}
				<ul className="handoff-items">{revision.bodies.map(({ cadName }, index) => {
					const choice = bodies[index] ?? emptyBody;
					return <li key={cadName}>
						<strong>{cadName}</strong>
						<label className="field">Material for {cadName}
							<Select aria-label={`Material for ${cadName}`} value={choice.materialId} required onValueChange={value => setBody(index, { materialId: value })}>
								<SelectOption value="">Select a solid material</SelectOption>
								{materials.map(material => <SelectOption key={material.id} value={material.id}>{material.name} ({material.id})</SelectOption>)}
							</Select>
						</label>
						<label className="field">Heat power for {cadName} (W, optional)
							<input type="number" step="any" value={choice.powerW} placeholder="No heat source"
								aria-invalid={!!choice.powerW && Number(choice.powerW) <= 0}
								onChange={event => setBody(index, { powerW: event.currentTarget.value })} />
							{!!choice.powerW && Number(choice.powerW) <= 0 && <span className="warn small">Enter a positive power, or leave this blank.</span>}
						</label>
					</li>;
				})}</ul>
			</fieldset>
			<fieldset className="handoff-choices">
				<legend>Fixed-temperature faces</legend>
				<p className="muted small">Set at least one exposed face on each separate group of solids. Faces used for contact are excluded.</p>
				<ul className="handoff-items">{boundaries.map((boundary, index) => <li key={boundary.id}>
					<label className="field">Fixed-temperature face {index + 1}
						<Select aria-label={`Fixed-temperature face ${index + 1}`} value={boundary.faceId} required onValueChange={value => setBoundary(boundary.id, { faceId: value })}>
							<SelectOption value="">Select an exposed face</SelectOption>
							{exteriorFaces.map(({ cadName, side }, faceIndex) => {
								const faceId = String(faceIndex);
								return <SelectOption key={faceId} value={faceId} disabled={boundaries.some(other => other.id !== boundary.id && other.faceId === faceId)}>
									{cadName} · {sideLabel[side]}
								</SelectOption>;
							})}
						</Select>
					</label>
					<label className="field">Temperature for face {index + 1} (°C)
						<input type="number" step="any" required value={boundary.temperatureC}
							aria-invalid={Number(boundary.temperatureC) <= -273.15}
							onChange={event => setBoundary(boundary.id, { temperatureC: event.currentTarget.value })} />
						{Number(boundary.temperatureC) <= -273.15 && <span className="warn small">Enter a temperature above −273.15 °C.</span>}
					</label>
					{boundaries.length > 1 && <div className="row"><button type="button" onClick={() => setBoundaries(choices => choices.filter(choice => choice.id !== boundary.id))}>
						Remove face {index + 1}
					</button></div>}
				</li>)}</ul>
				<button type="button" disabled={boundaries.length >= exteriorFaces.length} onClick={() => setBoundaries(choices => [
					...choices, { ...firstBoundary, id: (choices.at(-1)?.id ?? 0) + 1 },
				])}>Add fixed-temperature face</button>
			</fieldset>
			<fieldset className="handoff-choices">
				<legend>Thermal contacts</legend>
				{contacts.pairs.length === 0 ? <p className="muted small">The inspected solids share no faces.</p> : <>
					<p className="muted small">Confirm perfect thermal contact for each detected pair.</p>
					{contacts.pairs.map(([first, second], index) => <label key={index} className="handoff-check">
						<input type="checkbox" checked={confirmedContacts.includes(index)} onChange={event => {
							const { checked } = event.currentTarget;
							setConfirmedContacts(choices => checked ? [...choices, index] : choices.filter(choice => choice !== index));
						}} />
						<span>{first} ↔ {second}</span>
					</label>)}
				</>}
			</fieldset>
			<div className="row"><button type="submit" className="primary" disabled={!canAdopt || reviewRequired}>Adopt CAD revision</button></div>
		</fieldset>
	</form>;
}
