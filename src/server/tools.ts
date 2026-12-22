// Agent programs the app installs when their AI is connected (core/providers.ts TOOLS): the maker's own, with the maker's
// installer, where every program on the PC finds it; or, when that one is not wanted, a copy of the app's own from npm,
// with the app's npm. One install per program at a time. It goes on when the window closes and opens again, and its state
// rides in the app's.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, promises as fsp, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { listApiModels } from '../core/api-driver';
import { appCopy, cleanEnv, cliProgram, forgetVersions, killTree, nodeRuntime, olderThan, onEnded, programPath, programVersion, which, type ToolRecord } from '../core/proc';
import { chatModels, LOCAL_SERVERS, TOOLS, type ToolId } from '../core/providers';
import type { AgentProfile } from '../core/types';
import { writeFileAtomic } from './files';

export interface InstallInfo {
  tool: ToolId;
  /** The app's own copy, not the maker's program. */
  app?: boolean;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt: number;
  error?: string;
}

export interface ToolStatus {
  /** The maker's own program is on this PC. */
  cli: boolean;
  /** Its version, where the app needs a lowest one; `old` when it is below that. */
  version?: string;
  old?: boolean;
  /** The version of the app's own copy, when there is one. */
  app?: string;
}
export type ToolState = Record<ToolId, ToolStatus>;

/** A maker's installer, as its own page gives it. Without the progress bar PowerShell 5 downloads much faster. */
const installer = (url: string) => `$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; irm ${url} | iex`;
const LIMIT_MS = 30 * 60000;

/** npm's own script, next to the Node this runs on (the installed app's runtime\ has it too), else the one on PATH. */
function npmCli(): string {
  const dirs = [path.dirname(process.execPath)];
  const onPath = which('npm');
  if (onPath) dirs.push(path.dirname(onPath));
  for (const d of dirs) {
    const f = path.join(d, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(f)) return f;
  }
  throw new Error('npm을 찾지 못했어요. Node.js를 설치한 뒤 다시 해 주세요.');
}

/** What an installer's output says went wrong, in a line or two. */
function whatFailed(output: string): string {
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENETUNREACH|remote name could not be resolved|원격 이름을 확인할 수 없습니다/i.test(output)) return '내려받지 못했어요. 인터넷 연결을 확인하고 다시 해 주세요.';
  if (/ENOSPC|not enough space|공간이 부족/i.test(output)) return '디스크에 남은 공간이 모자라요.';
  const lines = output
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^npm (error|ERR!)\s*/i, '').trim())
    .filter((l) => l && !/complete log of this run|debug-\d+\.log|^code \w+$/i.test(l));
  return lines.slice(-4).join('\n').slice(-600) || '이유를 알려 주지 않고 끝났어요.';
}

interface Run {
  info: InstallInfo;
  child?: ChildProcess;
  cancelled?: boolean;
  /** Settles when it is over, its unfinished files removed. */
  over?: Promise<void>;
}

export class Tools {
  private runs = new Map<ToolId, Run>();

  constructor(
    private dir: string,
    private changed: (info: InstallInfo) => void,
    /** The PowerShell line that installs a maker's program. */
    private script: (id: ToolId) => string = (id) => installer(TOOLS[id].installer),
  ) {}

  /** What each program said its version is, by its file. */
  private versions = new Map<string, string | undefined>();

  /** Which programs are on this PC. */
  list(): ToolState {
    const out = {} as ToolState;
    for (const id of Object.keys(TOOLS) as ToolId[]) {
      const file = cliProgram(id);
      const version = file && this.versions.get(file);
      const min = TOOLS[id].min;
      out[id] = { cli: !!file, version, old: (!!min && !!version && olderThan(version, min)) || undefined, app: appCopy(id)?.version };
    }
    return out;
  }

  /** Asks the programs that need a lowest version for theirs, and says what there is. */
  async look(): Promise<ToolState> {
    // One updated outside the app meanwhile starts by the same .cmd as before.
    forgetVersions(true);
    await Promise.all(
      (Object.keys(TOOLS) as ToolId[]).map(async (id) => {
        const file = TOOLS[id].min ? cliProgram(id) : undefined;
        if (file) this.versions.set(file, await programVersion(file));
      }),
    );
    return this.list();
  }

  installs(): InstallInfo[] {
    return [...this.runs.values()].map((r) => r.info);
  }

  /** Starts installing or updating, the maker's program or the app's copy, and returns at once; `changed` tells the rest. */
  install(id: ToolId, app = false): void {
    const npm = Object.hasOwn(TOOLS, id) ? TOOLS[id].npm : undefined;
    if (!Object.hasOwn(TOOLS, id) || (app && !npm)) throw new Error('앱이 설치하는 프로그램이 아니에요');
    const now = this.runs.get(id)?.info;
    if (now?.state === 'running') {
      if (!!now.app === app) return;
      throw new Error(`${TOOLS[id].name}를 ${now.app ? '앱 전용으로' : '공식 설치 프로그램으로'} 설치하는 중이에요. 끝나거나 멈춘 뒤에 다시 눌러 주세요.`);
    }
    const run: Run = { info: { tool: id, app: app || undefined, state: 'running', startedAt: Date.now() } };
    this.runs.set(id, run);
    this.changed(run.info);
    const end = (state: InstallInfo['state'], error?: string) => {
      run.info = { ...run.info, state, error };
      run.child = undefined;
      this.changed(run.info);
    };
    run.over = (app ? this.fromNpm(id, npm!.pkg, npm!.bin, run) : this.official(id, run)).then(
      () => end(run.cancelled ? 'cancelled' : 'done'),
      (e: any) => (run.cancelled ? end('cancelled') : end('failed', String(e?.message ?? e))),
    );
  }

  async cancel(id: ToolId): Promise<void> {
    const run = this.runs.get(id);
    if (run?.info.state !== 'running') return;
    run.cancelled = true;
    await killTree(run.child?.pid);
  }

  /** The app is closing: what is still installing stops, and a moment is given for its files to go. */
  async closeAll(): Promise<void> {
    const running = [...this.runs].filter(([, r]) => r.info.state === 'running');
    await Promise.all(running.map(([id]) => this.cancel(id)));
    await Promise.race([Promise.all(running.map(([, r]) => r.over)), new Promise((r) => setTimeout(r, 5000).unref())]);
  }

  /** The maker's installer; run again it brings the newest version, so it updates too. */
  private async official(id: ToolId, run: Run): Promise<void> {
    const { name, min, installer: url } = TOOLS[id];
    try {
      // Codex's asks questions otherwise.
      await this.exec(run, programPath('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', this.script(id)], process.env.USERPROFILE ?? process.cwd(), cleanEnv({ CODEX_NON_INTERACTIVE: '1' }));
    } catch (e: any) {
      // It may need an answer only the user can give, such as replacing an old copy.
      throw new Error(`${e?.message ?? e}\n직접 설치하려면 PowerShell에서 이 줄을 실행하고 다시 와 주세요: irm ${url} | iex`);
    }
    if (!cliProgram(id)) throw new Error(`설치 프로그램은 끝났는데 ${name}가 보이지 않아요. 백신이 막았을 수 있어요.`);
    forgetVersions();
    const now = (await this.look())[id];
    if (now.old) throw new Error(`설치 프로그램은 끝났는데 ${name}가 아직 ${now.version}이에요 (필요한 버전 ${min} 이상). 켜져 있는 ${name}를 모두 닫고 다시 해 주세요.`);
  }

  /**
   * Each install goes into a folder of its own, and current.json then names it: one cut off is never used, and an update
   * doesn't touch the files of an agent that is running from the last one (`sweep` removes that copy at the next start).
   */
  private async fromNpm(id: ToolId, pkg: string, bin: string, run: Run): Promise<void> {
    const home = path.join(this.dir, id);
    mkdirSync(home, { recursive: true });
    const name = `v${Date.now().toString(36)}`;
    const dir = path.join(home, name);
    mkdirSync(dir);
    const rt = nodeRuntime();
    const cache = path.join(dir, '.npm-cache');
    try {
      writeFileSync(path.join(dir, 'package.json'), '{ "private": true }\n');
      // Its own cache, removed below: the download would otherwise stay in the user's npm cache for good.
      await this.exec(run, rt.file, [npmCli(), 'install', `${pkg}@latest`, '--include=optional', '--no-audit', '--no-fund', '--no-progress', '--cache', cache], dir, cleanEnv(rt.env));
      const at = path.join(dir, 'node_modules', ...pkg.split('/'));
      const meta = JSON.parse(readFileSync(path.join(at, 'package.json'), 'utf8'));
      const rel = typeof meta.bin === 'string' ? meta.bin : meta.bin?.[bin];
      if (!rel || !existsSync(path.join(at, rel))) throw new Error(`${pkg}에 실행할 파일이 없어요`);
      if (run.cancelled) throw new Error('멈췄어요');
      const rec: ToolRecord = { dir: name, entry: path.relative(dir, path.join(at, rel)), version: String(meta.version ?? '') };
      writeFileAtomic(path.join(home, 'current.json'), JSON.stringify(rec, null, 2));
    } catch (e) {
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
      throw e;
    }
    await fsp.rm(cache, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }

  /** At the app's start, before any agent runs: copies an update replaced, and ones cut off half way, go. */
  async sweep(): Promise<void> {
    for (const id of Object.keys(TOOLS)) {
      const home = path.join(this.dir, id);
      let names: string[];
      let keep = '';
      try {
        names = readdirSync(home).filter((n) => /^v[0-9a-z]+$/.test(n));
      } catch {
        continue;
      }
      try {
        keep = String(JSON.parse(readFileSync(path.join(home, 'current.json'), 'utf8')).dir ?? '');
      } catch {
        /* none finished */
      }
      // One being installed since the start stays.
      const now = this.runs.get(id as ToolId)?.info.state === 'running';
      if (!now) await Promise.all(names.filter((n) => n !== keep).map((n) => fsp.rm(path.join(home, n), { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)));
    }
  }

  private exec(run: Run, file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      run.child = child;
      let out = '';
      const add = (d: string) => (out = (out + d).slice(-20000));
      for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', add);
      let late = false;
      const limit = setTimeout(() => {
        late = true;
        void killTree(child.pid);
      }, LIMIT_MS);
      child.on('error', (e) => {
        clearTimeout(limit);
        reject(new Error(`설치 프로그램을 시작하지 못했어요: ${e.message}`));
      });
      onEnded(child, (code) => {
        clearTimeout(limit);
        // Its number may belong to another program from now on.
        run.child = undefined;
        if (late) reject(new Error(`${LIMIT_MS / 60000}분 안에 끝나지 않아서 멈췄어요. 인터넷 연결을 확인하고 다시 해 주세요.`));
        else if (code === 0 && !run.cancelled) resolve();
        else reject(new Error(whatFailed(out)));
      });
    });
  }
}

export interface LocalServer {
  id: string;
  name: string;
  baseUrl: string;
  models: string[];
}

/** The model servers running on this computer (Ollama, LM Studio), at their usual addresses, with the models they have. */
export async function findLocalServers(servers = LOCAL_SERVERS): Promise<LocalServer[]> {
  const found = await Promise.all(
    servers.map(async ({ id, name, baseUrl }) => {
      try {
        const models = await listApiModels({ driver: 'api', apiFormat: 'openai', baseUrl } as AgentProfile, undefined, AbortSignal.timeout(3000));
        return { id, name, baseUrl, models: chatModels(models) };
      } catch {
        return undefined;
      }
    }),
  );
  return found.filter((x): x is LocalServer => !!x);
}
