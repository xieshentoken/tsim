import assert from "node:assert/strict";
import { checkWindowMotion } from "./check-viewer-windows.mjs";

const close = (a,b,tolerance=1) => Math.abs(a-b)<=tolerance;

/** Real pointer/keyboard interactions with the floating panel and rendered CAD colours. */
export async function checkModelPartsMotion(page,capture,record) {
	const parts=page.getByRole("region",{name:"Model parts",exact:true});
	const panelBox=()=>parts.boundingBox();
	await checkWindowMotion(page,capture,record,{includeNotes:false});
	const stable=await panelBox();
	const colours=()=>parts.locator("li[data-part-id]").evaluateAll(rows=>Object.fromEntries(rows.map(row=>{
		const swatch=row.querySelector(".model-part-swatch");
		return [row.dataset.partId,{colour:swatch.dataset.color,swatch:getComputedStyle(swatch).backgroundColor}];
	})));
	const originalColours=await colours();
	assert.equal(Object.keys(originalColours).length,50);
	assert.equal(new Set(Object.values(originalColours).map(v=>v.colour)).size,50);
	for(const value of Object.values(originalColours)){
		assert.match(value.colour,/^\d+,\d+,\d+$/);
		assert.equal(value.swatch,`rgb(${value.colour.split(",").join(", ")})`);
	}
	await parts.getByTitle("Base plate",{exact:true}).click();
	await parts.getByRole("button",{name:"Isolate selected",exact:true}).click();
	assert.deepEqual(await colours(),originalColours);
	await capture("coloured-parts-isolated.png");
	await parts.getByRole("button",{name:"Show all",exact:true}).click();
	await parts.getByRole("searchbox",{name:"Search parts",exact:true}).fill("Base plate");
	assert.deepEqual((await colours())["body-0"],originalColours["body-0"]);
	await parts.getByRole("searchbox",{name:"Search parts",exact:true}).fill("");
	await capture("coloured-parts-overview.png");
	const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem("thermal.viewer.parts.window.v2")));
	assert.ok(saved.version===2&&saved.mode==="expanded"&&["side","free"].includes(saved.placement)&&Number.isFinite(saved.position.left)&&Number.isFinite(saved.position.top));
	await page.reload();
	await page.getByRole("button",{name:"Project & results",exact:true}).waitFor();
	await page.waitForFunction(()=>document.querySelector('.workspace-title h1')?.textContent.includes('Synthetic pin-fin cold plate'));
	await page.evaluate(()=>window.thermal.previewModel("cad/persisted-colours.step"));
	await parts.waitFor();
	const restored=await panelBox(); assert.ok(close(restored.x,stable.x)&&close(restored.y,stable.y));
	assert.deepEqual(await colours(),originalColours);
	const parent=await page.locator(".viewer").boundingBox(); assert.ok(restored.x>=parent.x&&restored.y>=parent.y&&restored.x+restored.width<=parent.x+parent.width+1&&restored.y+restored.height<=parent.y+parent.height+1);
	record("part swatches match distinct stable CAD colours through isolate/filter/reload, and the floating position survives reload");
}
