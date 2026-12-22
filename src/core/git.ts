// Thin git wrapper for worktree-based parallel tasks and diff views.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';
import { run } from './proc';

export async function git(cwd: string, args: string[], timeoutMs = 60000) {
  return run('git', args, cwd, timeoutMs);
}

export async function isGitRepo(dir: string): Promise<boolean> {
  const r = await git(dir, ['rev-parse', '--is-inside-work-tree']);
  return r.code === 0 && r.stdout.trim() === 'true';
}

export async function headCommit(dir: string): Promise<string | undefined> {
  const r = await git(dir, ['rev-parse', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

async function identityArgs(dir: string, agentName: string): Promise<string[]> {
  const email = await git(dir, ['config', 'user.email']);
  const name = await git(dir, ['config', 'user.name']);
  const args: string[] = [];
  if (!email.stdout.trim()) args.push('-c', 'user.email=agentide@localhost');
  if (!name.stdout.trim()) args.push('-c', `user.name=Ai-De (${agentName})`);
  return args;
}

/** The branch checked out in a folder, or undefined (a commit rather than a branch). */
export async function currentBranch(dir: string): Promise<string | undefined> {
  const r = await git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
}

export async function createWorktree(repo: string, wtPath: string, branch: string, base: string): Promise<void> {
  const r = await git(repo, ['worktree', 'add', '-b', branch, wtPath, base]);
  if (r.code !== 0) throw new Error(`worktree 생성 실패: ${r.stderr.trim() || r.stdout.trim()}`);
}

/** Git commands that read or hash every file of a task (thousands of them after an npm install) get minutes, not one. */
const LONG_MS = 300000;

/**
 * What a failed git command said, for a message: without the line-ending warnings that come first and hide the cause,
 * and saying so when it was stopped at its time limit.
 */
export function gitError(r: { code?: number; stdout: string; stderr: string; killed?: boolean }, ms: number): string {
  const text = (r.stderr || r.stdout)
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/^warning: /i.test(l))
    .join('\n')
    .trim();
  if (r.killed) return `${Math.round(ms / 1000)}초 안에 끝나지 않아서 멈췄어요` + (text ? `: ${text.slice(-400)}` : '');
  return text.slice(-800) || `종료 코드 ${r.code ?? '?'}`;
}

/** A git command stopped at its time limit leaves its index.lock, which would block every later commit in that folder. */
async function dropLeftLock(dir: string): Promise<void> {
  const r = await git(dir, ['rev-parse', '--git-path', 'index.lock']);
  if (r.code === 0 && r.stdout.trim()) await fsp.rm(path.resolve(dir, r.stdout.trim()), { force: true }).catch(() => undefined);
}

async function gitLong(dir: string, args: string[], what: string): Promise<void> {
  const r = await git(dir, args, LONG_MS);
  if (r.code === 0) return;
  if (r.killed) await dropLeftLock(dir);
  throw new Error(`${what}: ${gitError(r, LONG_MS)}`);
}

/**
 * Stage and commit everything in a worktree. Returns false when there was nothing to commit.
 * `keep`: files the task's setup made or copied (see fingerprints); those still as setup left them stay out of the commit.
 * They are never added at all: adding thousands of setup files only to take them out again could take minutes.
 */
export async function commitAll(wt: string, message: string, agentName: string, keep?: Map<string, string>): Promise<{ committed: boolean; held: number }> {
  // A failed add (a nested repository without a commit, a file held open) would commit nothing, as if the agent changed
  // nothing: the task fails instead, its folder kept.
  let held = 0;
  if (keep?.size) {
    const entries = await statusEntries(wt);
    const kept = entries.filter((e) => keep.has(e.path));
    const now = await fingerprints(wt, kept.map((e) => e.path));
    const same = new Set(kept.filter((e) => now.get(e.path) === keep.get(e.path)).map((e) => e.path));
    held = same.size;
    // "sub/" (a folder, or a nested repository git keeps as one entry) is named as "sub".
    const name = (p: string) => p.replace(/\/$/, '');
    for (const batch of batches(entries.filter((e) => !same.has(e.path)).map((e) => name(e.path)))) {
      await gitLong(wt, ['--literal-pathspecs', 'add', '-A', '--', ...batch], '커밋 실패 (git add)');
    }
    // The agent may have staged setup's files itself (its own `git add -A`): those come out again.
    const stagedByAgent = kept.filter((e) => same.has(e.path) && e.xy[0] !== ' ' && e.xy[0] !== '?').map((e) => name(e.path));
    for (const batch of batches(stagedByAgent)) {
      const r = await git(wt, ['--literal-pathspecs', 'reset', '-q', '--', ...batch], LONG_MS);
      // Committing now would take in the files setup made (a copied .env): stop instead.
      if (r.code !== 0) {
        if (r.killed) await dropLeftLock(wt);
        throw new Error(`준비로 생긴 파일을 커밋에서 빼지 못해서 커밋하지 않았어요: ${gitError(r, LONG_MS).slice(0, 500)}`);
      }
    }
  } else await gitLong(wt, ['add', '-A'], '커밋 실패 (git add)');
  const staged = await git(wt, ['diff', '--cached', '--quiet'], LONG_MS);
  // A merge whose result equals the branch (conflicts resolved to its side) still has to be concluded.
  if (staged.code === 0 && !(await merging(wt))) return { committed: false, held };
  await gitLong(wt, [...(await identityArgs(wt, agentName)), 'commit', '-m', message, '--no-verify'], '커밋 실패');
  return { committed: true, held };
}

/** A merge stopped on conflicts in this folder, waiting to be finished (MERGE_HEAD is there). */
export async function merging(dir: string): Promise<boolean> {
  return (await git(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
}

/**
 * The private git folder of a worktree (.git/worktrees/<name>), read from its .git file: a place for the app's notes about
 * the folder that git removes with the worktree. Undefined for a folder that isn't a linked worktree.
 */
export function worktreeGitDir(wt: string): string | undefined {
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(path.join(wt, '.git'), 'utf8'));
    return m ? path.resolve(wt, m[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** The files among these that still hold a conflict marker line (<<<<<<< or >>>>>>>). */
export async function conflictMarkers(dir: string, files: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of files) {
    const text = await fsp.readFile(path.join(dir, f), 'utf8').catch(() => '');
    if (/^(<{7}|>{7})( |$)/m.test(text)) out.push(f);
  }
  return out;
}

/** Each path git would commit now with its two status letters; throws when git can't tell (a commit must not guess). */
async function statusEntries(dir: string): Promise<{ xy: string; path: string }[]> {
  const r = await git(dir, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], LONG_MS);
  if (r.code !== 0) throw new Error(`작업 폴더의 변경을 확인하지 못했어요 (git status): ${gitError(r, LONG_MS)}`);
  return r.stdout
    .split('\0')
    .filter((e) => e.length > 3)
    .map((e) => ({ xy: e.slice(0, 2), path: e.slice(3) }));
}

/**
 * What commitAll would take in now: the folder's changes, less the files its setup made that are still as setup left
 * them. A task folder's other changes are in no commit, so removing the folder would lose them.
 */
export async function uncommittedPaths(wt: string, keep?: Map<string, string>): Promise<string[]> {
  const entries = await statusEntries(wt);
  if (!keep?.size) return entries.map((e) => e.path);
  const kept = entries.filter((e) => keep.has(e.path));
  const now = await fingerprints(wt, kept.map((e) => e.path));
  // A separately staged edit may differ from what's on disk, even if the file on disk still matches setup.
  return entries.filter((e) => ![' ', '?'].includes(e.xy[0]) || !(keep.has(e.path) && now.get(e.path) === keep.get(e.path))).map((e) => e.path);
}

export interface MergeState {
  commit: string;
  paths: string[];
  edits: string;
}

/** Recheck the exact edits a user agreed to drop, including new content at an already confirmed path. */
export async function mergeState(dir: string, branch: string, keep?: Map<string, string>): Promise<MergeState> {
  const [current, commit, paths] = await Promise.all([currentBranch(dir), headCommit(dir), uncommittedPaths(dir, keep)]);
  if (!commit || current !== branch) throw new Error(`작업 폴더가 작업 브랜치(${branch})에 있는지 확인해 주세요: ${dir}`);
  if (!paths.length) return { commit, paths, edits: '' };
  const staged = await git(dir, ['diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-renames']);
  if (staged.code !== 0) throw new Error(`스테이징된 수정을 확인하지 못했어요: ${gitError(staged, 60000)}`);
  const files = await fingerprints(dir, paths);
  const edits = createHash('sha256').update(staged.stdout).update(JSON.stringify([...files])).digest('hex');
  return { commit, paths, edits };
}

/** Paths in groups short enough for one command line. */
function batches(paths: string[], max = 12000): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const p of paths) {
    if (cur.length && len + p.length + 3 > max) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(p);
    len += p.length + 3;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Paths git would commit in a working tree now: new, changed or deleted, relative with forward slashes. */
export async function changedPaths(dir: string): Promise<string[]> {
  // An unknown list must never become an empty list of files to protect from a commit.
  return (await statusEntries(dir)).map((e) => e.path);
}

/**
 * What each path holds now, to tell later whether it changed: a hash of a file's bytes, "-" for one that isn't there,
 * "link:<target>" and "dir" for a link and a folder (a nested repository shows up as one). Only compared with itself, so
 * it need not match git's ids; every path gets its own answer, so one odd path can't spoil the others.
 */
export async function fingerprints(dir: string, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const p of paths) out.set(p, await fingerprint(path.join(dir, p.replace(/\/$/, ''))));
  return out;
}

async function fingerprint(file: string): Promise<string> {
  let st;
  try {
    st = await fsp.lstat(file);
  } catch {
    return '-';
  }
  if (st.isSymbolicLink()) return `link:${await fsp.readlink(file).catch(() => '?')}`;
  if (st.isDirectory()) return 'dir';
  try {
    const h = createHash('sha1');
    for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
    return h.digest('hex');
  } catch {
    // Held open by another program: its size and time still tell a change apart.
    return `?${st.size}:${st.mtimeMs}`;
  }
}

/**
 * Everything a task folder holds against the commit it started from: its commits and edits not committed, then new
 * files git doesn't know yet (`skip`: those its setup made). For a task that stopped before its commit, whose branch
 * shows nothing.
 */
export async function folderDiff(dir: string, base: string, skip?: { has(p: string): boolean }): Promise<string> {
  const d = await git(dir, ['--no-optional-locks', 'diff', base], LONG_MS);
  let out = d.code === 0 ? d.stdout : `(변경 내용을 읽지 못했어요: ${gitError(d, LONG_MS)})\n`;
  const o = await git(dir, ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z'], LONG_MS);
  const files = o.code === 0 ? o.stdout.split('\0').filter((p) => p && !skip?.has(p)) : [];
  const MAX_FILES = 100;
  let budget = 2_000_000;
  for (const rel of files.slice(0, MAX_FILES)) {
    const part = await newFileDiff(dir, rel, budget);
    budget -= part.length;
    out += part;
    if (budget <= 0) break;
  }
  if (files.length > MAX_FILES) out += `\n(새 파일 ${files.length}개 중 ${MAX_FILES}개만 보여요)\n`;
  return out;
}

/** A new file as git would show it, text only; a binary or too big file gets one line. */
async function newFileDiff(dir: string, rel: string, budget: number): Promise<string> {
  const head = `diff --git a/${rel} b/${rel}\nnew file\n`;
  let buf: Buffer;
  try {
    const st = await fsp.lstat(path.join(dir, rel));
    if (!st.isFile()) return head;
    if (st.size > Math.min(512 * 1024, budget)) return head + `(${Math.round(st.size / 1024)} KB, 너무 커서 내용은 안 보여요)\n`;
    buf = await fsp.readFile(path.join(dir, rel));
  } catch {
    return head + '(읽지 못했어요)\n';
  }
  if (buf.includes(0)) return head + `Binary files /dev/null and b/${rel} differ\n`;
  const lines = buf.toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/);
  return head + `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => '+' + l).join('\n') + '\n';
}

/** Names in a NUL-separated list (git's -z output), as they are, never quoted. */
function zList(out: string): string[] {
  return out.split('\0').filter(Boolean);
}

/** Files that differ between two commits. */
export async function namesBetween(repo: string, a: string, b: string): Promise<string[]> {
  const r = await git(repo, ['--no-optional-locks', 'diff', '--name-only', '-z', '--no-renames', a, b], LONG_MS);
  return r.code === 0 ? zList(r.stdout) : [];
}

/** Files a working tree has changed against a commit: committed or not, and new ones git doesn't know yet. */
export async function namesInFolder(dir: string, base: string): Promise<string[]> {
  const d = await git(dir, ['--no-optional-locks', 'diff', '--name-only', '-z', '--no-renames', base], LONG_MS);
  const o = await git(dir, ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z'], LONG_MS);
  return [...new Set([...(d.code === 0 ? zList(d.stdout) : []), ...(o.code === 0 ? zList(o.stdout) : [])])];
}

/** Commits reachable from `to` but not from `from`. */
export async function countBetween(repo: string, from: string, to: string): Promise<number> {
  const r = await git(repo, ['rev-list', '--count', `${from}..${to}`]);
  return r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
}

/** Whether commit a is already part of b's history. */
export async function isAncestor(dir: string, a: string, b: string): Promise<boolean> {
  return (await git(dir, ['merge-base', '--is-ancestor', a, b])).code === 0;
}

/**
 * Merges a commit into what a folder has checked out (a task's branch taking in the project's latest commit). A merge
 * that stops on conflicts is left as it is, for someone to resolve; `conflicts` names the files.
 */
export async function mergeInto(dir: string, commit: string, message: string, agentName: string): Promise<{ ok: boolean; conflicts: string[]; output: string }> {
  const r = await git(dir, [...(await identityArgs(dir, agentName)), 'merge', '--no-edit', '-m', message, commit], LONG_MS);
  if (r.code === 0) return { ok: true, conflicts: [], output: r.stdout.trim() };
  const output = gitError(r, LONG_MS);
  if (!(await merging(dir))) return { ok: false, conflicts: [], output };
  const u = await git(dir, ['diff', '--name-only', '-z', '--diff-filter=U']);
  return { ok: false, conflicts: u.code === 0 ? zList(u.stdout) : [], output };
}

/** True when the working tree has edits or untracked files that are not committed. */
export async function hasChanges(dir: string): Promise<boolean> {
  const r = await git(dir, ['status', '--porcelain']);
  return r.code === 0 && r.stdout.trim() !== '';
}

export async function diffStat(repo: string, base: string, ref: string): Promise<string> {
  const r = await git(repo, ['diff', '--stat', `${base}..${ref}`]);
  return r.stdout.trim();
}

export async function diffRange(repo: string, base: string, ref: string): Promise<string> {
  const r = await git(repo, ['diff', `${base}..${ref}`]);
  return r.stdout;
}

/** Uncommitted changes of a working tree, including untracked files listed as new. */
export async function workingDiff(dir: string): Promise<{ diff: string; status: string }> {
  const hasHead = (await headCommit(dir)) !== undefined;
  const d = hasHead ? await git(dir, ['diff', 'HEAD']) : await git(dir, ['diff', '--cached']);
  const s = await git(dir, ['status', '--porcelain', '--untracked-files=all']);
  return { diff: d.stdout, status: s.stdout };
}

/** A merge, rebase, cherry-pick or revert the user has under way in the repository, or undefined. */
export async function operationInProgress(repo: string): Promise<string | undefined> {
  for (const [ref, name] of [
    ['MERGE_HEAD', '병합(merge)'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
  ]) {
    if ((await git(repo, ['rev-parse', '-q', '--verify', ref])).code === 0) return name;
  }
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const p = await git(repo, ['rev-parse', '--git-path', dir]);
    if (p.code === 0 && existsSync(path.resolve(repo, p.stdout.trim()))) return 'rebase';
  }
  return undefined;
}

/**
 * Merges a task branch. A merge that stops on conflicts is aborted, so the project is left as it was; a merge the user
 * already had under way is never touched (aborting it would throw away their conflict resolution).
 * `aborted` says whether a merge was started and then taken back.
 */
export async function mergeBranch(repo: string, branch: string, message: string): Promise<{ ok: boolean; output: string; aborted: boolean }> {
  const busy = await operationInProgress(repo);
  if (busy) return { ok: false, aborted: false, output: `프로젝트에서 진행 중인 git 작업(${busy})이 있어요. 그걸 끝내거나 취소한 뒤에 병합해 주세요.` };
  const r = await git(repo, [...(await identityArgs(repo, 'merge')), 'merge', '--no-ff', '--no-edit', '-m', message, branch]);
  if (r.code === 0) return { ok: true, aborted: false, output: r.stdout.trim() };
  const out = (r.stdout + '\n' + r.stderr).trim();
  // MERGE_HEAD was not there before (checked above), so one now is this merge's own.
  const mh = await git(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (mh.code !== 0) return { ok: false, aborted: false, output: out };
  await git(repo, ['merge', '--abort']);
  return { ok: false, aborted: true, output: out };
}

/** Once a merge has landed, leave a folder Git refuses to remove alone. Never force-delete a branch that moved. */
export async function removeMergedWorktree(repo: string, dir: string, branch: string, dirty: boolean): Promise<void> {
  const rm = await git(repo, ['worktree', 'remove', ...(dirty ? ['--force'] : []), dir], LONG_MS);
  if (rm.code !== 0) throw new Error(gitError(rm, LONG_MS));
  const del = await git(repo, ['branch', '-d', branch]);
  if (del.code !== 0) throw new Error(gitError(del, 60000));
}

/**
 * Removes a task's worktree folder and branch. Returns the folder when it is still there (another program holds files in
 * it), so the caller can say so instead of leaving it behind silently.
 */
export async function removeWorktree(repo: string, wtPath: string, branch?: string): Promise<string | undefined> {
  await git(repo, ['worktree', 'remove', '--force', wtPath]);
  // An editor or terminal may hold the folder for a moment; links inside are removed, never followed.
  for (let i = 0; i < 4 && existsSync(wtPath); i++) {
    await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    await fsp.rm(wtPath, { recursive: true, force: true }).catch(() => undefined);
  }
  await git(repo, ['worktree', 'prune']);
  if (branch) await git(repo, ['branch', '-D', branch]);
  return existsSync(wtPath) ? wtPath : undefined;
}
