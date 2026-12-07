import { Select, SelectOption } from "../ui/Select.tsx";
import { useState } from "react";
import type { ChatGPTConnectionConfig, CollaborationConfig } from "../../shared/collaboration.ts";

const empty: ChatGPTConnectionConfig = { tunnelId: "", resourceUrl: "", issuer: "", ownerSubject: "", clientId: "" };

export function ConnectionForm({ config, pending, save, cancel }: {
	config?: CollaborationConfig;
	pending: boolean;
	save(value: CollaborationConfig): void;
	cancel(): void;
}) {
	const [destination, setDestination] = useState(config?.destination ?? "home");
	const [conversationUrl, setConversationUrl] = useState(config?.destination === "conversation" ? config.conversationUrl : "");
	const [remote, setRemote] = useState(config?.remote);
	const [external, setExternal] = useState(Boolean(config?.remote?.externalMcpUrl));

	function field(key: keyof ChatGPTConnectionConfig, label: string, hint: string, maxLength: number, required = true, type = "text") {
		return <label className="field">{label}
			<input type={type} autoComplete="off" spellCheck={false} maxLength={maxLength} required={required}
				value={remote?.[key] ?? ""} disabled={pending}
				onChange={event => {
					const value = key === "externalLoopbackPort" ? Number(event.currentTarget.value) || undefined : event.currentTarget.value;
					setRemote(previous => ({ ...empty, ...previous, [key]: value }));
				}} />
			<span className="muted small">{hint}</span>
		</label>;
	}

	return <form onSubmit={event => {
		event.preventDefault();
		const { externalMcpUrl, externalLoopbackPort, ...base } = remote ?? empty;
		save({ ...(destination === "conversation" ? { destination, conversationUrl: conversationUrl.trim() } : { destination }),
			...(remote ? { remote: external ? { ...base, tunnelId: "", externalMcpUrl, externalLoopbackPort } : base } : {}) });
	}}>
		<label className="field">Open ChatGPT to
			<Select aria-label="Open ChatGPT to" value={destination} disabled={pending} onValueChange={value => setDestination(value === "conversation" ? "conversation" : "home")}>
				<SelectOption value="home">Home page</SelectOption>
				<SelectOption value="conversation">Existing conversation</SelectOption>
			</Select>
		</label>
		{destination === "conversation" && <label className="field">ChatGPT conversation link
			<input type="url" value={conversationUrl} onChange={event => setConversationUrl(event.currentTarget.value)}
				disabled={pending} placeholder="https://chatgpt.com/c/…" required maxLength={120} />
		</label>}
		<label className="handoff-check">
			<input type="checkbox" checked={!!remote} disabled={pending} onChange={event => setRemote(event.currentTarget.checked ? config?.remote ?? empty : undefined)} />
			<span>Configure an authenticated connection</span>
		</label>
		{remote && <>
			<label className="field">Connection type
				<Select aria-label="Connection type" value={external ? "external" : "openai"} disabled={pending} onValueChange={value => setExternal(value === "external")}>
					<SelectOption value="openai">OpenAI tunnel</SelectOption><SelectOption value="external">External HTTPS ingress</SelectOption>
				</Select>
			</label>
			{external ? <>
				{field("externalMcpUrl", "Public MCP endpoint", "Enter the external HTTPS address ending in /mcp.", 1024, true, "url")}
				{field("externalLoopbackPort", "Local MCP port", "Enter the loopback port your ingress forwards to on this computer.", 5, true, "number")}
			</> : field("tunnelId", "OpenAI tunnel ID", "Copy the ID from the OpenAI Platform Tunnels page.", 39)}
			{external ? field("resourceUrl", "OAuth API audience", "Enter the stable API audience registered with your OAuth provider.", 1024, true, "url") :
				field("resourceUrl", "MCP resource URL", "Use the exact HTTPS resource advertised by the connection as the OAuth API audience. Leave blank if you are only setting up discovery.", 1024, false, "url")}
			{field("issuer", "OAuth issuer", "Copy the issuer from your provider’s OAuth metadata, including any trailing slash.", 1024, true, "url")}
			{field("ownerSubject", "OAuth user ID", "Use your account’s subject (sub) from the provider dashboard.", 256, false)}
			{field("clientId", "ChatGPT OAuth client ID", "Use the client ID or client metadata URL shown in ChatGPT’s connection settings.", 256, false)}
			<p className="muted small">The provider must support S256 PKCE and issue access tokens for <code>handoffs:read</code> and <code>handoffs:submit</code>. Set the resource URL and both IDs before authorizing access to a handoff.</p>
		</>}
		<div className="row">
			<button className="primary" disabled={pending} type="submit">Save configuration</button>
			<button disabled={pending} type="button" onClick={cancel}>Cancel</button>
		</div>
	</form>;
}
