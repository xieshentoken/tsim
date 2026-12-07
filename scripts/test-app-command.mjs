import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, symlinkSync, chmodSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { findApp, matchesApp } from './app-command.mjs';
const exec = promisify(execFile);
const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const root = '/tmp/a checkout', exe = root + '/Electron';
assert.ok(matchesApp(exe+' '+root, '/other', root, exe));
assert.ok(matchesApp(exe+' . --remote-debugging-port=0', root, root, exe));
for (const [command,cwd] of [[exe+' .','/other'],[exe+' '+root+'-other',root],[exe+' '+root+'/scripts/gui/main.cjs',root],['/other/Electron '+root,root]]) assert.equal(matchesApp(command,cwd,root,exe),false);
console.log('ok exact checkout identity excludes other apps, GUI fixtures and prefix collisions');

if (process.argv.includes('--native')) {
  const scratch=realpathSync(mkdtempSync(join(tmpdir(),'thermal-command-')));
  const fixture=join(scratch,'source checkout'), home=join(scratch,'data');
  const scripts=join(fixture,'scripts'), electronParent=join(fixture,'node_modules/electron/dist');
  mkdirSync(scripts,{recursive:true});mkdirSync(electronParent,{recursive:true});mkdirSync(home);
  symlinkSync(home,join(fixture,'.thermal-home'));
  await exec('/bin/cp',['-cR',join(repo,'node_modules/electron/dist/Electron.app'),electronParent]);
  for(const f of ['app-command.mjs','app-command.sh'])copyFileSync(join(repo,'scripts',f),join(scripts,f));
  for(const f of ['启动应用.command','终止应用.command','重启应用.command']){copyFileSync(join(repo,f),join(fixture,f));chmodSync(join(fixture,f),0o755);}
  for(const f of ['ensure-electron.ts','build-app.ts'])writeFileSync(join(scripts,f),`import {appendFileSync} from 'node:fs';appendFileSync(process.env.THERMAL_HOME+'/builds',${JSON.stringify(f+'\n')});`);
  writeFileSync(join(fixture,'package.json'),JSON.stringify({name:'thermal-command-fixture',main:'main.cjs'}));
  writeFileSync(join(fixture,'main.cjs'),`
    const {app,BrowserWindow}=require('electron');
    const fs=require('node:fs');app.setPath('userData',process.env.THERMAL_HOME);
    const events=process.env.THERMAL_HOME+'/events';
    const note=event=>fs.appendFileSync(events,event+' '+process.pid+'\\n');
    let done=false;
    app.on('before-quit',e=>{if(done)return;e.preventDefault();setTimeout(()=>{note('saved');done=true;app.quit();},150);});
    process.on('SIGUSR2',()=>app.quit());
    let window;
    app.whenReady().then(()=>{window=new BrowserWindow({width:480,height:240});window.loadURL('data:text/html,Isolated command test');note('ready');});
  `);
  const executable=join(electronParent,'Electron.app/Contents/MacOS/Electron');
  const command=async name=>exec('/bin/zsh',[join(fixture,name+'.command')],{cwd:'/',env:{...process.env,PATH:'/usr/bin:/bin'},timeout:60000});
  const eventFile=join(home,'events');
  const events=()=>existsSync(eventFile) ? readFileSync(eventFile,'utf8').trim().split('\n') : [];
  async function waitForReady(pid) {
    const deadline=Date.now()+15000;
    while (!events().includes('ready '+pid) && Date.now()<deadline) await delay(100);
    assert.ok(events().includes('ready '+pid), 'The isolated Electron window did not become ready.');
  }
  try {
    await command('终止应用');
    await command('启动应用');const first=findApp(fixture,executable);assert.equal(first.length,1);
    await waitForReady(first[0]);
    await command('启动应用');assert.deepEqual(findApp(fixture,executable),first);
    assert.deepEqual(events(),['ready '+first[0]]);
    assert.equal(readFileSync(join(home,'builds'),'utf8').trim().split('\n').length,2,'Starting an existing instance must skip building.');
    await command('重启应用');const second=findApp(fixture,executable);assert.equal(second.length,1);assert.notDeepEqual(first,second);
    assert.equal(events()[1],'saved '+first[0]);
    await waitForReady(second[0]);
    assert.deepEqual(events(),['ready '+first[0],'saved '+first[0],'ready '+second[0]]);
    await command('终止应用');assert.deepEqual(findApp(fixture,executable),[]);
    assert.deepEqual(events(),['ready '+first[0],'saved '+first[0],'ready '+second[0],'saved '+second[0]]);
    await command('终止应用');
    assert.equal(existsSync(join(fixture,'.command-state/operation.lock')),false);
    assert.equal(readFileSync(join(home,'builds'),'utf8').trim().split('\n').length,4);
    console.log('ok Finder wrappers from foreign cwd: start, reuse, restart, graceful cleanup, stop, already stopped; isolated real Electron fixture at '+scratch);
  } finally {
    if(findApp(fixture,executable).length) await command('终止应用');
  }
}
