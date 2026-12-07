/** Display compatibility for known native workflow copy from older app versions.
 * Call only for application-owned status fields. Never translate names, user messages,
 * model responses, raw diagnostic evidence, or persisted records.
 */
const legacyNativeCopy: Readonly<Record<string, string>> = {
	"模型、会话或设置已经变化。请重新查看当前模型。": "The model, conversation, or setup changed. Review the current model again.",
	"请先指定当前 STEP 的区域与材料。": "Assign regions and materials for the current STEP first.",
	"原生预览与当前 STEP 不匹配。": "The native preview does not match the current STEP.",
	"请检查当前 STEP 并复核原生几何结果。": "Inspect the current STEP and review the native geometry results.",
	"查看按原生几何生成的表面后确认。": "Review the surfaces generated from native geometry before confirming.",
	"请先在会话中指定当前 STEP 的区域与材料。": "Assign regions and materials for the current STEP in this conversation first.",
	"仍有指定开口未解析到实际入口或出口，请在会话中补齐边界条件。": "Some specified openings could not be resolved to actual inlet or outlet faces. Complete the boundary conditions in this conversation.",
	"此工况没有指定强制流动进出口。": "This setup has no prescribed forced-flow inlet or outlet.",
	"指定的耦合界面未在几何中找到。请检查接触关系。": "A specified coupled interface was not found in the geometry. Check the contacts.",
	"请核对本次逐域严格网格检查和耦合界面。": "Review the strict mesh checks for each region and the coupled interfaces.",
	"生成并严格检查网格后可在此接受。": "Generate the mesh and pass strict checks before accepting it here.",
	"请先打开当前模型的原生计算域预览。": "Open the native computational-domain preview for the current model first.",
	"修复候选已取消或过期。请重选修订 STEP 或重新建立匹配的 CAD 审查后继续。": "The repair candidate was cancelled or expired. Select a revised STEP or create a matching CAD review to continue.",
	"几何检查完成。材料、接触和热边界仍需确认。": "Geometry inspection completed. Materials, contacts, and thermal boundaries still need confirmation.",
	"继续下方已有的 CAD 审查；采用候选需要独立确认。": "Continue the existing CAD review below. Adopting a candidate requires separate confirmation.",
	"原生几何或重叠检查未通过。请在 CAD 诊断中定位有问题的实体；不支持的重建需导出新 STEP。": "Native geometry or overlap checks did not pass. Locate the affected solids in CAD diagnostics. Unsupported reconstruction requires a new STEP export.",
	"重叠体归属存在歧义。请选择保留体和修剪体，确认材料、接触与受热面影响后生成候选。": "Overlap ownership is ambiguous. Choose the retained and trimmed solids, then confirm the effects on materials, contacts, and heated surfaces before generating a candidate.",
	"原生证据支持的参数曲线重投影；保留三维几何与工况，候选须独立重读及采用审批。": "Native evidence supports pcurve reprojection. Preserve the 3D geometry and setup; independently reread the candidate and approve adoption separately.",
	"已自动执行受支持的确定性修复并独立重读。请预览候选并单独批准采用。": "A supported deterministic repair was completed and independently reread. Preview the candidate and approve adoption separately.",
	"当前装配超出有界本地修复的完整证据范围。请在 CAD 诊断中分批定位实体并提供修订 STEP。": "This assembly exceeds the complete evidence available for bounded local repair. Locate solids in groups using CAD diagnostics and provide a revised STEP.",
	"候选已独立重读；预览并单独批准采用后重新检查和验网。": "The candidate was independently reread. Preview it, approve adoption separately, then repeat inspection and mesh checks.",
	"模型或工况已变化，请重新检查当前 STEP 后继续修复。": "The model or setup changed. Inspect the current STEP again before continuing the repair.",
	"本次修剪会切断、移除整个部件，或未量到可修剪重叠，当前策略无法安全生成候选。请重新确认保留体；必要时在 CAD 中修正后导入新 STEP。": "This trim would split or consume a whole component, or no trimmable overlap was measured. The current strategy cannot safely generate a candidate. Review the retained solid; if needed, correct the CAD and import a new STEP.",
	"候选未通过材料占据保护检查，当前修复无法证明只改变已批准的重叠体积。请保留原模型，核对保留／修剪部件及邻近接触；查看诊断后选择其他归属或导入修订 STEP。": "The candidate failed material occupancy protection checks. The repair cannot prove that only the approved overlap volume changed. Keep the original model, review the retained and trimmed components and nearby contacts, then inspect diagnostics before choosing different ownership or importing a revised STEP.",
	"局部修剪的几何验证未通过，尚无可采用的候选。请核对问题部件和重叠位置；若当前原生策略仍无法验证，请在 CAD 中修正并导入新 STEP。原生诊断已保留供定位。": "Local trim geometry verification did not pass. No candidate is ready for adoption. Review the affected components and overlap location. If the native strategy still cannot verify the repair, correct the CAD and import a new STEP. Native diagnostics remain available.",
	"几何操作超时，尚未完成的验证仍未知。请查看诊断并缩小问题范围，或导入经修正的 STEP 后重新检查。": "The geometry operation timed out. Unfinished verification remains unknown. Review diagnostics and narrow the scope, or import a corrected STEP and inspect it again.",
	"模型或工况已变化，这份修复审查已过期。请重新检查当前 STEP 并确认最新影响后继续。": "The model or setup changed, so this repair review expired. Inspect the current STEP and confirm its current impact before continuing.",
	"当前原生策略无法完成安全修复，尚未采用候选。请查看诊断中的具体限制，修正源 STEP 或补齐对应证据后重新检查。": "The current native strategy cannot complete a safe repair. No candidate was adopted. Review the diagnostic limits, correct the source STEP or supply the missing evidence, then inspect it again.",
	"候选已生成并通过几何验证，等待材料与工况设置。请在 Simulation Setup 为原 STEP 的各部件分配材料和角色、确认热边界，然后在此按当前设置重新审查候选，再单独批准采用。": "The candidate was generated and passed geometry verification. It is waiting for materials and setup. In Simulation Setup, assign materials and roles to each source STEP component and confirm thermal boundaries. Review the candidate again against the current setup, then approve adoption separately.",
	"请核对最高温位置与验证警告。需要时可手动导出本次运行的仿真报告。": "Review the highest-temperature location and verification warnings. Export this run's simulation report manually when needed.",
	"本次运行未完成。请检查求解日志与工况；重新启动求解仍需单独批准。": "This run did not complete. Review the solver log and setup. Restarting the solver requires separate approval.",
	"请在设置与诊断中检查残差、热平衡、材料物性和边界条件，修正后再单独批准求解。": "Review residuals, heat balance, material properties, and boundary conditions in Setup and diagnostics. Correct the issues, then approve solving separately.",
	"请查看未通过的验证项和求解诊断，修正问题后再单独批准求解。结果不完整或未经验证时不能导出报告。": "Review failed verification checks and solver diagnostics. Correct the issues, then approve solving separately. Reports require complete, verified results.",
	"当前远端网格须完成求解并取回完整结果后才能生成报告。已有历史运行可用 /reportsim <runId>。": "Finish solving the current remote mesh and retrieve the full result before reporting. Use /reportsim <runId> for an earlier run.",
	"当前 Case 须完成全部求解并通过验证；选择项目中其他已完成运行可输入 /reportsim <runId>。": "The current Case must finish solving and pass verification before reporting. Use /reportsim <runId> to select another completed project run."
};

export function nativeWorkflowMessage(message: string): string {
	if (Object.hasOwn(legacyNativeCopy, message)) return legacyNativeCopy[message]!;
	const inspection = /^(\d+) 个实体，(\d+) 处重叠，(\d+) 处体积异常。重叠检查(完整|未完成)。$/.exec(message);
	if (inspection) return `${inspection[1]} solids, ${inspection[2]} overlaps, ${inspection[3]} volume issues. Overlap check ${inspection[4] === "完整" ? "complete" : "incomplete"}.`;
	const validity = /^原生有效性检查无法确认安全的自动修复(?:（(.*)）|：检查覆盖不完整)。请查看诊断定位缺陷，或导入修订 STEP 后重新检查。$/.exec(message);
	if (validity) return `Native validity checks could not confirm a safe automatic repair${validity[1] ? ` (${validity[1]})` : ": inspection coverage is incomplete"}. Review diagnostics to locate defects, or import a revised STEP and inspect it again.`;
	return message;
}
