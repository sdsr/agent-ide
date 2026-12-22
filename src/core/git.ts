// Thin git wrapper for worktree-based parallel tasks and diff views.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';
import { run } from './proc';

/**
 * Every git command the app runs in a project. core.fsmonitor stays off: it names a program that git starts whenever it
 * looks at the files, and a folder from someone else brings its own settings along (see gittrust). core.quotepath off:
 * git writes a Korean file name as "\355\225\234" otherwise, which nobody can read and the diff view can't open.
 */
export async function git(cwd: string, args: string[], timeoutMs = 60000, input?: string) {
  return run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', ...args], cwd, timeoutMs, input);
}

/** Where a folder lies in its repository, with a slash at the end ("packages/app/"); '' at the top, or outside one. */
export async function prefixOf(dir: string): Promise<string> {
  const r = await git(dir, ['rev-parse', '--show-prefix']);
  return r.code === 0 ? r.stdout.replace(/\r?\n$/, '') : '';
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
  const [email, name] = await Promise.all([git(dir, ['config', 'user.email']), git(dir, ['config', 'user.name'])]);
  const args: string[] = [];
  if (!email.stdout.trim()) args.push('-c', 'user.email=ai-de@localhost');
  if (!name.stdout.trim()) args.push('-c', `user.name=Ai-De (${agentName})`);
  return args;
}

/** The branch checked out in a folder, or undefined (a commit rather than a branch). */
export async function currentBranch(dir: string): Promise<string | undefined> {
  const r = await git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
}

/** A new task branch, or a detached checkout of just the commit for a merge check. */
export async function createWorktree(repo: string, wtPath: string, branch: string | undefined, base: string): Promise<void> {
  const had = existsSync(wtPath);
  const r = await git(repo, ['worktree', 'add', ...(branch ? ['-b', branch] : ['--detach']), wtPath, base], MERGE_MS);
  if (r.code === 0) return;
  // A folder half made is of no use: it goes, with the branch this made for it (git refuses a branch that was there).
  if (!had && existsSync(wtPath)) await removeWorktree(repo, wtPath, branch);
  throw new Error(`작업 폴더를 만들지 못했어요: ${gitError(r, MERGE_MS)}`);
}

/** Git commands that read or hash every file of a task (thousands of them after an npm install) get minutes, not one. */
const LONG_MS = 300000;

/**
 * A merge and a new worktree write files, some through a filter that downloads them (Git LFS), and run the user's git
 * hooks (an npm install). Stopped halfway they leave a folder half written, so they get as long as the app's own hooks.
 */
const MERGE_MS = 30 * 60_000;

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
  if (r.code !== 0 || !r.stdout.trim()) return;
  // A virus scanner may have the file open for a moment.
  for (let i = 0; i < 25; i++) {
    try {
      return await fsp.rm(path.resolve(dir, r.stdout.trim()), { force: true });
    } catch {
      await new Promise((done) => setTimeout(done, 200));
    }
  }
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
  // A submodule may be set to hide edits inside it (ignore = dirty): here they count, since the folder may go next.
  const r = await git(dir, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none'], LONG_MS);
  if (r.code !== 0) throw new Error(`변경을 확인하지 못했어요 (git status): ${gitError(r, LONG_MS)}`);
  return r.stdout
    .split('\0')
    .filter((e) => e.length > 3)
    .map((e) => ({ xy: e.slice(0, 2), path: e.slice(3) }));
}

/**
 * What commitAll would take in now: the folder's changes, less the files its setup made that are still as setup left
 * them. A task folder's other changes are in no commit, so removing the folder would lose them.
 */
export async function uncommitted(wt: string, keep?: Map<string, string>): Promise<Uncommitted[]> {
  const entries = await statusEntries(wt);
  const now = await fingerprints(wt, entries.map((e) => e.path));
  const index = new Map<string, string>();
  if (entries.some((e) => ![' ', '?'].includes(e.xy[0]))) {
    // The index can hold an edit even when the disk copy still matches setup or a previous confirmation.
    const r = await git(wt, ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z'], LONG_MS);
    if (r.code !== 0) throw new Error(`스테이징한 변경을 확인하지 못했어요: ${gitError(r, LONG_MS)}`);
    const fields = r.stdout.split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) index.set(fields[i + 1], fields[i]);
  }
  const changed: Uncommitted[] = [];
  for (const e of entries) {
    let print = now.get(e.path)!;
    if (!index.has(e.path) && keep?.get(e.path) === print) continue;
    // A submodule can have both a staged commit and local edits under it.
    if (print === 'dir') print = await nestedPrint(path.join(wt, e.path.replace(/\/$/, '')));
    if (index.has(e.path)) print += '\0' + index.get(e.path);
    changed.push({ path: e.path, isNew: e.xy === '??', print });
  }
  return changed;
}

async function nestedPrint(dir: string): Promise<string> {
  const paths = await changedPaths(dir);
  return `dir:${createHash('sha1').update(JSON.stringify([await headCommit(dir), ...(await fingerprints(dir, paths))])).digest('hex')}`;
}

export interface Uncommitted {
  path: string;
  /** Not in any commit yet (a new file), rather than a change to one that is. */
  isNew: boolean;
  /** What it holds now (see fingerprints): tells whether it changed since. */
  print: string;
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
  // Failing to read setup's changes must never mean there are no files to keep out of a commit.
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
  const [d, o] = await Promise.all([
    git(dir, ['--no-optional-locks', 'diff', '--name-only', '-z', '--no-renames', base], LONG_MS),
    git(dir, ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z'], LONG_MS),
  ]);
  return [...new Set([...(d.code === 0 ? zList(d.stdout) : []), ...(o.code === 0 ? zList(o.stdout) : [])])];
}

/** Commits reachable from `to` but not from `from`. */
export async function countBetween(repo: string, from: string, to: string): Promise<number> {
  const r = await git(repo, ['rev-list', '--count', `${from}..${to}`]);
  return r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
}

/** The commit the task would merge. Its terminal can have switched the checkout to another branch. */
export async function taskTip(repo: string, wt: string, branch: string): Promise<string> {
  const [ref, current, head] = await Promise.all([
    git(repo, ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`]),
    currentBranch(wt),
    headCommit(wt),
  ]);
  if (ref.code !== 0 || !head || current !== branch || head !== ref.stdout.trim()) {
    throw new Error(`작업 폴더의 브랜치와 커밋을 확인해 주세요 (${branch}): ${wt}`);
  }
  return head;
}

/** Whether a task's branch, or its folder, has a commit the project doesn't: removing them would lose it. */
export async function hasUnmerged(repo: string, wtPath: string, branch: string): Promise<boolean> {
  const own = existsSync(wtPath) ? await headCommit(wtPath) : undefined;
  for (const tip of own ? [branch, own] : [branch]) if (!(await isAncestor(repo, tip, 'HEAD'))) return true;
  return false;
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
  const lost = await wouldOverwrite(dir, commit);
  if (lost.length) return { ok: false, conflicts: [], output: overwriteText(lost, '작업 폴더') };
  const r = await git(dir, [...(await identityArgs(dir, agentName)), 'merge', '--no-edit', '-m', message, commit], MERGE_MS);
  if (r.code === 0) return { ok: true, conflicts: [], output: r.stdout.trim() };
  const output = gitError(r, MERGE_MS);
  if (r.killed) await dropLeftLock(dir);
  if (!(await merging(dir))) return { ok: false, conflicts: [], output };
  const u = await git(dir, ['diff', '--name-only', '-z', '--diff-filter=U']);
  return { ok: false, conflicts: u.code === 0 ? zList(u.stdout) : [], output };
}

const overwriteText = (paths: string[], where: string) =>
  `${where}에 git이 관리하지 않는 파일이 있는데, 병합하면 같은 이름의 파일로 덮어써져요: ${paths.slice(0, 8).join(', ')}${paths.length > 8 ? ` 외 ${paths.length - 8}개` : ''}\n` +
  '그 파일을 다른 곳으로 옮기거나 지운 뒤에 다시 병합해 주세요.';

/**
 * Files in a folder that git has no copy of (most of them ignored: a local .env) and that taking in a commit would
 * replace or remove. git stops for an untracked file, but overwrites an ignored one without a word, and its own switch
 * against that (--no-overwrite-ignore) does nothing in a real merge. A file that already holds what the commit brings is
 * not named. Paths are the repository's, from its top.
 */
export async function wouldOverwrite(dir: string, commit: string): Promise<string[]> {
  const t = await git(dir, ['rev-parse', '--show-toplevel']);
  const top = t.code === 0 && t.stdout.trim() ? path.resolve(t.stdout.trim()) : dir;
  // The tree the merge makes, conflicts or not: a file may land in a folder the other side renamed. A git from before
  // 2.38 can't say; there, what the commit's side added.
  const mt = await git(top, ['merge-tree', '--write-tree', '--no-messages', 'HEAD', commit], LONG_MS);
  let from = 'HEAD';
  let to = /^[0-9a-f]{40,64}/.exec(mt.stdout)?.[0];
  if (mt.code > 1 || !to) {
    from = (await git(top, ['merge-base', 'HEAD', commit])).stdout.trim();
    to = commit;
    // No common commit: git refuses that merge itself.
    if (!from) return [];
  }
  const d = await git(top, ['diff-tree', '-r', '-z', '--no-renames', '--diff-filter=A', from, to], LONG_MS);
  if (d.code !== 0) throw new Error(`병합이 어떤 파일을 쓰는지 알아내지 못해서 병합하지 않았어요: ${gitError(d, LONG_MS)}`);
  const rec = zList(d.stdout);
  // What is in the way: the file itself, or a file or link where its folder would be.
  const found = new Map<string, string | undefined>();
  const folders = new Map<string, boolean>();
  const inTheWay = async (p: string) => fsp.lstat(path.join(top, p)).catch(() => undefined);
  for (let i = 0; i + 1 < rec.length; i += 2) {
    const p = rec[i + 1];
    let blocked = false;
    for (let at = p.indexOf('/'); at > 0 && !blocked; at = p.indexOf('/', at + 1)) {
      const up = p.slice(0, at);
      if (!folders.has(up)) {
        const st = await inTheWay(up);
        folders.set(up, !!st && !st.isDirectory());
        if (folders.get(up)) found.set(up, undefined);
      }
      blocked = folders.get(up)!;
    }
    if (blocked) continue;
    const st = await inTheWay(p);
    if (st?.isDirectory()) {
      // A folder where the file would go: git removes what it doesn't know in there.
      const o = await git(top, ['ls-files', '--others', '-z', '--', `:(top,literal)${p}`], LONG_MS);
      for (const x of zList(o.stdout)) found.set(x, undefined);
    } else if (st) found.set(p, st.isFile() ? rec[i].split(' ')[3] : undefined);
  }
  if (!found.size) return [];
  // Tracked ones are git's to look after. By name without case, as Windows has it: Foo.txt renamed to foo.txt is there.
  const tracked = new Set<string>();
  for (const batch of batches([...found.keys()].map((p) => `:(top,icase,literal)${p}`))) {
    const r = await git(top, ['ls-files', '-z', '--', ...batch], LONG_MS);
    if (r.code !== 0) throw new Error(`병합이 덮어쓸 파일을 확인하지 못해서 병합하지 않았어요: ${gitError(r, LONG_MS)}`);
    for (const x of zList(r.stdout)) tracked.add(x.toLowerCase());
  }
  const left = [...found].filter(([p]) => !tracked.has(p.toLowerCase()));
  const same = new Set<string>();
  for (const batch of batches(left.filter(([, blob]) => blob).map(([p]) => p))) {
    // As git would store it (line endings, filters): the same bytes are no loss. One it can't read ends the list there;
    // that one and those after it count as not the same.
    const ids = (await git(top, ['hash-object', '--', ...batch], LONG_MS)).stdout.split(/\r?\n/);
    batch.forEach((p, i) => ids[i] && ids[i] === found.get(p) && same.add(p));
  }
  return left.map(([p]) => p).filter((p) => !same.has(p)).sort();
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
  const r = await git(repo, ['diff', '--no-ext-diff', `${base}..${ref}`], LONG_MS);
  return r.stdout;
}

/**
 * Uncommitted changes of a working tree, including untracked files listed as new. Of a folder inside a repository, only
 * its own, with paths from that folder.
 */
export async function workingDiff(dir: string): Promise<{ diff: string; status: string; isRepo: boolean }> {
  // "true" and the commit; without a commit yet, "true" and an error.
  const [inside, head] = (await git(dir, ['rev-parse', '--is-inside-work-tree', 'HEAD'])).stdout.split(/\r?\n/);
  if (inside !== 'true') return { diff: '', status: '', isRepo: false };
  const hasHead = /^[0-9a-f]{40,64}$/.test(head ?? '');
  const diff = git(dir, ['--no-optional-locks', 'diff', '--no-ext-diff', '--relative', hasHead ? 'HEAD' : '--cached']);
  // --short, not --porcelain: only that one gives paths from this folder.
  const status = git(dir, ['--no-optional-locks', '-c', 'color.status=false', '-c', 'status.relativePaths=true', 'status', '--short', '--no-branch', '--untracked-files=all', '--', '.']);
  const [d, s] = await Promise.all([diff, status]);
  return { diff: d.stdout, status: s.stdout, isRepo: true };
}

/** A merge, rebase, cherry-pick or revert the user has under way in the repository, or undefined. */
export async function operationInProgress(repo: string): Promise<string | undefined> {
  // Two programs at once instead of five in a row: starting one takes longer than what it does here.
  const refs = [
    ['MERGE_HEAD', '병합(merge)'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
  ];
  const [found, dirs] = await Promise.all([
    // A line for each, in order: "<id> commit", or "MERGE_HEAD missing".
    git(repo, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], undefined, refs.map(([r]) => r + '\n').join('')),
    git(repo, ['rev-parse', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply']),
  ]);
  const lines = found.stdout.split(/\r?\n/);
  const at = refs.findIndex((_, i) => / commit$/.test(lines[i] ?? ''));
  if (at >= 0) return refs[at][1];
  return dirs.code === 0 && dirs.stdout.split(/\r?\n/).some((d) => d && existsSync(path.resolve(repo, d))) ? 'rebase' : undefined;
}

/**
 * Merges a task branch. A merge that stops on conflicts is aborted, so the project is left as it was; a merge the user
 * already had under way is never touched (aborting it would throw away their conflict resolution).
 * `aborted` says whether a merge was started and then taken back; `stuck`, that it could not be (the project is left in
 * the middle of it), and why; `half`, that git was stopped at the time limit while it may have been writing files.
 */
export async function mergeBranch(
  repo: string,
  branch: string,
  message: string,
  limitMs = MERGE_MS,
): Promise<{ ok: boolean; output: string; aborted: boolean; stuck?: string; half?: boolean }> {
  const busy = await operationInProgress(repo);
  if (busy) return { ok: false, aborted: false, output: `프로젝트에서 진행 중인 git 작업(${busy})이 있어요. 그걸 끝내거나 취소한 뒤에 병합해 주세요.` };
  const tip = (await git(repo, ['rev-parse', '-q', '--verify', `${branch}^{commit}`])).stdout.trim();
  if (!tip) return { ok: false, aborted: false, output: `브랜치 ${branch}가 없어요` };
  const lost = await wouldOverwrite(repo, tip);
  if (lost.length) return { ok: false, aborted: false, output: overwriteText(lost, '프로젝트') };
  // The commit just looked at, not the branch: that may move meanwhile.
  const r = await git(repo, [...(await identityArgs(repo, 'merge')), 'merge', '--no-ff', '--no-edit', '-m', message, tip], limitMs);
  if (r.code === 0) return { ok: true, aborted: false, output: r.stdout.trim() };
  if (r.killed) await dropLeftLock(repo);
  // Stopped in the user's own post-merge hook: the merge itself is done, whatever git's exit code says.
  if ((await git(repo, ['rev-parse', '-q', '--verify', 'HEAD^2'])).stdout.trim() === tip) {
    if (await merging(repo)) await git(repo, ['merge', '--quit']);
    return { ok: true, aborted: false, output: r.stdout.trim() };
  }
  const out = r.killed ? gitError(r, limitMs) : (r.stdout + '\n' + r.stderr).trim();
  // Only this merge is taken back. The user may have started one in a terminal since the check above: git then refuses
  // ours, and the MERGE_HEAD there is theirs.
  const mh = await git(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (mh.code !== 0 || mh.stdout.trim() !== tip || /MERGE_HEAD exists|you have unmerged files|unresolved conflict/i.test(out))
    return { ok: false, aborted: false, output: out, ...(r.killed ? { half: true } : {}) };
  const stuck = await abortMerge(repo);
  return { ok: false, aborted: !stuck, output: out, ...(stuck ? { stuck } : {}) };
}

/** Takes back a merge under way in a folder. Returns git's reason when the merge is still there (a program holds one of its files). */
export async function abortMerge(dir: string): Promise<string | undefined> {
  if (!(await merging(dir))) return undefined;
  const abort = async () => {
    // A file saved again with the same text counts as changed until the index is refreshed, and git refuses then.
    await git(dir, ['update-index', '-q', '--refresh']);
    return git(dir, ['merge', '--abort']);
  };
  let r = await abort();
  // A virus scanner or editor may hold a file for a moment.
  for (let i = 0; i < 2 && r.code !== 0 && (await merging(dir)); i++) {
    await new Promise((done) => setTimeout(done, 400));
    r = await abort();
  }
  if (!(await merging(dir))) return undefined;
  return (r.stderr || r.stdout).trim().slice(0, 500) || `git merge --abort 실패 (코드 ${r.code})`;
}

/** After a merge, don't fall back to deleting a folder Git refused to remove, or force-delete a moved branch. */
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
