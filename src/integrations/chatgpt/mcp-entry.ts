import { runWorker } from "./mcp/worker.ts";

if (process.connected) runWorker({
	onMessage: handler => process.on("message", handler),
	onClose: handler => process.on("disconnect", handler),
	send: message => { if (process.connected) process.send?.(message, () => {}); },
});
