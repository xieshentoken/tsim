import type { WorkflowPreviewModel } from "../../shared/simulation-workflow.ts";
import { Select, SelectOption } from "../ui/Select.tsx";

const roles: Record<WorkflowPreviewModel["role"], string> = {
	candidate: "Repair candidate", setup: "Current setup", source: "Repair source", attachment: "Sent STEP", project: "Project STEP", history: "Historical STEP",
};

export function WorkflowPreviewPicker({ models, previewId, onPreview }: {
	models: WorkflowPreviewModel[];
	previewId?: string;
	onPreview: (model: WorkflowPreviewModel) => void;
}) {
	if (!models.length) return null;
	const selected = models.some(model => model.id === previewId) ? previewId : "";
	return <label className="workflow-preview-picker">STEP preview
		<Select aria-label="STEP preview" value={selected ?? ""} onValueChange={id => {
			const model = models.find(choice => choice.id === id);
			if (model) onPreview(model);
		}}>
			<SelectOption value="" disabled>Choose a model to display</SelectOption>
			{models.map(model => <SelectOption value={model.id} key={model.id}>{roles[model.role]} · {model.name}</SelectOption>)}
		</Select>
	</label>;
}
