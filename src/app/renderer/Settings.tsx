import { useState } from "react";
import type { AppStatus } from "../shared/api.ts";
import { Modal } from "./ui/Modal.tsx";
import { Icon } from "./ui/Icon.tsx";
import { ModelConfiguration } from "./settings/ModelConfiguration.tsx";
import { CloudProviderSettings } from "./settings/CloudProviderSettings.tsx";
import { WebResearchSettings } from "./settings/WebResearchSettings.tsx";
import { DesktopControlSettings } from "./settings/DesktopControlSettings.tsx";
import { RegistryConnectionSettings } from "./settings/RegistrySettings.tsx";
import { ProjectSelect } from "./workspace/ProjectSelect.tsx";

export function Settings({ status, busy = false, onClose, refresh, projectSwitchDisabled, onOpenProject, onCreateProject }: {
	status: AppStatus; busy?: boolean; onClose: () => void; refresh: () => Promise<void>;
	projectSwitchDisabled: boolean; onOpenProject: (name: string) => Promise<void>; onCreateProject: (name: string) => Promise<void>;
}) {
	const api = window.thermal;
	const [endpoint, setEndpoint] = useState({ provider: "ollama", baseUrl: "http://127.0.0.1:11434/v1", modelId: "", apiKey: "" });
	const [project, setProject] = useState("");
	const [error, setError] = useState<string>();
	const [pending, setPending] = useState(false);
	const act = (action: () => Promise<unknown>, onSuccess: () => void | Promise<void> = refresh) => () => {
		if (pending) return;
		setError(undefined);
		setPending(true);
		void action().then(onSuccess, (cause: Error) => setError(cause.message)).finally(() => setPending(false));
	};
	const { runtime } = status;
	return <Modal label="Settings" className="settings" onClose={onClose}>
		<div className="row spread dialog-heading"><div><h2>Settings</h2><p className="muted">Models, projects and this installation.</p></div>
			<button className="icon-button" onClick={onClose} aria-label="Close settings"><Icon name="close" /></button></div>
		{error && <div className="msg msg-error" role="alert">{error}</div>}
		<fieldset className="dialog-fields" disabled={pending} aria-busy={pending}>
			<section className="settings-section">
				<h3>AI model</h3><p className="muted small">In use: <strong>{status.model ? status.model.provider + " / " + status.model.name : "No model selected"}</strong></p>
				<ModelConfiguration status={status} busy={busy} onSelect={(provider, id, effort) => act(() => api.selectModel(provider, id, effort))()} />
				<CloudProviderSettings status={status} busy={busy} run={action => act(action)()} />
				<details className="settings-detail"><summary>Local or self-hosted model</summary>
					<p className="muted small">OpenAI-compatible endpoints, including Ollama, LM Studio and vLLM. A local model shares memory with the solver.</p>
					<div className="grid2">
						<label className="field">Provider name<input value={endpoint.provider} onChange={(event) => setEndpoint({ ...endpoint, provider: event.target.value })} /></label>
						<label className="field">Base URL<input value={endpoint.baseUrl} onChange={(event) => setEndpoint({ ...endpoint, baseUrl: event.target.value })} /></label>
						<label className="field">Model ID<input value={endpoint.modelId} placeholder="e.g. qwen3:14b" onChange={(event) => setEndpoint({ ...endpoint, modelId: event.target.value })} /></label>
						<label className="field">API key (optional)<input type="password" autoComplete="off" value={endpoint.apiKey} onChange={(event) => setEndpoint({ ...endpoint, apiKey: event.target.value })} /></label>
					</div><button disabled={!endpoint.provider || !endpoint.baseUrl || !endpoint.modelId} onClick={act(() => api.addEndpoint(endpoint))}>Add and use</button>
				</details>
			</section>
			<WebResearchSettings busy={busy} />
			{api.registryMaterials && <RegistryConnectionSettings api={api.registryMaterials} />}
			<DesktopControlSettings status={status} />
			<section className="settings-section"><h3>Projects</h3><div className="grid2">
				<ProjectSelect status={status} label="Open project" className="field" disabled={projectSwitchDisabled} onChange={(name) => act(() => onOpenProject(name), () => {})()} />
				<label className="field">New project name<div className="input-action"><input placeholder="Project name" maxLength={255} value={project} onChange={(event) => setProject(event.target.value)} /><button disabled={!project.trim() || projectSwitchDisabled} onClick={act(async () => { await onCreateProject(project); setProject(""); }, () => {})}>Create</button></div></label>
			</div></section>
			<section className="settings-section"><h3>App folder</h3><p className="small muted">Projects, settings and installed runtimes live here.</p><code className="folder-path">{status.home}</code>
				<details className="settings-detail"><summary>Runtime locations</summary><dl className="runtime-list">
					{([["OpenFOAM", runtime.openfoam], ["gmsh", runtime.gmsh], ["Python", runtime.python], ["CalculiX", runtime.calculix]] as const).map(([name, path]) => <div key={name}><dt>{name}</dt><dd>{path ? <code>{path}</code> : <span className="warn">Not installed</span>}</dd></div>)}
				</dl>{(!runtime.openfoam || !runtime.gmsh || !runtime.python || !runtime.calculix) && <p className="small">Install with <code>{runtime.setupCommand}</code>. See requirements.md.</p>}</details>
			</section>
		</fieldset>
	</Modal>;
}
