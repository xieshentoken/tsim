import { Select, SelectOption } from "../ui/Select.tsx";
import type { AppStatus } from "../../shared/api.ts";

export function ProjectSelect({ status, label, disabled, onChange, className }: {
	status?: AppStatus;
	label: string;
	disabled: boolean;
	onChange: (name: string) => void;
	className: string;
}) {
	const names = status ? [...new Set([status.project, ...status.projects])] : [];
	return <label className={className}>
		<span className="muted">{label}</span>
		<Select aria-label={label} value={status?.project ?? ""} disabled={!status || disabled} title={status && (status.projectNames?.[status.project] ?? status.project)}
			onValueChange={value => onChange(value)}>
			{status ? names.map(name => <SelectOption key={name} value={name}>{status.projectNames?.[name] ?? name}</SelectOption>) : <SelectOption value="">Loading…</SelectOption>}
		</Select>
	</label>;
}
