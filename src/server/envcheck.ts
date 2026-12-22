// Environment check: what the app needs on this computer (git, gh, Node.js, a terminal, PowerShell for task commands,
// a writable data folder, the app window) and the open project's git state. Run on a button press, never on its own.
// Agents are checked separately by the window (agents.check), one row each, since they can take a while.
import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as G from '../core/git';
import { failText, runHook } from '../core/hooks';
import { isBundled, resolveCommand, which } from '../core/proc';
import { gitStatus } from './gitops';

export type EnvStatus = 'ok' | 'warn' | 'err' | 'info';

export interface EnvItem {
  id: string;
  group: 'tools' | 'app' | 'project';
  label: string;
  status: EnvStatus;
  detail: string;
  /** A safe fix the window offers. */
  fix?: 'git-identity' | 'gh-login' | 'git-init';
}

export interface WindowInfo {
  /** The app's own window program (WebView2) is installed next to the app. */
  host: boolean;
  /** How this run opened its window: the app window, the Edge fallback, or not at all (--no-open). */
  opened?: 'app' | 'edge' | 'none';
}

export interface EnvContext {
  dataDir: string;
  projectDir?: string;
  terminalHost(): Promise<string | undefined>;
  shells: string[];
  window: WindowInfo;
  /** The page says it runs inside the app window (window.chrome.webview). */
  inAppWindow: boolean;
}

/** Runs a program found on PATH, without prompts; undefined when it isn't there. */
function tool(cmd: string, args: string[], cwd: string, timeoutMs = 20000): Promise<{ code: number; out: string } | undefined> {
  if (!which(cmd)) return Promise.resolve(undefined);
  const rc = resolveCommand(cmd, args);
  return new Promise((resolve) => {
    execFile(
      rc.file,
      rc.args,
      { cwd, shell: rc.shell, windowsHide: true, timeout: timeoutMs, encoding: 'utf8', env: { ...rc.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } },
      (err: any, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${stdout ?? ''}\n${stderr ?? ''}`.trim() }),
    );
  });
}

const firstLine = (s: string) => s.split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';

/** The installed app's own MinGit says so: it has Git Credential Manager, but no Git Bash and no Git LFS. */
const gitDetail = (out: string) => `${firstLine(out)}${isBundled(which('git')) ? ' · 앱에 들어 있는 git (Git Bash·Git LFS 없음)' : ''}`;

async function checkGit(cwd: string): Promise<EnvItem[]> {
  const v = await tool('git', ['--version'], cwd);
  if (!v || v.code !== 0)
    return [{ id: 'git', group: 'tools', label: 'git', status: 'err', detail: 'git이 없어요. 변경 보기, 커밋, 병렬 작업이 git을 써요. https://git-scm.com 에서 설치한 뒤 앱을 다시 열어 주세요.' }];
  const nameR = await tool('git', ['config', '--get', 'user.name'], cwd);
  const emailR = await tool('git', ['config', '--get', 'user.email'], cwd);
  // 1 is "not set"; anything else is git failing to read its settings (a broken config file), not a name.
  const bad = [nameR, emailR].find((r) => r && r.code !== 0 && r.code !== 1);
  if (bad)
    return [
      { id: 'git', group: 'tools', label: 'git', status: 'ok', detail: gitDetail(v.out) },
      { id: 'git-user', group: 'tools', label: 'git 사용자', status: 'err', detail: `git 설정을 읽지 못했어요: ${firstLine(bad.out).slice(0, 300)}` },
    ];
  const name = nameR?.code === 0 ? firstLine(nameR.out) : '';
  const email = emailR?.code === 0 ? firstLine(emailR.out) : '';
  const id: EnvItem =
    name && email
      ? { id: 'git-user', group: 'tools', label: 'git 사용자', status: 'ok', detail: `${name} <${email}>` }
      : {
          id: 'git-user',
          group: 'tools',
          label: 'git 사용자',
          status: 'warn',
          detail: `커밋에 쓸 ${!name && !email ? '이름과 이메일이' : !name ? '이름이' : '이메일이'} 없어요. 에이전트 작업은 대신 이름을 붙여 커밋하지만, 변경 탭에서 직접 커밋하면 git이 거절해요.`,
          fix: 'git-identity',
        };
  return [{ id: 'git', group: 'tools', label: 'git', status: 'ok', detail: gitDetail(v.out) }, id];
}

async function checkGh(cwd: string): Promise<EnvItem[]> {
  const v = await tool('gh', ['--version'], cwd);
  if (!v || v.code !== 0)
    return [{ id: 'gh', group: 'tools', label: 'GitHub CLI (gh)', status: 'warn', detail: 'gh가 없어요. GitHub에 로그인하고 작업 브랜치로 PR을 만들 때 필요해요. 설치: winget install --id GitHub.cli' }];
  const a = await tool('gh', ['auth', 'status'], cwd);
  const who = /Logged in to (\S+)(?: account| as) (\S+)/.exec(a?.out ?? '');
  const auth: EnvItem =
    a?.code === 0
      ? { id: 'gh-auth', group: 'tools', label: 'gh 로그인', status: 'ok', detail: who ? `${who[1]} · ${who[2]}` : '로그인돼 있어요' }
      : { id: 'gh-auth', group: 'tools', label: 'gh 로그인', status: 'warn', detail: 'GitHub에 로그인돼 있지 않아요. PR을 만들고 상태를 읽으려면 로그인이 필요해요.', fix: 'gh-login' };
  return [{ id: 'gh', group: 'tools', label: 'GitHub CLI (gh)', status: 'ok', detail: `${firstLine(v.out)}${isBundled(which('gh')) ? ' · 앱에 들어 있는 gh' : ''}` }, auth];
}

async function checkNode(cwd: string): Promise<EnvItem[]> {
  const v = await tool('node', ['--version'], cwd);
  const npx = which('npx');
  if (!v || v.code !== 0)
    return [
      {
        id: 'node',
        group: 'tools',
        label: 'Node.js',
        status: 'warn',
        detail: `PATH에 Node.js가 없어요. npx로 띄우는 에이전트(ACP 레지스트리)와 npm을 쓰는 작업 명령이 안 돼요. 앱 자체는 내장 런타임(${process.version})으로 돌아가요. https://nodejs.org 에서 LTS를 설치해 주세요.`,
      },
    ];
  return [{ id: 'node', group: 'tools', label: 'Node.js', status: 'ok', detail: `${firstLine(v.out)}${npx ? ' · npx 있음' : ' · npx 없음'}${isBundled(which('node')) ? ' · 앱에 들어 있는 Node.js' : ''}` }];
}

async function checkApp(ctx: EnvContext): Promise<EnvItem[]> {
  const out: EnvItem[] = [];
  const w = ctx.window;
  if (ctx.inAppWindow) out.push({ id: 'window', group: 'app', label: '앱 창', status: 'ok', detail: '앱 전용 창(WebView2)으로 열려 있어요' });
  else if (w.opened === 'edge' && w.host)
    out.push({
      id: 'window',
      group: 'app',
      label: '앱 창',
      status: 'warn',
      detail: '앱 창을 열지 못해서 Edge 창으로 대신 열었어요. WebView2 런타임이 없거나 고장 났을 수 있어요. https://developer.microsoft.com/microsoft-edge/webview2/ 에서 Evergreen 런타임을 설치해 주세요.',
    });
  else if (!w.host) out.push({ id: 'window', group: 'app', label: '앱 창', status: 'info', detail: '앱 창 프로그램이 없는 실행이라(개발용 실행 등) Edge 창이나 브라우저로 열려 있어요' });
  else out.push({ id: 'window', group: 'app', label: '앱 창', status: 'info', detail: '앱 창이 아닌 브라우저에서 열려 있어요' });

  const host = await ctx.terminalHost().catch(() => undefined);
  out.push(
    host
      ? { id: 'terminal', group: 'app', label: '터미널', status: 'ok', detail: `쓸 수 있어요 (${ctx.shells.join(', ')})` }
      : { id: 'terminal', group: 'app', label: '터미널', status: 'err', detail: '터미널을 열 수 없어요. Windows 10 1809 이상과 .NET Framework 4가 필요해요.' },
  );

  const r = await runHook('Write-Host "점검"', ctx.dataDir, { timeoutMs: 30000 });
  out.push(
    r.ok && /점검/.test(r.output)
      ? { id: 'powershell', group: 'app', label: '작업 명령 (PowerShell)', status: 'ok', detail: `작업 준비·확인 명령을 실행할 수 있어요 (${(r.ms / 1000).toFixed(1)}초)` }
      : { id: 'powershell', group: 'app', label: '작업 명령 (PowerShell)', status: 'err', detail: `Windows PowerShell로 명령을 실행하지 못했어요 (${failText(r)}). ${r.output.slice(-300)}`.trim() },
  );

  try {
    const probe = path.join(ctx.dataDir, `.write-check-${process.pid}`);
    mkdirSync(ctx.dataDir, { recursive: true });
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
    out.push({ id: 'data', group: 'app', label: '데이터 폴더', status: 'ok', detail: ctx.dataDir });
  } catch (e: any) {
    out.push({ id: 'data', group: 'app', label: '데이터 폴더', status: 'err', detail: `${ctx.dataDir}에 쓸 수 없어요: ${e?.message ?? e}` });
  }
  return out;
}

async function checkProject(dir: string): Promise<EnvItem[]> {
  const st = await gitStatus(dir).catch(() => undefined);
  if (!st?.isRepo)
    return [{ id: 'project-git', group: 'project', label: '프로젝트 git', status: 'warn', detail: 'git 저장소가 아니에요. 변경 보기, 커밋, 병렬 작업을 쓰려면 저장소와 첫 커밋이 필요해요.', fix: 'git-init' }];
  const out: EnvItem[] = [];
  if (st.unborn) out.push({ id: 'project-git', group: 'project', label: '프로젝트 git', status: 'warn', detail: `커밋이 아직 없어요 (브랜치 ${st.branch}). 병렬 작업은 첫 커밋이 있어야 해요.`, fix: 'git-init' });
  else if (st.operation) out.push({ id: 'project-git', group: 'project', label: '프로젝트 git', status: 'warn', detail: `${st.operation} 진행 중이에요. 끝내거나 취소해야 병렬 작업을 병합할 수 있어요.` });
  else
    out.push({
      id: 'project-git',
      group: 'project',
      label: '프로젝트 git',
      status: 'ok',
      detail: `${st.detached ? '브랜치가 아닌 커밋에 있어요' : `브랜치 ${st.branch}`} · 바뀐 파일 ${st.files.length}개${st.ahead ? ` · 안 올린 커밋 ${st.ahead}개` : ''}`,
    });
  out.push(
    st.hasRemote
      ? { id: 'project-remote', group: 'project', label: '원격 저장소', status: 'ok', detail: st.upstream ? `${st.upstream}을 따라가요` : '있어요 (이 브랜치는 아직 안 올렸어요)' }
      : { id: 'project-remote', group: 'project', label: '원격 저장소', status: 'info', detail: '원격 저장소가 없어요. push와 PR 만들기는 원격(origin)이 있어야 해요.' },
  );
  return out;
}

export async function envCheck(ctx: EnvContext): Promise<EnvItem[]> {
  const cwd = ctx.projectDir ?? os.homedir();
  const parts = await Promise.all([checkGit(cwd), checkGh(cwd), checkNode(cwd), checkApp(ctx), ctx.projectDir ? checkProject(ctx.projectDir) : Promise.resolve([])]);
  return parts.flat();
}

/** git's global user.name and user.email, the ones setGitIdentity sets; null without git. */
export async function gitIdentity(cwd: string): Promise<{ name: string; email: string } | null> {
  if (!which('git')) return null;
  const get = async (key: string) => {
    const r = await tool('git', ['config', '--global', '--get', key], cwd);
    return r?.code === 0 ? firstLine(r.out) : '';
  };
  return { name: await get('user.name'), email: await get('user.email') };
}

/** Sets git's global user.name and user.email. */
export async function setGitIdentity(name: string, email: string): Promise<void> {
  name = name.trim();
  email = email.trim();
  if (!name || name.length > 100 || /[\r\n<>]/.test(name)) throw new Error('이름을 확인해 주세요 (100자 이내, 줄바꿈과 < > 없이)');
  if (!/^[^\s@<>]+@[^\s@<>]+$/.test(email) || email.length > 200) throw new Error('이메일 주소를 확인해 주세요');
  for (const [k, v] of [
    ['user.name', name],
    ['user.email', email],
  ]) {
    // Straight to git (no shell, so %...% stays as typed), and "--" so a value starting with "-" is a value.
    if (!which('git')) throw new Error('git이 없어요');
    const r = await G.git(os.homedir(), ['config', '--global', '--', k, v]);
    if (r.code !== 0) throw new Error(`git 설정을 바꾸지 못했어요: ${(r.stderr || r.stdout).trim()}`);
  }
}

/** Paths that should not go into a first commit made for the user (dependencies, secrets). */
const RISKY = [
  /(^|\/)node_modules\//i,
  /(^|\/)\.?venv\//i,
  /(^|\/)\.env($|\.)/i,
  /\.(pfx|p12|ppk|jks|keystore)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i,
  /(^|\/)(\.git-credentials|\.htpasswd)$/i,
  /(^|\/)\.(aws|ssh)\//i,
  /(^|\/)secrets?\.json$/i,
  /(^|\/)credentials?\.json$/i,
];
/** Examples of an env file, meant to be committed. */
const ENV_EXAMPLE = /(^|\/)\.env\.(example|sample|template|dist|defaults)$/i;
/** Files that are risky only by what they hold: a key file that is public, a config without a password, is fine. */
const BY_CONTENT: [RegExp, (text: string) => boolean][] = [
  // A public key or a certificate is PEM text, or an OpenSSH public key line, without a private key; anything else
  // (a raw secret, another format) counts as a key.
  [/\.(pem|key)$/i, (t) => /PRIVATE KEY/.test(t) || !(/-----BEGIN /.test(t) || /^(ssh-(rsa|dss|ed25519)|ecdsa-sha2-\S+|sk-\S+) AAAA/m.test(t))],
  [/(^|\/)(\.npmrc|\.pypirc)$/i, (t) => /(_authToken|_auth|_password)\s*=|^\s*(password|token)\s*[=:]/im.test(t)],
  [/(^|\/)(\.netrc|_netrc)$/i, (t) => /\b(password|account)\s+\S/.test(t)],
];

function risky(dir: string, rel: string): boolean {
  if (ENV_EXAMPLE.test(rel)) return false;
  if (RISKY.some((re) => re.test(rel))) return true;
  const check = BY_CONTENT.find(([re]) => re.test(rel))?.[1];
  if (!check) return false;
  try {
    return check(readFileSync(path.join(dir, rel)).subarray(0, 256 * 1024).toString('latin1'));
  } catch {
    return true;
  }
}

/** Folders the listed files sit under that are links or junctions: git on Windows goes into them, out of the project. */
function linkedFolders(dir: string, paths: string[]): string[] {
  const seen = new Map<string, boolean>();
  const out: string[] = [];
  for (const p of paths) {
    const segs = p.replace(/\\/g, '/').split('/').slice(0, -1);
    for (let i = 1; i <= segs.length; i++) {
      const rel = segs.slice(0, i).join('/');
      let linked = seen.get(rel);
      if (linked === undefined) {
        try {
          linked = lstatSync(path.join(dir, rel)).isSymbolicLink();
        } catch {
          linked = false;
        }
        seen.set(rel, linked);
        if (linked) out.push(`${rel}/ (링크·정션)`);
      }
      if (linked) break;
    }
  }
  return out;
}

/**
 * Makes the project a git repository with a first commit of what is in it. When something that should be ignored would
 * go in (node_modules, .env, keys), the repository is made but nothing is committed, and those paths are named.
 */
export async function initRepo(dir: string): Promise<{ initialized: boolean; committed: boolean; files: number; risky: string[] }> {
  let initialized = false;
  if (await G.isGitRepo(dir)) {
    // A folder inside another repository: "add -A" would take in the whole of that one. The prefix is empty at the top
    // (no path comparison, which a subst drive or an 8.3 name would fool).
    const prefix = await G.git(dir, ['rev-parse', '--show-prefix']);
    if (prefix.code === 0 && prefix.stdout.trim()) {
      const top = (await G.git(dir, ['rev-parse', '--show-toplevel'])).stdout.trim();
      throw new Error(`이 폴더는 상위 폴더의 git 저장소(${top ? path.resolve(top) : '?'}) 안에 있어서, 여기서 첫 커밋을 만들지 않아요.`);
    }
  } else {
    const r = await G.git(dir, ['init']);
    if (r.code !== 0) throw new Error(`git init을 하지 못했어요: ${(r.stderr || r.stdout).trim()}`);
    initialized = true;
  }
  if (await G.headCommit(dir)) {
    if (initialized) return { initialized, committed: false, files: 0, risky: [] };
    throw new Error('이미 커밋이 있는 저장소예요');
  }
  const paths = (await G.changedPaths(dir)).map((p) => p.replace(/\\/g, '/'));
  const found = [
    ...new Set([
      ...linkedFolders(dir, paths),
      // Another repository inside (git lists it as "sub/"): only a pointer to its commit would go in, none of its files.
      ...paths.filter((p) => p.endsWith('/')).map((p) => `${p} (안쪽 git 저장소)`),
      ...paths.filter((p) => !p.endsWith('/') && risky(dir, p)).map((p) => p.replace(/(^|\/)(node_modules|\.?venv|\.aws|\.ssh)\/.*$/i, '$1$2/')),
    ]),
  ].slice(0, 10);
  if (found.length || !paths.length) return { initialized, committed: false, files: paths.length, risky: found };
  const add = await G.git(dir, ['add', '-A'], 300000);
  if (add.code !== 0) throw new Error(`파일을 담지 못했어요: ${(add.stderr || add.stdout).trim()}`);
  const ident: string[] = [];
  if (!(await G.git(dir, ['config', 'user.email'])).stdout.trim()) ident.push('-c', 'user.email=ai-de@localhost');
  if (!(await G.git(dir, ['config', 'user.name'])).stdout.trim()) ident.push('-c', 'user.name=Ai-De');
  const c = await G.git(dir, [...ident, 'commit', '-m', '첫 커밋', '--no-verify'], 300000);
  if (c.code !== 0) throw new Error(`첫 커밋을 하지 못했어요: ${(c.stderr || c.stdout).trim()}`);
  return { initialized, committed: true, files: paths.length, risky: [] };
}
