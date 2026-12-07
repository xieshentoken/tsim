import { chooseOption } from "./gui/select.mjs";
import { checkNativePinFinSection } from "./gui/check-native-pin-fin-section.mjs";
import { checkFineFlow } from "./gui/check-fine-flow.mjs";
/** Opt-in acceptance using a copied saved case and the actual main/preload/renderer. No solves or prompts. */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, realpathSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { importCase } from "../src/engine/history.ts";

const source = process.env.THERMAL_CONTOUR_CASE;
if (!source) throw new Error("Set THERMAL_CONTOUR_CASE to a small saved case. It will be copied before post-processing.");
const repo=fileURLToPath(new URL("../",import.meta.url));
const {_electron}=await import(process.env.THERMAL_PLAYWRIGHT_MODULE||"playwright");
const home=mkdtempSync("/private/tmp/thermal-contour-native-");
const evidence=resolve(process.env.THERMAL_GUI_EVIDENCE||join(home,"evidence"));mkdirSync(evidence,{recursive:true});
const hashes=folder=>{const result={};const walk=dir=>{for(const name of readdirSync(dir)){const path=join(dir,name);if(statSync(path).isDirectory())walk(path);else result[path]=createHash('sha256').update(readFileSync(path)).digest('hex');}};walk(folder);return result;};
const before=hashes(source);
const project=join(home,"projects","contour-acceptance");mkdirSync(project,{recursive:true});
const imported=importCase(source,project);assert.ok(imported);
symlinkSync(realpathSync(join(repo,".thermal-home","runtime")),join(home,"runtime"));
const bootstrap=join(home,"offline-main.cjs");
writeFileSync(bootstrap,`let network=0;globalThis.__contourNetwork=()=>network;const deny=()=>{network++;throw new Error('Network blocked in contour acceptance');};globalThis.fetch=async()=>deny();for(const name of ['node:http','node:https']){const mod=require(name);mod.request=deny;mod.get=deny;}require('node:module').syncBuiltinESMExports();import(${JSON.stringify(join(repo,'dist/app/main.mjs'))});`);
const app=await _electron.launch({executablePath:join(repo,"node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),args:[bootstrap],env:{...process.env,THERMAL_HOME:home,PI_OFFLINE:"1"},timeout:30000});
const errors=[];
try {
	const page=await app.firstWindow();page.setDefaultTimeout(20000);
	page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
	await page.getByRole('button',{name:'Project & results',exact:true}).waitFor();
	await page.evaluate(()=>window.thermal.openProject('contour-acceptance'));
	await page.evaluate(id=>window.thermal.openRun(id),imported.runId);
	await page.getByRole('button',{name:'Edit contours',exact:true}).click();
	const editor=page.getByRole('complementary',{name:'Contour editor'});
	await editor.getByLabel('Contour minimum',{exact:true}).fill('25');await editor.getByLabel('Contour maximum',{exact:true}).fill('100');
	await editor.getByRole('button',{name:'Apply limits',exact:true}).click();
	await chooseOption(editor.getByLabel('Contour bands',{exact:true}), '12');
	await editor.getByRole('button',{name:'Save view',exact:true}).click();await editor.getByText('View saved for this result.',{exact:true}).waitFor();
	const png=join(evidence,'actual-result.png');
	await app.evaluate(({dialog},path)=>{dialog.showSaveDialog=async(_window,options)=>{globalThis.__contourDialog=options;return {canceled:false,filePath:path};};},png);
	await editor.getByRole('button',{name:'Export PNG',exact:true}).click();await editor.getByRole('status').filter({hasText:'PNG exported:'}).waitFor();
	assert.equal(readFileSync(png).subarray(1,4).toString(),'PNG');assert.equal((await app.evaluate(()=>globalThis.__contourDialog)).filters[0].extensions[0],'png');
	await page.reload();await page.getByRole('button',{name:'Project & results',exact:true}).waitFor();
	await page.evaluate(id=>window.thermal.openRun(id),imported.runId);
	await page.getByRole('button',{name:'Edit contours',exact:true}).click();
	await page.waitForFunction(()=>document.querySelector('.viewer')?.dataset.temperatureRange==='25,100');
	assert.equal(await editor.getByLabel('Contour bands',{exact:true}).getAttribute('data-value'),'12');
	await editor.evaluate(async el=>Promise.all(el.getAnimations().map(a=>a.finished)));
	await page.screenshot({path:join(evidence,'actual-main-contours.png')});
	if (process.argv.includes('--pin-fin-flow')) await checkNativePinFinSection({ app, page, editor, evidence, project, runId:imported.runId });
	if (process.argv.includes('--fine-flow')) {
		const z = Number(process.env.THERMAL_FINE_Z_MM ?? 3);
		const spacing = Number(process.env.THERMAL_FINE_SPACING_MM ?? .15625);
		await checkFineFlow({ app, page, editor, evidence, project, runId:imported.runId, z, spacing });
	}
	assert.equal(await app.evaluate(()=>globalThis.__contourNetwork()),0);assert.deepEqual(errors,[]);
	assert.deepEqual(hashes(source),before);
	writeFileSync(join(evidence,'native-qa.json'),JSON.stringify({passed:true,home,source,runId:imported.runId,errors,networkCalls:0,checks:['copied real saved result post-processed without solving','actual main/preload/renderer save and reopen','native PNG writer and dialog contract','source case hashes unchanged']},null,2));
	console.log('ok actual main/preload/renderer: real copied result, saved view, reload, PNG, zero network, source unchanged');
} finally {await app.close();}
