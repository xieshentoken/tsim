/** Submit an already published project Case to an approval created in Simulation Setup. */
import { realpathSync } from "node:fs";
import { MeshReturnStore } from "../src/app/main/simulation-workflow/mesh-return.ts";

const [project, taskId, requestId, caseId, extra] = process.argv.slice(2);
if (!project || !taskId || !requestId || !caseId || extra)
	throw new Error("Usage: node scripts/return-project-mesh.ts <project directory> <task ID> <mesh request ID> <Case ID>");
const completion = new MeshReturnStore(realpathSync(project), taskId);
completion.submit(requestId, caseId);
console.log(`Submitted ${caseId} to task ${taskId}. Open the original ThermalSim task to see the mesh review.`);
