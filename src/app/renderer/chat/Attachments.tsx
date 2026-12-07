import type { ChatAttachment } from "../../shared/attachments.ts";
import { Icon } from "../ui/Icon.tsx";

const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export function Attachments({ files, onRemove, onUseForAnalysis, disabled = false }: {
	files: ChatAttachment[]; onUseForAnalysis?: (id: string) => void; onRemove?: (id: string) => void; disabled?: boolean;
}) {
	if (!files.length) return null;
	return <ul className={"chat-attachments" + (onRemove ? " attachment-drafts" : " attachment-history")} aria-label={onRemove ? "Files to send" : "Attached files"}>
		{files.map(file => <li key={file.id} className="chat-attachment">
			<div className="attachment-file" title={`${file.name} · ${size(file.bytes)} · ${file.geometry ? "STEP model" : file.collection ? `${file.collection.files.toLocaleString("en")} files · ${size(file.collection.expandedBytes)} expanded · read on demand` : `${file.characters.toLocaleString("en")} characters read`}`}>
				<span className="attachment-format">{file.extension.replace(/^\./, "").toUpperCase()}</span>
				<span className="attachment-name">{file.name}</span>
				<small>{file.collection ? `${file.collection.files.toLocaleString("en")} files · ` : ""}{size(file.bytes)}</small>
				{onRemove && <button type="button" className="attachment-remove" aria-label={`Remove ${file.name}`} title="Remove from this message" disabled={disabled} onClick={() => onRemove(file.id)}><Icon name="close" size={13} /></button>}
			</div>
			{file.geometry && onUseForAnalysis && <button disabled={disabled} onClick={() => onUseForAnalysis(file.id)}>Use for current analysis</button>}
			{file.warnings.length > 0 && <details className="attachment-warnings"><summary>Review {file.warnings.length === 1 ? "note" : `${file.warnings.length} notes`}</summary><ul>{file.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></details>}
		</li>)}
	</ul>;
}
