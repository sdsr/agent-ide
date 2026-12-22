// Ai-De server: serves the UI on 127.0.0.1 and opens it in the app's own WebView2 window (an Edge app window as fallback).
// Usage: node dist/server.js [--no-open] [--keep-alive] [--port N] [--project DIR]
import { spawn, type SpawnOptions } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addBundledTools, programPath, setAppRoot, startApart } from '../core/proc';
import type { ToolId } from '../core/providers';
import { App } from './app';
import type { EnvItem } from './envcheck';
import { makeFolder } from './folders';
import { writeFileAtomic } from './files';
import { LastRun } from './lastrun';
import { AppLog, errorText } from './log';
import { agentReport, makeReport } from './report';
import { Updater } from './updater';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const here = path.dirname(fileURLToPath(import.meta.url));
function findUp(start: string, file: string): string | undefined {
  let dir = start;
  for (let i = 0; i < 6; i++) {
    if (existsSync(path.join(dir, file))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return undefined;
}
const appRoot = findUp(here, 'package.json') ?? process.cwd();
setAppRoot(appRoot);
addBundledTools();
const uiDir = [path.join(here, 'ui'), path.join(appRoot, 'dist', 'ui')].find((d) => existsSync(path.join(d, 'index.html')));

/**
 * Settings and conversations. Up to 0.6.4 the folder was %APPDATA%\agent-ide: the first start under the new name moves
 * it. It stays in use where it is while a server runs from it or it can't be moved, and while it holds task folders
 * (git worktrees, known by their full path in the user's repository too); the next start tries again.
 */
function findDataDir(): string {
  const roaming = process.env.APPDATA ?? path.join(process.env.USERPROFILE ?? '.', 'AppData', 'Roaming');
  const dir = path.join(roaming, 'Ai-De');
  const old = path.join(roaming, 'agent-ide');
  if (existsSync(dir) || !existsSync(old)) return dir;
  try {
    const trees = path.join(old, 'worktrees');
    if (existsSync(trees) && readdirSync(trees).some((p) => readdirSync(path.join(trees, p)).length)) return old;
    const lock = path.join(old, 'server.json');
    if (existsSync(lock) && pidAlive(JSON.parse(readFileSync(lock, 'utf8')).pid)) return old;
    renameSync(old, dir);
    return dir;
  } catch {
    // Started twice at once: the other one has just moved it.
    return existsSync(dir) ? dir : old;
  }
}
const dataDir = process.env.AI_DE_DATA_DIR ?? findDataDir();
mkdirSync(dataDir, { recursive: true });
const lockFile = path.join(dataDir, 'server.json');
const appVersion = String(readJsonOr(path.join(appRoot, 'package.json')).version ?? '');
const log = new AppLog(dataDir);
log.takeConsole();
const lastRun = new LastRun(log.dir, appVersion);
/** The server is set up: from then on an unexpected error ends it through shutdown(), which saves the conversations. */
let ready = false;
// Registered before anything that can fail, or a start that does would leave no trace: nobody sees this program.
// A stray rejected promise is logged instead of ending the app mid-turn. A thrown exception leaves the process in an
// unknown state, so it still ends, but through shutdown() so conversations are saved first.
process.on('unhandledRejection', (e: any) => {
  if (ready) return console.error('처리되지 않은 오류:', e);
  giveUp('시작하지 못했어요', e);
  process.exit(1);
});
process.on('uncaughtException', (e: any) => {
  giveUp(ready ? '처리되지 않은 예외' : '시작하지 못했어요', e);
  if (!ready) process.exit(1);
  void shutdown('예상하지 못한 오류로 종료해요', 1);
});
process.on('exit', (code) => {
  if (code === 0) lastRun.end();
  log.flush();
});

let broke = false;
/** Writes down what ends the app, for the log and for the next start. */
function giveUp(what: string, e: any): void {
  broke = true;
  log.fatal(`${what}: ${errorText(e)}`);
  lastRun.fatal(log.hide(`${what}: ${e?.message ?? e}`));
}

function readJsonOr(file: string): any {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function edgePath(): string | undefined {
  const cands = [
    path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  return cands.find((c) => existsSync(c));
}

/**
 * Lets the app's own Edge profile show notifications from Ai-De's address without a prompt: an app window has no
 * address bar, so Edge's quiet permission icon would have nowhere to show. Only done while that Edge profile is closed
 * (Edge rewrites the file on exit), and never over a choice the user made.
 */
function allowNotifications(profileDir: string, origin: string): void {
  try {
    if (existsSync(path.join(profileDir, 'lockfile'))) return;
    const file = path.join(profileDir, 'Default', 'Preferences');
    let prefs: any = {};
    if (existsSync(file)) {
      try {
        prefs = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        return; // Edge's own settings we can't read: rewriting them from nothing would reset the profile
      }
      if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return;
    }
    const exceptions = (((prefs.profile ??= {}).content_settings ??= {}).exceptions ??= {});
    const notifications = (exceptions.notifications ??= {});
    const key = `${origin},*`;
    if (notifications[key]) return;
    notifications[key] = { last_modified: String((Date.now() + 11644473600000) * 1000), setting: 1 };
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(prefs), 'utf8');
  } catch {
    /* notifications then ask in the app */
  }
}

/** The app's own window, window\Ai-De.Window.exe beside app\ in an installed copy; none in a dev checkout. */
function windowHost(): string | undefined {
  const exe = path.join(path.dirname(appRoot), 'window', 'Ai-De.Window.exe');
  return existsSync(exe) ? exe : undefined;
}

/**
 * Opens the UI in the app's own WebView2 window, or in an Edge app window where there is none or it can't start
 * (no WebView2 Runtime). Resolves once the window has stayed up for a while or the Edge window has been started.
 */
/** How this run opened its window, for the environment check. */
let windowOpened: 'app' | 'edge' | 'none' = 'none';

function openWindow(url: string): Promise<void> {
  const host = windowHost();
  if (!host) {
    windowOpened = 'edge';
    openEdge(url);
    return Promise.resolve();
  }
  windowOpened = 'app';
  return new Promise((resolve) => {
    let done = false;
    const finish = (fallback: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (fallback) {
        windowOpened = 'edge';
        console.log('앱 창을 열지 못해서 Edge 창으로 열어요');
        openEdge(url);
      }
      resolve();
    };
    const timer = setTimeout(() => finish(false), 15000);
    // Not the app folder as working directory, as for Edge below.
    const child = spawn(host, [`--url=${url}`, `--data=${dataDir}`], { cwd: os.tmpdir(), detached: true, stdio: 'ignore' });
    child.on('error', () => finish(true));
    child.on('exit', (code) => {
      if (code) console.error(`앱 창이 코드 ${code}로 닫혔어요`);
      // Broken in a way its own handlers don't see (0xC0000005 and the like); setup's way to end it is 0xFFFFFFFF.
      if (code && code >= 0xc0000000 && code < 0xffffffff) lastRun.windowDied(`코드 0x${code.toString(16)}`);
      finish(code !== 0);
    });
    child.unref();
  });
}

function openEdge(url: string): void {
  const edge = edgePath();
  // The window outlives this server, so it must not keep the app folder as its working directory:
  // Windows can't rename a folder some process sits in, and the installer swaps the app folder on update.
  const cwd = os.tmpdir();
  const failed = (e: any) => console.error('창을 열지 못했어요:', e?.message ?? e);
  if (edge) {
    const profileDir = path.join(dataDir, 'edge-profile');
    allowNotifications(profileDir, new URL(url).origin);
    startApart(edge, [`--app=${url}`, `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--window-size=1440,920'], { cwd }).catch(failed);
  } else {
    startApart(programPath('cmd.exe'), ['/c', 'start', '""', url], { cwd, windowsHide: true }).catch(failed);
  }
}

// ---------------------------------------------------------------- restart after an update

// The old server passes its token and pid so the open window can reconnect to the same port with the same token.
const inheritedToken = process.env.AI_DE_TOKEN;
const restartFrom = Number(process.env.AI_DE_RESTART_FROM ?? 0);
delete process.env.AI_DE_TOKEN;
delete process.env.AI_DE_RESTART_FROM;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

if (restartFrom) {
  const until = Date.now() + 20000;
  while (pidAlive(restartFrom) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
}

/** Identifies the UI build so an open window can tell it should reload after an update. */
function readBuildId(): string {
  try {
    return readFileSync(path.join(appRoot, 'dist', 'BUILD_ID'), 'utf8').trim();
  } catch {
    try {
      return String(statSync(path.join(uiDir ?? '', 'app.js')).mtimeMs);
    } catch {
      return 'dev';
    }
  }
}
const buildId = readBuildId();

// ---------------------------------------------------------------- single instance

async function existingInstance(): Promise<string | undefined> {
  if (!existsSync(lockFile)) return undefined;
  try {
    const { port, token } = JSON.parse(readFileSync(lockFile, 'utf8'));
    const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { method: 'POST', headers: { 'x-ai-de-token': token, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
    if (r.ok && ((await r.json()) as { ok?: boolean }).ok) return `http://127.0.0.1:${port}/#t=${token}`;
  } catch {
    /* stale lock */
  }
  return undefined;
}

/**
 * Makes this process the only one on its data folder: a named pipe of that name, which Windows gives to one process and
 * takes back when it ends, however it ends. server.json comes too late for that: the app started twice in a row (a
 * double-click on the taskbar) would find none yet, and both would write the same files.
 */
function claimDataDir(): Promise<boolean> {
  const name = createHash('sha256').update(path.resolve(dataDir).toLowerCase()).digest('hex').slice(0, 24);
  return new Promise((resolve) => {
    const pipe = net.createServer((c) => c.destroy());
    pipe.on('error', () => resolve(false));
    pipe.listen(`\\\\.\\pipe\\ai-de-${name}`, () => {
      pipe.unref();
      resolve(true);
    });
  });
}

// Another one that holds the folder is starting (it answers in a moment) or closing (the folder is free in a moment).
// One that does neither for this long has hung: the app still has to open.
let running = await existingInstance();
let owner = false;
for (const until = Date.now() + 30000; !running && !(owner = await claimDataDir()) && Date.now() < until; ) {
  await new Promise((r) => setTimeout(r, 150));
  running = await existingInstance();
}
if (running) {
  // Wait while the window starts, so this process can still open Edge if it can't.
  if (!flag('--no-open')) await openWindow(running);
  console.log(`이미 실행 중인 Ai-De를 열었어요: ${running.split('#')[0]}`);
  process.exit(0);
}

// Before the log gets this run's lines. Without the folder to itself (one that hung holds it) the marks aren't ours.
if (owner) lastRun.begin(() => log.tail(120, 12_000), (s) => log.hide(s));
console.log(`켜는 중: Ai-De ${appVersion}, Node ${process.version}, ${os.version()} ${os.release()}`);

// ---------------------------------------------------------------- server

const token = inheritedToken && /^[0-9a-f]{48}$/.test(inheritedToken) ? inheritedToken : randomBytes(24).toString('hex');
/** For agents' Ai-De MCP server (ask_agent); new every run, since agents restart with the server. */
const bridgeToken = randomBytes(24).toString('hex');
const clients = new Set<http.ServerResponse>();
let everConnected = false;
let idleTimer: NodeJS.Timeout | undefined;

/** A start setup applied while no window was connected (on launch): its preview page and tab go to the first window. */
let unsentSetup: string | undefined;

function broadcast(ev: Record<string, unknown>): void {
  const data = `data: ${JSON.stringify(ev)}\n\n`;
  if (ev.type === 'setup-applied') unsentSetup = clients.size ? undefined : data;
  for (const c of clients) c.write(data);
}

log.learn(token);
log.learn(bridgeToken);
const app = new App(dataDir, broadcast, log);
log.known = () => app.secrets.known();
app.lastCrash = lastRun.last;
app.windowInfo = () => ({ host: !!windowHost(), opened: windowOpened });
const updater = new Updater(appRoot, (update) => broadcast({ type: 'update', update }));
const fullState = () => ({ ...app.state(), update: updater.info, buildId });

/** On its way to a restart: a message or a task started now would be cut off a moment later. */
let restarting = false;

/** `stopCommands`: the user was shown the commands of their own that are running, and lets the restart end them. */
async function applyUpdate(stopCommands: boolean): Promise<{ restarting: boolean }> {
  // Stopping the project mid-merge or mid-command would leave it half done (a merge with its folder gone, a command
  // nobody can stop).
  if (app.busy()) throw new Error('에이전트가 응답 중이거나 병렬 작업·명령이 돌고 있어요. 끝나거나 중단한 뒤에 업데이트해 주세요.');
  if (!stopCommands) {
    const running = await app.userCommands();
    if (running.length) {
      throw Object.assign(new Error(`명령이 돌고 있는 터미널이 있어요: ${running.join(', ')}\n업데이트하면 앱이 다시 시작되면서 그 명령도 멈춰요.`), { code: 'COMMANDS' });
    }
  }
  /** What was started while the new version came down and was built, or undefined. */
  const startedMeanwhile = async () => {
    if (app.busy()) return '에이전트가 응답을 시작했거나 작업·명령이 돌기 시작해서';
    const running = stopCommands ? [] : await app.userCommands();
    return running.length ? `터미널에서 명령이 돌기 시작해서(${running.join(', ')})` : undefined;
  };
  let agentsStopped = false;
  let r: Awaited<ReturnType<Updater['apply']>>;
  try {
    r = await updater.apply(
      async () => {
        agentsStopped = true;
        await app.shutdown();
      },
      async () => {
        const why = await startedMeanwhile();
        if (why) throw new Error(`새 버전을 받고 빌드하는 사이에 ${why} 멈췄어요. 끝나거나 중단한 뒤에 다시 업데이트하면 이어서 해요.`);
      },
    );
    if (r.kind === 'none') return { restarting: false };
  } catch (e) {
    if (agentsStopped && app.config.lastProject) await app.openProject(app.config.lastProject).catch(() => undefined);
    throw e;
  }
  if (r.kind === 'installer') {
    // The download takes minutes: a turn, task or merge started meanwhile would be cut off by the restart.
    const started = await startedMeanwhile();
    if (started) {
      const why = `설치 파일을 받는 사이에 ${started} 설치하지 않았어요. 끝나거나 중단한 뒤에 다시 업데이트해 주세요.`;
      updater.installHeldBack(why);
      throw new Error(why);
    }
    const file = r.file;
    setTimeout(() => runInstaller(file), 300);
  } else setTimeout(restartServer, 300);
  restarting = true;
  return { restarting: true };
}

/** Installed copy: the setup exe waits for this process, swaps the app files and starts the new version on the same port. */
function runInstaller(file: string): void {
  const installDir = path.dirname(appRoot);
  const extra = flag('--keep-alive') ? ['--keep-alive'] : [];
  handOver('업데이트를 설치하려고 종료해요', file, ['/update', `/dir=${installDir}`, `/wait=${process.pid}`, '/relaunch', '--', '--no-open', '--port', String(port), ...extra], { cwd: os.tmpdir() }, false);
}

/**
 * Ends this process once the one that takes its place runs. Without that (a virus scanner holds the setup file) the app
 * goes on as it was. `closed`: the update closed the project, for the files its agents hold.
 */
function handOver(why: string, file: string, args: string[], opts: SpawnOptions, closed: boolean): void {
  console.log(`넘겨줌: ${why}`);
  startApart(file, args, { ...opts, env: { ...process.env, AI_DE_TOKEN: token, AI_DE_RESTART_FROM: String(process.pid) } }).then(
    () => void shutdown(why),
    async (e) => {
      restarting = false;
      console.error('새 버전을 시작하지 못했어요:', e);
      updater.installHeldBack(`새 버전을 시작하지 못해서 지금 버전을 계속 써요. 잠시 뒤에 다시 업데이트해 주세요. ${e.message}`);
      if (closed && app.config.lastProject) await app.openProject(app.config.lastProject).catch(() => undefined);
    },
  );
}

function restartServer(): void {
  const extra = flag('--keep-alive') ? ['--keep-alive'] : [];
  handOver('업데이트를 적용하려고 다시 시작해요', process.execPath, [process.argv[1], '--no-open', '--port', String(port), ...extra], { cwd: appRoot, windowsHide: true }, true);
}

function tokenOk(given: string | undefined | null): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
};

function readJson(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => {
      size += d.length;
      if (size > 5_000_000) {
        reject(new Error('요청이 너무 커요'));
        req.destroy();
      } else chunks.push(d);
    });
    req.on('end', () => {
      try {
        const s = Buffer.concat(chunks).toString('utf8');
        resolve(s ? JSON.parse(s) : {});
      } catch {
        reject(new Error('JSON 형식이 아니에요'));
      }
    });
    req.on('error', reject);
  });
}

type Handler = (body: any) => Promise<unknown> | unknown;

/**
 * A browser opens six connections to one address, the event stream's among them, for all the app's windows together. Five
 * merges or checks that each held one until it was done left none for 중단 or a key typed in a terminal. So a window
 * waits this long for an answer; one that takes longer gets a number instead, is told when it is there, and fetches it.
 */
const HOLD_MS = 400;
const KEEP_ANSWER_MS = 10 * 60_000;
/** The answers under way (undefined) and those not fetched yet. */
const later = new Map<string, string | undefined>();

function answerLater(answer: Promise<string>): string {
  const id = randomUUID();
  later.set(id, undefined);
  void answer.then((text) => {
    later.set(id, text);
    broadcast({ type: 'answer', id });
    // A window that was closed meanwhile never comes for it.
    setTimeout(() => later.delete(id), KEEP_ANSWER_MS).unref();
  });
  return JSON.stringify({ ok: true, later: id });
}

/** The answer as it would have been sent, or that it is still being worked on. */
function fetchAnswer(id: string): { waiting: true } | { text: string } {
  if (!later.has(id)) throw new Error('결과를 받지 못했어요. 화면에서 어떻게 됐는지 확인해 주세요.');
  const text = later.get(id);
  if (text === undefined) return { waiting: true };
  later.delete(id);
  return { text };
}

const actions: Record<string, Handler> = {
  // Asked by a second start: a window opened on a server that is closing would be left without one.
  ping: () => {
    if (shuttingDown) throw new Error('종료하는 중이에요');
    return { ok: true };
  },
  state: () => fullState(),
  answer: (b) => fetchAnswer(String(b.id ?? '')),
  'update.check': () => updater.check(),
  'update.apply': (b) => applyUpdate(b.stopCommands === true),
  'project.open': (b) => app.openProject(String(b.dir ?? ''), b.trustGit === true),
  'fs.folders': (b) => app.folders(typeof b.dir === 'string' ? b.dir : undefined),
  'fs.makeFolder': (b) => makeFolder(String(b.parent ?? ''), String(b.name ?? '')),
  'room.post': (b) => app.post(String(b.text ?? ''), Array.isArray(b.attachments) ? b.attachments : [], b.replyTo ? String(b.replyTo) : undefined),
  'msg.react': (b) => app.requireRoom().reactAsUser(String(b.id ?? ''), String(b.emoji ?? '')),
  'attach.add': (b) => app.addAttachment(String(b.name ?? ''), String(b.data ?? '')),
  'attach.remove': (b) => app.removeAttachment(String(b.id ?? '')),
  'room.stop': () => app.requireRoom().stop(),
  'room.clear': () => app.requireRoom().clear(),
  'session.new': () => app.newSession(),
  'setups.list': () => app.setups(),
  'setups.save': (b) => app.saveSetup(b.setup),
  'setups.delete': (b) => app.deleteSetup(String(b.id ?? '')),
  'setups.auto': (b) => app.setAutoSetup(b.id ? String(b.id) : undefined),
  'setups.apply': (b) => app.applySetup(String(b.id ?? '')),
  'session.switch': (b) => app.switchSession(String(b.id ?? '')),
  'session.rename': (b) => app.renameSession(String(b.id ?? ''), String(b.title ?? '')),
  'session.delete': (b) => app.deleteSession(String(b.id ?? '')),
  'session.search': (b) => app.searchSessions(String(b.query ?? '')),
  'session.export': (b) => app.exportSession(String(b.id ?? '')),
  'session.summarize': (b) => app.summarizeToNew(String(b.agentId ?? '')),
  'instructions.get': () => app.getInstructions(),
  'instructions.save': (b) => app.saveInstructions({ global: b.global, project: b.project }),
  'plugins.reload': () => app.refreshPlugins(),
  'plugins.toggle': (b) => app.togglePlugin(String(b.key ?? ''), !!b.enabled),
  'plugins.install': async (b) => {
    if (typeof b.dir !== 'string' || !b.dir) throw new Error('플러그인 폴더를 골라 주세요');
    return app.installPlugin(b.dir, !!b.overwrite);
  },
  'plugins.remove': (b) => app.removePlugin(String(b.key ?? '')),
  'plugins.example': () => app.createExamplePlugin(),
  'plugins.browser': () => app.createBrowserPlugin(),
  'plugins.openDir': (b) => app.openPluginDir(b.scope === 'project' ? 'project' : 'global'),
  'room.settings': (b) => app.updateSettings(b.patch ?? {}),
  'perm.answer': (b) => app.requireRoom().answerPermission(String(b.id), b.optionId ?? null),
  'agents.save': (b) => app.saveProfiles(b.profiles, b.key && typeof b.key.name === 'string' && typeof b.key.value === 'string' && b.key.value ? { name: b.key.name, value: b.key.value } : undefined),
  'agents.registry': (b) => app.acpRegistry(b.force === true),
  'agents.setModel': (b) => app.setModel(String(b.id ?? ''), String(b.model ?? '')),
  'agents.check': (b) => app.checkAgent(b.profile, String(b.apiKey ?? ''), String(b.checkId ?? '')),
  'agents.checkCancel': (b) => app.cancelCheck(String(b.checkId ?? '')),
  'agents.loginInfo': (b) => app.agentLoginInfo(b.profile),
  'agents.login': (b) => app.agentLogin(b.profile, String(b.methodId ?? ''), String(b.loginId ?? '')),
  'tools.look': () => app.lookTools(),
  'tools.install': (b) => app.tools.install(String(b.tool ?? '') as ToolId, b.app === true),
  'tools.cancel': (b) => app.tools.cancel(String(b.tool ?? '') as ToolId),
  'local.find': () => app.findLocalServers(),
  'warnings.dismiss': () => app.dismissWarnings(),
  // Another window, or --keep-alive, keeps the app and its work going.
  'app.closing': async () => ({ work: flag('--keep-alive') || clients.size > 1 ? [] : await app.work() }),
  'agents.logs': (b) => app.agentLogs(String(b.agentId)),
  // An error in the window's own code.
  'log.screen': (b) => log.add('화면', `${String(b.where ?? '').slice(0, 60)}: ${String(b.text ?? '')}`),
  'log.open': () => startApart(programPath('explorer.exe'), [log.dir]),
  'report.make': (b) => report(b.inAppWindow === true, String(b.browser ?? '').slice(0, 300)),
  'report.agents': () => ({ text: agentReport(log, app.reportFacts().projects) }),
  'crash.seen': () => {
    lastRun.seen();
    broadcast({ type: 'state', state: app.state() });
  },
  'secrets.set': async (b) => {
    await app.secrets.set(String(b.name), String(b.value ?? ''));
    broadcast({ type: 'state', state: app.state() });
  },
  'task.create': (b) =>
    app.requireRoom().createTasks(Array.isArray(b.agentIds) ? b.agentIds.map(String) : [String(b.agentId ?? '')], String(b.description ?? ''), 'user'),
  'task.pick': (b) => app.requireRoom().pickTask(String(b.id), { skipCheck: b.skipCheck === true, dropUncommitted: b.dropUncommitted === true }),
  'task.pr': (b) => app.taskPr(String(b.id), b.draft === true),
  'task.files': (b) => app.taskList(String(b.id), String(b.rel ?? '')),
  'task.read': (b) => app.taskRead(String(b.id), String(b.rel ?? '')),
  'task.reveal': (b) => app.taskReveal(String(b.id), String(b.rel ?? '')),
  'task.cancel': (b) => app.requireRoom().cancelTask(String(b.id)),
  'task.merge': (b) => app.requireRoom().mergeTask(String(b.id), { skipCheck: b.skipCheck === true, dropUncommitted: b.dropUncommitted === true }),
  'task.check': (b) => app.requireRoom().checkTask(String(b.id)),
  'task.discard': (b) => app.requireRoom().discardTask(String(b.id)),
  'task.diff': async (b) => ({ diff: await app.requireRoom().taskDiff(String(b.id)) }),
  'task.followup': (b) => app.requireRoom().followUpTask(String(b.id), String(b.text ?? ''), b.comments),
  'task.sync': (b) => app.requireRoom().syncTask(String(b.id)),
  'schedule.run': async (b) => (await app.requireRoom().runScheduleNow(String(b.id ?? ''))).map((t) => t.id),
  'task.approve': async (b) => (await app.requireRoom().approveProposal(String(b.msgId ?? ''), b.items)).map((t) => t.id),
  'task.dropPlan': (b) => app.requireRoom().dropProposal(String(b.msgId ?? '')),
  'task.todo': (b) => app.requireRoom().todoTask(String(b.id), { add: b.add, toggle: b.toggle, remove: b.remove }),
  'task.prStatus': (b) => app.taskPrStatus(String(b.id), b.force === true),
  'checkpoint.preview': (b) => app.requireRoom().checkpointPreview(String(b.id ?? '')),
  'checkpoint.restore': (b) => app.requireRoom().checkpointRestore(String(b.id ?? '')),
  'checkpoint.diff': (b) => app.requireRoom().checkpointDiff(String(b.from ?? ''), String(b.to ?? '')),
  'tool.detail': (b) => app.requireRoom().toolDetail(String(b.msgId ?? ''), String(b.toolId ?? '')),
  'fs.list': (b) => app.listDir(String(b.rel ?? '')),
  'fs.files': () => app.listFiles(),
  'pty.info': () => app.terminalInfo(),
  'env.check': (b) => app.envCheck(b.inAppWindow === true),
  'env.gitIdentity': (b) => app.envGitIdentity(String(b.name ?? ''), String(b.email ?? '')),
  'env.gitUser': () => app.envGitUser(),
  'guide.seen': () => app.guideSeen(),
  'env.gitInit': () => app.envGitInit(),
  'github.status': () => app.githubStatus(),
  'github.login': () => app.github.start(),
  'github.cancel': () => app.github.cancel(),
  'pty.open': (b) => app.openTerminal(String(b.shell ?? ''), Number(b.cols), Number(b.rows), b.taskId ? String(b.taskId) : undefined, b.dev === true),
  'pty.input': (b) => app.ptys.input(String(b.id ?? ''), String(b.data ?? '')),
  'pty.resize': (b) => app.ptys.resize(String(b.id ?? ''), Number(b.cols), Number(b.rows)),
  'pty.close': (b) => app.ptys.close(String(b.id ?? '')),
  'preview.probe': (b) => probePreview(String(b.url ?? '')),
  'fs.read': (b) => app.readFile(String(b.rel ?? '')),
  'fs.reveal': (b) => app.reveal(String(b.rel ?? '')),
  'fs.write': (b) =>
    app.writeFile(String(b.rel ?? ''), String(b.text ?? ''), {
      baseMtime: typeof b.baseMtime === 'number' ? b.baseMtime : undefined,
      eol: b.eol === 'crlf' ? 'crlf' : 'lf',
      bom: !!b.bom,
    }),
  'fs.create': (b) => app.requireRoom().changeFiles(() => app.createEntry(String(b.rel ?? ''), !!b.dir)),
  'fs.rename': (b) => app.requireRoom().changeFiles(() => app.renameEntry(String(b.from ?? ''), String(b.to ?? ''))),
  'fs.delete': (b) => app.requireRoom().changeFiles(() => app.deleteEntry(String(b.rel ?? ''))),
  'fs.openInCode': (b) => app.openInCode(String(b.rel ?? '')),
  'git.diff': () => app.gitDiff(),
  'git.status': () => app.gitStatus(),
  'git.commit': (b) => app.gitCommit(String(b.message ?? ''), Array.isArray(b.paths) ? b.paths.map(String) : []),
  'git.branch': (b) => app.gitBranch(String(b.name ?? '')),
  'git.push': () => app.gitPush(),
  'git.pr': (b) => app.gitPr({ title: b.title, body: b.body, draft: !!b.draft }),
  'git.draft': (b) => app.gitDraft(String(b.agentId ?? ''), Array.isArray(b.paths) ? b.paths.map(String) : []),
  'term.run': (b) => ({ id: app.runCommand(String(b.command ?? '')) }),
  'term.kill': (b) => app.killCommand(String(b.id)),
};

/** For 문제 알리기. The environment check may hang on a broken tool: the report comes without it then. */
async function report(inAppWindow: boolean, browser: string): Promise<{ text: string }> {
  let limit: NodeJS.Timeout | undefined;
  const env = await Promise.race([
    app.envCheck(inAppWindow).catch((e): EnvItem[] => [{ id: 'failed', group: 'app', label: '환경 점검', status: 'err', detail: String(e?.message ?? e).slice(0, 300) }]),
    new Promise<undefined>((r) => (limit = setTimeout(() => r(undefined), 20000))),
  ]);
  clearTimeout(limit);
  const release = readJsonOr(path.join(appRoot, 'RELEASE.json'));
  const text = makeReport({ version: appVersion, installed: !!release.version, build: String(release.sha ?? '').slice(0, 7), browser, inAppWindow, env, crash: lastRun.last, ...app.reportFacts() }, log);
  return { text };
}

/** Asked all the time, at every key, or only to look: written down when they fail or take long. */
const QUIET = new Set(
  (
    'log.screen crash.seen pty.input pty.resize pty.info attach.add fs.folders fs.files fs.list fs.read git.status git.diff ' +
    'task.diff task.files task.read task.prStatus tool.detail agents.logs agents.registry agents.loginInfo session.search setups.list ' +
    'instructions.get env.gitUser github.status local.find preview.probe tools.look checkpoint.preview checkpoint.diff app.closing answer'
  ).split(' '),
);
const SLOW_MS = 5000;

/** What an action came to, never what was in it. */
function noteAction(name: string, ms: number, e?: any): void {
  if (!e && ms < SLOW_MS && QUIET.has(name)) return;
  // The message's first part: an agent's check adds the lines it printed below that.
  const why = e ? ` 실패${typeof e.code === 'string' ? ` (${e.code})` : ''}: ${String(e.message ?? e).split(/\n\s*\n/)[0]}` : '';
  log.add('동작', `${name} ${Math.round(ms)}ms${why}`, 700);
}

let port = 0;
// A bad request (a malformed URL, say) must only fail that request: an error thrown here would otherwise end the process.
const server = http.createServer((req, res) => {
  handle(req, res).catch((e: any) => {
    // Without the query: the event stream's and the pictures' addresses carry the token there.
    console.error(`요청을 처리하지 못했어요 (${req.method} ${String(req.url).split('?')[0].slice(0, 200)}):`, e?.message ?? e);
    if (!res.headersSent) res.writeHead(e instanceof URIError || e?.code === 'ERR_INVALID_URL' ? 400 : 500).end();
    else res.destroy();
  });
});

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!allowedHosts.includes(String(req.headers.host))) {
    res.writeHead(421).end('wrong host');
    return;
  }
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);

  if (url.pathname === '/api/events') {
    if (!tokenOk(url.searchParams.get('t'))) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ type: 'state', state: fullState() })}\n\n`);
    if (unsentSetup) res.write(unsentSetup);
    unsentSetup = undefined;
    clients.add(res);
    everConnected = true;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
      scheduleIdleExit();
    });
    return;
  }

  // Calls from agents' Ai-De MCP server (ask_agent). Not for browsers: no Origin, own token.
  if (url.pathname.startsWith('/bridge/')) {
    if (req.method !== 'POST' || req.headers.origin || !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      res.writeHead(403).end();
      return;
    }
    const given = Buffer.from(String(req.headers['x-ai-de-bridge'] ?? ''));
    const want = Buffer.from(bridgeToken);
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      res.writeHead(401).end();
      return;
    }
    // The agent gave up on the call (timeout, cancelled turn): stop the asked agent too.
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    const reply = (body: unknown) => {
      if (!res.writableEnded && !res.destroyed) res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    };
    const tool = url.pathname.slice(8);
    const from = performance.now();
    try {
      const body = await readJson(req);
      const text = await app.bridgeCall(tool, String(body.agent ?? ''), body.args ?? {}, abort.signal);
      reply({ ok: true, text });
    } catch (e: any) {
      noteAction(`도구 ${tool.slice(0, 40)}`, performance.now() - from, e ?? '알 수 없는 오류');
      reply({ ok: false, error: String(e?.message ?? e) });
    }
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const origin = req.headers.origin;
    if (origin && !allowedHosts.map((h) => `http://${h}`).includes(origin)) {
      res.writeHead(403).end('bad origin');
      return;
    }
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json') || !tokenOk(req.headers['x-ai-de-token'] as string)) {
      res.writeHead(401).end();
      return;
    }
    const name = url.pathname.slice(5);
    const handler = actions[name];
    if (!handler) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: `없는 기능: ${name}` }));
      return;
    }
    const from = performance.now();
    const work = async (): Promise<string> => {
      try {
        const body = await readJson(req);
        if (restarting && name !== 'answer') throw new Error('새 버전으로 다시 시작하는 중이에요. 잠시 뒤에 다시 해 주세요.');
        const result = await handler(body);
        noteAction(name, performance.now() - from);
        return JSON.stringify({ ok: true, result: result ?? null });
      } catch (e: any) {
        noteAction(name, performance.now() - from, e ?? '알 수 없는 오류');
        return JSON.stringify({ ok: false, error: String(e?.message ?? e), code: typeof e?.code === 'string' ? e.code : undefined });
      }
    };
    const answer = work();
    let text: string | undefined;
    // An update restarts the server right after its answer: nobody could fetch that one.
    if (req.headers['x-ai-de-later'] !== '1' || name === 'update.apply') text = await answer;
    else {
      let hold: NodeJS.Timeout | undefined;
      text = await Promise.race([answer, new Promise<undefined>((r) => (hold = setTimeout(() => r(undefined), HOLD_MS)))]);
      clearTimeout(hold);
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(text ?? answerLater(answer));
    return;
  }

  // Attached images, for the window's <img> tags (the token comes in the query, like the event stream's).
  if (url.pathname.startsWith('/att/')) {
    const f = req.method === 'GET' && tokenOk(url.searchParams.get('t')) ? app.attachmentFile(decodeURIComponent(url.pathname.slice(5))) : undefined;
    if (!f) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    // A file deleted or held since the check ends this reply, not the app.
    createReadStream(f.file)
      .on('error', () => res.destroy())
      .pipe(res);
    return;
  }

  // Static UI.
  if (req.method !== 'GET' || !uiDir) {
    res.writeHead(uiDir ? 405 : 500).end(uiDir ? '' : 'UI 빌드가 없어요. npm run build 를 먼저 실행해 주세요.');
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
  const file = path.resolve(uiDir, rel);
  if (!file.startsWith(path.resolve(uiDir) + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    // Frames: only the preview of a dev server on this computer. The app itself is never framed.
    'Content-Security-Policy':
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; " +
      'frame-src http://localhost:* https://localhost:* http://127.0.0.1:* https://127.0.0.1:* http://*.localhost:* https://*.localhost:*; ' +
      "frame-ancestors 'none'",
  });
  res.end(readFileSync(file));
}

/** Whether a dev server answers at a loopback address (the preview's "no answer" hint). Never other hosts. */
async function probePreview(raw: string): Promise<boolean> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  const h = u.hostname.toLowerCase();
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !(h === 'localhost' || h === '127.0.0.1' || h.endsWith('.localhost'))) return false;
  // *.localhost names may not resolve outside the browser: ask 127.0.0.1 with the same port and path.
  if (h.endsWith('.localhost')) u.hostname = '127.0.0.1';
  try {
    const r = await fetch(u, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(2500) });
    void r.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

function scheduleIdleExit(): void {
  if (flag('--keep-alive') || !everConnected || clients.size > 0 || idleTimer) return;
  idleTimer = setTimeout(() => {
    if (clients.size === 0) void shutdown('창이 닫혀서 종료해요');
  }, 20000);
}

let shuttingDown = false;
async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(reason);
  try {
    await app.shutdown();
  } catch (e) {
    console.error('끄는 중에 문제가 있었어요:', e);
  } finally {
    try {
      if (JSON.parse(readFileSync(lockFile, 'utf8')).pid === process.pid) unlinkSync(lockFile);
    } catch {
      /* already gone */
    }
    // An error on the way out is one too.
    process.exit(broke ? 1 : exitCode);
  }
}
process.on('SIGINT', () => void shutdown('Ctrl+C로 종료해요'));
process.on('SIGTERM', () => void shutdown('종료 신호를 받았어요'));
ready = true;

// A server that stands still answers nobody and can't say so: written down once it goes on.
let tick = performance.now();
let ticks = 0;
setInterval(() => {
  const late = performance.now() - tick - 5000;
  tick = performance.now();
  if (++ticks % 12 === 0) lastRun.beat();
  if (late > 3000) log.add('주의', `서버가 ${(late / 1000).toFixed(0)}초 동안 멈춰 있었어요 (PC가 절전에서 깨어났을 때도 이렇게 나와요)`);
}, 5000).unref();

// A fixed address by default, so the window's saved settings (notifications on/off) and Edge's notification permission
// carry over between runs. Taken by something else: any free port.
const DEFAULT_PORT = 47615;
const explicitPort = opt('--port');
let wantPort = explicitPort ? Number(explicitPort) : DEFAULT_PORT;
let listenTries = 0;
server.on('error', (e: any) => {
  // After an update the old server may still hold the port for a moment.
  if (e?.code === 'EADDRINUSE' && explicitPort && wantPort && listenTries < 25) {
    listenTries++;
    setTimeout(() => server.listen(wantPort, '127.0.0.1'), 400);
    return;
  }
  if ((e?.code === 'EADDRINUSE' || e?.code === 'EACCES') && !explicitPort && wantPort) {
    wantPort = 0;
    server.listen(0, '127.0.0.1');
    return;
  }
  giveUp('서버를 시작하지 못했어요', e);
  process.exit(1);
});
server.listen(wantPort, '127.0.0.1');
server.on('listening', () => {
  // Startup that fails (can't write server.json, say) must still end the process: the rejection logger above would
  // otherwise leave a server nobody can find.
  onListening().catch((e: any) => {
    giveUp('시작하지 못했어요', e);
    void shutdown('시작 중 오류로 종료해요', 1);
  });
});

async function onListening(): Promise<void> {
  port = (server.address() as AddressInfo).port;
  writeFileAtomic(lockFile, JSON.stringify({ pid: process.pid, port, token }));
  app.bridge = { url: `http://127.0.0.1:${port}`, token: bridgeToken, script: path.join(here, 'mcp-bridge.js') };
  const url = `http://127.0.0.1:${port}/#t=${token}`;
  console.log(`Ai-De 서버: http://127.0.0.1:${port}  (UI: ${uiDir ?? '빌드 없음'})`);
  // Not through the console: that goes to the log, and the address has the token.
  if (flag('--print-url')) log.print(`URL: ${url}`);
  const project = opt('--project') ?? app.config.lastProject;
  if (project && existsSync(project)) {
    try {
      await app.openProject(project);
    } catch (e: any) {
      console.log(`프로젝트를 열지 못했어요: ${e.message}`);
      app.warn(
        e?.code === 'GIT_PROGRAMS'
          ? `지난번 프로젝트(${project})를 열지 않았어요. 폴더의 git 설정에 저절로 실행되는 프로그램이 있어요. 그 폴더를 다시 열면 무엇인지 보여 주고 물어볼게요.`
          : `지난번 프로젝트(${project})를 열지 못했어요: ${e?.message ?? e}`,
      );
    }
  }
  if (!flag('--no-open')) void openWindow(url);
  // If the window never connects (Edge failed to open, etc.), don't leave the server running in the background.
  if (!flag('--keep-alive')) {
    setTimeout(() => {
      if (!everConnected) void shutdown('창이 연결되지 않아서 종료해요');
    }, 90000).unref();
  }
  // Look for updates shortly after start, then every 6 hours.
  setTimeout(() => void updater.check(), 15000).unref();
  setInterval(() => void updater.check(), 6 * 3600 * 1000).unref();
}
