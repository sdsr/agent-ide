// Signing in to GitHub from the app, through GitHub CLI's own login (gh auth login): gh gives a one-time code, the window
// shows it, the user enters it on GitHub's page, and gh keeps the token (Windows' credential store). The app never sees it.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { killTree, programPath } from '../core/proc';
import { gitIdentity, setGitIdentity } from './envcheck';

export interface GitHubLogin {
  state: 'starting' | 'code' | 'done' | 'failed';
  /** The one-time code to enter at `url`. */
  code?: string;
  url?: string;
  error?: string;
  /** The account signed in, and the commit name and email set from it (only what was not set yet). */
  login?: string;
  identity?: { name: string; email: string };
}

export interface GitHubStatus {
  /** GitHub CLI is there (the installed app has its own). */
  gh: boolean;
  login?: string;
}

const DEVICE_URL = 'https://github.com/login/device';
/** GitHub's one-time codes are good for 15 minutes. */
const LIMIT_MS = 15 * 60000;

const ghEnv = () => ({ ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' });

function gh(args: string[], timeout = 30000): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(programPath('gh'), args, { cwd: os.homedir(), windowsHide: true, timeout, encoding: 'utf8', env: ghEnv() }, (err: any, stdout) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? '') }),
    );
  });
}

async function account(): Promise<{ login: string; name: string; id: number } | undefined> {
  const r = await gh(['api', 'user']);
  if (r.code !== 0) return undefined;
  try {
    const u = JSON.parse(r.stdout);
    return typeof u.login === 'string' ? { login: u.login, name: String(u.name ?? '').trim(), id: Number(u.id) } : undefined;
  } catch {
    return undefined;
  }
}

/** The gh this app runs: the program itself, not a script of that name. */
const ghThere = (): boolean => existsSync(programPath('gh'));

export async function githubStatus(): Promise<GitHubStatus> {
  if (!ghThere()) return { gh: false };
  return { gh: true, login: (await account())?.login };
}

export class GitHub {
  current?: GitHubLogin;
  private child?: ChildProcess;

  constructor(private changed: (s: GitHubLogin | undefined) => void) {}

  private set(s: GitHubLogin | undefined): void {
    this.current = s;
    this.changed(s);
  }

  /** Starts gh's login and returns at once; `changed` brings the code, then the end. */
  start(): void {
    if (this.child) return;
    if (!ghThere()) throw new Error('GitHub CLI(gh)가 없어요. 먼저 설치해 주세요: winget install --id GitHub.cli');
    // Without a console gh asks nothing: it prints the code and the page, and waits for the user to finish there.
    const child = spawn(programPath('gh'), ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--skip-ssh-key'], {
      cwd: os.homedir(),
      env: ghEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    this.set({ state: 'starting' });
    let out = '';
    const read = (d: string) => {
      out = (out + d).slice(-8000);
      const code = /one-time code:?\s*\(?\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(out)?.[1];
      if (!code || this.child !== child || this.current?.state !== 'starting') return;
      this.set({ state: 'code', code, url: /https:\/\/github\.com\/login\/device\S*/.exec(out)?.[0] ?? DEVICE_URL });
    };
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', read);
    let late = false;
    const limit = setTimeout(() => {
      late = true;
      void killTree(child.pid);
    }, LIMIT_MS);
    const end = async (code: number | null, error?: string) => {
      clearTimeout(limit);
      // Cancelled, or another login started since.
      if (this.child !== child) return;
      if (code !== 0) {
        this.child = undefined;
        const last = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/one-time code|Open this URL/i.test(l)).slice(-3).join('\n');
        return this.set({ state: 'failed', error: error ?? (late ? '15분 안에 끝나지 않았어요. 다시 해 주세요.' : last || 'GitHub CLI가 이유를 알려 주지 않고 끝났어요. 다시 해 주세요.') });
      }
      const u = await account();
      const identity = u && (await this.fillIdentity(u).catch(() => undefined));
      if (this.child !== child) return;
      this.child = undefined;
      this.set({ state: 'done', login: u?.login, identity });
    };
    child.on('error', (e) => void end(1, `GitHub CLI를 시작하지 못했어요: ${e.message}`));
    child.on('close', (code) => void end(code));
  }

  /** Commit name and email from the account, when git has none: GitHub's private address, which its commits count under. */
  private async fillIdentity(u: { login: string; name: string; id: number }): Promise<{ name: string; email: string } | undefined> {
    const now = await gitIdentity(os.homedir());
    if (!now || (now.name && now.email)) return undefined;
    const name = now.name || u.name.replace(/[\r\n<>]/g, '').slice(0, 100) || u.login;
    const email = now.email || `${u.id}+${u.login}@users.noreply.github.com`;
    await setGitIdentity(name, email);
    return { name, email };
  }

  async cancel(): Promise<void> {
    const c = this.child;
    this.child = undefined;
    if (this.current) this.set(undefined);
    await killTree(c?.pid);
  }
}
