import type { AppStatus } from "../../shared/api.ts";

export function DesktopControlSettings({ status }: { status: AppStatus }) {
	const control = status.computerUse;
	if (!control) return null;
	return <section className="settings-section">
		<h3>Desktop control</h3>
		<p className="small muted">{control.available ? "Computer-use tools are available to the assistant." : "Computer-use tools are unavailable in this build."} The helper starts when a desktop tool is used.</p>
		<p className="small muted">On first use, grant Accessibility and Screen Recording to ThermalSim Computer Use in macOS System Settings. Stop cancels the current desktop operation.</p>
		<details className="settings-detail"><summary>Helper and skills</summary>
			<p className="small muted">This installation loads skills only from its own folders.</p>
			<code className="folder-path">{control.helperPath}</code>
			{control.skillsDirectories.map(path => <code key={path} className="folder-path">{path}</code>)}
		</details>
	</section>;
}
