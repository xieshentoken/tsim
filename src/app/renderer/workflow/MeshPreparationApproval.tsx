import { firstUnconfirmedModelReview, modelReviewLabels, type ModelOperationReview, type ModelReviewStep } from "../../shared/model-operation-review.ts";

export function MeshPreparationApproval({ review, disabled, onPrepare, onOpenReview }: {
	review?: ModelOperationReview;
	disabled: boolean;
	onPrepare(): void;
	onOpenReview?(identity: string, step: ModelReviewStep): void;
}) {
	const issue = review && firstUnconfirmedModelReview(review);
	return <>
		<button className="primary" disabled={disabled || !!issue} onClick={onPrepare}>Confirm setup and prepare mesh</button>
		{issue && <div className="workflow-review-blockers" role="status">
			<p><strong>Review {modelReviewLabels[issue.step].toLowerCase()} before preparing the mesh.</strong> {issue.message}</p>
			{onOpenReview && <button type="button" onClick={() => onOpenReview(review.identity, issue.step)}>Open {modelReviewLabels[issue.step].toLowerCase()} in preview</button>}
		</div>}
	</>;
}
