// Interactive terminals for the right panel: a shell in a Windows pseudo console, run by Ai-De.Pty.exe (installer/
// Pty.cs). An installed copy ships the exe in app\bin; a dev checkout builds it with the csc.exe that comes with Windows.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { leaves } from '../core/paths';
import { cleanEnv, getAppRoot, killTree, programPath, run, which } from '../core/proc';

export interface ShellInfo {
  id: string;
  name: string;
}

export interface TermInfo {
  id: string;
  shell: string;
  title: string;
  cwd: string;
  alive: boolean;
  code?: number;
  /** A terminal opened in a parallel task's folder. */
  taskId?: string;
  /** What was typed into it when it opened (a dev server, a start setup's command). */
  command?: string;
}

interface Term {
  info: TermInfo;
  /** Waits for the host to say how many programs run in it. */
  counted?: (n: number) => void;
  proc: ChildProcessWithoutNullStreams;
  decoder: StringDecoder;
  /** Output kept for a window that (re)connects: the last SCROLLBACK characters. */
  chunks: string[];
  size: number;
  pending: string;
  timer?: NodeJS.Timeout;
  /** Typed in once the shell shows its prompt: visible text that ends like a prompt, then a moment of quiet. */
  typeLater?: string;
  /** The quiet wait, restarted by each output; typeMax is the limit from the start, which output never moves. */
  typeTimer?: NodeJS.Timeout;
  typeMax?: NodeJS.Timeout;
  /** The visible end of the output so far (a pseudo console's first output is only control codes, sent before the shell is up). */
  tail?: string;
  /** A control code cut off at the end of the last output, read together with the next. */
  carry?: string;
}

/**
 * After output that ends like a prompt ("PS C:\x> ", "C:\x>", "$ "), types after TYPE_QUIET of quiet; after other text
 * (a profile still loading) only after TYPE_SLOW; and in any case after TYPE_MAX.
 */
const TYPE_QUIET = 250;
const TYPE_SLOW = 2500;
const TYPE_MAX = 15000;
/** Complete control codes (ESC [ ... letter, ESC ] ... BEL or ST, ESC and one letter), and one cut off at the end. */
const CONTROL = /\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b[@-_]/g;
const CUT_CONTROL = /\x1b(\][^\x07\x1b]*|\[[0-9;?]*[ -\/]*)?$/;
const PROMPT_END = /[>$#%]$/;

const SCROLLBACK = 256 * 1024;
const MAX_TERMS = 8;
/** Letters sent to a shell at a time. */
const INPUT_PART = 64 * 1024;

export class Terminals {
  private terms = new Map<string, Term>();
  private host?: Promise<string | undefined>;
  private count = 0;

  constructor(
    private dataDir: string,
    private emit: (ev: Record<string, unknown>) => void,
  ) {}

  /** The shells on this computer, in the order offered. */
  shells(): ShellInfo[] {
    const out: ShellInfo[] = [{ id: 'powershell', name: 'PowerShell' }];
    if (which('pwsh')) out.push({ id: 'pwsh', name: 'PowerShell 7' });
    out.push({ id: 'cmd', name: '명령 프롬프트' });
    if (gitBash()) out.push({ id: 'bash', name: 'Git Bash' });
    return out;
  }

  /** The pseudo console host, or undefined when this computer can't run one (then the tab falls back to commands). */
  hostExe(): Promise<string | undefined> {
    this.host ??= this.findHost().catch(() => undefined);
    return this.host;
  }

  private async findHost(): Promise<string | undefined> {
    const root = getAppRoot();
    if (!root || process.platform !== 'win32') return undefined;
    // An installed copy has it in app\bin (app\ is swapped on every update; window\ only when the window changed).
    const installed = path.join(root, 'bin', 'Ai-De.Pty.exe');
    if (existsSync(installed)) return installed;
    const src = path.join(root, 'installer', 'Pty.cs');
    const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    if (!existsSync(src) || !existsSync(csc)) return undefined;
    const hash = createHash('sha256').update(readFileSync(src)).digest('hex').slice(0, 12);
    const dir = path.join(this.dataDir, 'bin');
    const exe = path.join(dir, `Ai-De.Pty-${hash}.exe`);
    if (existsSync(exe)) return exe;
    mkdirSync(dir, { recursive: true });
    const r = await run(csc, ['/nologo', '/codepage:65001', '/target:exe', '/optimize+', `/out:${exe}`, src], root, 120000);
    if (r.code !== 0 || !existsSync(exe)) throw new Error(`터미널 도우미를 만들지 못했어요: ${(r.stdout + r.stderr).trim().slice(0, 500)}`);
    return exe;
  }

  list(): { info: TermInfo; data: string }[] {
    return [...this.terms.values()].map((t) => ({ info: t.info, data: t.chunks.join('') + t.pending }));
  }

  async open(
    cwd: string,
    shellId: string,
    cols: number,
    rows: number,
    opts: { label?: string; command?: string; taskId?: string; env?: Record<string, string> } = {},
  ): Promise<TermInfo> {
    if ([...this.terms.values()].filter((t) => t.info.alive).length >= MAX_TERMS) throw new Error(`터미널은 ${MAX_TERMS}개까지 열 수 있어요`);
    const exe = await this.hostExe();
    if (!exe) throw new Error('이 컴퓨터에서는 터미널을 열 수 없어요 (Windows 10 1809 이상과 .NET Framework 4가 필요해요)');
    const shell = this.shells().find((s) => s.id === shellId) ?? this.shells()[0];
    const id = randomUUID().slice(0, 8);
    const proc = spawn(exe, [String(clamp(cols, 2, 1000, 80)), String(clamp(rows, 1, 500, 24)), cwd, commandLine(shell.id)], {
      cwd,
      windowsHide: true,
      // The shell inherits the host's environment.
      env: { ...cleanEnv(), ...opts.env },
    }) as ChildProcessWithoutNullStreams;
    const info: TermInfo = { id, shell: shell.id, title: `${shell.name} ${++this.count}${opts.label ? ` · ${opts.label}` : ''}`, cwd, alive: true, taskId: opts.taskId, command: opts.command?.trim() || undefined };
    const lines = (opts.command ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const t: Term = { info, proc, decoder: new StringDecoder('utf8'), chunks: [], size: 0, pending: '', typeLater: lines.length ? lines.map((l) => l + '\r').join('') : undefined };
    this.terms.set(id, t);
    if (t.typeLater) t.typeMax = setTimeout(() => this.typeNow(t), TYPE_MAX);
    proc.stdout.on('data', (d: Buffer) => this.out(t, t.decoder.write(d)));
    let err = '';
    proc.stderr.on('data', (d: Buffer) => {
      err = (err + d.toString('utf8')).replace(/^programs (\d+)\r?\n/gm, (_, n) => {
        t.counted?.(Number(n));
        return '';
      });
    });
    proc.stdin.on('error', () => undefined);
    proc.on('error', (e) => this.out(t, `\r\n[터미널을 시작하지 못했어요: ${e.message}]\r\n`));
    proc.on('close', (code) => {
      clearTimeout(t.typeTimer);
      clearTimeout(t.typeMax);
      t.typeLater = undefined;
      this.out(t, t.decoder.end() + (err.trim() ? `\r\n${err.trim().replace(/\n/g, '\r\n')}` : ''));
      this.flush(t);
      t.info.alive = false;
      t.info.code = code ?? undefined;
      this.emit({ type: 'pty-exit', id, code });
      this.emitList();
    });
    this.emitList();
    return info;
  }

  /** The open terminals where a command is running, as opposed to a shell waiting at its prompt. */
  async running(): Promise<TermInfo[]> {
    const open = [...this.terms.values()].filter((t) => t.info.alive);
    const busy = await Promise.all(open.map((t) => this.programs(t).then((n) => n === undefined || n > (t.info.shell === 'bash' ? 2 : 1))));
    return open.filter((_, i) => busy[i]).map((t) => t.info);
  }

  /** How many programs run in a terminal, its shell included (Git Bash is two). Undefined without an answer. */
  private programs(t: Term): Promise<number | undefined> {
    return new Promise((resolve) => {
      const late = setTimeout(() => resolve(undefined), 2000);
      t.counted = (n) => {
        clearTimeout(late);
        resolve(n);
      };
      t.proc.stdin.write(frame(2, Buffer.alloc(0)));
    });
  }

  private out(t: Term, s: string): void {
    if (!s) return;
    if (t.typeLater) {
      // Control codes don't count: the prompt is text. One cut in two by the pipe waits for its other half.
      const raw = (t.carry ?? '') + s;
      const cut = raw.match(CUT_CONTROL);
      // A title that never ends is not waited for.
      t.carry = cut && cut[0].length < 1024 ? cut[0] : undefined;
      const text = (cut ? raw.slice(0, raw.length - cut[0].length) : raw).replace(CONTROL, '');
      t.tail = ((t.tail ?? '') + text).slice(-300);
      const line = (t.tail.split(/[\r\n]/).pop() ?? '').trimEnd();
      if (/[^\s]/.test(t.tail)) {
        clearTimeout(t.typeTimer);
        t.typeTimer = setTimeout(() => this.typeNow(t), PROMPT_END.test(line) ? TYPE_QUIET : TYPE_SLOW);
      }
    }
    t.pending += s;
    t.timer ??= setTimeout(() => this.flush(t), 16);
  }

  private typeNow(t: Term): void {
    clearTimeout(t.typeTimer);
    clearTimeout(t.typeMax);
    t.tail = t.carry = undefined;
    const c = t.typeLater;
    t.typeLater = undefined;
    if (c && t.info.alive) this.input(t.info.id, c);
  }

  /** Output goes out in small batches, and is kept for windows that connect later. */
  private flush(t: Term): void {
    if (t.timer) clearTimeout(t.timer);
    t.timer = undefined;
    if (!t.pending) return;
    const data = t.pending;
    t.pending = '';
    t.chunks.push(data);
    t.size += data.length;
    while (t.size > SCROLLBACK && t.chunks.length > 1) t.size -= t.chunks.shift()!.length;
    this.emit({ type: 'pty-data', id: t.info.id, data });
  }

  input(id: string, data: string): void {
    const t = this.terms.get(id);
    if (!t?.info.alive || !data) return;
    // In parts: the terminal host takes a part over 1MB for a broken pipe and ends, shell and all.
    for (let at = 0; at < data.length; ) {
      let end = Math.min(at + INPUT_PART, data.length);
      // Never between the two halves of an emoji.
      if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
      t.proc.stdin.write(frame(0, Buffer.from(data.slice(at, end), 'utf8')));
      at = end;
    }
  }

  resize(id: string, cols: number, rows: number): void {
    const t = this.terms.get(id);
    if (!t?.info.alive) return;
    const b = Buffer.alloc(4);
    b.writeUInt16LE(clamp(cols, 2, 1000, 80), 0);
    b.writeUInt16LE(clamp(rows, 1, 500, 24), 2);
    t.proc.stdin.write(frame(1, b));
  }

  /** Ends the shell and everything it started, and forgets the terminal. */
  async close(id: string): Promise<void> {
    const t = this.terms.get(id);
    if (!t) return;
    this.terms.delete(id);
    if (t.info.alive) {
      // Closing stdin makes the host end its job; the tree kill is for a host that doesn't answer.
      t.proc.stdin.end();
      const done = new Promise<void>((r) => t.proc.once('close', () => r()));
      const late = setTimeout(() => void killTree(t.proc.pid), 1500);
      await Promise.race([done, new Promise((r) => setTimeout(r, 3000))]);
      clearTimeout(late);
    }
    this.emitList();
  }

  /** Closes the terminals sitting in a folder or below it (a task folder about to be deleted). */
  async closeWithin(dir: string): Promise<void> {
    const inside = [...this.terms.values()].filter((t) => !leaves(path.relative(dir, t.info.cwd)));
    await Promise.all(inside.map((t) => this.close(t.info.id)));
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.terms.keys()].map((id) => this.close(id)));
  }

  private emitList(): void {
    this.emit({ type: 'pty-list', list: [...this.terms.values()].map((t) => t.info) });
  }
}

function frame(type: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function clamp(n: number, lo: number, hi: number, dflt: number): number {
  const v = Math.round(Number(n));
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : dflt;
}

function gitBash(): string | undefined {
  // git.exe sits in Git\cmd or Git\mingw64\bin; bash.exe in Git\bin.
  const git = which('git');
  const roots = [process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git')];
  for (let d = git && path.dirname(git), i = 0; d && i < 3; d = path.dirname(d), i++) roots.unshift(d);
  for (const r of roots) {
    const bash = r && path.join(r, 'bin', 'bash.exe');
    if (bash && existsSync(bash)) return bash;
  }
  return undefined;
}

const q = (p: string) => (/\s/.test(p) ? `"${p}"` : p);

/**
 * A PowerShell line that runs a program with its arguments as they are: each one single-quoted, with every character
 * PowerShell reads as a single quote (', and ‘ ’ ‚ ‛) doubled. The line is typed into the shell, so a control character
 * (a line break would end the command there, a tab would complete) is refused.
 */
export function psCall(file: string, args: string[]): string {
  const lit = (x: string) => {
    if (/[\x00-\x1f\x7f]/.test(x)) throw new Error(`명령에 줄바꿈이나 제어 문자가 있어서 터미널에서 실행하지 않아요: ${JSON.stringify(x).slice(0, 200)}`);
    return `'${x.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;
  };
  return `& ${[file, ...args].map(lit).join(' ')}`;
}

function commandLine(shell: string): string {
  if (shell === 'pwsh') return `${q(which('pwsh')!)} -NoLogo`;
  // Full paths: the host starts the shell by this line from the project folder, where a cmd.exe or powershell.exe of the
  // project's own would otherwise come first.
  if (shell === 'cmd') return q(programPath('cmd.exe'));
  if (shell === 'bash') return `${q(gitBash()!)} --login -i`;
  return `${q(programPath('powershell.exe'))} -NoLogo`;
}
