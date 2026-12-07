import { goalsText } from "../../../engine/goals.ts";
import { bodiesOf } from "../../../spec/bodies.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
import { HeatLoadSummary } from "../HeatLoadSummary.tsx";

export function WorkflowSetupReview({ spec, showParts = true }: { spec: SimulationSpec; showParts?: boolean }) {
	const bodies = spec.geometry.kind === "cad" ? spec.geometry.bodies : bodiesOf(spec.geometry);
	return <>
		{spec.geometry.kind === "cad" && <>
			<h3>STEP units</h3>
			<p>{spec.geometry.units ?? "Unit to confirm"}{spec.geometry.units && (spec.geometry.unitsConfirmedByUser ? " · Confirmed" : " · Pending user confirmation")}</p>
		</>}
		{spec.fluidDomain?.kind === "coverPlate" && <>
			<h3>Cover ports</h3>
			<ul>{spec.fluidDomain.ports.map(port => <li key={port.id}>{port.id} · Ø{port.diameterMm} mm at ({port.xMm}, {port.yMm}) mm</li>)}</ul>
			<p>Pin tips under an opening are insulated walls. The coolant opening excludes the area covered by pins.</p>
		</>}
		{spec.physics?.time.kind === "transient" && <>
			<h3>Transient time settings</h3>
			<p>End time {spec.physics.time.endTimeS} s · Maximum write interval {spec.physics.time.writeEveryS} s</p>
			{spec.heatSources.filter(source => source.profile?.length).map(source =>
				<p key={source.id}>{source.id} · {source.profile!.length} power profile points</p>)}
		</>}
		<HeatLoadSummary spec={spec} />
		{spec.fluidDomain && <>
			<h3>Fluid domains</h3>
			<p>{spec.fluidDomain.kind === "fromCad" ? spec.fluidDomain.body
				: spec.materials[spec.fluidDomain.material]?.name ?? spec.fluidDomain.material} · {spec.fluidDomain.kind}</p>
			{spec.fluidDomain.kind === "enclosure" && <p>{Object.entries(spec.fluidDomain.paddingMm).map(([side, mm]) => `${side} ${mm} mm`).join(" · ")}</p>}
		</>}
		{spec.physics && <><h3>Thermal physics</h3>
		<p>{spec.physics.time.kind === "steady" ? "Steady state" : "Transient"} · Gravity {spec.physics.gravity.kind === "off" ? "Off" : "On"}
			· Radiation {spec.physics.radiation === "none" ? "Off" : spec.physics.radiation}
			{spec.physics.initialTemperatureC !== undefined && ` · Initial temperature ${spec.physics.initialTemperatureC} °C`}</p></>}
		{spec.boundaries.length > 0 && <>
			<h3>Boundary conditions</h3>
			<ul>{spec.boundaries.map(({ id, condition }) => <li key={id}>{id} · {condition.kind}
				{condition.kind === "fixedTemperature" && ` · ${condition.temperatureC} °C`}
				{condition.kind === "convective" && ` · h ${condition.hWPerM2K} W/(m²·K) · Ambient ${condition.ambientTemperatureC} °C`}
				{condition.kind === "heatFlux" && ` · ${condition.wPerM2} W/m²`}
				{condition.kind === "surfacePower" && ` · ${condition.powerW} W`}
			</li>)}</ul>
		</>}
		{showParts && <><h3>Parts and materials</h3>
		<ul>
			{bodies.map(body => <li key={body.id}>
				<strong>{body.id}</strong> · {body.role === "ignore" ? "Excluded" : spec.materials[body.material]?.name ?? body.material}
			</li>)}
		</ul></>}
		<h3>Mesh</h3>
		<p>{spec.mesh.mesher} · {spec.mesh.resolution} · up to {spec.mesh.maxCells.toLocaleString()} cells
			{spec.mesh.cellSizeMm !== undefined && ` · ${spec.mesh.cellSizeMm} mm`}
			{spec.execution && ` · ${spec.execution.cores} processes`}</p>
		{spec.goals && <p>{goalsText(spec.goals)}</p>}
		{spec.assumptions.length > 0 && <>
			<h3>Assumptions</h3>
			<ul>{spec.assumptions.map(assumption => <li key={assumption.path}>{assumption.rationale} <code>{assumption.path}</code></li>)}</ul>
		</>}
		<details>
			<summary>Boundary conditions, contacts and full settings</summary>
			<pre>{JSON.stringify(spec, null, 2)}</pre>
		</details>
	</>;
}
