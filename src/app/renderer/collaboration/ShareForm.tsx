import { Select, SelectOption } from "../ui/Select.tsx";
import { useEffect, useRef, useState } from "react";
import { maxBrowserStepMiB } from "../../../collaboration/cad.ts";
import type { DraftInput, RequestBinding, RequestSnapshot } from "../../../collaboration/contracts.ts";
import type { CollaborationApi, CollaborationOptions, CollaborationPreview, CollaborationSelection, CollaborationTarget } from "../../shared/collaboration.ts";
import { kindLabel, SharedSnapshot } from "./SharedSnapshot.tsx";

type Range = { first: string; count: string };
const maxExcerptCharacters = 20_000;

function toggle<T>(values: readonly T[], value: T, checked: boolean): T[] {
	return checked ? [...values, value] : values.filter(item => item !== value);
}

interface ShareFormProps {
	api: CollaborationApi;
	target: CollaborationTarget;
	busy: boolean;
	revision?: { binding: RequestBinding; snapshot: RequestSnapshot };
	onPublish: (binding: RequestBinding) => void;
	onCancel: () => void;
}

export function ShareForm(props: ShareFormProps) {
	const { api, target: { project, taskId }, onCancel } = props;
	const [options, setOptions] = useState<CollaborationOptions>();
	const [error, setError] = useState<string>();
	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		let current = true;
		void api.overview().then(value => {
			if (!current) return;
			if (value.project !== project || value.activeId !== taskId) {
				setError("The active task changed. Open a new handoff in the current task.");
				return;
			}
			setOptions(value.options);
		}, cause => { if (current) setError(cause instanceof Error ? cause.message : String(cause)); });
		return () => { current = false; };
	}, [api, project, taskId, attempt]);

	if (options) return <ShareFields {...props} options={options} />;
	return <section className="handoff-section" aria-label="Handoff sharing options">
		<div className="row spread">
			<h3>{props.revision ? "New request revision" : "New handoff"}</h3>
			<button onClick={onCancel}>Cancel</button>
		</div>
		{error ? <>
			<p className="warn handoff-feedback" role="alert">{error}</p>
			<button onClick={() => { setError(undefined); setAttempt(value => value + 1); }}>Try again</button>
		</> : <p className="muted small handoff-feedback" role="status">Loading current task settings…</p>}
	</section>;
}

function ShareFields({ api, target, options, busy, revision, onPublish, onCancel }: ShareFormProps & { options: CollaborationOptions }) {
	const [kind, setKind] = useState<DraftInput["kind"]>(revision?.snapshot.kind ?? "setup");
	const [instructions, setInstructions] = useState(revision?.snapshot.instructions ?? "");
	const [fields, setFields] = useState<string[]>([]);
	const [materials, setMaterials] = useState<string[]>([]);
	const [references, setReferences] = useState<Record<string, Range>>({});
	const [preview, setPreview] = useState<CollaborationPreview>();
	const previewHeading = useRef<HTMLHeadingElement>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const locked = pending || busy;

	useEffect(() => {
		if (!preview) return;
		previewHeading.current?.focus({ preventScroll: true });
		previewHeading.current?.scrollIntoView({ block: "center", inline: "nearest" });
	}, [preview]);

	async function run(action: () => Promise<void>) {
		if (locked) return;
		setError(undefined);
		setPending(true);
		try { await action(); }
		catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
		finally { setPending(false); }
	}

	function update(action: () => void) {
		setPreview(undefined);
		setError(undefined);
		action();
	}

	function excerptSelections(): CollaborationSelection["references"] {
		return options.references.flatMap(document => {
			const range = references[document.id];
			if (!range) return [];
			const first = Number(range.first);
			const count = Number(range.count);
			if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count) || first < 1 || count < 1 ||
				count > maxExcerptCharacters || first + count - 1 > document.characters) {
				throw new Error(`Choose an excerpt within ${document.name} (${document.characters.toLocaleString()} characters).`);
			}
			return [{ id: document.id, startCharacter: first - 1, maxCharacters: count }];
		});
	}

	const keyOf = (setting: { kind: string; id: string }) => `${setting.kind}:${setting.id}`;

	return <section className="handoff-section" aria-labelledby="collaboration-compose">
		<div className="row spread">
			<h3 id="collaboration-compose">{revision ? "New request revision" : "New handoff"}</h3>
			<button onClick={onCancel} disabled={pending}>Cancel</button>
		</div>
		<p className="muted small">{revision
			? "Select what to share in this revision. Publishing replaces the previous shared snapshot."
			: "Choose the task information to include. Your conversation and original files stay private."}</p>
		<form onSubmit={event => {
			event.preventDefault();
			setPreview(undefined);
			void run(async () => setPreview(await api.preview({
				target, kind, instructions: instructions.trim(),
				settings: options.settings.filter(setting => fields.includes(keyOf(setting))).map(({ kind, id }) => ({ kind, id })),
				materialIds: materials,
				references: excerptSelections(),
				...(revision ? { revise: revision.binding } : {}),
			})));
		}}>
			<fieldset className="dialog-fields handoff-fields" disabled={locked}>
				<label className="field">Request type
					<Select aria-label="Request type" value={kind} onValueChange={value => update(() => setKind(value as DraftInput["kind"]))}>
						{Object.entries(kindLabel).map(([key, label]) => <SelectOption key={key} value={key}>{label}</SelectOption>)}
					</Select>
				</label>
				{kind === "cad" && <p className="muted small">Ask ChatGPT to revise the STEP or propose a local split along an X, Y or Z plane. After publishing, you can allow MCP transfer for small STEP files or use Browser STEP transfer for files up to {maxBrowserStepMiB} MiB. Manual import remains available for revisions up to 16 MiB.</p>}
				<label className="field">Instructions for ChatGPT
					<textarea required maxLength={16_000} rows={4} value={instructions}
						placeholder="Describe what you want ChatGPT to review or propose."
						onChange={event => update(() => setInstructions(event.currentTarget.value))} />
				</label>
				{options.settings.length > 0 && <fieldset className="handoff-choices">
					<legend>Task settings</legend>
					{options.settings.map(setting => {
						const key = keyOf(setting);
						return <label key={key} className="handoff-check">
							<input type="checkbox" checked={fields.includes(key)}
								onChange={event => update(() => setFields(toggle(fields, key, event.currentTarget.checked)))} />
							<span>{setting.label} <span className="muted small">· {setting.value}</span></span>
						</label>;
					})}
				</fieldset>}
				{options.materials.length > 0 && <fieldset className="handoff-choices">
					<legend>Material constants</legend>
					{options.materials.map(material => <label className="handoff-check" key={material.id}>
						<input type="checkbox" checked={materials.includes(material.id)}
							onChange={event => update(() => setMaterials(toggle(materials, material.id, event.currentTarget.checked)))} />
						<span>{material.name} <code>{material.id}</code></span>
					</label>)}
				</fieldset>}
				{options.references.length > 0 && <fieldset className="handoff-choices">
					<legend>Document excerpts</legend>
					{options.references.map(document => {
						const range = references[document.id];
						return <div key={document.id}>
							<label className="handoff-check">
								<input type="checkbox" checked={!!range} disabled={!document.characters}
									onChange={event => update(() => {
										const next = { ...references };
										if (event.currentTarget.checked) next[document.id] = { first: "1", count: String(Math.min(1_200, document.characters)) };
										else delete next[document.id];
										setReferences(next);
									})} />
								<span>{document.name} <span className="muted small">· {document.characters.toLocaleString()} characters</span></span>
							</label>
							{range && <div className="handoff-range">
								<label className="field">Start character
									<input type="number" min={1} max={document.characters} value={range.first} required
										onChange={event => update(() => setReferences({ ...references, [document.id]: { ...range, first: event.currentTarget.value } }))} />
								</label>
								<label className="field">Character count
									<input type="number" min={1} max={Math.min(maxExcerptCharacters, document.characters)} value={range.count} required
										onChange={event => update(() => setReferences({ ...references, [document.id]: { ...range, count: event.currentTarget.value } }))} />
								</label>
							</div>}
						</div>;
					})}
				</fieldset>}
				{!options.settings.length && !options.materials.length && !options.references.length &&
					<p className="muted small">This task has no supported settings, material constants, or attached document text to select.</p>}
				<div className="row"><button className="primary" disabled={!instructions.trim()} type="submit">Preview sharing</button></div>
			</fieldset>
		</form>
		{busy && <p className="muted small">Wait for the current task operation to finish.</p>}
		{preview && <section className="handoff-preview" aria-labelledby="collaboration-preview">
			<h4 id="collaboration-preview" ref={previewHeading} tabIndex={-1}>Sharing preview</h4>
			<SharedSnapshot draft={preview.draft} />
			<p className="muted small">Publishing saves this version locally. ChatGPT can read it once you authorize the connection.</p>
			<button className="primary" disabled={locked} onClick={() => void run(async () => {
				// A failed publication needs a fresh preview of the current task state.
				setPreview(undefined);
				onPublish(await api.publish(preview.id));
			})}>{revision ? "Publish revision locally" : "Publish locally"}</button>
		</section>}
		{pending && <p role="status" className="muted small handoff-feedback">Working…</p>}
		{error && <p role="alert" className="warn handoff-feedback">{error}</p>}
	</section>;
}
