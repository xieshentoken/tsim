import { useEffect, useRef, useState } from "react";
import type { EngineerAssignment } from "../../shared/engineer-setup.ts";
import type { RegistryMaterialChoice, RegistryMaterialPreview, RegistryMaterialTarget } from "../../shared/registry-materials.ts";
import type { RegistryMaterialsApi } from "../../shared/registry-materials-api.ts";

export function RegistryMaterialPicker({ api, target, cadName, hint, hasLocalMaterial, disabled, onApplied }: {
	api: RegistryMaterialsApi;
	target: RegistryMaterialTarget;
	cadName: string;
	hint: string;
	hasLocalMaterial: boolean;
	disabled: boolean;
	onApplied: (assignment: EngineerAssignment) => void;
}) {
	const lookupId = useRef("");
	const attempted = useRef(false);
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState(hint);
	const [choices, setChoices] = useState<RegistryMaterialChoice[]>();
	const [preview, setPreview] = useState<RegistryMaterialPreview>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const current = useRef(0);
	useEffect(() => {
		lookupId.current = crypto.randomUUID();
		const id = lookupId.current;
		return () => { current.current++; void api.cancel(id).catch(() => {}); };
	}, [api]);
	const run = async <T,>(action: () => Promise<T>, receive: (value: T) => void) => {
		const request = ++current.current;
		setPending(true);
		setError("");
		try {
			const result = await action();
			if (request === current.current) receive(result);
		} catch (reason) {
			if (request === current.current) setError((reason instanceof Error ? reason.message : String(reason))
				.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
		} finally { if (request === current.current) setPending(false); }
	};
	const search = (text: string) => {
		setPreview(undefined);
		setChoices(undefined);
		return run(() => api.search(lookupId.current, target, text), setChoices);
	};
	useEffect(() => {
		if (!hint || hasLocalMaterial || disabled || attempted.current) return;
		attempted.current = true;
		let active = true;
		void api.settings().then(connection => {
			if (!active || !connection.configured) return;
			setOpen(true);
			void search(hint);
		}, () => {});
		return () => { active = false; };
	}, [hint, hasLocalMaterial, disabled]);
	const close = () => {
		attempted.current = true;
		current.current++;
		void api.cancel(lookupId.current).catch(() => {});
		setOpen(false);
		setPending(false);
		setChoices(undefined);
		setPreview(undefined);
		setError("");
	};
	if (!open) return <button disabled={disabled} onClick={() => { attempted.current = true; setOpen(true); }}>Find Registry material for {cadName}</button>;
	return <section className="stack" aria-label={`Registry material for ${cadName}`}>
		<div className="row"><strong>Registry material for {cadName}</strong><button disabled={disabled} onClick={close}>Close lookup</button></div>
		<form className="row" onSubmit={event => { event.preventDefault(); if (!pending && query.trim().length >= 2) void search(query); }}>
			<label>Material name or grade <input value={query} onChange={event => setQuery(event.target.value)} disabled={pending || disabled} /></label>
			<button disabled={pending || disabled || query.trim().length < 2}>Search Registry</button>
		</form>
		{pending && <p role="status">Reading Registry…</p>}
		{error && <p role="alert">{error} You can select a local material or enter the properties manually.</p>}
		{choices && !choices.length && <p role="status">No approved solid material cards match this search.</p>}
		{choices && choices.length > 0 && <ul>{choices.map(choice => <li key={choice.ref}>
			<button type="button" disabled={pending || disabled} onClick={() => {
				setPreview(undefined);
				void run(() => api.preview(lookupId.current, target, choice.ref), setPreview);
			}}>{choice.name} · {choice.ref} · {choice.provenance}</button>
		</li>)}</ul>}
		{preview && <div className="stack">
			<strong>{preview.material.name} · {preview.source.ref}</strong>
			<p>k {preview.material.conductivity.kind === "isotropic" ? preview.material.conductivity.wPerMK : "—"} W/(m·K) · ρ {preview.material.densityKgPerM3} kg/m³ · cp {preview.material.specificHeatJPerKgK} J/(kg·K)</p>
			{preview.warnings.length > 0 && <ul>{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
			<button disabled={disabled || pending} onClick={() => void run(() => api.apply(lookupId.current), onApplied)}>Use this material in {cadName}</button>
		</div>}
	</section>;
}
