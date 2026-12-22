// Process helpers: command resolution on Windows, clean env, tree kill.
import { spawn, execFile, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { Socket } from 'node:net';
import path from 'node:path';
import { AGY_COMMAND } from './presets';
import { TOOL_COMMANDS, TOOLS, type ToolId } from './providers';

/**
 * Starts a program of its own (Explorer, an editor, the setup file) that outlives this one; done once it runs. One that
 * can't be started must be heard here: an error nobody listens for ends the whole app.
 */
export function startApart(file: string, args: string[], opts: SpawnOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = (e: any) => reject(new Error(`${path.basename(file.replace(/"/g, ''))}을(를) 열지 못했어요 (${e?.code ?? e?.message ?? e})`));
    try {
      const child = spawn(file, args, { detached: true, stdio: 'ignore', ...opts });
      child.once('spawn', () => resolve());
      child.on('error', failed);
      child.unref();
    } catch (e) {
      failed(e);
    }
  });
}

let appRoot: string | undefined;
export function setAppRoot(dir: string): void {
  appRoot = dir;
}

export function getAppRoot(): string | undefined {
  return appRoot;
}

/** Where the app's own copies of agent programs go (server/tools.ts). */
let toolsDir: string | undefined;
export function setToolsDir(dir: string): void {
  toolsDir = dir;
}

/** What a finished install leaves in its tool's folder: which copy is in use, and its program inside it. */
export interface ToolRecord {
  dir: string;
  entry: string;
  version: string;
}

/** The maker's own program on this PC: where its installer puts it, else on PATH. Undefined when it isn't there. */
export function cliProgram(id: ToolId): string | undefined {
  const file = which(expandVars(TOOLS[id].file)) ?? which(TOOLS[id].command);
  // Claude Code's adapter can't start a .cmd, which is what npm leaves on PATH: what that one runs.
  return id === 'claude' && file && /\.cmd$/i.test(file) ? (npmTarget(file) ?? file) : file;
}

/** The program or script an npm command file (.cmd) starts. */
function npmTarget(cmd: string): string | undefined {
  try {
    const rel = /"%dp0%\\([^"]+)"\s+%\*/.exec(readFileSync(cmd, 'utf8'))?.[1];
    const file = rel && path.join(path.dirname(cmd), rel);
    return file && existsSync(file) ? file : undefined;
  } catch {
    return undefined;
  }
}

/** The app's own copy of an agent program, from npm: a script run with the app's Node. Undefined when there is none. */
export function appCopy(id: ToolId): { file: string; version: string } | undefined {
  if (!toolsDir) return undefined;
  try {
    const home = path.join(toolsDir, id);
    const r: ToolRecord = JSON.parse(readFileSync(path.join(home, 'current.json'), 'utf8'));
    const file = path.join(home, r.dir, r.entry);
    if (existsSync(file)) return { file, version: r.version };
  } catch {
    /* not installed, or cut off before it finished */
  }
  return undefined;
}

/**
 * Claude Code and Codex don't speak ACP themselves: a small adapter that comes with the app does, and starts the
 * program named in a variable.
 */
const ADAPTERS: Partial<Record<ToolId, { file: () => string | undefined; variable: string }>> = {
  claude: { file: () => findAppFile('node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js'), variable: 'CLAUDE_CODE_EXECUTABLE' },
  codex: { file: () => findAppFile('vendor/codex-acp/codex-acp.mjs'), variable: 'CODEX_PATH' },
};

/** The app's own settings a program starts with, as the variable that names them. */
function ownSettings(id: ToolId): Record<string, string> {
  const s = TOOLS[id].settings;
  if (!s) return {};
  const file = findAppFile(s.file);
  // They hold an advisor to its role: without them it doesn't start.
  if (!file) throw new Error(`${TOOLS[id].name}의 앱 설정 파일을 찾지 못했어요. 앱을 다시 설치해 주세요.`);
  return { [s.variable]: file };
}

const versions = new Map<string, Promise<string | undefined>>();
/** After an install, or before a new look: the same file may start another version now. That is so for a .cmd, mostly. */
export function forgetVersions(scriptsOnly = false): void {
  for (const k of versions.keys()) if (!scriptsOnly || /\.(cmd|bat)\b/i.test(k)) versions.delete(k);
}
/** What a program says to --version, asked again only when its file changed. */
export function programVersion(file: string): Promise<string | undefined> {
  let key = file;
  try {
    const s = statSync(file);
    key = `${file}\0${s.mtimeMs}\0${s.size}`;
  } catch {
    return Promise.resolve(undefined);
  }
  let v = versions.get(key);
  if (!v) {
    const c = /\.[cm]?js$/i.test(file) ? resolveCommand('$node', [file, '--version']) : resolveCommand(file, ['--version']);
    v = new Promise((resolve) => {
      execFile(c.file, c.args, { env: c.env, shell: c.shell, windowsHide: true, timeout: 20000, encoding: 'utf8' }, (_, out) => resolve(/\d+\.\d+\.\d+/.exec(out ?? '')?.[0]));
    });
    versions.set(key, v);
    // No answer is no version: asked again next time. A .cmd only starts the program, whose update doesn't change it.
    void v.then((x) => (!x ? versions.delete(key) : /\.(cmd|bat)$/i.test(file) && setTimeout(() => versions.get(key) === v && versions.delete(key), 60000).unref()));
  }
  return v;
}

/** a is an earlier version than b. */
export function olderThan(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

/** Says so when a command runs a maker's program that is too old to work with the app. */
export async function tooOld(command: string): Promise<string | undefined> {
  const t = Object.hasOwn(TOOL_COMMANDS, command) ? TOOL_COMMANDS[command] : undefined;
  const min = t && !t.app && TOOLS[t.id].min;
  const file = min && cliProgram(t.id);
  const v = file && (await programVersion(file));
  if (!v || !olderThan(v, min as string)) return undefined;
  return `이 PC의 ${TOOLS[t!.id].name}는 버전이 낮아서 이 앱과 쓸 수 없어요 (지금 ${v}, 필요한 버전 ${min} 이상). 「AI 연결」에서 이 AI를 누르면 업데이트할 수 있어요.`;
}

/** The installed app's runtime\ folder (beside app\): node.exe, npm and npx, MinGit in git\ and GitHub CLI in gh\. */
export function runtimeDir(): string | undefined {
  if (!appRoot) return undefined;
  const rt = path.join(path.dirname(path.resolve(appRoot)), 'runtime');
  return existsSync(path.join(rt, 'node.exe')) ? rt : undefined;
}

/**
 * Puts the installed app's own git, GitHub CLI and Node (with npm and npx) at the end of PATH, so they work without a
 * separate install, and ones the user installed still come first with their own settings. Agents, terminals and task
 * commands all inherit PATH from the server. Returns the folders added.
 */
export function addBundledTools(): string[] {
  const rt = runtimeDir();
  if (!rt) return [];
  const want = [path.join(rt, 'git', 'cmd'), path.join(rt, 'gh', 'bin'), rt].filter((d) => existsSync(d));
  const parts = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const add = want.filter((d) => !parts.some((p) => same(p, d)));
  if (add.length) process.env.PATH = [...parts, ...add].join(path.delimiter);
  return add;
}

// Windows' own programs, under the Windows folder.
const SYSTEM_PROGRAMS: Record<string, string[]> = {
  powershell: ['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'],
  cmd: ['System32', 'cmd.exe'],
  explorer: ['explorer.exe'],
  taskkill: ['System32', 'taskkill.exe'],
};
const programCache = new Map<string, string>();

/**
 * The full path of a program the app starts by name ("git", "powershell.exe"). Started by name, Windows looks in the
 * working folder first, so a project's own git.exe or powershell.exe would run instead (as soon as the project opens).
 * Windows' programs come from the Windows folder, others (git, gh) from PATH only, as .exe or .com like Windows would.
 * Not found: a path that isn't there, so starting it fails as for a missing program instead of finding the project's.
 * (The working folder search itself is left alone: agents and commands run in the project may rely on it, as
 * "cmd /c gradlew build" does.)
 */
export function programPath(name: string): string {
  if (process.platform !== 'win32' || name.includes('/') || name.includes('\\')) return name;
  const base = name.toLowerCase().replace(/\.(exe|com)$/, '');
  const sys = SYSTEM_PROGRAMS[base];
  // One found on PATH is looked up again when PATH changes, as starting it by name would.
  const key = sys ? base : `${base}\0${process.env.PATH ?? ''}`;
  const hit = programCache.get(key);
  if (hit && existsSync(hit)) return hit;
  let file: string | undefined;
  if (sys) {
    const f = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', ...sys);
    if (existsSync(f)) file = f;
  } else {
    file = onPath(name);
  }
  if (!file) return path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', '(PATH에 없음)', `${base}.exe`);
  programCache.set(key, file);
  return file;
}

function onPath(name: string): string | undefined {
  const names = /\.(exe|com)$/i.test(name) ? [name] : [`${name}.exe`, `${name}.com`];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    // A relative entry (".") would be the working folder again.
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const n of names) {
      const f = path.join(dir, n);
      try {
        if (statSync(f).isFile()) return f;
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

/** The file is the installed app's own copy (under runtime\). */
export function isBundled(file: string | undefined): boolean {
  const rt = runtimeDir();
  return !!rt && !!file && path.resolve(file).toLowerCase().startsWith(path.resolve(rt).toLowerCase() + path.sep);
}

/** Env for child agents: drop variables that make a nested Claude Code refuse to start or misbehave. */
export function cleanEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k === 'CLAUDECODE' || k === 'CLAUDE_CODE_ENTRYPOINT' || k === 'CLAUDE_CODE_SSE_PORT' || k === 'ELECTRON_RUN_AS_NODE') delete env[k];
  }
  if (extra) for (const [k, v] of Object.entries(extra)) env[k] = expandVars(v);
  return env;
}

/**
 * Git Bash's bin\bash.exe puts its ls, grep and the rest on PATH. The app's own git (MinGit) has only usr\bin\bash.exe,
 * which doesn't: a program that runs its commands with that one gets their folder first on its PATH, as Git Bash does.
 */
function withBashTools(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const git = which('git');
  const root = git && path.dirname(path.dirname(git));
  const bin = root && path.join(root, 'usr', 'bin');
  if (!bin || !existsSync(path.join(bin, 'bash.exe')) || existsSync(path.join(root, 'bin', 'bash.exe'))) return env;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...env, [key]: bin + path.delimiter + (env[key] ?? '') };
}

export function expandVars(s: string): string {
  return s.replace(/%([A-Za-z0-9_]+)%/g, (m, name) => process.env[name] ?? m);
}

/** Where to get Antigravity CLI (agy): the CLI tab of its quick start. AGY_COMMAND is where its Windows installers
 * (install.ps1, install.cmd) put it. */
export const AGY_INSTALL_URL = 'https://antigravity.google/docs/getting-started/?tab=cli';

const isAgy = (file: string) => path.basename(file).toLowerCase() === 'agy.exe';

/**
 * A plain message when an agent's program is not on this PC, before spawning it would only say ENOENT: a full path
 * that isn't there, or on Windows a bare name not found on PATH. Undefined when it is there, or for a relative path.
 */
export function missingProgram(name: string, rc: ResolvedCommand): string | undefined {
  const file = rc.plain?.file ?? rc.file;
  // A bare name not found on PATH: Windows would look in the agent's working folder (the project) first, and run a
  // program of the project's own by that name. A relative path is the user's own choice of folder.
  const bare = !/[\\/]/.test(file);
  if (path.isAbsolute(file) ? existsSync(file) : !bare || process.platform !== 'win32') return undefined;
  if (isAgy(file)) {
    return `${name}: Antigravity CLI(agy)가 이 PC에 설치돼 있지 않아요. 「AI 연결」에서 Gemini를 누르면 앱이 설치해 줘요. (직접 설치: ${AGY_INSTALL_URL})`;
  }
  return `${name}: 실행 파일을 찾지 못했어요 (${file}). 에이전트 설정의 실행 명령을 확인해 주세요.`;
}

export function nodeRuntime(): { file: string; env: Record<string, string> } {
  // Inside Electron, run the Electron binary as plain Node so no separate Node install is needed.
  if (process.versions.electron) return { file: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
  return { file: process.execPath, env: {} };
}

/** A file that comes with the app, by its path from the app's folder. */
function findAppFile(rel: string): string | undefined {
  const bases = [appRoot, process.cwd(), path.dirname(process.argv[1] ?? '')].filter(Boolean) as string[];
  for (const base of bases) {
    let dir = path.resolve(base);
    for (let i = 0; i < 6; i++) {
      const cand = path.join(dir, ...rel.split('/'));
      if (existsSync(cand)) return cand;
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return undefined;
}

/** Search PATH (with PATHEXT on Windows) for an executable. */
export function which(cmd: string): string | undefined {
  if (path.isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\')) return existsSync(cmd) ? cmd : undefined;
  // On Windows try PATHEXT first: npm bin folders hold an extensionless sh script next to foo.cmd.
  const exts = process.platform === 'win32' ? [...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map((e) => e.toLowerCase()), ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    // A relative entry (".") would be the working folder.
    if (!path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const cand = path.join(dir, cmd + ext);
      try {
        if (existsSync(cand) && statSync(cand).isFile()) return cand;
      } catch {
        /* ignore */
      }
    }
  }
  return undefined;
}

export interface ResolvedCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  shell: boolean;
  /** The variables the app itself added to env, for a caller that makes its own (a login in a terminal). */
  set?: Record<string, string>;
  /** For shell: true, file and args before they were quoted for cmd.exe (for a caller that quotes for another shell). */
  plain?: { file: string; args: string[] };
}

export function resolveCommand(command: string, args: string[] = [], extraEnv?: Record<string, string>): ResolvedCommand {
  const expandedArgs = args.map(expandVars);
  if (command === '$node') {
    const rt = nodeRuntime();
    return { file: rt.file, args: expandedArgs, env: cleanEnv({ ...rt.env, ...extraEnv }), shell: false };
  }
  // The Gemini CLI that came with the app was removed in 0.6.3; saved profiles were moved to agy then.
  if (command === '$gemini-cli') throw new Error(`앱에 들어 있던 Gemini CLI는 0.6.3부터 빠졌어요. 실행 명령을 ${AGY_COMMAND}(인자 acp)로 바꾸거나 「AI 연결」에서 Gemini를 다시 연결해 주세요.`);
  if (Object.hasOwn(TOOL_COMMANDS, command)) {
    const { id, app } = TOOL_COMMANDS[command];
    const adapter = ADAPTERS[id];
    const rt = nodeRuntime();
    const own = ownSettings(id);
    const script = (file: string, set: Record<string, string> = {}): ResolvedCommand => {
      const env = cleanEnv({ ...rt.env, ...set, ...extraEnv, ...own });
      return { file: rt.file, args: [file, ...expandedArgs], env: TOOLS[id].bash ? withBashTools(env) : env, set, shell: false };
    };
    if (app) {
      const copy = appCopy(id);
      if (!copy) throw new Error(`앱 전용 ${TOOLS[id].name}가 설치돼 있지 않아요. 「AI 연결」에서 이 AI를 누르면 앱이 설치해 줘요.`);
      const c = script(copy.file);
      // It brings its own program, whatever the PC's variable names.
      if (adapter && !extraEnv?.[adapter.variable]) for (const k of Object.keys(c.env)) if (k.toUpperCase() === adapter.variable) delete c.env[k];
      return c;
    }
    const file = cliProgram(id);
    if (!file) throw new Error(`이 PC에 ${TOOLS[id].name}가 설치돼 있지 않아요. 「AI 연결」에서 이 AI를 누르면 앱이 설치해 줘요.`);
    if (!adapter) {
      const c = resolveCommand(file, args, { ...extraEnv, ...own });
      return TOOLS[id].bash ? { ...c, env: withBashTools(c.env) } : c;
    }
    const entry = adapter.file();
    if (!entry) throw new Error(`${TOOLS[id].name}를 앱에 연결하는 파일을 찾지 못했어요. 앱을 다시 설치해 주세요.`);
    return script(entry, { [adapter.variable]: file });
  }
  if (command.startsWith('$')) throw new Error(`${command}는 앱에 없는 내장 명령이에요. 내장 명령은 ${Object.keys(TOOL_COMMANDS).join(', ')}, $node예요.`);
  const expanded = expandVars(command);
  // agy's installer puts it in %LOCALAPPDATA%\agy\bin; one installed some other way is found on PATH.
  const found = which(expanded) ?? (isAgy(expanded) ? which('agy') : undefined) ?? expanded;
  const lower = found.toLowerCase();
  const needsShell = process.platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'));
  if (needsShell) {
    // Node refuses to spawn .cmd without a shell; quote everything for cmd.exe.
    const q = (s: string) => (/[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    return { file: q(found), args: expandedArgs.map(q), env: cleanEnv(extraEnv), shell: true, plain: { file: found, args: expandedArgs } };
  }
  return { file: found, args: expandedArgs, env: cleanEnv(extraEnv), shell: false };
}

export function spawnResolved(rc: ResolvedCommand, cwd: string) {
  const opts: SpawnOptions = { cwd, env: rc.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: rc.shell };
  return spawn(rc.file, rc.args, opts);
}

export function killTree(pid: number | undefined): Promise<void> {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile(programPath('taskkill'), ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* already gone */
        }
      }
      resolve();
    }
  });
}

/**
 * A time limit for an execFile that ends all the program started. Its own `timeout` ends the program alone: Git for
 * Windows' cmd\git.exe is a small one that starts the real git, and that went on, and finished, after the app had said it
 * was stopped. Clear the timer when the program's answer comes.
 */
export function endAt(child: ChildProcess, ms: number, onLate?: () => void): NodeJS.Timeout {
  return setTimeout(async () => {
    onLate?.();
    if (child.exitCode === null) await killTree(child.pid);
    child.kill();
    // Held open by something that outlived it, these would keep the answer from coming.
    child.stdout?.destroy();
    child.stderr?.destroy();
  }, ms);
}

/** A program that has ended is read to the end of its output: until it is quiet for this long, and no longer than that in all. */
const QUIET_MS = 300;
const DRAIN_MS = 2000;

/**
 * Tells once that a program has ended and its output is read. 'close' alone may not come for hours: a program it left
 * running (a dev server from Start-Process -NoNewWindow) holds the output open, and ending the tree of one that is gone
 * reaches nothing. `left`: there is such a program. It goes on, and what it prints is still read, though nobody gets it:
 * with the pipe closed under it, it could end at its next line.
 */
export function onEnded(child: ChildProcess, done: (code: number | null, left: boolean) => void): void {
  const streams = [child.stdout, child.stderr].filter((s) => !!s);
  let over = false;
  let quiet: NodeJS.Timeout | undefined;
  let longest: NodeJS.Timeout | undefined;
  const end = (code: number | null, left: boolean) => {
    if (over) return;
    over = true;
    clearTimeout(quiet);
    clearTimeout(longest);
    if (left)
      for (const s of streams) {
        s.removeAllListeners('data');
        s.resume();
        (s as Partial<Socket>).unref?.();
      }
    done(code, left);
  };
  child.once('close', (code) => end(code, false));
  child.once('exit', (code) => {
    if (over) return;
    const again = () => {
      clearTimeout(quiet);
      if (!over) quiet = setTimeout(() => end(code, true), QUIET_MS);
    };
    for (const s of streams) s.on('data', again);
    longest = setTimeout(() => end(code, true), DRAIN_MS);
    again();
  });
}

/** `killed`: stopped at the time limit (its exit code then says nothing). */
export function run(file: string, args: string[], cwd: string, timeoutMs = 60000, input?: string): Promise<{ code: number; stdout: string; stderr: string; killed?: boolean }> {
  return new Promise((resolve) => {
    let late = false;
    const child = execFile(programPath(file), args, { cwd, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (err: any, stdout, stderr) => {
      clearTimeout(limit);
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? (err?.message ?? '')),
        ...(err && (late || err.killed) ? { killed: true } : {}),
      });
    });
    const limit = endAt(child, timeoutMs, () => (late = true));
    if (input === undefined) return;
    // A program that ends before it read all of this: its exit code says so.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}
