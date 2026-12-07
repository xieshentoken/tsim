import { EXCEL_DOCUMENT_EXTENSIONS } from "../../documents/content.ts";

/** File references cross IPC; original paths and document bodies stay in the host. */
export interface ChatAttachment {
	id: string;
	name: string;
	extension: string;
	bytes: number;
	characters: number;
	warnings: string[];
	createdAt: string;
	status: "pending" | "sent";
	collection?: { kind: "zip" | "folder"; files: number; expandedBytes: number };
	geometry?: { projectFile: string; sha256: string };
}

export interface ChatAttachmentList {
	taskId: string;
	attachments: ChatAttachment[];
}

export interface ChatAttachmentImport extends ChatAttachmentList {
	errors: { name: string; message: string }[];
}

export interface ChatAttachmentSend {
	taskId: string;
	ids: string[];
}

export const CHAT_ATTACHMENT_EXTENSIONS = [...EXCEL_DOCUMENT_EXTENSIONS, "pdf", "docx", "csv", "tsv", "md", "markdown", "txt", "json", "yaml", "yml", "zip", "step", "stp"] as const;
export const CHAT_ATTACHMENT_MAX_FILES = 8;
export const CHAT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const CHAT_STEP_MAX_BYTES = 256 * 1024 * 1024;

export const isChatStepExtension = (extension: string): extension is "step" | "stp" => extension === "step" || extension === "stp";

export function chatStepProjectFile(taskId: string, attachmentId: string, extension: string): string {
	return `.thermal/attachments/${taskId}/${attachmentId}.source.${extension}`;
}
