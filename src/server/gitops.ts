// The project's git from the app: status with branch, commit of chosen files, a new branch, push and a pull request.
// Arguments always go as argv. Nothing here forces anything: no force push, no reset, no checkout over changes.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, operationInProgress, prefixOf } from '../core/git';
import { endAt, isBundled, programPath, which } from '../core/proc';
import { summarizePr } from '../core/prstatus';
import type { PrStatus } from '../core/types';

export interface GitFile {
  path: string;
  /** Porcelain XY: index and work-tree status ("??" untracked). */
  xy: string;
  /** Renamed from. */
  from?: string;
}

export interface GitStatus {
  isRepo: boolean;
  branch?: string;
  /** No commit yet. */
  unborn?: boolean;
  detached?: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  files: GitFile[];
  /** A merge, rebase, cherry-pick or revert under way. */
  operation?: string;
  hasRemote: boolean;
}

/** The project's own changes: of a folder inside a repository, only what is in that folder, with paths from it. */
export async function gitStatus(dir: string): Promise<GitStatus> {
  const [r, prefix, operation, remotes] = await Promise.all([
    git(dir, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-b', '--untracked-files=all', '--', '.']),
    prefixOf(dir),
    operationInProgress(dir),
    git(dir, ['remote']),
  ]);
  if (r.code !== 0) return { isRepo: false, ahead: 0, behind: 0, files: [], hasRemote: false };
  const parts = r.stdout.split('\0');
  // git names them from the top of the repository.
  const own = (p: string) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  const out: GitStatus = { isRepo: true, ahead: 0, behind: 0, files: [], hasRemote: false };
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    if (rec.startsWith('## ')) {
      const head = rec.slice(3);
      const m = /^(?:No commits yet on |Initial commit on )(.+)$/.exec(head);
      if (m) {
        out.branch = m[1];
        out.unborn = true;
      } else if (head.startsWith('HEAD (no branch)')) {
        out.detached = true;
      } else {
        const b = /^(.+?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/.exec(head);
        if (b) {
          out.branch = b[1];
          out.upstream = b[2];
          const ab = b[3] ?? '';
          out.ahead = Number(/ahead (\d+)/.exec(ab)?.[1] ?? 0);
          out.behind = Number(/behind (\d+)/.exec(ab)?.[1] ?? 0);
        }
      }
      continue;
    }
    const xy = rec.slice(0, 2);
    const file: GitFile = { xy, path: own(rec.slice(3)) };
    // A rename's original path is the next record.
    if (xy[0] === 'R' || xy[0] === 'C') file.from = own(parts[++i]);
    out.files.push(file);
  }
  out.operation = operation;
  out.hasRemote = remotes.code === 0 && !!remotes.stdout.trim();
  return out;
}

/**
 * Commits exactly the chosen files (their work-tree state), whatever else is staged. Hooks run as usual.
 * Untracked ones are added first; the list goes through a file, so long selections don't hit the command line limit.
 */
export async function commitFiles(dir: string, message: string, paths: string[]): Promise<{ commit: string; output: string }> {
  const msg = message.trim();
  if (!msg) throw new Error('커밋 메시지를 써 주세요');
  if (!paths.length) throw new Error('커밋할 파일을 골라 주세요');
  const op = await operationInProgress(dir);
  if (op) throw new Error(`진행 중인 git 작업(${op})이 있어요. 그걸 끝내거나 취소한 뒤에 커밋해 주세요.`);
  const st = await gitStatus(dir);
  const known = new Map(st.files.map((f) => [f.path, f]));
  const chosen = paths.filter((p) => known.has(p));
  if (!chosen.length) throw new Error('고른 파일에 바뀐 내용이 없어요. 목록을 새로고침해 주세요.');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ai-de-commit-'));
  try {
    const list = path.join(tmp, 'paths');
    const untracked = chosen.filter((p) => known.get(p)!.xy === '??');
    if (untracked.length) {
      writeFileSync(list, untracked.join('\0'));
      const add = await git(dir, ['--literal-pathspecs', 'add', `--pathspec-from-file=${list}`, '--pathspec-file-nul']);
      if (add.code !== 0) throw new Error(`파일을 추가하지 못했어요: ${(add.stderr || add.stdout).trim()}`);
    }
    // A rename commits both sides.
    const all = chosen.flatMap((p) => [p, ...(known.get(p)!.from ? [known.get(p)!.from!] : [])]);
    writeFileSync(list, all.join('\0'));
    const msgFile = path.join(tmp, 'message');
    writeFileSync(msgFile, msg + '\n');
    const unbornAll = st.unborn;
    const r = await git(
      dir,
      unbornAll
        ? ['--literal-pathspecs', 'commit', '-F', msgFile, `--pathspec-from-file=${list}`, '--pathspec-file-nul']
        : ['--literal-pathspecs', 'commit', '--only', '-F', msgFile, `--pathspec-from-file=${list}`, '--pathspec-file-nul'],
      120000,
    );
    if (r.code !== 0) {
      const out = (r.stderr || r.stdout).trim();
      if (/Please tell me who you are|user\.email/i.test(out)) throw new Error('git 사용자 이름과 이메일이 설정돼 있지 않아요. 터미널에서 git config user.name / user.email 을 먼저 설정해 주세요.');
      throw new Error(`커밋하지 못했어요:\n${out}`);
    }
    const head = await git(dir, ['rev-parse', '--short', 'HEAD']);
    return { commit: head.stdout.trim(), output: r.stdout.trim() };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function createBranch(dir: string, name: string): Promise<void> {
  const n = name.trim();
  const ok = await git(dir, ['check-ref-format', '--branch', n]);
  if (!n || ok.code !== 0) throw new Error(`브랜치 이름으로 쓸 수 없어요: ${n}`);
  const op = await operationInProgress(dir);
  if (op) throw new Error(`진행 중인 git 작업(${op})이 있어요`);
  // A new branch at HEAD: the working tree stays as it is.
  const r = await git(dir, ['switch', '-c', n]);
  if (r.code !== 0) throw new Error(`브랜치를 만들지 못했어요: ${(r.stderr || r.stdout).trim()}`);
}

/** Runs a program with the user's own environment (their git credentials and gh login), no prompts. */
function exec(file: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      programPath(file),
      args,
      { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' } },
      (err: any, stdout, stderr) => {
        clearTimeout(limit);
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${stdout ?? ''}${stderr ? '\n' + stderr : ''}${err && !stderr ? '\n' + (err.message ?? '') : ''}`.trim() });
      },
    );
    const limit = endAt(child, timeoutMs);
  });
}

/**
 * Pushes the current branch, and only it: a bare `git push` may send every branch (push.default=matching). It goes where
 * the user's git settings send it (its upstream, or their push remote for a fork); one without an upstream goes to origin
 * under its own name. Never forced.
 */
export async function push(dir: string): Promise<string> {
  const st = await gitStatus(dir);
  if (!st.isRepo) throw new Error('git 저장소가 아니에요');
  if (st.detached || !st.branch) throw new Error('브랜치가 아닌 커밋에 있어요. 브랜치를 만든 뒤에 올려 주세요.');
  if (st.unborn) throw new Error('아직 커밋이 없어요');
  if (!st.hasRemote) throw new Error('원격 저장소(remote)가 없어요. 먼저 git remote add origin <주소> 로 연결해 주세요.');
  const args = st.upstream ? ['push', '--no-follow-tags', ...(await pushTarget(dir, st.branch, st.upstream))] : ['push', '--no-follow-tags', '-u', 'origin', 'HEAD'];
  const r = await exec('git', [...(await ghCredential(dir)), ...args], dir, 180000);
  if (r.code !== 0) throw new Error(`올리지 못했어요 (git ${args.join(' ')}):\n${r.out.slice(-1500)}`);
  return r.out;
}

/**
 * With the app's own git, a push to GitHub uses the login gh has (환경 점검 or the guide made it): the user set up nothing
 * for this git, and its credential manager would ask them to log in a second time. A git the user installed keeps its
 * own settings, and so does the app's when gh is not logged in.
 */
async function ghCredential(dir: string): Promise<string[]> {
  const gh = which('gh');
  if (!gh || !isBundled(which('git'))) return [];
  if ((await exec('gh', ['auth', 'status', '--hostname', 'github.com'], dir, 15000)).code !== 0) return [];
  const key = 'credential.https://github.com.helper';
  return ['-c', `${key}=`, '-c', `${key}=!"${gh.replace(/\\/g, '/')}" auth git-credential`];
}

/** The remote and refspec of a branch that has an upstream, as the user's git settings have it. */
async function pushTarget(dir: string, branch: string, upstream: string): Promise<string[]> {
  const ref = `refs/heads/${branch}`;
  const r = await git(dir, ['for-each-ref', '--format=%(push:remotename)%00%(push:remoteref)%00%(upstream:remotename)%00%(upstream:remoteref)', ref]);
  const [pushRemote, to, upRemote, upTo] = r.stdout.replace(/\r?\n$/, '').split('\0');
  // "." is this repository itself (a branch that follows a local one): sent to origin under its own name.
  const remote = pushRemote && pushRemote !== '.' ? pushRemote : 'origin';
  // `to`: a push refspec of the remote names the branch. Another remote than the upstream's: the user's fork.
  if (to || remote !== upRemote || upTo === ref) return [remote, `${ref}:${to || ref}`];
  // Its upstream has another name. git's own default refuses that too; push.default may say which one is meant.
  const mode = (await git(dir, ['config', 'push.default'])).stdout.trim();
  if (mode === 'upstream' || mode === 'tracking') return [remote, `${ref}:${upTo}`];
  if (mode === 'current' || mode === 'matching') return [remote, `${ref}:${ref}`];
  throw new Error(
    `이 브랜치(${branch})는 이름이 다른 원격 브랜치(${upstream})와 이어져 있어서, 그대로 올리면 그 브랜치가 바뀌어요. 올리지 않았어요. ` +
      `같은 이름으로 올리려면 터미널에서 git push -u ${remote} ${branch} 를 한 번 실행해 주세요.`,
  );
}

/** Opens a pull request for the current branch with gh, from its commits (--fill). Returns the PR's address. */
export async function createPr(dir: string, opts: { title?: string; body?: string; draft?: boolean }): Promise<string> {
  const st = await gitStatus(dir);
  if (st.detached || !st.branch) throw new Error('브랜치에서만 PR을 만들 수 있어요');
  if (!st.upstream) throw new Error('먼저 브랜치를 올려(push) 주세요');
  if (st.ahead > 0) throw new Error(`올리지 않은 커밋이 ${st.ahead}개 있어요. 먼저 올려(push) 주세요.`);
  const args = ['pr', 'create'];
  if (!opts.title?.trim()) args.push('--fill');
  else args.push('--title', opts.title.trim());
  if (opts.draft) args.push('--draft');
  return ghPrCreate(dir, args, opts.title?.trim() ? (opts.body?.trim() ?? '') : undefined);
}

/** The body goes in a file: a long one would pass Windows' command line limit (about 32,000 characters). */
async function ghPrCreate(dir: string, args: string[], body?: string): Promise<string> {
  let tmp: string | undefined;
  try {
    if (body !== undefined) {
      tmp = mkdtempSync(path.join(os.tmpdir(), 'ai-de-pr-'));
      const file = path.join(tmp, 'body.md');
      writeFileSync(file, body, 'utf8');
      args = [...args, '--body-file', file];
    }
    return await ghRun(dir, args);
  } finally {
    if (tmp)
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* left in the temp folder */
      }
  }
}

async function ghRun(dir: string, args: string[]): Promise<string> {
  const r = await exec('gh', args, dir, 120000);
  if (r.code !== 0) {
    if (/ENOENT|not recognized/i.test(r.out)) throw new Error('GitHub CLI(gh)가 없어요. 터미널에서 winget install --id GitHub.cli로 설치한 뒤 앱을 다시 열어 주세요.');
    const existing = /https:\/\/\S+\/pull\/\d+/.exec(r.out);
    if (existing && /already exists/i.test(r.out)) return existing[0];
    throw new Error(`PR을 만들지 못했어요 (gh ${args.slice(0, 2).join(' ')}):\n${r.out.slice(-1500)}`);
  }
  const url = /https:\/\/\S+\/pull\/\d+/.exec(r.out);
  return url ? url[0] : r.out.trim().split('\n').pop()!;
}

/** A pull request's state, checks and review, from gh. */
export async function prStatus(dir: string, url: string): Promise<PrStatus> {
  if (!/^https:\/\/\S+\/pull\/\d+$/.test(url)) throw new Error(`PR 주소가 아니에요: ${url}`);
  const r = await exec('gh', ['pr', 'view', url, '--json', 'state,reviewDecision,statusCheckRollup'], dir, 60000);
  if (r.code !== 0) {
    if (/ENOENT|not recognized/i.test(r.out)) throw new Error('GitHub CLI(gh)가 없어요. 터미널에서 winget install --id GitHub.cli로 설치한 뒤 앱을 다시 열어 주세요.');
    throw new Error(`PR 상태를 읽지 못했어요:\n${r.out.slice(-800)}`);
  }
  const a = r.out.indexOf('{');
  const b = r.out.lastIndexOf('}');
  try {
    return summarizePr(JSON.parse(r.out.slice(a, b + 1)));
  } catch {
    throw new Error(`gh가 알 수 없는 답을 했어요:\n${r.out.slice(0, 500)}`);
  }
}

/**
 * Pushes one branch (a task's) to origin under its own name, without checking it out, and opens a pull request for it.
 * Never forced. The base is the branch the task started from when origin has it, else the repository's default.
 */
export async function prForBranch(dir: string, opts: { branch: string; base?: string; baseCommit?: string; title: string; body: string; draft?: boolean }): Promise<string> {
  if ((await git(dir, ['remote', 'get-url', 'origin'])).code !== 0) throw new Error('원격 저장소 origin이 없어요. 먼저 git remote add origin <주소> 로 연결해 주세요.');
  const ref = `refs/heads/${opts.branch}`;
  if ((await git(dir, ['rev-parse', '-q', '--verify', ref])).code !== 0) throw new Error(`브랜치 ${opts.branch}가 없어요`);
  // Nothing new on the branch: pushing it would only leave an empty branch on origin.
  if (opts.baseCommit) {
    const n = await git(dir, ['rev-list', '--count', `${opts.baseCommit}..${ref}`]);
    if (n.code === 0 && Number(n.stdout.trim()) === 0) throw new Error(`브랜치 ${opts.branch}에 새 커밋이 없어서 PR을 만들지 않았어요`);
  }
  const p = await exec('git', ['push', '--no-follow-tags', '-u', 'origin', `${ref}:${ref}`], dir, 180000);
  if (p.code !== 0) throw new Error(`브랜치를 올리지 못했어요 (git push origin ${opts.branch}):\n${p.out.slice(-1500)}`);
  const args = ['pr', 'create', '--head', opts.branch, '--title', opts.title];
  if (opts.base && (await exec('git', ['ls-remote', '--exit-code', 'origin', `refs/heads/${opts.base}`], dir, 60000)).code === 0) args.push('--base', opts.base);
  if (opts.draft) args.push('--draft');
  return ghPrCreate(dir, args, opts.body);
}

/** What an agent needs to write a commit message: recent subjects (for the style), the chosen files and their diff. */
export async function commitContext(dir: string, paths: string[], maxDiff = 30000): Promise<string> {
  const log = await git(dir, ['log', '-8', '--format=%s']);
  const st = await gitStatus(dir);
  const chosen = st.files.filter((f) => paths.includes(f.path));
  const tracked = chosen.filter((f) => f.xy !== '??').map((f) => f.path);
  let diff = '';
  if (tracked.length && !st.unborn) {
    const d = await git(dir, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--relative', 'HEAD', '--', ...tracked.slice(0, 200)]);
    diff = d.stdout;
  }
  if (diff.length > maxDiff) diff = diff.slice(0, maxDiff) + '\n… (diff 일부만)';
  return [
    log.stdout.trim() ? `[이 저장소의 최근 커밋 제목]\n${log.stdout.trim()}` : '[아직 커밋이 없는 저장소]',
    `[커밋할 파일]\n${chosen.map((f) => `${f.xy === '??' ? '새 파일' : f.xy.trim()} ${f.path}`).join('\n')}`,
    diff ? `[diff]\n${diff}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
