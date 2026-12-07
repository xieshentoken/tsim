import assert from "node:assert/strict";
export async function checkNativeModelReview(page, capture, record, fixture) {
	const { project, taskId } = await page.evaluate(() => window.thermal.status());
	const native = fixture.nativeDomainPreview;
	const identity = "actual-native-review", previewIdentity = "actual-native-preview";
	const view = { draft:{taskId,revision:1,fields:[]},models:[],setupProblems:[],reviewSpec:fixture.nativeDomainSpec,
		modelReview:{identity,geometryFile:native.identity.geometryFile,sourceSha256:native.identity.geometrySha256,previewIdentity,previewAvailable:true,
			steps:["inspection","domains","ports","interfaces","mesh"].map(step=>({step,status:step === "mesh" ? "blocked" : "pending",message:"Actual native CAD preview from an isolated generated U-channel fixture; no volume mesh generated."}))} };
	await page.evaluate(value=>window.__thermalQA.trigger("set-workflow",value),view);
	await page.getByRole("button", { name: "Current step", exact: true }).click();
	const panel = page.getByRole("region",{name:"Model operation review"});
	await panel.waitFor();
	const request = async (step,targetId) => page.evaluate(value=>window.__thermalQA.trigger("agent",value), {kind:"openModelReview",project,taskId,identity,step,targetId});
	await request("domains");
	await page.locator(`[data-domain-preview="${previewIdentity}"]`).waitFor();
	assert.equal(await panel.locator("li > button").count(), native.regions.length);
	await capture("native-review-1-all-domains.png");
	await request("domains","coolant");
	await page.locator('.viewer[data-model-window-focus="coolant"]').waitFor();
	await capture("native-review-2-coolant.png");
	await request("ports","in");
	await page.locator('.model-operation-review[data-review-step="ports"]').waitFor();
	assert.equal(await panel.getByRole("button", { name: /Inlets and outlets/, pressed: true }).isVisible(), true);
	const inlet = native.faces.find(face=>face.portId === "in");
	await page.locator(`.viewer[data-model-window-focus="${inlet.id}"]`).waitFor();
	await capture("native-review-3-inlet.png");
	await request("interfaces","solid:coolant");
	await page.locator('.model-operation-review[data-review-step="interfaces"]').waitFor();
	const link = native.interfaces.find(row=>row.regions.includes("solid") && row.regions.includes("coolant"));
	await page.locator(`.viewer[data-model-window-focus="${link.id}"]`).waitFor();
	await capture("native-review-4-interface.png");
	const calls = await page.evaluate(()=>window.__thermalQA.calls());
	assert.equal(calls.filter(call=>call.name==="previewWorkflowDomains").length,1);
	assert.equal(calls.filter(call=>call.name==="simulationWorkflowAction").length,0);
	assert.equal(native.volumeMeshGenerated,false);
	record("real native 3-region U-channel/inner coolant/exterior air preview renders and chat navigation focuses coolant, inlet and exact interface with zero approval or mesh actions");
}
