// Turn checkpoints: snapshots of the project's files kept in a private git store (outside the project), so the user can
// put files back the way they were before a turn. Works for projects without git too, and never touches the user's own
// .git, index or refs. Files the project's .gitignore ignores are neither saved nor restored, and neither is anything
// under a folder that is a link (junction or symlink), since that leads out of the project.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, promises as fsp, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killTree, programPath } from './proc';
import type { FileChange, KeptFile } from './types';

export interface Snapshot {
  id: string | null;
  /** Files left out because they couldn't be read (another program has them open). */
  skipped: string[];
  error?: string;
}

const SKIPPED_TAG = 'Ai-De-Skipped: ';
/** The tag in checkpoints made up to 0.6.4: still read, or a restore could overwrite the files it lists. */
const OLD_SKIPPED_TAG = 'AgentIDE-Skipped: ';

/**
 * The files `git add --ignore-errors` couldn't read, or undefined when it failed for another reason. Only per-file read
 * errors are acceptable; anything fatal means the index wasn't written.
 */
function unreadable(stderr: string): string[] | undefined {
  const out: string[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    const l = line.trim();
    if (!l || l.startsWith('warning:') || l.startsWith('hint:')) continue;
    const m = /^error: unable to index file '(.+)'$/.exec(l);
    if (m) {
      out.push(m[1]);
      continue;
    }
    // The last: a file with a part locked, as SQLite does with a database in use.
    if (/^error: (open|read)\(".*"\)|^error: (short read|read error)|^error: .+: failed to insert into database$/.test(l)) continue;
    return undefined;
  }
  return out.length ? out : undefined;
}

const MAX_NEW_FILES = 30_000;
const MAX_NEW_BYTES = 1024 * 1024 * 1024;
/** Bigger files are left out of snapshots (and so never restored), instead of copying them into the app data folder. */
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** From this many new files on, they are saved in one pack. */
const PACK_FROM = 100;
/** Checkpoints older than this are let go of, except the newest ones, which a project left alone for months still has. */
const KEEP_DAYS = 30;
const KEEP_LAST = 50;
const DAY_MS = 24 * 3600 * 1000;
const GONE = `되돌리기 기록이 지워졌어요. ${KEEP_DAYS}일이 지난 기록은 최근 ${KEEP_LAST}개만 남겨 둬요.`;
const SHA_RE = /^[0-9a-f]{40}$/;

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Ai-De',
  GIT_AUTHOR_EMAIL: 'ai-de@localhost',
  GIT_COMMITTER_NAME: 'Ai-De',
  GIT_COMMITTER_EMAIL: 'ai-de@localhost',
};

export class Checkpoints {
  private chain: Promise<unknown> = Promise.resolve();
  /** `whole`: known to leave no file out. A checkpoint that did must not stand for a later one that has them all. */
  private last?: { tree: string; commit: string; whole: boolean };
  /** Checkpoints seen to be in the store; emptied when old ones are taken out. */
  private readonly known = new Set<string>();
  private ready = false;
  /** New files the next `add` will save, as counted just before it. */
  private newFiles = 0;
  /** The last checkpoint holds what the index does. Not known at the start, or after one that failed or left files out. */
  private settled = false;
  /** Why checkpoints are off for this project (set once, shown to the user once). */
  disabled?: string;
  /** The clean-up under way or waiting. It gives way to everything else. */
  private cleaning?: AbortController;

  constructor(
    private readonly workTree: string,
    private readonly store: string,
  ) {}

  /** Runs one operation at a time: snapshots and restores share the private index. */
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    this.cleaning?.abort();
    return this.inLine(fn);
  }

  private inLine<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private run(
    args: string[],
    opts: { env?: Record<string, string>; input?: string; timeoutMs?: number; cwd?: string; raw?: boolean; workTree?: string; stop?: AbortSignal } = {},
  ): Promise<GitResult> {
    const full = [
      ...(opts.raw ? [] : [`--git-dir=${this.store}`, `--work-tree=${opts.workTree ?? this.workTree}`]),
      '-c', 'core.autocrlf=false',
      '-c', 'core.safecrlf=false',
      '-c', 'core.longpaths=true',
      '-c', 'core.quotepath=false',
      '-c', 'core.fsmonitor=false',
      '-c', 'gc.auto=0',
      // The record of where the branch was would keep every checkpoint for good (see clean).
      '-c', 'core.logAllRefUpdates=false',
      ...args,
    ];
    if (opts.stop?.aborted) return Promise.resolve({ code: -1, stdout: '', stderr: '', timedOut: false });
    return new Promise((resolve) => {
      const child = spawn(programPath('git'), full, {
        cwd: opts.cwd ?? this.workTree,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...IDENTITY, ...(opts.env ?? {}) },
        windowsHide: true,
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let timedOut = false;
      // With the programs it started: git leaves the packing to one of its own.
      const onStop = () => void killTree(child.pid);
      if (opts.stop) {
        opts.stop.addEventListener('abort', onStop, { once: true });
        try {
          if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          /* it runs at the usual one */
        }
      }
      const timer = setTimeout(() => {
        timedOut = true;
        if (opts.stop) void killTree(child.pid);
        else child.kill();
      }, opts.timeoutMs ?? 60000);
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => err.push(d));
      child.on('error', (e: any) => {
        clearTimeout(timer);
        if (e?.code === 'ENOENT') this.disabled = 'git을 찾지 못했어요. Git for Windows를 설치하면 켜져요';
        resolve({ code: -1, stdout: '', stderr: e.message, timedOut });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        opts.stop?.removeEventListener('abort', onStop);
        resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut });
      });
      // git may end before reading all of the input; its exit code says what happened, and an unhandled broken pipe
      // would stop the whole app.
      child.stdin.on('error', () => undefined);
      if (opts.input !== undefined) child.stdin.end(opts.input);
      else child.stdin.end();
    });
  }

  private async init(): Promise<void> {
    if (this.ready) return;
    if (!existsSync(path.join(this.store, 'HEAD'))) {
      mkdirSync(this.store, { recursive: true });
      const r = await this.run(['init', '--bare', '-q', this.store], { cwd: this.store, raw: true });
      if (r.code !== 0) throw new Error(`되돌리기 저장소를 만들지 못했어요: ${r.stderr.trim()}`);
    }
    mkdirSync(path.join(this.store, 'info'), { recursive: true });
    // Byte-exact copies: no line-ending conversion, no clean/smudge filters (Git LFS) from the project's .gitattributes.
    writeFileSync(path.join(this.store, 'info', 'attributes'), '* -text -filter -ident !eol !working-tree-encoding\n', 'utf8');
    const head = await this.run(['rev-parse', '-q', '--verify', 'refs/heads/main^{commit}']);
    if (head.code === 0) {
      const commit = head.stdout.trim();
      const tree = await this.run(['rev-parse', `${commit}^{tree}`]);
      if (tree.code === 0) this.last = { commit, tree: tree.stdout.trim(), whole: !(await this.skippedIn(commit)).length };
    }
    this.ready = true;
  }

  private indexFile(): string {
    return path.join(this.store, 'snap-index');
  }

  /**
   * The first folder on the way to a project path that is a link (junction or symlink), or undefined. Git walks into
   * junctions as if they were folders, so without this their files would be saved, and a restore would delete or
   * overwrite files outside the project. `cache` keeps lstat results for one pass.
   */
  private linkOn(rel: string, cache: Map<string, boolean>): string | undefined {
    const parts = rel.split('/');
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      if (!parts[i]) continue;
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      let link = cache.get(cur);
      if (link === undefined) {
        try {
          link = lstatSync(path.join(this.workTree, cur)).isSymbolicLink();
        } catch {
          link = false;
        }
        cache.set(cur, link);
      }
      if (link) return cur;
    }
    return undefined;
  }

  private lines(name: string): string[] {
    try {
      return readFileSync(path.join(this.store, 'info', name), 'utf8').split(/\r?\n/).filter(Boolean);
    } catch {
      return [];
    }
  }

  private addExcludes(paths: string[]): void {
    const known = new Set(this.lines('exclude'));
    const add = paths.map((p) => '/' + p.replace(/([\\*?[\]!#])/g, '\\$1')).filter((l) => !known.has(l));
    if (add.length) writeFileSync(path.join(this.store, 'info', 'exclude'), [...known, ...add].join('\n') + '\n', 'utf8');
  }

  /**
   * Takes back the excludes whose reason is gone: a file no longer over the limit, a folder that is no link or repository
   * any more. They are saved from now on. Checkpoints made until now don't have them, though they were there: `returned`
   * lists them, so a restore to one of those doesn't take their absence for "not there yet" and delete them.
   */
  private dropOldExcludes(): void {
    const keep: string[] = [];
    const back: string[] = [];
    for (const line of this.lines('exclude')) {
      const rel = line.startsWith('/') ? line.slice(1).replace(/\\(.)/g, '$1') : undefined;
      if (rel === undefined || this.stillOut(rel)) keep.push(line);
      else back.push(rel);
    }
    if (!back.length) return;
    // First the list: excluded still but listed is harmless, the reverse is not.
    writeFileSync(path.join(this.store, 'info', 'returned'), [...new Set([...this.lines('returned'), ...back])].join('\n') + '\n', 'utf8');
    writeFileSync(path.join(this.store, 'info', 'exclude'), keep.map((l) => l + '\n').join(''), 'utf8');
  }

  private stillOut(rel: string): boolean {
    const abs = path.join(this.workTree, rel);
    try {
      if (!rel.endsWith('/')) return statSync(abs).size > MAX_FILE_BYTES;
      return lstatSync(abs.replace(/[\\/]+$/, '')).isSymbolicLink() || existsSync(path.join(abs, '.git'));
    } catch (e: any) {
      // Gone: whatever takes its name is looked at anew. Unreadable for another reason: leave it out.
      return e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR';
    }
  }

  /**
   * Saved paths whose name on disk now differs only in case. Windows opens a file under any case, and git (with
   * core.ignorecase) matches untracked names to saved ones the same way, so it would keep the old spelling forever.
   */
  private async renamedCase(tracked: string[]): Promise<string[]> {
    const dirs = new Set<string>(['']);
    for (const f of tracked) {
      for (let i = f.indexOf('/'); i >= 0; i = f.indexOf('/', i + 1)) dirs.add(f.slice(0, i));
    }
    const names = new Map<string, Set<string> | undefined>();
    const list = [...dirs];
    for (let i = 0; i < list.length; i += 32) {
      await Promise.all(
        list.slice(i, i + 32).map(async (d) => {
          names.set(d, await fsp.readdir(path.join(this.workTree, d)).then((n) => new Set(n), () => undefined));
        }),
      );
    }
    const out: string[] = [];
    for (const f of tracked) {
      let dir = '';
      for (const part of f.split('/')) {
        const here = names.get(dir);
        if (!here) break; // the folder is gone: a deletion, which git sees itself
        if (!here.has(part)) {
          const low = part.toLowerCase();
          if ([...here].some((n) => n.toLowerCase() === low)) out.push(f);
          break;
        }
        dir = dir ? `${dir}/${part}` : part;
      }
    }
    return out;
  }

  /**
   * Leaves out link folders and huge files, and stops for folders that would copy too much (e.g. node_modules without
   * a .gitignore).
   */
  private async guardNewFiles(): Promise<'off' | 'same' | 'changed'> {
    this.dropOldExcludes();
    const env = { GIT_INDEX_FILE: this.indexFile() };
    const started = Date.now();
    // Each with a letter: "H" saved, "?" new, "C" changed, "R" gone. A saved file that changed comes twice.
    const r = await this.run(['ls-files', '-t', '-z', '--cached', '--others', '--modified', '--deleted', '--exclude-standard'], { env, timeoutMs: 120000 });
    if (r.timedOut) {
      this.disabled = '프로젝트 파일이 너무 많아서 목록을 읽는 데 시간이 너무 걸려요';
      return 'off';
    }
    if (r.code !== 0) throw new Error(`저장할 파일 목록을 읽지 못했어요: ${r.stderr.trim()}`);
    // Files only touched (a branch switched there and back) are read again each time until an `add` notes their new
    // times: when that takes long, let it.
    let same = Date.now() - started < 1000;
    const entries: string[] = [];
    const trackedFiles: string[] = [];
    for (const rec of r.stdout.split('\0')) {
      if (!rec) continue;
      const file = rec.slice(2);
      if (rec[0] === '?') entries.push(file);
      else if (rec[0] === 'H') trackedFiles.push(file);
      if (rec[0] !== 'H') same = false;
    }
    // Link folders: the new files under them, and files saved before this check existed (they would keep being updated).
    const cache = new Map<string, boolean>();
    const links = new Set<string>();
    for (const f of [...entries, ...trackedFiles]) {
      const l = this.linkOn(f, cache);
      if (l) links.add(l);
    }
    if (links.size) this.addExcludes([...links].map((l) => l + '/'));
    const drop = new Set(trackedFiles.filter((f) => this.linkOn(f, cache)));
    // Git add keeps tracking files in our private index even after the project starts ignoring them.
    if (trackedFiles.length) {
      const ignored = await this.run(['ls-files', '--cached', '--ignored', '--exclude-standard', '-z'], { env, timeoutMs: 120000 });
      if (ignored.code !== 0) throw new Error(`무시할 파일 목록을 읽지 못했어요: ${ignored.stderr.trim()}`);
      for (const f of ignored.stdout.split('\0')) if (f) drop.add(f);
    }
    // A rename that only changes case (readme.md -> README.md): drop the old spelling so `add` records the new one.
    for (const f of await this.renamedCase(trackedFiles.filter((f) => !drop.has(f)))) drop.add(f);
    if (drop.size) {
      same = this.settled = false;
      const removed = await this.run(['update-index', '--force-remove', '-z', '--stdin'], { env, input: [...drop].join('\0') + '\0' });
      if (removed.code !== 0) throw new Error(`스냅숏에서 파일을 제외하지 못했어요: ${removed.stderr.trim()}`);
    }
    const outside = (f: string) => !!this.linkOn(f, cache);
    // Nested repositories show up as "dir/": git can't snapshot them as files, and they have their own history.
    const nested = entries.filter((f) => f.endsWith('/') && !outside(f));
    const files = entries.filter((f) => !f.endsWith('/') && !outside(f));
    this.newFiles = files.length;
    if (files.length > MAX_NEW_FILES) {
      this.disabled = `새 파일이 ${files.length}개라서 너무 많아요 (.gitignore에 node_modules 같은 폴더를 넣어 주세요)`;
      return 'off';
    }
    let total = 0;
    const big: string[] = [];
    for (const f of files) {
      try {
        const size = statSync(path.join(this.workTree, f)).size;
        if (size > MAX_FILE_BYTES) big.push(f);
        else total += size;
      } catch {
        /* vanished meanwhile */
      }
    }
    if (total > MAX_NEW_BYTES) {
      this.disabled = `새 파일이 ${Math.round(total / 1048576)}MB라서 너무 커요 (.gitignore에 빌드 결과 폴더를 넣어 주세요)`;
      return 'off';
    }
    this.addExcludes([...big, ...nested]);
    return same ? 'same' : 'changed';
  }

  /** Those of these files that are not (or no longer) as the last snapshot has them. */
  private async savedSince(changes: FileChange[]): Promise<FileChange[]> {
    if (!changes.length) return [];
    const r = await this.run(['ls-files', '-z', '--others', '--modified', '--deleted', '--exclude-standard'], { env: { GIT_INDEX_FILE: this.indexFile() }, timeoutMs: 60000 });
    if (r.code !== 0) throw new Error('되돌리기 전에 지금 파일 상태를 확인하지 못했어요');
    const now = new Set(r.stdout.split('\0').map((f) => f.toLowerCase()));
    return changes.filter((c) => now.has(c.path.toLowerCase()));
  }

  /** What a git that gave up on a pack, or was stopped, leaves behind. */
  private dropHalfPack(): void {
    try {
      rmSync(this.indexFile() + '.lock', { force: true });
      const dir = path.join(this.store, 'objects', 'pack');
      for (const f of readdirSync(dir)) if (f.startsWith('tmp_') || f.startsWith('.tmp-')) rmSync(path.join(dir, f), { force: true });
    } catch {
      /* it only takes up space */
    }
  }

  /**
   * Lets go of old checkpoints and packs the rest, at most once a day. Meant for when nothing runs: it ends as soon as
   * the store is asked for anything else, and the next call starts over. Cutting it off is safe at any point, since git
   * deletes an object only when a finished pack has it or nothing leads to it. True when there is nothing left to do.
   */
  clean(o: { now?: number; keep?: number } = {}): Promise<boolean> {
    if (this.disabled || this.cleaning || !existsSync(path.join(this.store, 'HEAD'))) return Promise.resolve(false);
    const now = o.now ?? Date.now();
    const stamp = path.join(this.store, 'info', 'cleaned');
    try {
      if (Math.abs(now - statSync(stamp).mtimeMs) < DAY_MS) return Promise.resolve(true);
    } catch {
      /* never cleaned */
    }
    const mine = (this.cleaning = new AbortController());
    return this.inLine(async () => {
      try {
        if (mine.signal.aborted) return false;
        await this.init();
        await this.cleanInner(now, o.keep ?? KEEP_LAST, mine.signal);
        if (mine.signal.aborted) return false;
        // Also after one that failed (a damaged store): once a day is enough to try.
        writeFileSync(stamp, '', 'utf8');
        return true;
      } finally {
        if (this.cleaning === mine) this.cleaning = undefined;
      }
    });
  }

  /** Ends a clean-up under way and waits until its programs are gone. */
  async stopCleaning(): Promise<void> {
    if (!this.cleaning) return;
    this.cleaning.abort();
    await this.chain;
  }

  /** Packs without their index, which git writes last: nothing reads them. Not the last hour's, as with prune below. */
  private dropLostPacks(now: number): void {
    const dir = path.join(this.store, 'objects', 'pack');
    try {
      const files = readdirSync(dir);
      const whole = new Set(files.filter((f) => f.endsWith('.idx')).map((f) => f.slice(0, -4)));
      for (const f of files) if (/^pack-[0-9a-f]+\.\w+$/.test(f) && !whole.has(f.slice(0, f.indexOf('.'))) && now - statSync(path.join(dir, f)).mtimeMs > 3600_000) rmSync(path.join(dir, f), { force: true });
    } catch {
      /* next time */
    }
  }

  private async cleanInner(now: number, keep: number, stop: AbortSignal): Promise<void> {
    // Left by one that was cut off.
    this.dropHalfPack();
    this.dropLostPacks(now);
    rmSync(path.join(this.store, 'shallow.lock'), { force: true });
    const log = await this.run(['log', '--format=%H %ct', 'refs/heads/main'], { stop });
    if (log.code !== 0) return;
    const list = log.stdout.split('\n').filter(Boolean);
    let cut = keep - 1;
    for (let i = cut + 1; i < list.length; i++) if (now - Number(list[i].slice(41)) * 1000 <= KEEP_DAYS * DAY_MS) cut = i;
    const drop = cut < list.length - 1;
    if (drop) {
      // git's list of commits to take for the first ones: what came before them is no longer part of the history.
      const file = path.join(this.store, 'shallow');
      writeFileSync(file + '.new', list[cut].slice(0, 40) + '\n', 'utf8');
      renameSync(file + '.new', file);
      // Kept by stores made before that was turned off.
      rmSync(path.join(this.store, 'logs'), { recursive: true, force: true });
      this.known.clear();
    }
    const count = await this.run(['count-objects', '-v'], { stop });
    const n = (k: string) => Number(new RegExp(`^${k}: (\\d+)`, 'm').exec(count.stdout)?.[1] ?? 0);
    if (stop.aborted || (!drop && n('count') < 500 && n('packs') < 20)) return;
    // What the index holds stays too. One thread, a small window and no deltas for big files: it is in no hurry.
    const env = { GIT_INDEX_FILE: this.indexFile() };
    const pack = ['-c', 'repack.writeBitmaps=false', '-c', 'pack.threads=1', '-c', 'core.bigFileThreshold=2m', 'repack', '-a', '-d', '-l', '-q', '--window-memory=64m'];
    const r = await this.run(pack, { env, stop, timeoutMs: 20 * 60000 });
    if (r.code !== 0) this.dropHalfPack();
    // Not the last hour's: if the app was ended meanwhile and opened again, they may be of a checkpoint being made.
    else if (!stop.aborted) await this.run(['prune', `--expire=@${Math.floor(now / 1000) - 3600} +0000`], { env, stop, timeoutMs: 10 * 60000 });
  }

  private async snapshotInner(label: string): Promise<string | null> {
    return (await this.takeInner(label)).id;
  }

  private async takeInner(label: string): Promise<Snapshot> {
    const fail = (error: string): Snapshot => ({ id: null, skipped: [], error });
    if (this.disabled) return fail(this.disabled);
    await this.init();
    if (this.disabled) return fail(this.disabled);
    const env = { GIT_INDEX_FILE: this.indexFile() };
    const seen = await this.guardNewFiles();
    if (seen === 'off') return fail(this.disabled || '새 파일 목록을 읽지 못했어요');
    // Most often nothing changed since the last one: then that is the checkpoint, and three more programs need not start.
    if (seen === 'same' && this.settled && this.last) return { id: this.last.commit, skipped: [] };
    this.settled = false;
    const first = !existsSync(env.GIT_INDEX_FILE);
    // A file another program holds open (a database, a log) can't be read; save everything else instead of nothing.
    const args = ['add', '-A', '--ignore-errors', '--', '.'];
    const timeoutMs = first ? 180000 : 90000;
    // Files over this "big file" size go into one pack instead of a file each: with 1,500 files a ninth of the time and
    // CPU, as Windows and its virus scanner look at every file made. git gives up on all of them when one can't be read
    // (a database in use): then nothing is saved yet, and the usual way, which leaves out just that one, does it all.
    const packed = this.newFiles >= PACK_FROM ? await this.run(['-c', 'core.bigFileThreshold=1', ...args], { env, timeoutMs }) : undefined;
    const usual = !packed || (packed.code !== 0 && !packed.timedOut);
    if (packed && usual) this.dropHalfPack();
    const add = usual ? await this.run(args, { env, timeoutMs }) : packed;
    const skipped = add.code === 1 ? unreadable(add.stderr) : undefined;
    if (add.code !== 0 && !skipped) {
      this.dropHalfPack();
      if (add.timedOut) this.disabled = '파일을 저장하는 데 시간이 너무 걸려요';
      return fail(add.timedOut ? '파일을 저장하는 데 시간이 너무 걸려요' : add.stderr.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300) || `git add 실패 (코드 ${add.code})`);
    }
    const wt = await this.run(['write-tree'], { env });
    if (wt.code !== 0) return fail(wt.stderr.trim().slice(0, 300) || 'write-tree 실패');
    const tree = wt.stdout.trim();
    const locked = skipped ?? [];
    if (this.last?.tree === tree && this.last.whole && !locked.length) {
      this.settled = true;
      return { id: this.last.commit, skipped: [] };
    }
    // Skipped files keep an older copy (or none) in this checkpoint; the list tells restore to leave them alone.
    const message = locked.length ? `${label}\n\n${SKIPPED_TAG}${JSON.stringify(locked)}` : label;
    const commitArgs = ['commit-tree', tree, '-m', message];
    if (this.last) commitArgs.push('-p', this.last.commit);
    const ct = await this.run(commitArgs);
    if (ct.code !== 0) return fail(ct.stderr.trim().slice(0, 300) || 'commit-tree 실패');
    const commit = ct.stdout.trim();
    await this.run(['update-ref', 'refs/heads/main', commit]);
    this.last = { tree, commit, whole: !locked.length };
    this.settled = !locked.length;
    this.known.add(commit);
    return { id: commit, skipped: locked };
  }

  /** Saves the project's files. Returns the checkpoint id (unchanged files give the previous id), or null when off or failed. */
  snapshot(label: string): Promise<string | null> {
    return this.take(label).then((r) => r.id);
  }

  /** Like snapshot, with the files that couldn't be read (locked by another program) and why it failed. */
  take(label: string): Promise<Snapshot> {
    return this.lock(() => this.takeInner(label).catch((e: any): Snapshot => ({ id: null, skipped: [], error: String(e?.message ?? e) })));
  }

  /** Files a checkpoint couldn't save because another program had them open. */
  private async skippedIn(commit: string): Promise<string[]> {
    const r = await this.run(['cat-file', 'commit', commit]);
    const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith(SKIPPED_TAG) || l.startsWith(OLD_SKIPPED_TAG));
    if (!line) return [];
    try {
      const list = JSON.parse(line.slice(line.indexOf(': ') + 2));
      return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  private async changesInner(from: string, to: string): Promise<FileChange[]> {
    const r = await this.run(['diff-tree', '-r', '--no-renames', '-z', from, to]);
    if (r.code !== 0) throw new Error(`변경 목록을 읽지 못했어요: ${r.stderr.trim()}`);
    // Raw format: ":<mode> <mode> <sha> <sha> <status>\0<path>\0" per entry.
    const parts = r.stdout.split('\0');
    const out: FileChange[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const meta = parts[i].trim();
      const file = parts[i + 1];
      const m = /^:(\d+) (\d+) \S+ \S+ ([A-Z])/.exec(meta);
      if (!m || !file) continue;
      // Nested repositories (gitlinks) and symlinks are not files we can put back.
      if ([m[1], m[2]].some((mode) => mode === '160000' || mode === '120000')) continue;
      out.push({ path: file, status: m[3] === 'T' ? 'M' : m[3] });
    }
    return out;
  }

  private async valid(id: string): Promise<boolean> {
    if (!SHA_RE.test(id)) return false;
    await this.init();
    if (this.known.has(id)) return true;
    if ((await this.run(['cat-file', '-e', `${id}^{commit}`])).code !== 0) return false;
    this.known.add(id);
    return true;
  }

  /** Files that differ between two checkpoints. */
  changes(from: string, to: string): Promise<FileChange[]> {
    return this.lock(async () => {
      if (!(await this.valid(from)) || !(await this.valid(to))) throw new Error(GONE);
      return this.changesInner(from, to);
    });
  }

  /** Lines added and removed between two checkpoints (binary files don't count). */
  lineStat(from: string, to: string): Promise<{ added: number; removed: number }> {
    return this.lock(async () => {
      if (!(await this.valid(from)) || !(await this.valid(to))) throw new Error(GONE);
      const r = await this.run(['diff', '--numstat', '--no-renames', '-z', from, to]);
      if (r.code !== 0) throw new Error(`줄 수를 세지 못했어요: ${r.stderr.trim()}`);
      let added = 0;
      let removed = 0;
      for (const rec of r.stdout.split('\0')) {
        const m = /^(\d+)\t(\d+)\t/.exec(rec);
        if (m) {
          added += Number(m[1]);
          removed += Number(m[2]);
        }
      }
      return { added, removed };
    });
  }

  /** Unified diff between two checkpoints, cut at maxChars. */
  diff(from: string, to: string, maxChars = 400_000): Promise<{ diff: string; truncated: boolean }> {
    return this.lock(async () => {
      if (!(await this.valid(from)) || !(await this.valid(to))) throw new Error(GONE);
      const r = await this.run(['diff', '--no-color', '--no-ext-diff', from, to]);
      if (r.code !== 0) throw new Error(`diff를 만들지 못했어요: ${r.stderr.trim()}`);
      return r.stdout.length > maxChars ? { diff: r.stdout.slice(0, maxChars), truncated: true } : { diff: r.stdout, truncated: false };
    });
  }

  private async ignoredPaths(paths: string[], workTree: string): Promise<Set<string>> {
    if (!paths.length) return new Set();
    // Older snapshots may have tracked files even while they were ignored.
    const ci = await this.run(['check-ignore', '--no-index', '-z', '--stdin'], { input: paths.join('\0') + '\0', workTree, cwd: workTree });
    if (ci.code === 1) return new Set();
    if (ci.code !== 0) throw new Error(`.gitignore를 확인하지 못했어요: ${ci.stderr.trim()}`);
    return new Set(ci.stdout.split('\0').filter(Boolean));
  }

  /**
   * Which of these paths the checkpoint's own .gitignore files ignore (with the store's excludes and the user's global
   * ones), judged without touching the project: the checkpoint's .gitignore files are put in a scratch folder.
   */
  private async ignoredIn(target: string, paths: string[]): Promise<Set<string>> {
    if (!paths.length) return new Set();
    const tmp = path.join(this.store, 'ignore-tree');
    const env = { GIT_INDEX_FILE: path.join(this.store, 'ignore-index') };
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    try {
      const ls = await this.run(['ls-tree', '-r', '-z', '--name-only', target]);
      if (ls.code !== 0) throw new Error(ls.stderr.trim());
      const rules = ls.stdout.split('\0').filter((f) => f === '.gitignore' || f.endsWith('/.gitignore'));
      if (rules.length) {
        const rt = await this.run(['read-tree', target], { env });
        if (rt.code !== 0) throw new Error(rt.stderr.trim());
        const co = await this.run(['checkout-index', '-f', '-z', '--stdin'], { env, input: rules.join('\0') + '\0', workTree: tmp, cwd: tmp });
        if (co.code !== 0) throw new Error(co.stderr.trim());
      }
      return await this.ignoredPaths(paths, tmp);
    } catch (e: any) {
      throw new Error(`되돌릴 상태의 .gitignore를 확인하지 못했어요: ${e?.message ?? e}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      try {
        unlinkSync(env.GIT_INDEX_FILE);
      } catch {
        /* not written */
      }
    }
  }

  /**
   * Whether something the snapshot of now doesn't have stands where a restore would put a file back: the file itself (a
   * new one over 20MB, or one ignored now), or a file in place of one of its folders. `goes`: the paths the restore
   * deletes, in lower case; those are saved, and one of them may be this file under another spelling.
   */
  private inTheWay(rel: string, goes: Set<string>): boolean {
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const cur = parts.slice(0, i).join('/');
      try {
        // A folder where the file goes is looked at when the files are written.
        if (lstatSync(path.join(this.workTree, cur)).isDirectory()) continue;
      } catch {
        return false;
      }
      return !goes.has(cur.toLowerCase());
    }
    return false;
  }

  /**
   * The changes a restore from `now` to `target` makes, and the files it leaves alone: anything under a link folder, files
   * that stand in the way without being saved, and files that exist now but that the target's .gitignore ignores. A turn
   * that drops a line from .gitignore makes files like .env show up as new; deleting them on undo would destroy files that
   * were there before the turn.
   */
  private async planRestore(now: string, target: string): Promise<{ changes: FileChange[]; kept: KeptFile[] }> {
    const all = await this.changesInner(now, target);
    const cache = new Map<string, boolean>();
    const kept: KeptFile[] = [];
    const rest: FileChange[] = [];
    // Either side may hold an old copy of a locked file (or lack it): writing or deleting it would lose its real content.
    const locked = new Set([...(await this.skippedIn(now)), ...(await this.skippedIn(target))]);
    const returned = this.lines('returned');
    for (const c of all) {
      if (c.status === 'D' && returned.some((r) => (r.endsWith('/') ? c.path.startsWith(r) : c.path === r))) kept.push({ path: c.path, why: 'unknown' });
      else if (locked.has(c.path)) kept.push({ path: c.path, why: 'locked' });
      else if (this.linkOn(c.path, cache)) kept.push({ path: c.path, why: 'link' });
      else rest.push(c);
    }
    // Check writes as well as deletions against both versions of the ignore rules.
    const paths = rest.map((c) => c.path);
    const ignored = await this.ignoredIn(target, paths);
    for (const p of await this.ignoredPaths(paths, this.workTree)) ignored.add(p);
    // What really goes, known only now: a file that stays (ignored, say) also stays in the way of a folder of its name.
    const goes = new Set(rest.filter((c) => c.status === 'D' && !ignored.has(c.path)).map((c) => c.path.toLowerCase()));
    const changes: FileChange[] = [];
    for (const c of rest) {
      // "Now" doesn't have it, yet it is there: the backup made before the restore doesn't have it either.
      if (c.status === 'A' && this.inTheWay(c.path, goes)) kept.push({ path: c.path, why: 'unsaved' });
      else if (ignored.has(c.path)) kept.push({ path: c.path, why: 'ignored' });
      else changes.push(c);
    }
    return { changes, kept };
  }

  /** What restoring would change (the current files against the checkpoint), and what it would leave alone. */
  preview(target: string): Promise<{ changes: FileChange[]; kept: KeptFile[] }> {
    return this.lock(async () => {
      if (!(await this.valid(target))) throw new Error(GONE);
      const now = await this.snapshotInner('미리 보기');
      if (!now) throw new Error(this.disabled ? `되돌리기가 꺼져 있어요: ${this.disabled}` : '지금 파일 상태를 저장하지 못했어요');
      return this.planRestore(now, target);
    });
  }

  /**
   * Puts the project's files back to a checkpoint. The current state is saved first (backup), so the restore itself can be
   * undone by restoring the backup.
   */
  /** `changes`: the files put back; `failed`: how many could not be, for the reasons in `errors`. */
  restore(target: string): Promise<{ backup: string; changes: FileChange[]; kept: KeptFile[]; failed: number; errors: string[] }> {
    return this.lock(async () => {
      if (!(await this.valid(target))) throw new Error(GONE);
      // Made ready first, so that nothing slow stands between the last look at the files and writing them.
      const env = { GIT_INDEX_FILE: path.join(this.store, 'restore-index') };
      const rt = await this.run(['read-tree', target], { env });
      if (rt.code !== 0) throw new Error(rt.stderr.trim());
      let backup: string | null;
      let changes: FileChange[];
      let kept: KeptFile[];
      // Working out what to do takes a second: a file saved in that time isn't in the backup, so it is made again. One
      // that something writes all the time (a log) is left alone in the end.
      for (let i = 0; ; i++) {
        backup = await this.snapshotInner('되돌리기 전');
        if (!backup) throw new Error(this.disabled ? `되돌리기가 꺼져 있어요: ${this.disabled}` : '지금 파일 상태를 저장하지 못했어요');
        ({ changes, kept } = await this.planRestore(backup, target));
        const saved = await this.savedSince(changes);
        if (!saved.length) break;
        if (i < 2) continue;
        changes = changes.filter((c) => !saved.includes(c));
        kept.push(...saved.map((c): KeptFile => ({ path: c.path, why: 'locked' })));
        break;
      }
      const errors: string[] = [];
      // Deletions first, so a folder that becomes a file (or the reverse) has room.
      for (const c of changes.filter((x) => x.status === 'D')) {
        const abs = path.join(this.workTree, c.path);
        try {
          await fsp.unlink(abs);
          this.removeEmptyParents(path.dirname(abs));
        } catch (e: any) {
          if (e?.code !== 'ENOENT') errors.push(`${c.path}: ${e?.message ?? e}`);
        }
      }
      // A folder still standing where a file goes holds files the restore keeps (or never saved): a forced checkout would
      // delete the whole folder, so leave that file out.
      const write = changes
        .filter((x) => x.status !== 'D')
        .map((x) => x.path)
        .filter((p) => {
          try {
            if (!statSync(path.join(this.workTree, p)).isDirectory()) return true;
          } catch {
            return true;
          }
          errors.push(`${p}: 같은 이름의 폴더에 남겨 둘 파일이 있어서 건너뛰었어요`);
          return false;
        });
      if (write.length) {
        const co = await this.run(['checkout-index', '-f', '-z', '--stdin'], { env, input: write.join('\0') + '\0', timeoutMs: 180000 });
        if (co.code !== 0) errors.push(co.stderr.trim().slice(0, 1000));
      }
      try {
        unlinkSync(env.GIT_INDEX_FILE);
      } catch {
        /* written over next time */
      }
      // The next turn's "before" should be the restored state.
      const after = await this.snapshotInner('되돌린 뒤');
      let failed = 0;
      if (errors.length) {
        // git says what went wrong, not for which files: those are the ones still different.
        const still = after ? new Set((await this.changesInner(after, target)).map((c) => c.path)) : undefined;
        const all = changes.length;
        changes = changes.filter((c) => (still ? !still.has(c.path) : !errors.some((e) => e.includes(c.path))));
        failed = Math.max(1, all - changes.length);
      }
      return { backup, changes, kept, failed, errors };
    });
  }

  private removeEmptyParents(dir: string): void {
    const root = path.resolve(this.workTree);
    let d = path.resolve(dir);
    while (d.length > root.length && d.toLowerCase().startsWith(root.toLowerCase())) {
      try {
        if (readdirSync(d).length) return;
        rmdirSync(d);
      } catch {
        return;
      }
      d = path.dirname(d);
    }
  }
}
