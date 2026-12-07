import { chooseOption } from "./select.mjs";
import assert from "node:assert/strict";

export async function checkSlices(page,capture,record) {
 const viewer=page.locator('.viewer');
 const display=page.getByRole('combobox',{name:'Temperature display',exact:true});
 const plane=page.getByRole('combobox',{name:'Slice plane',exact:true});
 const position=page.getByRole('slider',{name:'Slice position',exact:true});
 const regions=async expected=>page.waitForFunction(value=>{
  const e=document.querySelector('.viewer');return e?.dataset.visibleRegions.split(',').sort().join(',')===value && !document.querySelector('.slice-status');
 },expected.split(',').sort().join(','));
 const range=async()=> (await viewer.getAttribute('data-temperature-range')).split(',').map(Number);
 await page.evaluate(()=>window.__thermalQA.trigger('view-fluid'));
 await page.getByRole('button',{name:'Coolant',exact:true}).click();await regions('coolant');
 await page.getByRole('button',{name:'Both',exact:true}).click();await regions('plate,coolant');
 await chooseOption(display, 'slice');await regions('plate,coolant');
 assert.equal(await viewer.getAttribute('data-display'),'slice');
 assert.deepEqual(await range(),[25,50]);
 const millimeters=await viewer.getAttribute('data-slice-position');
 const pair=(await page.evaluate(()=>window.__thermalQA.calls())).filter(c=>c.name==='sampleSlice').slice(-2).map(c=>c.args[0]);
 assert.deepEqual(pair.map(r=>r.region).sort(),['coolant','plate']);
 assert.equal(pair[0].positionMm,pair[1].positionMm);assert.equal(pair[0].axis,pair[1].axis);
 await page.getByRole('slider',{name:'Solid opacity',exact:true}).fill('0');
 await capture('combined-slice.png');
 for(const [label,names,expectedRange]of [['Solid','plate',[40,50]],['Coolant','coolant',[25,30]],['Both','plate,coolant',[25,50]]]){
  await page.getByRole('button',{name:label,exact:true}).click();await regions(names);
  assert.equal(await display.getAttribute("data-value"),'slice');assert.equal(await viewer.getAttribute('data-slice-position'),millimeters);assert.deepEqual(await range(),expectedRange);
 }
 record('Solid, Coolant and Both retain slice mode/physical position; both regions share one temperature scale and solid sections remain visible without context');
 for(const axis of ['x','y','z']){
  await chooseOption(plane, axis);await position.fill('63');await regions('plate,coolant');
  const calls=(await page.evaluate(()=>window.__thermalQA.calls())).filter(c=>c.name==='sampleSlice').slice(-2).map(c=>c.args[0]);
  const displayedPosition=Number(await viewer.getAttribute('data-slice-position'));assert.ok(calls.every(r=>r.axis===axis && r.positionMm===displayedPosition));
 }
 const locked=await range();await page.getByRole('checkbox',{name:'Lock scale',exact:true}).check();
 await page.getByRole('button',{name:'Solid',exact:true}).click();await regions('plate');assert.deepEqual(await range(),locked);
 await page.getByRole('checkbox',{name:'Lock scale',exact:true}).uncheck();await page.waitForFunction(()=>document.querySelector('.viewer').dataset.temperatureRange==='40,50');
 record('XY/XZ/YZ use the same plane in each selected region; scale lock survives scope switches');
 await page.getByRole('button',{name:'Both',exact:true}).click();await regions('plate,coolant');
 await page.evaluate(()=>window.__thermalQA.setFailure('empty-plate'));await position.fill('64');
 await page.getByRole('status').filter({hasText:'No intersection: plate.'}).waitFor();assert.equal(await viewer.getAttribute('data-visible-regions'),'coolant');
 assert.equal(await page.getByRole('alert').count(),0);
 await capture('partial-intersection.png');
 await page.getByRole('button',{name:'Solid',exact:true}).click();
 await page.getByRole('status').filter({hasText:'This plane does not intersect the selected regions.'}).waitFor();assert.equal(await viewer.getAttribute('data-visible-regions'),'');
 await page.evaluate(()=>window.__thermalQA.setFailure('fail-plate'));await page.getByRole('button',{name:'Both',exact:true}).click();
 await page.getByRole('alert').filter({hasText:'plate sampling'}).waitFor();assert.equal(await viewer.getAttribute('data-visible-regions'),'coolant');
 await page.evaluate(()=>window.__thermalQA.setFailure(''));await page.getByRole('button',{name:'Coolant',exact:true}).click();await regions('coolant');
 assert.equal(await page.getByRole('alert').count(),0);
 await page.getByRole('button',{name:'Both',exact:true}).click();await regions('plate,coolant');
 record('empty intersections are explicit, partial sampling errors preserve the successful region, and changing selection clears stale errors');
 await page.getByRole('button',{name:'Objects',exact:false}).click();
 await page.getByRole('checkbox',{name:'plate (solid)',exact:true}).uncheck();await regions('coolant');
 assert.equal(await display.getAttribute("data-value"),'slice');
 await page.getByRole('checkbox',{name:'coolant (fluid)',exact:true}).uncheck();await page.getByRole('status').filter({hasText:'Select an object'}).waitFor();
 await page.keyboard.press('Escape');await page.getByRole('button',{name:'Both',exact:true}).click();await regions('plate,coolant');
 record('Objects selects the sampled regions and an empty selection is recoverable');
 await page.evaluate(()=>window.__thermalQA.setFailure('slowSlices'));await position.fill('70');
 await page.waitForFunction(()=>window.__thermalQA.calls().then(c=>c.filter(x=>x.name==='sampleSlice').slice(-2).every(x=>x.args[0].positionMm===Number(document.querySelector('.viewer').dataset.slicePosition))));
 const oldPosition=await viewer.getAttribute('data-slice-position');
 await page.evaluate(()=>window.__thermalQA.setFailure(''));await position.fill('75');await regions('plate,coolant');assert.deepEqual(await range(),[25,50]);
 await page.waitForFunction(pos=>window.__thermalQA.calls().then(c=>c.filter(x=>x.name==='sampleSliceResolved'&&x.args[0].positionMm===Number(pos)).length>=2),oldPosition);
 assert.deepEqual(await range(),[25,50]);
 record('late replies from an earlier plane cannot recolor the newer combined slice');
 await page.evaluate(()=>window.__thermalQA.trigger('view',{runId:'fixture-solid'}));
 await page.getByText('No fluid region',{exact:true}).waitFor();assert.ok(await page.getByRole('button',{name:'Coolant',exact:true}).isDisabled());
 assert.ok(await page.getByRole('button',{name:'Both',exact:true}).isDisabled());
 await chooseOption(display, 'slice');await regions('plate');assert.deepEqual(await range(),[40,50]);await capture('solid-only-slice.png');
 await chooseOption(display, 'surface');assert.equal(await viewer.getAttribute('data-display'),'surface');
 record('solid-only saved results support slicing, with unavailable fluid/combined presets disabled');
}
