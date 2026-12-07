import { useEffect, useRef, type FormEvent } from "react";
import { CLOUD_JOB_MIN_MEMORY_GIB, type CloudJobTarget, type CloudResourcesRequest } from "../../shared/cloud-job.ts";

export const cloudNumber = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 2 });

export type CloudFormLimits = Omit<CloudResourcesRequest, "targetId">;

export const defaultCloudMemoryGiB = (target: CloudJobTarget, estimate?: number) =>
	Math.min(Math.max(1, Math.ceil(estimate ?? 1)), target.maxMemoryGiB);

const instructions = {
	"mesh-resident": "Generate and strictly check the mesh on this runtime. Keep it there for a separate solver approval.",
	"mesh-local": "Generate and check a mesh on this runtime. The returned mesh must pass local acceptance before solver approval.",
	"solve-resident": "Reuse the verified mesh on its original runtime. Review the solver inputs and resource request before approving submission.",
	"solve-local": "Prepare the accepted mesh and confirmed inputs for this runtime. Review the transfer and resource request before approving submission.",
};

export function CloudJobResourcesForm({ target, memoryEstimateGiB, disabled, mode, ready, mpiSelection, onSizing, onPrepare }: {
	target: CloudJobTarget;
	memoryEstimateGiB?: number;
	disabled: boolean;
	mode: keyof typeof instructions;
	ready: boolean;
	mpiSelection?: { ranks: number; memoryGiB: number };
	onSizing(request: CloudFormLimits): void;
	onPrepare(request: CloudFormLimits): void;
}) {
	const mesh = mode === "mesh-resident" || mode === "mesh-local";
	const readLimits = (form: HTMLFormElement): CloudFormLimits => {
		const fields = new FormData(form);
		return { cores: mesh ? 1 : Number(fields.get("cores")), memoryGiB: Number(fields.get("memoryGiB")), wallMinutes: Number(fields.get("wallMinutes")) };
	};
	const formRef = useRef<HTMLFormElement>(null);
	const rankRef = useRef<HTMLInputElement>(null);
	const memoryRef = useRef<HTMLInputElement>(null);
	const applied = useRef<typeof mpiSelection>(undefined);
	useEffect(() => {
		if (!mpiSelection || applied.current === mpiSelection || !rankRef.current || !memoryRef.current || !formRef.current) return;
		applied.current = mpiSelection;
		rankRef.current.value = String(mpiSelection.ranks);
		memoryRef.current.value = String(mpiSelection.memoryGiB);
		onSizing(readLimits(formRef.current));
	}, [mpiSelection, onSizing]);
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (disabled || !ready) return;
		onPrepare(readLimits(event.currentTarget));
	};
	return <form ref={formRef} className="cloud-job-form" onSubmit={submit} onChange={event => onSizing(readLimits(event.currentTarget))}>
		<p>{instructions[mode]}</p>
		{mesh ? <p>CPU cores · 1</p> : <label>CPU cores <input ref={rankRef} name="cores" type="number" min={1} max={target.maxCores} step={1} defaultValue={1} required disabled={disabled} /></label>}
		<label>Required RAM (GiB) <input ref={memoryRef} name="memoryGiB" type="number" min={CLOUD_JOB_MIN_MEMORY_GIB} max={target.maxMemoryGiB} step="any"
			defaultValue={defaultCloudMemoryGiB(target, memoryEstimateGiB)} required disabled={disabled} /></label>
		<label>Time limit (minutes) <input name="wallMinutes" type="number" min={1} max={target.maxWallMinutes} step={1}
			defaultValue={Math.min(30, target.maxWallMinutes)} required disabled={disabled} /></label>
		<p>Runtime capacity · {target.maxCores} CPU cores · {cloudNumber(target.maxMemoryGiB)} GiB RAM · {target.maxWallMinutes} minute maximum</p>
		<button type="submit" disabled={disabled || !ready}>{mesh ? "Prepare cloud mesh" : mode === "solve-resident" ? "Prepare in-place cloud solve" : "Prepare cloud solve"}</button>
	</form>;
}
