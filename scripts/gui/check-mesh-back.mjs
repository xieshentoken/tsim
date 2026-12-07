import assert from "node:assert/strict";

export async function checkMeshBack(page, capture, record, fixture) {
	const calls = () => page.evaluate(() => window.__thermalQA.calls());
	const emit = request => page.evaluate(r => window.__thermalQA.trigger("mesh",r),request);
	const report=structuredClone(fixture.mesh.report);
	report.memoryBudgetGB=28.4;
	report.options=Array.from({length:10},(_,i)=>({...fixture.mesh.report.options[0],id:`large-${i}`,label:`Tetrahedra · option ${i+1}`,available:i%3===0,fits:false,recommended:i===0,memoryGB:259.4+i*20,reason:i%3===0?"Exceeds the memory budget.":"Synthetic geometry cannot use this scheme.",detail:"A large pin array with long explanatory text to exercise scrolling. ".repeat(3)}));
	const dialog=page.getByRole("dialog",{name:"Choose the mesh",exact:true});
	const draft=page.getByRole("textbox",{name:"Message the assistant",exact:true});
	await draft.fill("Keep my setup requirements.");
	const originalTitle=await page.locator(".workspace-title h1").textContent();
	await emit({id:"budget-none",summary:"No practical mesh is currently available.",report});
	await dialog.waitFor();
	assert.match(await dialog.getByRole("status").textContent(),/28\.4 GB/);
	assert.equal(await dialog.getByRole("radio").evaluateAll(es=>es.every(e=>e.disabled&&!e.checked)),true);
	assert.ok(await dialog.getByRole("button",{name:"Use this mesh",exact:true}).isDisabled());
	const back=dialog.getByRole("button",{name:"Back to setup",exact:true});
	for(const scroll of [0,1e6]){
		await dialog.locator(".mesh-choice-scroll").evaluate((e,n)=>e.scrollTop=n,scroll);
		const b=await back.boundingBox();assert.ok(b&&b.y>=0&&b.y+b.height<await page.evaluate(()=>innerHeight));
	}
	await capture("mesh-all-over-budget.png");
	await back.click();await dialog.waitFor({state:"hidden"});
	assert.deepEqual((await calls()).filter(c=>c.name==="respondMesh").at(-1).args,["budget-none",{cancelled:true,returnToSetup:true}]);
	assert.equal(await draft.inputValue(),"Keep my setup requirements.");
	assert.equal(await page.locator(".workspace-title h1").textContent(),originalTitle);
	record("all over-budget choices are disabled and Back stays visible while the long report scrolls; return keeps draft and result");
	await emit({id:"escape-none",summary:"Retry without selecting anything.",report});await dialog.waitFor();
	await page.keyboard.press("Escape");await dialog.waitFor({state:"hidden"});
	assert.deepEqual((await calls()).filter(c=>c.name==="respondMesh").at(-1).args,["escape-none",{cancelled:true,returnToSetup:true}]);
	await emit({id:"error-none",summary:"Cancellation error fixture.",report});
	await page.evaluate(()=>window.__thermalQA.setFailure("respondMesh"));await back.click();
	await dialog.getByRole("alert").waitFor();assert.ok(await back.isEnabled());
	await page.evaluate(()=>window.__thermalQA.setFailure(""));await back.click();await dialog.waitFor({state:"hidden"});
	record("Escape returns without a selection; cancellation errors keep the card visible and retryable");
	await page.setViewportSize({width:720,height:530});
	await emit({id:"short-window",summary:"Short window",report});await dialog.waitFor();
	assert.equal(await dialog.evaluate(e=>e.scrollWidth<=e.clientWidth),true);
	let box=await back.boundingBox();assert.ok(box.y>=0&&box.y+box.height<=530);
	await capture("mesh-back-short-window.png");await back.click();await dialog.waitFor({state:"hidden"});
	await page.setViewportSize({width:1440,height:868});
	await emit({id:"old-request",...fixture.mesh});await dialog.waitFor();
	await dialog.getByRole("button",{name:"Request changes…",exact:true}).click();
	await dialog.getByRole("textbox",{name:"Requested mesh changes",exact:true}).fill("Temporary old feedback");
	await emit({id:"new-request",summary:"Replacement request",report});await dialog.waitFor();
	assert.equal(await dialog.getByRole("textbox",{name:"Requested mesh changes",exact:true}).count(),0);
	assert.ok(await dialog.getByRole("button",{name:"Use this mesh",exact:true}).isDisabled());
	await page.keyboard.press("Escape");await dialog.waitFor({state:"hidden"});
	assert.equal((await calls()).filter(c=>c.name==="respondMesh").at(-1).args[0],"new-request");
	await emit({id:"settled-request",summary:"Stopped externally",report});await dialog.waitFor();
	await page.evaluate(()=>window.__thermalQA.trigger("agent",{kind:"settled",aborted:true}));await dialog.waitFor({state:"hidden"});
	assert.equal((await calls()).filter(c=>["prompt","respondReview","startTutorial"].includes(c.name)).length,0);
	record("short windows retain controls; repeated requests reset dialog state and a stopped turn clears pending UI without sending or running");
}
