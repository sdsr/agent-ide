// Programs a repository's own settings start as soon as git looks at its files (a status, a diff). A clone never brings
// such settings along, but a folder received with its .git does, and opening it here would run them. So the app looks
// for them before its first git command there, and the user is asked once.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { git } from './git';
import { programPath } from './proc';

export interface RepoProgram {
  /** The setting ("filter.x.clean"), after the submodule it is in. */
  key: string;
  value: string;
}

const MAX_REPOS = 200;

/** Git LFS as its own installer writes it: a known program from PATH, and common. */
const LFS = /^git-lfs (clean( --skip)?( --)? %f|smudge( --skip)?( --)? %f|filter-process( --skip)?)$/;

/** A setting that names a program git runs when it reads or compares the working files. */
function runs(key: string, value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  const k = key.toLowerCase();
  // true and false are git's own watcher; anything else is a program.
  if (k === 'core.fsmonitor') return !/^(true|false|yes|no|on|off|\d+)$/i.test(v);
  if (/^filter\..+\.(clean|smudge|process)$/.test(k)) return !LFS.test(v);
  return k === 'diff.external' || /^diff\..+\.(command|textconv)$/.test(k) || /^gpg(\..+)?\.program$/.test(k);
}

/** The folders in a repository that are repositories of their own (its submodules), as its index has them. */
function gitlinks(top: string): Promise<string[]> {
  return new Promise((resolve) => {
    const child = spawn(programPath('git'), ['-c', 'core.fsmonitor=false', 'ls-files', '-s', '-z'], { cwd: top, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const out: string[] = [];
    let rest: Buffer = Buffer.alloc(0);
    // Read as it comes: the list of a big repository is too long to keep.
    child.stdout.on('data', (d: Buffer) => {
      const b = rest.length ? Buffer.concat([rest, d]) : d;
      let at = 0;
      for (let end = b.indexOf(0); end >= 0; end = b.indexOf(0, at)) {
        if (b.toString('latin1', at, at + 7) === '160000 ') out.push(b.toString('utf8', b.indexOf(9, at) + 1, end));
        at = end + 1;
      }
      rest = b.subarray(at);
    });
    child.on('error', () => resolve([]));
    child.on('close', () => resolve(out));
  });
}

/** The programs the settings of the repository around a folder name, its submodules' included. Runs none of them. */
export async function repoPrograms(dir: string): Promise<RepoProgram[]> {
  const t = await git(dir, ['rev-parse', '--show-toplevel']);
  if (t.code !== 0 || !t.stdout.trim()) return [];
  const out: RepoProgram[] = [];
  const todo = [{ top: path.resolve(t.stdout.trim()), name: '' }];
  for (let i = 0; i < todo.length && i < MAX_REPOS; i++) {
    const { top, name } = todo[i];
    // "scope NUL key LF value NUL": the user's own settings (global, system) are theirs, those in the repository are asked about.
    // The one hook that a status can start comes last.
    const [r, h, subs] = await Promise.all([
      git(top, ['config', '--list', '--includes', '--show-scope', '-z']),
      git(top, ['rev-parse', '--git-path', 'hooks/post-index-change']),
      gitlinks(top),
    ]);
    const rec = r.stdout.split('\0');
    for (let j = 0; j + 1 < rec.length; j += 2) {
      if (rec[j] !== 'local' && rec[j] !== 'worktree') continue;
      const lf = rec[j + 1].indexOf('\n');
      const key = lf < 0 ? rec[j + 1] : rec[j + 1].slice(0, lf);
      const value = lf < 0 ? '' : rec[j + 1].slice(lf + 1);
      if (runs(key, value)) out.push({ key: name + key, value });
    }
    const hook = path.resolve(top, h.stdout.trim());
    if (h.code === 0 && h.stdout.trim() && existsSync(hook)) out.push({ key: `${name}hooks/post-index-change`, value: readHook(hook) });
    for (const sub of subs) {
      const at = path.join(top, sub);
      if (existsSync(path.join(at, '.git'))) todo.push({ top: at, name: `${name}${sub}: ` });
    }
  }
  return out;
}

function readHook(file: string): string {
  try {
    return readFileSync(file, 'utf8').slice(0, 2000);
  } catch {
    return file;
  }
}

/** What a list of programs is known by: the user's yes holds until one of them changes. */
export function programsKey(list: RepoProgram[]): string {
  return createHash('sha256').update(JSON.stringify(list.map((p) => [p.key, p.value]).sort())).digest('hex').slice(0, 32);
}
