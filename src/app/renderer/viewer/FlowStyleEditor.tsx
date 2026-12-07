import { useEffect, useState, type FormEvent } from "react";
import { Select, SelectOption } from "../ui/Select.tsx";
import { FLOW_LINE_WIDTHS } from "../../shared/flow-style.ts";
import { fineFlowSpacing, flowSpacingRange, validFlowSpacing, type FlowSamplingInfo } from "./flowSpacing.ts";

export interface FlowStyleControls {
	spacingMm?: number;
	continuity: "standard" | "long";
	lineWidth: number;
	samplingInfo: FlowSamplingInfo[];
	onSpacing: (value?: number) => void;
	onContinuity: (value: "standard" | "long") => void;
	onLineWidth: (value: number) => void;
}

type Props = FlowStyleControls & { revision: number; onPending: (value: boolean) => void };
const displayActual = (value: number) => Number(value.toPrecision(6));

/** Integration controls are separate from the purely visual line width. */
export function FlowStyleEditor({ spacingMm, continuity, lineWidth, samplingInfo, onSpacing, onContinuity, onLineWidth, revision, onPending }: Props) {
	const [custom, setCustom] = useState(spacingMm !== undefined);
	const [spacing, setSpacing] = useState(spacingMm === undefined ? "" : String(spacingMm));
	const [error, setError] = useState("");
	const {minimum, maximum, available} = flowSpacingRange(samplingInfo);
	const fine = fineFlowSpacing(samplingInfo);
	const legacyCoarse = available && spacingMm !== undefined && spacingMm > maximum;

	useEffect(() => {
		setCustom(spacingMm !== undefined);
		setSpacing(spacingMm === undefined ? "" : String(spacingMm));
		setError("");
	}, [spacingMm, revision]);
	const pending = custom && (spacingMm === undefined || !spacing.trim() || Number(spacing) !== spacingMm);
	useEffect(() => {
		onPending(pending);
		return () => onPending(false);
	}, [pending, onPending]);

	const selectSpacingMode = (mode: string) => {
		setCustom(mode === "custom");
		setError("");
		if (mode === "auto") onSpacing(undefined);
		else if (!spacing) setSpacing(String(samplingInfo[0]?.settings.spacingMm ?? ""));
	};
	const applySpacing = (event: FormEvent) => {
		event.preventDefault();
		const value = Number(spacing);
		if (!validFlowSpacing(value, spacing, samplingInfo, spacingMm)) {
			setError(available
				? `Enter a spacing from ${minimum} to ${maximum} mm.`
				: samplingInfo.length ? "These fluid sections have no common spacing range. Select one region or choose Automatic."
				: "Enter a positive finite spacing in millimetres.");
			return;
		}
		setError("");
		onSpacing(value);
	};
	const useFine = () => {
		if (fine === undefined) return;
		setCustom(true);setSpacing(String(fine));setError("");onSpacing(fine);
	};
	const spacingInfo = samplingInfo.length
		? samplingInfo.map(({ region, settings }) => `${region}: last sampled ${displayActual(settings.spacingMm)} mm (recommended ${settings.minSpacingMm}–${settings.maxSpacingMm} mm)`).join("; ")
		: "The recommended spacing range appears after the fluid section is sampled.";

	return <>
		<h3>Streamline paths</h3>
		<label className="contour-row">Seed spacing (mm)
			<Select aria-label="Streamline spacing mode" value={custom ? "custom" : "auto"} onValueChange={selectSpacingMode}>
				<SelectOption value="auto">Automatic</SelectOption>
				<SelectOption value="custom">Millimetres</SelectOption>
			</Select>
		</label>
		<button type="button" onClick={useFine} disabled={fine === undefined} title={fine === undefined ? "Sample a fluid section to find a fine spacing." : `Use ${fine} mm, one quarter of automatic spacing within the recommended range.`}>Fine spacing</button>
		{custom && <form onSubmit={applySpacing} noValidate>
			<div className="contour-limits"><label>Spacing (mm)
				<input aria-label="Streamline spacing (mm)" type="number" step="any"
					min={minimum} max={available ? Math.max(maximum, spacingMm ?? 0) : undefined}
					value={spacing} onChange={event => setSpacing(event.target.value)} />
			</label></div>
			<button type="submit">Apply spacing</button>
		</form>}
		{error && <p className="contour-error" role="alert">{error}</p>}
		{legacyCoarse && <p className="contour-hint">This saved spacing is above the recommended maximum of {maximum} mm. It remains available for saving; choose Automatic, Fine spacing, or enter a value in the recommended range to use denser paths.</p>}
		<p className="contour-hint" role="status" aria-label="Streamline spacing info">{spacingInfo}</p>
		<label className="contour-row">Continuity
			<Select aria-label="Streamline continuity" value={continuity} onValueChange={value => onContinuity(value as "standard" | "long")}>
				<SelectOption value="standard">Standard</SelectOption>
				<SelectOption value="long">Long streamlines</SelectOption>
			</Select>
		</label>
		<label className="contour-row">Stroke width (px)
			<Select aria-label="Streamline line width" value={lineWidth} onValueChange={value => onLineWidth(Number(value))}>
				{FLOW_LINE_WIDTHS.map(value => <SelectOption key={value} value={value}>{value} px</SelectOption>)}
			</Select>
		</label>
		<p className="contour-hint">Seed spacing controls path density in millimetres; paths may converge. Stroke width uses screen pixels and scales with PNG resolution.</p>
	</>;
}
