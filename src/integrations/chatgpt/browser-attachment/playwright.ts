import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const mcpVersion = "0.0.85";
const engineVersion = "1.66.0-alpha-2026-11-09";
type ToolName = "browser_run_code_unsafe" | "browser_file_upload";

export function playwrightError(name: ToolName, text: string): Error {
	// Backend initialization can fail before the MCP server applies JSON formatting.
	let detail = text.startsWith("### Error\n") ? text.slice("### Error\n".length) : "";
	if (text.startsWith("{")) {
		try {
			const response = JSON.parse(text);
			if (typeof response?.error === "string") detail = response.error;
		} catch { /* Use the static diagnostic below when the payload is invalid. */ }
	}
	const guard = detail.match(/\bP81_(TARGET|COMPOSER|DRAFT_(?:TEXT|CARD|SELECTION)|DUPLICATE|UPLOAD_PENDING)\b/)?.[0];
	if (guard) return new Error(guard);
	if (detail.includes("Playwright Extension not found")) return new Error("Playwright Extension was not found in the selected Chrome profile.");
	if (detail.includes("DOM.setFileInputFiles") && detail.includes("Not allowed")) return new Error("Chrome refused Playwright Extension's local file access.");
	if (/Extension disconnected before initialization|Playwright extension did not connect|unsupported protocol version/i.test(detail)) {
		return new Error("Playwright Extension did not complete its connection to Chrome.");
	}
	if (/EPERM|EACCES|permission denied/i.test(detail)) return new Error("The operating system denied a Playwright connection operation.");
	if (/WebSocket closed|Connection closed|Target page, context or browser has been closed|ECONNRESET|ECONNREFUSED/i.test(detail)) {
		return new Error("The Playwright connection closed while accessing the approved Chrome tab.");
	}
	const operation = detail.match(/Protocol error \((Browser\.getVersion|Target\.setAutoAttach|Target\.getTargetInfo|Page\.enable|Runtime\.enable|DOM\.setFileInputFiles)\)/)?.[1];
	if (operation) return new Error(`Chrome rejected the Playwright operation ${operation}.`);
	const firstLine = detail.split(/\r?\n/, 1)[0];
	const reason = firstLine.match(/^(?:\w*Error|browserType\.connectOverCDP|browser\.bind|browser\.newContext|Playwright):\s*(.*)$/)?.[1]
		.replace(/\b[\w+.-]+:\/\/\S+|[\w~.-]*[\\/]\S+|\b\S*(?:token|cookie|authorization)\S*\s*[:=]\s*\S+|\b[A-Za-z0-9_+\/=.-]{24,}\b/gi, "[redacted]")
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.slice(0, 180).trim();
	return new Error(reason ? `Playwright could not complete ${name}. ${reason}` : `Playwright could not complete ${name}.`);
}

export async function connectChromeExtension(root: string, workspace: string, profile: string, signal: AbortSignal, options?: { cli: string; chromeHome: string }) {
	const packageDir = options ? join(options.cli, "..") : join(root, "node_modules", "@playwright", "mcp");
	const metadata = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
	if (metadata.name !== "@playwright/mcp" || metadata.version !== mcpVersion) throw new Error("Unexpected Playwright MCP package version.");
	// Keep Playwright's Unix sockets below the macOS path limit without moving its temporary files outside this run.
	const socketDir = await mkdtemp(join(root, "s"));
	const client = new Client({ name: "ThermalSim STEP transfer", version: "1.0.0" });
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [options?.cli ?? join(packageDir, "cli.js"),
			"--extension", "--browser=chrome", `--profile-dir-name=${profile}`, "--ignore-roots",
			"--no-tab-group", "--no-webmcp", "--snapshot-mode=none", "--codegen=none", "--image-responses=omit"],
		cwd: workspace,
		env: { HOME: options?.chromeHome ?? homedir(), PATH: "/usr/bin:/bin", TMPDIR: workspace, PWTEST_SOCKETS_DIR: socketDir,
			...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
		stderr: "ignore",
		maxBufferSize: 64 * 1024,
	});
	const close = async () => {
		try { await client.close(); }
		finally { await rm(socketDir, { recursive: true, force: true }); }
	};
	try {
		await client.connect(transport, { timeout: 10_000, signal });
		const server = client.getServerVersion();
		if (server?.name !== "Playwright" || server.version !== engineVersion) throw new Error("Unexpected Playwright MCP engine version.");
	} catch (error) {
		await close();
		throw error;
	}
	return { ...attachmentBrowserTools(client, signal), close };
}

export function attachmentBrowserTools(client: Client, signal: AbortSignal) {
	async function call(name: ToolName, args: Record<string, unknown>, timeout: number, json = true) {
		let result;
		try { result = await client.callTool({ name, arguments: json ? { ...args, _meta: { json: true } } : args }, { timeout, signal }); }
		catch { throw new Error(`Playwright did not complete ${name}. Check Chrome and the local extension connection.`); }
		const block = result.content[0];
		if (block?.type !== "text" || block.text.length > 32_768) throw new Error("Unexpected Playwright MCP response.");
		if (result.isError) throw playwrightError(name, block.text);
		return block.text;
	}

	function structured(text: string): object {
		let response: unknown;
		try { response = JSON.parse(text); }
		catch { throw new Error("Playwright MCP did not return structured transfer data."); }
		if (!response || typeof response !== "object") throw new Error("Unexpected Playwright MCP response.");
		return response;
	}

	return {
		async run(code: string, timeout: number) {
			const response = structured(await call("browser_run_code_unsafe", { code }, timeout));
			if (!("result" in response) || typeof response.result !== "string") throw new Error("Playwright did not return transfer data.");
			return JSON.parse(response.result) as unknown;
		},
		async openChooser(code: string) {
			// The pinned MCP server's JSON format drops the modal section. Use the default text format here.
			const response = await call("browser_run_code_unsafe", { code }, 15_000, false);
			return /(?:^|\n)### Modal state\r?\n- \[File chooser\]: can be handled by browser_file_upload(?:\r?\n|$)/.test(response);
		},
		async upload(path: string) {
			await call("browser_file_upload", { paths: [path] }, 20_000);
		},
	};
}
