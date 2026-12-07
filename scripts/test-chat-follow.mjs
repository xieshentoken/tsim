/** Real Electron/React history hook regression; no provider, task or solver operations. */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { _electron } from "playwright";
const root = resolve(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "thermal-chat-follow-"));
const evidence = resolve(process.env.THERMAL_GUI_EVIDENCE ?? join(scratch, "evidence")); mkdirSync(evidence, { recursive: true });
await build({ stdin: { resolveDir: root, loader: "tsx", contents: `
import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {useChatHistory} from ${JSON.stringify(process.env.THERMAL_GUI_CHAT_HISTORY_SOURCE ?? './src/app/renderer/chat/useChatHistory.ts')};
const original=Array.from({length:9},(_,i)=>({kind:'assistant',entryId:'message-'+i,text:'Message '+i}));
const long=()=>Array.from({length:200},(_,i)=>({kind:'assistant',entryId:'long-'+i,text:'Long message '+i}));
function Test(){const [items,setItems]=useState(()=>localStorage.getItem('test.long')?long():original);const n=useChatHistory(items,'follow-race');
window.longHistory=()=>{localStorage.setItem('test.long','1');flushSync(()=>setItems(long()))};window.jumpHistory=(index)=>{flushSync(()=>n.jump(index))};
window.append=(id)=>{flushSync(()=>setItems(xs=>[...xs,{kind:'notice',entryId:id,text:id}]))};
return <><div className="chat-log" ref={n.log} onScroll={n.onScroll}>{items.slice(n.range.start,n.range.end).map((x,i)=><div className="msg" data-chat-index={n.range.start+i} key={x.entryId}>{x.text}</div>)}</div>{(n.hasNew||n.range.end<items.length)&&<button onClick={n.latest}>Jump to latest</button>}<output>{JSON.stringify({count:items.length,range:n.range,following:n.follow.current})}</output></>}
createRoot(document.getElementById('root')).render(<Test/>);
` }, outfile: join(scratch,"test.js"), bundle:true, platform:"browser", format:"iife", logLevel:"silent" });
writeFileSync(join(scratch,"index.html"), '<!doctype html><title>Chat follow regression</title><style>.chat-log{height:300px;width:600px;overflow:auto}.msg{height:160px;box-sizing:border-box;padding:12px;border:1px solid #ccc}</style><div id="root"></div><script src="test.js"></script>');
writeFileSync(join(scratch,"main.cjs"), `const {app,BrowserWindow}=require('electron');app.setPath('userData',${JSON.stringify(join(scratch,"profile"))});app.whenReady().then(()=>{const w=new BrowserWindow({width:800,height:650,webPreferences:{sandbox:true,contextIsolation:true}});w.loadFile(${JSON.stringify(join(scratch,"index.html"))});});`);
const app=await _electron.launch({args:[join(scratch,"main.cjs")],executablePath:join(root,"node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),timeout:30000});
try {
 const page=await app.firstWindow(), errors=[];page.setDefaultTimeout(5000);page.on('pageerror',e=>errors.push(e.message));
 await page.getByText('Message 8',{exact:true}).waitFor();
 await page.waitForFunction(()=>{const e=document.querySelector('.chat-log');return e.scrollHeight-e.scrollTop-e.clientHeight<1});
 // Force the event ordering produced when streamed text/tool layout grows before the next frame.
 await page.evaluate(()=>{window.append('assistant-final');document.querySelector('.chat-log').dispatchEvent(new Event('scroll'));window.append('CNC study completed');});
 await page.getByText('CNC study completed',{exact:true}).waitFor();
 await page.waitForFunction(()=>{const e=document.querySelector('.chat-log');return e.scrollHeight-e.scrollTop-e.clientHeight<1});
 assert.equal(await page.getByRole('button',{name:'Jump to latest'}).count(),0);
 await page.screenshot({path:join(evidence,'chat-follow-completion.png')});
 // Deliberate reading keeps its anchor; following can be resumed explicitly.
 await page.evaluate(()=>{const e=document.querySelector('.chat-log');e.scrollTop=0;e.dispatchEvent(new Event('scroll'));window.append('later background result');});
 await page.getByRole('button',{name:'Jump to latest'}).waitFor();
 assert.equal(await page.getByText('later background result',{exact:true}).count(),0);
 assert.equal(await page.locator('.chat-log').evaluate(e=>e.scrollTop),0);
 await page.getByRole('button',{name:'Jump to latest'}).click();
 await page.getByText('later background result',{exact:true}).waitFor();
 await page.waitForFunction(()=>{const e=document.querySelector('.chat-log');return e.scrollHeight-e.scrollTop-e.clientHeight<1});
 await page.evaluate(()=>{window.longHistory();window.jumpHistory(120);});
 await page.waitForFunction(()=>{const e=document.querySelector('.chat-log'),n=e.querySelector('[data-chat-index="120"]');return n&&Math.abs(n.getBoundingClientRect().top-e.getBoundingClientRect().top)<2});
 await page.evaluate(()=>document.querySelector('.chat-log').dispatchEvent(new Event('scroll')));
 await page.reload();
 await page.getByText('Long message 120',{exact:true}).waitFor();
 await page.waitForFunction(()=>{const e=document.querySelector('.chat-log'),n=e.querySelector('[data-chat-index="120"]');return n&&Math.abs(n.getBoundingClientRect().top-e.getBoundingClientRect().top)<2});
 assert.ok(await page.locator('[data-chat-index]').count()<=100);
 await page.screenshot({path:join(evidence,'chat-follow-restored-anchor.png')});
 assert.deepEqual(errors,[]);
 console.log('PASS real Electron streamed-layout scroll race, automatically visible completion, deliberate history anchor, Jump to latest and bounded long-history anchor restoration. Evidence: '+evidence);
} finally {await app.close()}
