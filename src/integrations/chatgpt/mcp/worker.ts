import { randomUUID } from "node:crypto";
import { maxRpcInFlight, parseParentMessage, type ParentReply, type WorkerMessage, type WorkerPort } from "./rpc.ts";
import { listenHandoffMcp } from "./server.ts";

type Request = Extract<WorkerMessage, { type: "verify" | "tool" }>;
type RequestPayload = Omit<Extract<Request, { type: "verify" }>, "rpcId"> |
	Omit<Extract<Request, { type: "tool" }>, "rpcId">;

interface Pending {
	replyType: ParentReply["type"];
	finish: (reply?: ParentReply) => void;
}

export function runWorker(port: WorkerPort): void {
	const pending = new Map<string, Pending>();
	let opening: ReturnType<typeof listenHandoffMcp> | undefined;
	let stopping = false;

	function send(message: WorkerMessage): boolean {
		try { port.send(message); return true; }
		catch { return false; }
	}

	function perform(payload: RequestPayload, signal: AbortSignal): Promise<ParentReply | undefined> {
		if (stopping || signal.aborted || pending.size >= maxRpcInFlight) return Promise.resolve(undefined);
		const rpcId = randomUUID();
		return new Promise(resolve => {
			const replyType = payload.type === "verify" ? "verified" : "result";
			const finish: Pending["finish"] = reply => {
				pending.delete(rpcId);
				clearTimeout(timer);
				signal.removeEventListener("abort", cancel);
				resolve(reply);
			};
			const cancel = () => {
				finish();
				send({ type: "cancel", rpcId });
			};
			const timer = setTimeout(cancel, payload.type === "verify" ? 5000 : 10_000);
			pending.set(rpcId, { replyType, finish });
			signal.addEventListener("abort", cancel, { once: true });
			if (!send({ ...payload, rpcId })) finish();
		});
	}

	function close(fault = false): void {
		if (stopping) return;
		stopping = true;
		for (const [rpcId, operation] of pending) {
			operation.finish();
			send({ type: "cancel", rpcId });
		}
		void (async () => {
			try { await (await opening)?.close(); }
			catch { fault = true; }
			send({ type: fault ? "fault" : "stopped" });
		})();
	}

	port.onClose(() => close());
	port.onMessage(raw => {
		const message = parseParentMessage(raw);
		if (stopping || !message) return;
		if (message.type === "close") { close(); return; }
		if (message.type === "init") {
			if (opening) return;
			opening = listenHandoffMcp(message.config, {
				async verify(token, signal) {
					const reply = await perform({ type: "verify", token }, signal);
					return reply?.type === "verified" ? reply.status : "unavailable";
				},
				async call(token, call, signal) {
					const reply = await perform({ type: "tool", token, call }, signal);
					return reply?.type === "result" ? reply.result : { ok: false, code: "UNAVAILABLE" };
				},
			}, () => close(true));
			void opening.then(server => {
				if (!stopping && !send({ type: "ready", url: server.url })) close(true);
			}, () => close(true));
			return;
		}
		const operation = pending.get(message.rpcId);
		if (operation?.replyType === message.type) operation.finish(message);
	});
}
