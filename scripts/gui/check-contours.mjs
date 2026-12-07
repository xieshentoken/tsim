import { checkFlowSectionExport } from "./check-flow-section-export.mjs";
import { chooseOption } from "./select.mjs";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { selectProjectTab } from "./check-project-navigation.mjs";

export async function checkContours(page,app,capture,record,profile) {
	const viewer=page.locator('.viewer'), editor=page.getByRole('complementary',{name:'Contour editor'});
	const openEditor=async()=>{if(!await editor.count())await page.getByRole('button',{name:'Edit contours',exact:true}).click();};
	const showRun = async () => {
		const results = await selectProjectTab(page, "results");
		await results.locator('.file-list li').filter({hasText:'Synthetic pin-fin cold plate'}).getByRole('button',{name:'Open',exact:true}).click();
		await page.locator('.viewer canvas').first().waitFor();
	};
	const waitRange=async expected=>page.waitForFunction(v=>document.querySelector('.viewer')?.dataset.temperatureRange===v,expected);
	const motion=async(selector,name)=>{
		const animations=await page.locator(selector).evaluate(el=>{const a=el.getAnimations();a.forEach(x=>x.pause());return a.length;});
		assert.ok(animations>0,`Expected animation: ${name}`);
		for(const [label,time] of [['start',0],['mid',80],['end',180]]){
			await page.locator(selector).evaluate((el,t)=>el.getAnimations().forEach(a=>{a.currentTime=t;}),time);await capture(`motion-${name}-${label}.png`);
		}
		await page.locator(selector).evaluate(el=>el.getAnimations().forEach(a=>a.finish()));
	};
	await openEditor();
	if(process.env.THERMAL_GUI_MOTION)await motion('.contour-editor','enter');
	await editor.evaluate(async el=>{await Promise.all(el.getAnimations().map(a=>a.finished));});await capture('editor-initial.png');
	await editor.getByLabel('Contour minimum',{exact:true}).fill('45');await editor.getByLabel('Contour maximum',{exact:true}).fill('30');
	assert.ok(await editor.getByRole('button',{name:'Save view',exact:true}).isDisabled());assert.ok(await editor.getByRole('button',{name:'Export PNG',exact:true}).isDisabled());
	await editor.getByRole('button',{name:'Apply limits',exact:true}).click();await editor.getByRole('alert').filter({hasText:'minimum below maximum'}).waitFor();
	assert.notEqual(await viewer.getAttribute('data-temperature-range'),'45,30');
	await editor.getByLabel('Contour minimum',{exact:true}).fill('28');await editor.getByLabel('Contour maximum',{exact:true}).fill('34');
	await editor.getByRole('button',{name:'Apply limits',exact:true}).click();await waitRange('28,34');
	if(process.env.THERMAL_GUI_MOTION)await motion('.contour-hint','scale-state');
	await chooseOption(page.getByLabel('Colour map',{exact:true}), 'viridis');
	await chooseOption(editor.getByLabel('Contour bands',{exact:true}), '8');
	await editor.getByLabel('Reverse colours',{exact:true}).check();await editor.getByLabel('Mesh edges',{exact:true}).check();
	await editor.getByLabel('Mark maximum',{exact:true}).uncheck();await editor.getByRole('button',{name:'View Z',exact:true}).click();
	await capture('edited-contours.png');
	record('manual limits reject invalid ranges; bands, reversed colours, edges, maximum and orthographic camera update the rendered view');

	if(process.env.THERMAL_GUI_MOTION){
		const save=editor.getByRole('button',{name:'Save view',exact:true});await save.scrollIntoViewIfNeeded();const box=await save.boundingBox();await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.down();
		await motion('.contour-editor .primary','save-press');await page.mouse.up();
	}else await editor.getByRole('button',{name:'Save view',exact:true}).click();
	await editor.getByText('View saved for this result.',{exact:true}).waitFor();
	const saved=(await page.evaluate(()=>window.__thermalQA.calls())).filter(c=>c.name==='saveContourView').at(-1).args[0];
	assert.deepEqual(saved.settings.range,[28,34]);assert.equal(saved.settings.camera.parallelProjection,true);
	const sidecar=join(profile,'contour-project','.thermal','contour-views',saved.key+'.json');
	assert.deepEqual(JSON.parse(readFileSync(sidecar,'utf8')).settings,saved.settings);
	await page.reload();await showRun();await openEditor();await waitRange('28,34');
	assert.equal(await editor.getByLabel('Contour bands',{exact:true}).getAttribute("data-value"),'8');assert.equal(await editor.getByLabel('Reverse colours',{exact:true}).isChecked(),true);
	assert.equal(await editor.getByLabel('Mark maximum',{exact:true}).isChecked(),false);
	await editor.getByRole('button',{name:'Save view',exact:true}).click();await editor.getByText('View saved for this result.',{exact:true}).waitFor();
	const reread=JSON.parse(readFileSync(sidecar,'utf8')).settings;
	for(const key of ['position','focalPoint','viewUp'])reread.camera[key].forEach((value,i)=>assert.ok(Math.abs(value-saved.settings.camera[key][i])<1e-7));
	record('production sidecar save survives renderer reload and reopening, restoring field style, limits and exact camera');

	await page.evaluate(()=>window.__thermalQA.setFailure('saveContourView'));await chooseOption(editor.getByLabel('Contour bands',{exact:true}), '12');
	await editor.getByRole('button',{name:'Save view',exact:true}).click();await editor.getByRole('alert').filter({hasText:'saveContourView'}).waitFor();
	assert.equal(await editor.getByLabel('Contour bands',{exact:true}).getAttribute("data-value"),'12');assert.equal(JSON.parse(readFileSync(sidecar,'utf8')).settings.bands,8);
	await page.evaluate(()=>window.__thermalQA.setFailure(''));await editor.getByRole('button',{name:'Revert to saved',exact:true}).click();await waitRange('28,34');
	assert.equal(await editor.getByLabel('Contour bands',{exact:true}).getAttribute("data-value"),'8');
	await editor.getByRole('button',{name:'Export PNG',exact:true}).click();await editor.getByRole('status').filter({hasText:'PNG exported:'}).waitFor();
	const exported=join(profile,'exported-contour.png');assert.equal(existsSync(exported),true);assert.equal(readFileSync(exported).subarray(1,4).toString(),'PNG');
	const pixels=await app.evaluate(({nativeImage},path)=>{const image=nativeImage.createFromPath(path),bytes=image.toBitmap(),colours=new Set();for(let i=0;i<bytes.length;i+=40)colours.add(bytes.subarray(i,i+3).toString('hex'));return {...image.getSize(),colours:colours.size};},exported);
	assert.ok(pixels.width>500&&pixels.height>300&&pixels.colours>100,JSON.stringify(pixels));
	await page.evaluate(()=>window.__thermalQA.setFailure('contour:export-cancel'));await editor.getByRole('button',{name:'Export PNG',exact:true}).click();await editor.getByText('Export cancelled.',{exact:true}).waitFor();
	await page.evaluate(()=>window.__thermalQA.setFailure(''));
	record('save failure keeps edits and the previous saved view; revert restores it; native PNG export contains rendered colour data and cancellation is explicit');

	await editor.getByRole('button',{name:'Reset view',exact:true}).click();assert.equal(await editor.getByLabel('Contour bands',{exact:true}).getAttribute("data-value"),'0');
	await page.evaluate(()=>window.__thermalQA.trigger('view-fluid'));await page.getByRole('button',{name:'Both',exact:true}).click();
	await editor.getByRole('button',{name:'Auto range',exact:true}).click();
	await chooseOption(page.getByRole('combobox',{name:'Temperature display',exact:true}), 'slice');
	await page.waitForFunction(()=>!document.querySelector('.slice-status')&&document.querySelector('.viewer')?.dataset.temperatureRange==='25,50');
	await page.getByRole('slider',{name:'Slice position',exact:true}).fill('63');
	await page.waitForFunction(()=>!document.querySelector('.slice-status'));
	await editor.getByRole('button',{name:'Save view',exact:true}).click();await editor.getByText('View saved for this result.',{exact:true}).waitFor();
	await page.evaluate(()=>window.__thermalQA.trigger('view-fluid'));await page.waitForFunction(()=>document.querySelector('.viewer')?.dataset.display==='slice'&&!document.querySelector('.slice-status'));
	assert.equal(await page.getByRole('slider',{name:'Slice position',exact:true}).inputValue(),'63');
	assert.equal(await viewer.getAttribute('data-visible-regions'),'plate,coolant');await capture('saved-combined-slice.png');
	record('saved combined sections restore plane position and region selection with real asynchronous slice updates');

	await page.evaluate(()=>window.__thermalQA.trigger('view-stress'));
	await chooseOption(page.getByLabel('Displayed field',{exact:true}), 'vonMisesMPa');
	await waitRange('0,110');
	await editor.getByLabel('Contour minimum',{exact:true}).fill('10');await editor.getByLabel('Contour maximum',{exact:true}).fill('80');await editor.getByRole('button',{name:'Apply limits',exact:true}).click();await waitRange('10,80');
	await chooseOption(page.getByLabel('Displayed field',{exact:true}), 'displacementUm');await waitRange('0,22');
	assert.equal(await page.getByRole('combobox',{name:'Temperature display',exact:true}).count(),0);
	await capture('mechanical-contours.png');
	record('mechanical result fields use their own values and units; switching field clears incompatible limits and unavailable slicing stays hidden');
	await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
	await page.getByRole('button',{name:'Hide results',exact:true}).click();
	await page.waitForFunction(()=>document.documentElement.scrollWidth<=innerWidth+1);await capture('editor-200-percent.png');
	assert.equal(await editor.isVisible(),true);
	await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
	await page.getByRole('button',{name:'Show results',exact:true}).click();
	await page.emulateMedia({reducedMotion:'reduce'});
	await page.getByRole('button',{name:'Edit contours',exact:true}).click();await page.getByRole('button',{name:'Edit contours',exact:true}).click();
	assert.equal(await editor.evaluate(el=>getComputedStyle(el).animationName),'none');
	record('editor remains usable at 200% zoom and honours reduced-motion preferences');
	await checkFlowSectionExport(page,app,capture,record,profile);
}
