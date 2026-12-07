import assert from "node:assert/strict";

/** Bulk visibility acts on every CAD body and stays reachable in a short panel. */
export async function checkModelPartsBulk(page,capture,record) {
	await page.evaluate(()=>window.__thermalQA.trigger("large-model-preview"));
	await page.getByRole("button",{name:"Import model",exact:true}).click();
	const parts=page.getByRole("region",{name:"Model parts",exact:true});
	const bulk=parts.getByRole("group",{name:"All parts visibility",exact:true});
	const show=bulk.getByRole("button",{name:"Show all",exact:true});
	const hide=bulk.getByRole("button",{name:"Hide all",exact:true});
	const viewer=page.locator(".viewer");
	const search=parts.getByRole("searchbox",{name:"Search parts",exact:true});
	const visible=async()=>(await viewer.getAttribute("data-visible-parts")).split(",").filter(Boolean);
	await page.waitForFunction(()=>document.querySelector('.viewer')?.dataset.visibleParts.split(',').length===1200);
	const callsBefore=await page.evaluate(()=>window.__thermalQA.calls());
	await search.fill("Pin 1199");
	await parts.getByTitle("Pin 1199",{exact:true}).click();
	const colour=await parts.locator('[data-part-id="body-1199"] .model-part-swatch').getAttribute("data-color");
	assert.equal(await viewer.getAttribute("data-selected-part"),"body-1199");
	await hide.click(); assert.deepEqual(await visible(),[]);
	assert.equal(await viewer.getAttribute("data-selected-part"),"body-1199");
	await show.click(); assert.equal((await visible()).length,1200);
	assert.equal(await parts.locator('[data-part-id="body-1199"] .model-part-swatch').getAttribute("data-color"),colour);
	await search.fill("");
	await parts.getByRole("button",{name:"Next parts",exact:true}).click();
	assert.equal(await parts.locator("li[data-part-id]").first().getAttribute("data-part-id"),"body-50");
	const pageColours=await parts.locator(".model-part-swatch").evaluateAll(es=>es.map(e=>e.dataset.color));
	await hide.click(); assert.deepEqual(await visible(),[]);
	await show.click();
	const shown=await visible();
	assert.equal(shown.length,1200); assert.ok(shown.includes("body-0")&&shown.includes("body-1199"));
	assert.equal(await viewer.getAttribute("data-selected-part"),"body-1199");
	assert.deepEqual(await parts.locator(".model-part-swatch").evaluateAll(es=>es.map(e=>e.dataset.color)),pageColours);
	record("Show all and Hide all apply to all 1200 bodies through search and pagination while preserving selected identity and colours");

	await page.setViewportSize({width:720,height:530});
	await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
	const reachable=async(button)=>{
		const [b,p,v]=await Promise.all([button.boundingBox(),parts.boundingBox(),viewer.boundingBox()]);
		assert.ok(b&&p&&v);
		assert.ok(b.x>=p.x-1&&b.y>=p.y-1&&b.x+b.width<=p.x+p.width+1&&b.y+b.height<=p.y+p.height+1,JSON.stringify({button:b,panel:p}));
		assert.ok(b.y>=v.y-1&&b.y+b.height<=v.y+v.height+1);
		assert.equal(await button.evaluate(e=>{const r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}),true);
	};
	await parts.locator(".model-parts-body").evaluate(e=>e.scrollTop=e.scrollHeight);
	await parts.locator(".model-part-list").evaluate(e=>e.scrollTop=e.scrollHeight);
	await reachable(show); await reachable(hide);
	await hide.click(); assert.deepEqual(await visible(),[]);
	await reachable(show);
	await show.click(); assert.equal((await visible()).length,1200);
	assert.equal(await parts.getAttribute("data-dragging"),"false");
	await capture("parts-bulk-short-window.png");
	await parts.getByRole("button",{name:"Minimize parts panel",exact:true}).click();
	assert.equal(await parts.getAttribute("data-mode"),"minimized");
	await reachable(show); await reachable(hide);
	await hide.click(); assert.deepEqual(await visible(),[]);
	await reachable(show);
	await show.click(); assert.equal((await visible()).length,1200);
	assert.equal(await viewer.getAttribute("data-selected-part"),"body-1199");
	await capture("parts-bulk-collapsed.png");
	await parts.getByRole("button",{name:"Expand parts panel",exact:true}).click();
	await page.setViewportSize({width:1440,height:868});
	const calls=(await page.evaluate(()=>window.__thermalQA.calls())).slice(callsBefore.length);
	assert.equal(calls.filter(c=>["prompt","respondReview","respondMesh","startTutorial","taskAction"].includes(c.name)).length,0);
	record("bulk visibility controls remain visible and clickable after scrolling and collapsing at 720×530, without dragging or authorizing calculation");
}
