/** macOS source-checkout controls. Never match by a generic Electron name. */
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function matchesApp(command, cwd, root, executable) {
  const prefix = executable + ' ';
  if (!command.startsWith(prefix)) return false;
  const args = command.slice(prefix.length);
  if (args === root || args.startsWith(root + ' --')) return true;
  return cwd === root && (args === '.' || args.startsWith('. --'));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 15000 }).trim();
function cwdOf(pid) {
  try { return realpathSync(run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).split('\n').find(s => s.startsWith('n')).slice(1)); }
  catch { return undefined; }
}
export function findApp(root, executable) {
  return run('/bin/ps', ['-ww', '-axo', 'pid=,command=']).split('\n').flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!match || !match[2].startsWith(executable + ' ')) return [];
    const pid = Number(match[1]);
    return matchesApp(match[2], cwdOf(pid), root, executable) ? [pid] : [];
  });
}
function nativeAction(pid, executable, action) {
  // AppKit targets a PID and checks its executable again; no System Events or
  // broad AppleScript application-name matching, and no force-kill fallback.
  return run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `
    ObjC.import('AppKit');
    function act() {
      const target = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
      if (target.isNil()) return 'unregistered';
      if (target.isTerminated) return 'gone';
      if (ObjC.unwrap(target.executableURL.path) !== ${JSON.stringify(executable)}) throw Error('进程身份已变化');
      const ok = ${action === 'stop' ? 'target.terminate' : 'target.activateWithOptions(3)'};
      if (!ok) throw Error('系统拒绝操作');
      return 'ok';
    }
    act();
  `]);
}

export async function control(action, root) {
  if (!['start', 'stop', 'restart'].includes(action)) throw Error('Unknown action: ' + action);
  if (process.platform !== 'darwin') throw Error('这些 command 文件适用于 macOS。');
  root = realpathSync(root);
  const executable = join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  const state = join(root, '.command-state');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const lock = join(state, 'operation.lock');
  const started = join(state, 'started.json');
  try { mkdirSync(lock); } catch {
    let stale = false;
    try {
      const owner = Number(readFileSync(join(lock, 'pid'), 'utf8'));
      if (Number.isSafeInteger(owner) && owner > 0) {
        try { process.kill(owner, 0); } catch (error) { stale = error.code === 'ESRCH'; }
      }
    } catch { /* A concurrent launcher may still be writing its owner. */ }
    if (!stale) throw Error('另一个启动/终止操作尚未结束；请稍后重试。锁目录：' + lock);
    rmSync(lock, { recursive: true });
    mkdirSync(lock);
  }
  writeFileSync(join(lock, 'pid'), String(process.pid));
  try {
    let pids = findApp(root, executable);
    if (pids.length > 1) throw Error('检测到多个本项目实例，无法安全确定目标。');
    if (action === 'start' && pids.length) {
      const result = nativeAction(pids[0], executable, 'activate');
      console.log(result === 'ok' ? '应用已在运行，已切换到现有窗口。' : '应用已在运行，无需重复启动。'); return;
    }
    if (action !== 'start' && pids.length) {
      const pid = pids[0];
      let owned;
      try { owned = JSON.parse(readFileSync(started, 'utf8')); } catch { /* Older manual launch. */ }
      if (owned?.pid === pid && owned?.shutdown === 'usr2-v1') {
        // Use Electron's cleanup handler for app instances launched by this script.
        if (findApp(root, executable).includes(pid)) process.kill(pid, 'SIGUSR2');
      } else if (nativeAction(pid, executable, 'stop') === 'unregistered') {
        throw Error('该进程尚未注册到 macOS，且不是由此脚本启动；未发送终止信号。');
      }
      for (let i = 0; i < 120 && findApp(root, executable).length; i++) await sleep(250);
      if (findApp(root, executable).length) throw Error('应用未能在 30 秒内正常退出；未强制终止，也未启动新实例。');
      rmSync(started, { force: true });
      console.log('应用已终止。');
    } else if (action === 'stop') console.log('应用当前未运行。');
    if (action === 'stop') return;

    // Follow the existing data symlink, retaining the space-free solver path.
    const home = realpathSync(join(root, '.thermal-home'));
    if (/[\s'\"]/.test(home)) throw Error('当前数据目录包含空格或引号，请先按 README 配置无空格的数据目录。');
    const env = { ...process.env, THERMAL_HOME: home };
    delete env.ELECTRON_RUN_AS_NODE;
    const nodeBin = dirname(process.execPath);
    env.PATH = nodeBin + ':' + (env.PATH ?? '');
    for (const script of ['ensure-electron.ts', 'build-app.ts']) {
      execFileSync(process.execPath, [join(root, 'scripts', script)], { cwd: root, env, stdio: 'inherit' });
    }
    const logPath = join(state, 'app.log');
    const log = openSync(logPath, 'a', 0o600);
    const child = spawn(executable, [root], { cwd: root, env, detached: true, stdio: ['ignore', log, log] });
    closeSync(log);
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    writeFileSync(started, JSON.stringify({ pid: child.pid, shutdown: 'usr2-v1' }), { mode: 0o600 });
    child.unref();
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      pids = findApp(root, executable);
      if (pids.includes(child.pid)) {
        await sleep(1000);
        if (findApp(root, executable).includes(child.pid)) {
          console.log('应用已启动。日志：' + logPath); return;
        }
      }
      if (child.exitCode !== null) break;
    }
    throw Error('应用未保持运行，请查看日志：' + logPath);
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  control(process.argv[2], root).catch(error => { console.error(error.message); process.exitCode = 1; });
}
