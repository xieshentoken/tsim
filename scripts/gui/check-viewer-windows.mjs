import assert from "node:assert/strict";

const close=(a,b,t=1)=>Math.abs(a-b)<=t;
const rendered=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
const notes=["Body 3 includes an approximate display surface.","Body 4 contains a narrow feature; this is display evidence, not a simulation mesh."];
const longStats="1,200 bodies, 1,200,000 surface triangles · triangulation includes curved faces and narrow sections · source units millimetres · approximate display only";
const present=(page,payload)=>page.evaluate(payload=>window.__thermalQA.trigger("preview-presentation",payload),payload);

export async function checkPreviewSummary(page,capture,record){
	await present(page,{file:"a.step",note:longStats,warnings:notes});
	const summary=page.locator(".preview-summary");
	await summary.waitFor(); await rendered(page);
	const bounded=async()=>{
		const [s,f]=await Promise.all([summary.boundingBox(),page.locator(".workspace-filename").boundingBox()]);
		assert.ok(s.width<=f.width+1,JSON.stringify({summary:s,filename:f}));
		assert.equal(await summary.locator(".preview-summary-row").evaluate(e=>e.scrollWidth<=e.clientWidth+1),true);
		const full=summary.locator(".preview-summary-full");
		if(await full.count())assert.equal(await full.evaluate(e=>e.scrollWidth<=e.clientWidth+1),true);
		const layout=await page.evaluate(()=>({viewport:innerWidth,windows:[...document.querySelectorAll('[aria-label="Model parts"],[aria-label="Preview notes"]')].map(e=>({label:e.getAttribute("aria-label"),box:e.getBoundingClientRect().toJSON()})),boxes:Object.fromEntries([".workspace-heading",".workspace-title",".workspace-filename",".workspace-actions",".preview-summary",".viewer"].map(s=>{const e=document.querySelector(s),b=e.getBoundingClientRect();return [s,{left:b.left,right:b.right,width:b.width,scrollWidth:e.scrollWidth,minWidth:getComputedStyle(e).minWidth}];}))}));
		assert.equal(layout.windows.filter(w=>w.label==="Model parts").length,1,JSON.stringify(layout.windows));
		assert.equal(layout.windows.filter(w=>w.label==="Preview notes").length,1,JSON.stringify(layout.windows));
		assert.ok(layout.boxes[".workspace-heading"].right<=layout.viewport+1,JSON.stringify(layout));
	};
	await bounded(); assert.equal(await summary.getAttribute("data-overflow"),"true");
	const expand=page.getByRole("button",{name:"Expand preview details",exact:true});
	await expand.click();
	const full=page.getByRole("region",{name:"Full preview details",exact:true});
	assert.match(await full.textContent(),/1,200,000 surface triangles/);
	assert.match(await full.textContent(),/approximate display only/);
	await bounded();
	await capture("preview-summary-expanded-short.png");
	await page.getByRole("button",{name:"Collapse preview details",exact:true}).click();
	await full.waitFor({state:"hidden"});
	assert.equal(await page.locator(".viewer-toolbar .viewer-range").count(),0);
	await present(page,{file:"cad/"+"Thermal_assembly_reference_".repeat(3)+".step",note:longStats,warnings:notes});
	await rendered(page); await bounded();
	assert.equal(await summary.getAttribute("data-overflow"),"true");
	await capture("preview-summary-long.png");
	await present(page,{file:"cad/"+"Thermal_assembly_reference_".repeat(3)+".step",note:"1 body",warnings:notes});
	await rendered(page); await bounded();
	assert.equal(await summary.getAttribute("data-overflow"),"false");
	assert.equal(await page.getByRole("button",{name:"Expand preview details",exact:true}).count(),0);
	await page.setViewportSize({width:720,height:530}); await rendered(page); await bounded();
	assert.equal(await page.locator(".workspace-heading").evaluate(e=>{const b=e.getBoundingClientRect();return [...e.children].every(c=>{const r=c.getBoundingClientRect();return r.left>=b.left-1&&r.right<=b.right+1;});}),true);
	await page.setViewportSize({width:1440,height:868});
	await present(page,{file:"cad/viewer-windows.step",note:longStats,warnings:notes});
	await rendered(page);
	record("preview statistics stay within the filename width, expose full text only on overflow, wrap safely and leave no footer statistics box");
}

/** Both windows remember explicit minimized moves independently of their expanded position. */
export async function checkWindowMotion(page,capture,record,{includeNotes=true}={}){
	const viewer=page.locator(".viewer");
	const parts=page.getByRole("region",{name:"Model parts",exact:true});
	const windows=[{id:"parts",region:parts,handle:"Move parts panel",minimize:"Minimize parts panel",expand:"Expand parts panel",side:"right"}];
	if(includeNotes)windows.push({id:"notes",region:page.getByRole("region",{name:"Preview notes",exact:true}),handle:"Move preview notes",minimize:"Minimize preview notes",expand:"Expand preview notes",side:"left"});
	const bounds=async(item)=>{
		await rendered(page);
		const [b,v]=await Promise.all([item.region.boundingBox(),viewer.boundingBox()]);
		assert.ok(b&&v);
		assert.ok(b.x>=v.x-1&&b.y>=v.y-1&&b.x+b.width<=v.x+v.width+1&&b.y+b.height<=v.y+v.height+1,JSON.stringify({window:item.id,box:b,viewer:v}));
		return {b,v};
	};
	const mode=async(item,wanted)=>{
		if(await item.region.getAttribute("data-mode")!==wanted) await item.region.getByRole("button",{name:wanted==="expanded"?item.expand:item.minimize,exact:true}).click();
		assert.equal(await item.region.getAttribute("data-mode"),wanted);return bounds(item);
	};
	const drag=async(item,dx,dy,finish=true)=>{
		const h=await item.region.getByRole("button",{name:item.handle,exact:true}).boundingBox();
		await page.mouse.move(h.x+h.width/2,h.y+h.height/2);await page.mouse.down();
		await page.mouse.move(h.x+h.width/2+dx,h.y+h.height/2+dy,{steps:6});
		if(finish)await page.mouse.up();
		await rendered(page);
	};
	const savedPreference=item=>page.evaluate(id=>JSON.parse(localStorage.getItem(`thermal.viewer.${id}.window.v2`)),item.id);
	const samePosition=(actual,expected,message)=>assert.ok(close(actual.x,expected.x)&&close(actual.y,expected.y),message??JSON.stringify({actual,expected}));
	for(const item of windows){
		await item.region.waitFor();
		const mini=await mode(item,"minimized");
		assert.equal(await item.region.getAttribute("data-placement"),"bottom");
		assert.ok(mini.v.y+mini.v.height-mini.b.y-mini.b.height>=0&&mini.v.y+mini.v.height-mini.b.y-mini.b.height<=20);
		await drag(item,30,-20);const moved=await bounds(item);
		assert.equal(await item.region.getAttribute("data-placement"),"free");
		assert.ok(!close(moved.b.x,mini.b.x)||!close(moved.b.y,mini.b.y));
		const remembered=(await savedPreference(item)).minimizedPosition;
		assert.ok(remembered&&close(remembered.left,moved.b.x-moved.v.x)&&close(remembered.top,moved.b.y-moved.v.y));
		await drag(item,20,10,false);await page.keyboard.press("Escape");await page.mouse.up();
		samePosition((await bounds(item)).b,moved.b,"Cancelled minimized dragging must restore the remembered position.");
		assert.deepEqual((await savedPreference(item)).minimizedPosition,remembered);
		const expanded=await mode(item,"expanded");
		assert.equal(await item.region.getAttribute("data-placement"),"side");
		assert.ok(expanded.b.width>mini.b.width||expanded.b.height>mini.b.height);
		const sideGap=item.side==="right"?expanded.v.x+expanded.v.width-expanded.b.x-expanded.b.width:expanded.b.x-expanded.v.x;
		assert.ok(sideGap>=0&&sideGap<=20);
		await drag(item,item.side==="right"?-35:35,15);const free=await bounds(item);
		assert.equal(await item.region.getAttribute("data-placement"),"free");
		assert.ok(!close(free.b.x,expanded.b.x)||!close(free.b.y,expanded.b.y));
		await drag(item,25,10,false);await page.keyboard.press("Escape");await page.mouse.up();
		const cancelled=await bounds(item);assert.ok(close(cancelled.b.x,free.b.x)&&close(cancelled.b.y,free.b.y));
		await drag(item,15,10,false);await item.region.getByRole("button",{name:item.handle,exact:true}).dispatchEvent("pointercancel",{pointerId:1,bubbles:true});await page.mouse.up();
		const pointerCancelled=await bounds(item);assert.ok(close(pointerCancelled.b.x,free.b.x)&&close(pointerCancelled.b.y,free.b.y));
		await item.region.getByRole("button",{name:item.handle,exact:true}).focus();await page.keyboard.press("Home");
		assert.equal(await item.region.getAttribute("data-placement"),"side");
		await drag(item,20,10,false);await page.keyboard.press("Escape");await page.mouse.up();
		assert.equal(await item.region.getAttribute("data-placement"),"side");
		const restoredMini=await mode(item,"minimized");
		assert.equal(await item.region.getAttribute("data-placement"),"free");
		samePosition(restoredMini.b,moved.b,"Minimizing must return to the last minimized move, independent of expanded dragging.");
		assert.deepEqual((await savedPreference(item)).minimizedPosition,remembered);
		await item.region.getByRole("button",{name:item.handle,exact:true}).focus();await page.keyboard.press("Home");
		assert.equal(await item.region.getAttribute("data-placement"),"bottom");
		assert.deepEqual((await savedPreference(item)).minimizedPosition,remembered,"Explicit docking must not erase the remembered minimized position.");
		await mode(item,"expanded");
		samePosition((await mode(item,"minimized")).b,moved.b,"The remembered position must survive an explicit docking action.");
	}
	record(`${includeNotes?"Parts and Preview notes":"Parts"} initially dock at the bottom, remember minimized moves across expansion and expanded dragging, and preserve that memory on cancellation or explicit docking`);

	for(const item of windows)await mode(item,"minimized");
	if(windows.length===2){
		const [a,b]=await Promise.all(windows.map(item=>item.region.boundingBox()));
		assert.ok(Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x)<=1||Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y)<=1,"Minimized viewer windows must not cover one another.");
	}
	const handle=parts.getByRole("button",{name:windows[0].handle,exact:true});
	await drag(windows[0],-4000,0);
	const canvas=await page.locator(".viewer-canvas canvas").first().boundingBox();
	const clip={x:Math.round(canvas.x+canvas.width*.4),y:Math.round(canvas.y+canvas.height*.2),width:Math.floor(canvas.width*.55),height:Math.floor(canvas.height*.5)};
	const cameraBefore=await page.screenshot({clip});
	await drag(windows[0],40,-15);const cameraAfter=await page.screenshot({clip});
	assert.equal(cameraAfter.equals(cameraBefore),true,"Dragging a viewer window must not rotate or recolour the CAD view.");
	const beforeKey=await parts.boundingBox();await handle.focus();await page.keyboard.press("ArrowRight");
	const afterKey=await parts.boundingBox();assert.ok(close(afterKey.x,beforeKey.x+10));
	await page.keyboard.press("Home");assert.equal(await parts.getAttribute("data-placement"),"bottom");
	const rememberedBeforeResize=await Promise.all(windows.map(async item=>(await savedPreference(item)).minimizedPosition));
	await page.setViewportSize({width:720,height:530});
	for(const item of windows)await bounds(item);
	assert.deepEqual(await Promise.all(windows.map(async item=>(await savedPreference(item)).minimizedPosition)),rememberedBeforeResize,"Clamping on resize must not replace the user's remembered minimized positions.");
	if(windows.length===2){const [a,b]=await Promise.all(windows.map(item=>item.region.boundingBox()));assert.ok(Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x)<=1,"Compact minimized widgets must not overlap.");}
	const bulk=parts.getByRole("group",{name:"All parts visibility",exact:true});
	for(const name of ["Show all","Hide all"]){const button=bulk.getByRole("button",{name,exact:true});assert.equal(await button.evaluate(e=>{const b=e.getBoundingClientRect();return e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));}),true);}
	await capture("viewer-windows-minimized.png");
	await page.setViewportSize({width:1440,height:868});
	for(const item of windows)await mode(item,"expanded");
	const separator=page.getByRole("separator",{name:"Resize 3D view and results",exact:true});
	const h=await separator.boundingBox();await page.mouse.move(h.x+h.width/2,h.y+h.height/2);await page.mouse.down();await page.mouse.move(h.x+h.width/2,h.y+h.height/2-55,{steps:6});await page.mouse.up();
	for(const item of windows)await bounds(item);
	await capture("viewer-windows-expanded.png");
	assert.notEqual(await page.locator("body").evaluate(e=>getComputedStyle(e).cursor),"grabbing");
	record(`minimized widgets remain reachable${includeNotes?" and separate":""}, dragging leaves CAD pixels unchanged, and window/divider resizing keeps ${includeNotes?"both panels":"Parts"} inside the viewer`);
	if(includeNotes){
		const savedMinimized=[];
		for(const item of windows){savedMinimized.push((await mode(item,"minimized")).b);await mode(item,"expanded");}
		const savedBoxes=await Promise.all(windows.map(item=>item.region.boundingBox()));
		for(const item of windows){
			const pref=await page.evaluate(id=>JSON.parse(localStorage.getItem(`thermal.viewer.${id}.window.v2`)),item.id);
			assert.equal(pref.version,2);assert.equal(pref.mode,"expanded");assert.equal(pref.placement,"side");
		}
		await page.reload();await page.getByRole("button",{name:"Project & results",exact:true}).waitFor();
		await page.waitForFunction(()=>document.querySelector('.workspace-title h1')?.textContent.includes('Synthetic pin-fin cold plate'));
		await present(page,{file:"cad/viewer-windows.step",note:longStats,warnings:notes});
		for(const [i,item]of windows.entries()){
			await item.region.waitFor();const restored=await bounds(item);
			assert.equal(await item.region.getAttribute("data-mode"),"expanded");assert.equal(await item.region.getAttribute("data-placement"),"side");
			assert.ok(close(restored.b.x,savedBoxes[i].x)&&close(restored.b.y,savedBoxes[i].y));
			samePosition((await mode(item,"minimized")).b,savedMinimized[i],"Reloading an expanded window must preserve its remembered minimized position.");
			await mode(item,"expanded");
		}
		for(const item of windows)await mode(item,"minimized");
		const minimizedBeforeReload=await Promise.all(windows.map(item=>item.region.boundingBox()));
		// Profiles saved before minimizedPosition existed already contain a valid free/minimized position.
		await page.evaluate(()=>{
			const key="thermal.viewer.notes.window.v2",previous=JSON.parse(localStorage.getItem(key));
			delete previous.minimizedPosition;localStorage.setItem(key,JSON.stringify(previous));
		});
		await page.reload();await page.getByRole("button",{name:"Project & results",exact:true}).waitFor();
		await page.waitForFunction(()=>document.querySelector('.workspace-title h1')?.textContent.includes('Synthetic pin-fin cold plate'));
		await present(page,{file:"cad/viewer-windows.step",note:longStats,warnings:notes});
		for(const [i,item]of windows.entries()){
			const restored=await bounds(item);
			assert.equal(await item.region.getAttribute("data-mode"),"minimized");assert.equal(await item.region.getAttribute("data-placement"),"free");
			samePosition(restored.b,minimizedBeforeReload[i],"Minimized mode and position must survive reload, including an older v2 preference.");
			assert.ok((await savedPreference(item)).minimizedPosition);
			await mode(item,"expanded");
			samePosition((await mode(item,"minimized")).b,minimizedBeforeReload[i],"Migrated minimized positions must survive an expanded/minimized cycle.");
		}
		await capture("viewer-windows-remembered-minimized.png");
		record("Parts and Preview notes restore their independent modes and remembered minimized positions after reload, including existing v2 preferences");
	}
}

export async function checkViewerWindows(page,capture,record){
	const calls=await page.evaluate(()=>window.__thermalQA.calls());
	await checkPreviewSummary(page,capture,record);
	await checkWindowMotion(page,capture,record);
	const newCalls=(await page.evaluate(()=>window.__thermalQA.calls())).slice(calls.length);
	assert.equal(newCalls.filter(c=>["prompt","respondReview","respondMesh","startTutorial","taskAction"].includes(c.name)).length,0);
}
