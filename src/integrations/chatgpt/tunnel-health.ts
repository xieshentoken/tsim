import { get } from "node:http";

export type TunnelHealthFault = "authentication" | "permission" | "tunnelNotFound" | "network" | "discovery" | "mcp";

function requestHealth(socketPath: string, path: string, signal: AbortSignal, readBody: boolean) {
	return new Promise<{ status?: number; body: string } | undefined>(resolve => {
		const request = get({ socketPath, path, signal: AbortSignal.any([signal, AbortSignal.timeout(850)]) }, response => {
			if (!readBody) {
				resolve({ status: response.statusCode, body: "" });
				response.destroy();
				return;
			}
			const chunks: Buffer[] = [];
			let length = 0;
			response.on("data", (chunk: Buffer) => {
				length += chunk.length;
				if (length > 24 * 1024) {
					resolve(undefined);
					response.destroy();
				} else chunks.push(chunk);
			});
			response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
			response.on("error", () => resolve(undefined));
		});
		request.on("error", () => resolve(undefined));
	});
}

async function component(socketPath: string, name: "control-plane" | "oauth" | "mcp", signal: AbortSignal) {
	const response = await requestHealth(socketPath, `/health/${name}`, signal, true);
	if (response?.status !== 200) return undefined;
	try {
		const value = JSON.parse(response.body);
		if (value?.schema_version === 1 && value.component === name) return value as {
			state?: unknown; status?: unknown; details?: {
				last_success?: unknown; failure_category?: unknown; http_status?: unknown;
				startup_probe?: { state?: unknown };
			};
		};
	} catch {}
	return undefined;
}

/** The CLI's /readyz covers local startup. A successful poll proves platform access. */
export async function readTunnelHealth(socketPath: string, signal: AbortSignal): Promise<{
	ready: boolean; fault?: TunnelHealthFault;
}> {
	const [startup, control] = await Promise.all([
		requestHealth(socketPath, "/readyz", signal, false),
		component(socketPath, "control-plane", signal),
	]);
	switch (control?.details?.http_status) {
		case 401: return { ready: false, fault: "authentication" };
		case 403: return { ready: false, fault: "permission" };
		case 404: return { ready: false, fault: "tunnelNotFound" };
	}
	if (startup?.status === 200 && control?.status === "ok" && typeof control.details?.last_success === "string" &&
		(control.state === "idle" || control.state === "polling" || control.state === "backpressured")) return { ready: true };
	if (startup?.status === 503) {
		const [oauth, mcp] = await Promise.all([component(socketPath, "oauth", signal), component(socketPath, "mcp", signal)]);
		if (oauth?.state === "failed") return { ready: false, fault: "discovery" };
		if (mcp?.details?.startup_probe?.state === "failed") return { ready: false, fault: "mcp" };
	}
	return { ready: false, ...(control?.details?.failure_category === "network_error" ? { fault: "network" } : {}) };
}
