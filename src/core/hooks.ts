// Task folder commands the user sets per project (setup, the check before a merge, after a merge) and the files copied
// into a new task folder. Commands run in Windows PowerShell, one line after another, and stop at the first line that
// fails: a program that exits with a code other than 0, or a PowerShell command that reports an error.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fsp, lstatSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { leaves, within } from './paths';
import { cleanEnv, killTree, onEnded, programPath } from './proc';
import type { TaskHooks } from './types';

export const EMPTY_HOOKS: TaskHooks = { copy: [], setup: '', check: '', postMerge: '', dev: '' };

const MAX_COMMAND = 4000;
const MAX_COPY = 50;

/** Hooks from a settings patch: strings only, trimmed and bounded. */
export function cleanHooks(h: any): TaskHooks {
  const str = (v: unknown) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, MAX_COMMAND) : '');
  const copy = (Array.isArray(h?.copy) ? h.copy : typeof h?.copy === 'string' ? h.copy.split(/\r?\n/) : [])
    .map((x: unknown) => (typeof x === 'string' ? x.trim() : ''))
    .filter((x: string) => x && !x.startsWith('#'))
    .slice(0, MAX_COPY);
  return { copy, setup: str(h?.setup), check: str(h?.check), postMerge: str(h?.postMerge), dev: str(h?.dev) };
}

export interface HookResult {
  ok: boolean;
  /** Exit code; null when the command was stopped or timed out. */
  code: number | null;
  /** The end of what it printed (stdout and stderr together). */
  output: string;
  timedOut: boolean;
  stopped: boolean;
  ms: number;
}

const TAIL = 20000;

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** The PowerShell script for a command: each line runs in turn, echoed first, and the first failing line ends it. */
export function hookScript(command: string): string {
  const out = [
    "$ErrorActionPreference = 'Continue'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '$OutputEncoding = [Text.Encoding]::UTF8',
  ];
  for (const line of command.split(/\r?\n/).map((l) => l.trim())) {
    if (!line || line.startsWith('#')) continue;
    // A Windows process-tree kill can miss a new child spawned while taskkill enumerates the tree.
    // The parent removes this script on cancellation, including when PowerShell has already loaded it.
    out.push(`Write-Host ('> ' + ${psQuote(line)})`, 'if (-not [IO.File]::Exists($PSCommandPath)) { exit 1 }', '$global:LASTEXITCODE = 0', line);
    out.push('if (-not $? -or $LASTEXITCODE -ne 0) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }');
  }
  out.push('exit 0');
  return out.join('\n');
}

/** Why a command failed, in a few words. */
export function failText(r: HookResult): string {
  if (r.stopped) return '중지됨';
  if (r.timedOut) return '시간 초과';
  return `종료 코드 ${r.code ?? '?'}`;
}

export function runHook(
  command: string,
  cwd: string,
  opts: { env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal; onLine?: (line: string) => void } = {},
): Promise<HookResult> {
  const started = Date.now();
  if (opts.signal?.aborted) return Promise.resolve({ ok: false, code: null, output: '', timedOut: false, stopped: true, ms: 0 });
  // A script file, not -EncodedCommand: that one wraps errors and Write-Host in CLIXML. The BOM makes Windows PowerShell read it as UTF-8.
  const file = path.join(os.tmpdir(), `ai-de-hook-${randomUUID()}.ps1`);
  try {
    writeFileSync(file, '\ufeff' + hookScript(command), 'utf8');
  } catch (e: any) {
    return Promise.resolve({ ok: false, code: -1, output: `명령 파일을 만들지 못했어요: ${e?.message ?? e}`, timedOut: false, stopped: false, ms: 0 });
  }
  return new Promise((resolve) => {
    let output = '';
    let line = '';
    let timedOut = false;
    let stopped = false;
    let done = false;
    const child = spawn(programPath('powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...cleanEnv(), ...(opts.env ?? {}) },
    });
    const removeScript = () => {
      // force only forgives a missing file: one held for a moment (an antivirus scan) must not end the server.
      try {
        rmSync(file, { force: true });
      } catch {
        /* left in the temp folder */
      }
    };
    const finish = (code: number | null, extra = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      removeScript();
      opts.signal?.removeEventListener('abort', onAbort);
      if (line) opts.onLine?.(line);
      output = (output + extra).slice(-TAIL);
      resolve({ ok: code === 0 && !timedOut && !stopped, code: timedOut || stopped ? null : code, output, timedOut, stopped, ms: Date.now() - started });
    };
    const take = (dec: StringDecoder) => (d: Buffer) => {
      const s = dec.write(d);
      output = (output + s).slice(-TAIL * 2);
      line += s;
      const parts = line.split(/\r?\n/);
      line = parts.pop() ?? '';
      for (const p of parts) if (p.trim()) opts.onLine?.(p);
    };
    child.stdout.on('data', take(new StringDecoder('utf8')));
    child.stderr.on('data', take(new StringDecoder('utf8')));
    const stop = (timeout: boolean) => {
      if (stopped || timedOut || done) return;
      stopped = !timeout;
      timedOut = timeout;
      removeScript();
      if (child.exitCode === null && child.signalCode === null) void killTree(child.pid);
    };
    const onAbort = () => stop(false);
    opts.signal?.addEventListener('abort', onAbort);
    const timer = setTimeout(() => stop(true), opts.timeoutMs ?? 30 * 60_000);
    child.on('error', (e) => finish(-1, `\n실행하지 못했어요: ${e.message}`));
    onEnded(child, (code, left) => finish(code, left && !timedOut && !stopped ? '\n(이 명령이 켠 프로그램은 계속 돌고 있어요)' : ''));
  });
}

export interface CopyResult {
  copied: string[];
  /** What was not copied, with the reason. */
  skipped: string[];
}

function globRe(name: string): RegExp {
  const body = name.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`, 'i');
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** A link or junction at `rel` or one of its parent folders inside `root`. */
function linkOnPath(root: string, rel: string): boolean {
  let p = path.join(root, rel);
  while (within(root, p) && p !== root) {
    if (isLink(p)) return true;
    p = path.dirname(p);
  }
  return false;
}

/** `.git` in any of its Windows spellings: `.GIT`, `.git.` and `.git ` (Windows drops trailing dots and spaces). */
const isGitName = (s: string) => s.toLowerCase().replace(/[. ]+$/, '') === '.git';

/**
 * Copies the listed files and folders from the project into a new task folder. Nothing outside the project, no links
 * (a junction would let the task write into the project), nothing inside .git, and nothing the task folder already has.
 */
export async function copyIntoTask(project: string, taskDir: string, patterns: string[], stop: () => boolean = () => false): Promise<CopyResult> {
  const res: CopyResult = { copied: [], skipped: [] };
  for (const raw of patterns) {
    if (stop()) break;
    const pat = raw.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
    const segs = pat.split('/');
    if (!pat || path.isAbsolute(raw) || /^[A-Za-z]:/.test(pat) || segs.some((s) => s === '..' || s === '') || segs.some(isGitName)) {
      res.skipped.push(`${raw} (프로젝트 안의 상대 경로만 돼요)`);
      continue;
    }
    if (segs.slice(0, -1).some((s) => /[*?]/.test(s))) {
      res.skipped.push(`${raw} (* 와 ? 는 마지막 이름에만 쓸 수 있어요)`);
      continue;
    }
    const dirRel = segs.slice(0, -1).join('/');
    const last = segs[segs.length - 1];
    let names: string[];
    // A folder on the way that is a link: not even listed, so names from outside the project never show.
    if (dirRel && linkOnPath(project, dirRel)) {
      res.skipped.push(`${raw} (링크나 정션은 복사하지 않아요)`);
      continue;
    }
    if (/[*?]/.test(last)) {
      const re = globRe(last);
      try {
        names = (await fsp.readdir(path.join(project, dirRel))).filter((n) => re.test(n) && !isGitName(n));
      } catch {
        names = [];
      }
      if (!names.length) {
        res.skipped.push(`${raw} (맞는 파일이 없어요)`);
        continue;
      }
    } else names = [last];
    for (const n of names) {
      if (stop()) break;
      const rel = dirRel ? `${dirRel}/${n}` : n;
      const src = path.join(project, rel);
      const dst = path.join(taskDir, rel);
      if (!within(project, src) || leaves(path.relative(taskDir, dst))) {
        res.skipped.push(`${rel} (프로젝트 밖이에요)`);
        continue;
      }
      // A link anywhere on the way (the file or a parent folder) could point outside the project.
      if (linkOnPath(project, rel)) {
        res.skipped.push(`${rel} (링크나 정션은 복사하지 않아요)`);
        continue;
      }
      let st;
      try {
        st = lstatSync(src);
      } catch {
        res.skipped.push(`${rel} (프로젝트에 없어요)`);
        continue;
      }
      // The name as the disk has it: a short 8.3 name (GIT~1) for .git, or a path that ends up elsewhere.
      try {
        const real = path.relative(realpathSync.native(project), realpathSync.native(src));
        if (leaves(real) || real.split(/[\\/]/).some(isGitName)) {
          res.skipped.push(`${rel} (.git 안이나 프로젝트 밖이에요)`);
          continue;
        }
      } catch {
        res.skipped.push(`${rel} (프로젝트에 없어요)`);
        continue;
      }
      try {
        await fsp.access(dst);
        res.skipped.push(`${rel} (작업 폴더에 이미 있어요)`);
        continue;
      } catch {
        /* not there yet: copy */
      }
      try {
        await fsp.mkdir(path.dirname(dst), { recursive: true });
        if (st.isDirectory()) {
          await fsp.cp(src, dst, {
            recursive: true,
            force: false,
            errorOnExist: false,
            filter: (s) => !isLink(s) && !isGitName(path.basename(s)),
          });
        } else await fsp.copyFile(src, dst);
        res.copied.push(rel);
      } catch (e: any) {
        res.skipped.push(`${rel} (${String(e?.code ?? e?.message ?? e)})`);
      }
    }
  }
  return res;
}
