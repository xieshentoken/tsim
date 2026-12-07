import { useCallback, useEffect, useRef, useState } from "react";
import type { ThermalApi } from "../../shared/api.ts";
import type { ChatAttachment, ChatAttachmentList } from "../../shared/attachments.ts";

/** Attachment drafts belong to the host's task, independently of the text draft. */
export function useChatAttachments(api: ThermalApi, taskId: string | undefined, sessionKey: string) {
	const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
	const [loadedScope, setLoadedScope] = useState("");
	const [loading, setLoading] = useState(true);
	const [working, setWorking] = useState(false);
	const [error, setError] = useState("");
	const scope = useRef(sessionKey);
	const mutation = useRef(false);
	scope.current = sessionKey;
	const apply = (result: ChatAttachmentList, owner: string) => {
		if (scope.current === owner && result.taskId === taskId) setAttachments(result.attachments.filter(item => item.status === "pending"));
	};

	const refresh = useCallback(async () => {
		if (!taskId) return;
		const owner = sessionKey;
		try {
			const result = await api.chatAttachments(taskId);
			if (scope.current === owner && result.taskId === taskId) {
				setAttachments(result.attachments.filter(item => item.status === "pending"));
				setError("");
			}
		} catch (cause) { if (scope.current === owner) setError(cause instanceof Error ? cause.message : String(cause)); }
	}, [api, taskId, sessionKey]);
	const accepted = useCallback((files: ChatAttachment[]) => {
		const ids = new Set(files.map(file => file.id));
		setAttachments(current => current.filter(file => !ids.has(file.id)));
	}, []);

	useEffect(() => {
		let current = true;
		setAttachments([]);
		setError("");
		setLoading(true);
		if (!taskId) return;
		void api.chatAttachments(taskId).then(result => {
			if (current && result.taskId === taskId) setAttachments(result.attachments.filter(item => item.status === "pending"));
		}).catch(cause => {
			if (current) setError(cause instanceof Error ? cause.message : String(cause));
		}).finally(() => { if (current) { setLoadedScope(sessionKey); setLoading(false); } });
		return () => { current = false; };
	}, [api, taskId, sessionKey]);

	const change = async (operation: () => Promise<ChatAttachmentList & { errors?: { name: string; message: string }[] }>) => {
		if (!taskId || mutation.current) return;
		const owner = sessionKey;
		mutation.current = true;
		setWorking(true);
		setError("");
		try {
			const result = await operation();
			apply(result, owner);
			if (scope.current === owner && result.errors?.length) setError(result.errors.map(item => `${item.name}: ${item.message}`).join("\n"));
		} catch (cause) {
			if (scope.current === owner) {
				let message = cause instanceof Error ? cause.message : String(cause);
				try { apply(await api.chatAttachments(taskId), owner); }
				catch (refreshError) { message += `\nCould not refresh remaining files: ${refreshError instanceof Error ? refreshError.message : String(refreshError)}`; }
				if (scope.current === owner) setError(message);
			}
		} finally {
			mutation.current = false;
			setWorking(false);
		}
	};

	return {
		attachments: loadedScope === sessionKey ? attachments : [], loading: loading || loadedScope !== sessionKey, working,
		error: loadedScope === sessionKey ? error : "", refresh, accepted,
		attach: (paths?: string[], selection?: "files" | "folder") => change(() => api.importAttachments(taskId!, paths, selection)),
		remove: (id: string) => change(() => api.removeAttachment(taskId!, id)),
	};
}
