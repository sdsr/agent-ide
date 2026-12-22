// Tools for API-connected agents (they have no built-in tools). Paths are confined to the working folder.
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Worker } from 'node:worker_threads';
import { oneLine } from './command';
import { isGitName, leaves } from './paths';
import { killTree, onEnded, programPath } from './proc';
import { cp949Codes, decodeText, encodeText } from './textfile';

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  kind: 'read' | 'search' | 'edit' | 'execute';
}

export interface ToolCtx {
  cwd: string;
  canWrite: boolean;
  /** Ask the room for permission; resolves true when allowed. */
  /** `about`: what the model says a command is for. */
  ask(kind: 'edit' | 'execute', title: string, detail: string, about?: string): Promise<boolean>;
  signal?: AbortSignal;
  /** Aborted when the agent becomes an advisor: a command still running ends then, the turn goes on. */
  writes?: AbortSignal;
  /** For tests: a shorter search_text limit. */
  searchTimeoutMs?: number;
}

export interface ToolResult {
  ok: boolean;
  output: string;
}

const obj = (props: Record<string, unknown>, required: string[]) => ({ type: 'object', properties: props, required, additionalProperties: false });

export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'list_files',
    kind: 'read',
    description: 'List files and folders under a path in the working folder (folders end with /). Skips .git and node_modules.',
    parameters: obj({ path: { type: 'string', description: 'Relative path, default "."' }, depth: { type: 'integer', description: '1-4, default 2' } }, []),
  },
  {
    name: 'read_file',
    kind: 'read',
    description: 'Read a text file with line numbers.',
    parameters: obj(
      { path: { type: 'string' }, offset: { type: 'integer', description: 'First line (1-based)' }, limit: { type: 'integer', description: 'Max lines, default 400' } },
      ['path'],
    ),
  },
  {
    name: 'search_text',
    kind: 'search',
    description: 'Search file contents with a regular expression. Returns file:line: text matches.',
    parameters: obj({ pattern: { type: 'string' }, path: { type: 'string', description: 'Relative folder, default "."' } }, ['pattern']),
  },
  {
    name: 'write_file',
    kind: 'edit',
    description: 'Create or overwrite a text file. Needs edit permission.',
    parameters: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
  },
  {
    name: 'edit_file',
    kind: 'edit',
    description: 'Replace one exact occurrence of old_text with new_text in a file. Needs edit permission.',
    parameters: obj({ path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, ['path', 'old_text', 'new_text']),
  },
  {
    name: 'run_command',
    kind: 'execute',
    description: 'Run a PowerShell command in the working folder and return its output. Needs permission.',
    parameters: obj({ command: { type: 'string' }, description: { type: 'string', description: "What the command is for, in a few plain words, in the user's language. The user sees it when asked for permission." }, timeout_sec: { type: 'integer', description: 'Default 120, max 600' } }, ['command']),
  },
];

const SKIP = new Set(['.git', 'node_modules']);

function safePath(cwd: string, p: unknown): string {
  const rel = typeof p === 'string' && p.trim() ? p.trim() : '.';
  const abs = path.resolve(cwd, rel);
  const r = path.relative(cwd, abs);
  if (leaves(r)) throw new Error(`작업 폴더 밖 경로는 쓸 수 없어: ${rel}`);
  return abs;
}

/**
 * A path to read or list: inside the working folder by its letters and on disk, so a link or junction in the project
 * can't hand an agent files from elsewhere (reads need no permission). One that isn't there fails when it is read.
 */
async function readablePath(cwd: string, p: unknown): Promise<string> {
  const abs = safePath(cwd, p);
  const real = await fs.realpath(abs).catch(() => null);
  if (real === null) return abs;
  const realCwd = await fs.realpath(cwd).catch(() => cwd);
  if (leaves(path.relative(realCwd, real))) throw new Error(`작업 폴더 밖을 가리키는 링크라 읽을 수 없어: ${String(p)}`);
  return abs;
}

/**
 * Where a write really lands, for write_file/edit_file. Writes into .git (hooks, config) would run code on the next git
 * command, and edits are auto-approved, so they are refused. The nearest existing folder is resolved on disk, which also
 * catches 8.3 short names (GIT~1) and links that point outside the working folder.
 */
async function writablePath(cwd: string, p: unknown): Promise<string> {
  const abs = safePath(cwd, p);
  const rel = path.relative(cwd, abs);
  if (rel.split(/[\\/]+/).some(isGitName)) throw new Error('.git 폴더 안은 쓸 수 없어');
  let base = abs;
  const rest: string[] = [];
  // lstat, not stat: a link to a place that doesn't exist yet is still there, and writing through it would create its
  // target wherever it points (.git/hooks, outside the folder).
  while (!(await fs.lstat(base).then(() => true, () => false))) {
    const up = path.dirname(base);
    if (up === base) break;
    rest.unshift(path.basename(base));
    base = up;
  }
  const realCwd = await fs.realpath(cwd).catch(() => cwd);
  const realBase = await fs.realpath(base).catch(() => null);
  if (realBase === null) throw new Error(`없는 곳을 가리키는 링크라 쓸 수 없어: ${String(p)}`);
  const real = path.join(realBase, ...rest);
  const r = path.relative(realCwd, real);
  if (leaves(r)) throw new Error(`작업 폴더 밖으로 이어진 경로라 쓸 수 없어: ${String(p)}`);
  if (r.split(/[\\/]+/).some(isGitName)) throw new Error('.git 폴더 안은 쓸 수 없어');
  return abs;
}

async function walk(dir: string, depth: number, out: string[], base: string, limit: number): Promise<void> {
  if (out.length >= limit) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= limit) return;
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    const rel = path.relative(base, full).replace(/\\/g, '/');
    // A link or junction is shown, not followed: it may lead out of the folder.
    if (e.isSymbolicLink()) {
      out.push(rel + ' (링크)');
      continue;
    }
    if (e.isDirectory()) {
      out.push(rel + '/');
      if (depth > 1) await walk(full, depth - 1, out, base, limit);
    } else out.push(rel);
  }
}

/** search_text gives up after this; it runs in a worker, so a slow pattern holds up only the agent that asked. */
export const SEARCH_TIMEOUT_MS = 60000;

// The search, run in a worker thread: a pattern like (a+)+$ can run for minutes on one line, and on the server's own
// thread that froze every window and the stop button with it.
const SEARCH_SRC = `
const { parentPort, workerData: w } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const { isUtf8 } = require('node:buffer');
const re = new RegExp(w.pattern, 'i');
// The same as textfile's decodeCp949, with its table.
function cp949(b) {
  let s = '';
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    const code = c > 0x80 && c < 0xff && b[i + 1] >= 0x41 && b[i + 1] < 0xff ? w.cp949[(c - 0x81) * 190 + b[i + 1] - 0x41] : 0;
    if (code) i++;
    s += String.fromCharCode(c < 0x80 ? c : code || 0xfffd);
  }
  return s;
}
const skip = new Set(w.skip);
const hits = [];
function walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (hits.length >= w.max) return;
    if (skip.has(e.name)) continue;
    // Links and junctions are not followed: they may lead out of the folder.
    if (e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { walk(full); continue; }
    let buf;
    try {
      if (fs.statSync(full).size > 1000000) continue;
      buf = fs.readFileSync(full);
    } catch { continue; }
    if (buf.subarray(0, 8000).includes(0)) continue;
    const lines = (isUtf8(buf) ? buf.toString('utf8') : cp949(buf)).split(/\\r?\\n/);
    for (let i = 0; i < lines.length && hits.length < w.max; i++) {
      if (re.test(lines[i])) hits.push(path.relative(w.cwd, full).replace(/\\\\/g, '/') + ':' + (i + 1) + ': ' + lines[i].slice(0, 300));
    }
  }
}
walk(w.dir);
parentPort.postMessage(hits);
`;

function searchText(dir: string, pattern: string, cwd: string, signal?: AbortSignal, timeoutMs = SEARCH_TIMEOUT_MS): Promise<string[]> {
  new RegExp(pattern, 'i'); // a broken pattern fails here, with the engine's own message
  return new Promise((resolve, reject) => {
    const worker = new Worker(SEARCH_SRC, { eval: true, workerData: { dir, pattern, cwd, skip: [...SKIP], max: 100, cp949: cp949Codes() } });
    let done = false;
    const finish = (settle: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      settle();
    };
    const timer = setTimeout(
      () => finish(() => reject(new Error(`검색이 ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않아서 멈췄어. 정규식을 더 단순하게 바꿔 줘 (예: (a+)+ 같은 중첩 반복 없이).`))),
      timeoutMs,
    );
    const onAbort = () => finish(() => reject(new Error('중단됐어')));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (hits: string[]) => finish(() => resolve(hits)));
    worker.once('error', (e) => finish(() => reject(e)));
    worker.once('exit', (code) => finish(() => reject(new Error(`검색이 끝나지 못했어 (코드 ${code})`))));
  });
}

function runPowerShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal, writes?: AbortSignal): Promise<ToolResult> {
  if (signal?.aborted) return Promise.resolve({ ok: false, output: '취소됨' });
  return new Promise((resolve) => {
    // No input: a command that asks for some ends at once instead of waiting out its time.
    const child = spawn(programPath('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    // Each with its own decoder: a letter cut in two between chunks is put together again.
    const add = (dec: StringDecoder) => (d: Buffer) => {
      out += dec.write(d);
      if (out.length > 200_000) out = out.slice(-100_000);
    };
    child.stdout.on('data', add(new StringDecoder('utf8')));
    child.stderr.on('data', add(new StringDecoder('utf8')));
    const stop = () => void killTree(child.pid);
    const demoted = () => {
      out += '\n[역할이 의견만으로 바뀌어서 종료]';
      stop();
    };
    const timer = setTimeout(() => {
      out += `\n[${Math.round(timeoutMs / 1000)}초 시간 초과로 종료]`;
      stop();
    }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    writes?.addEventListener('abort', demoted, { once: true });
    onEnded(child, (code, left) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      writes?.removeEventListener('abort', demoted);
      const text = out.length > 20_000 ? '…(앞부분 생략)\n' + out.slice(-20_000) : out;
      resolve({ ok: code === 0, output: `${text.trim()}\n[종료 코드 ${code}]${left ? ' [이 명령이 켠 프로그램은 계속 돌고 있어. 그 출력은 더 안 보여]' : ''}` });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, output: `실행 실패: ${e.message}` });
    });
  });
}

const cp949Refusal = 'CP949로 저장된 파일인데 새 내용에 CP949에 없는 글자(이모지 등)가 있어서 쓰지 않았어. 그 글자를 빼고 다시 해 줘';

export function describeCall(name: string, args: any): string {
  switch (name) {
    case 'list_files':
      return `목록 ${args?.path ?? '.'}`;
    case 'read_file':
      return `읽기 ${args?.path ?? ''}`;
    case 'search_text':
      return `검색 /${args?.pattern ?? ''}/`;
    case 'write_file':
      return `쓰기 ${args?.path ?? ''}`;
    case 'edit_file':
      return `수정 ${args?.path ?? ''}`;
    case 'run_command':
      return `실행 ${String(args?.command ?? '').slice(0, 80)}`;
    default:
      return name;
  }
}

export async function runTool(name: string, args: any, ctx: ToolCtx): Promise<ToolResult> {
  const def = TOOL_DEFS.find((d) => d.name === name);
  if (!def) return { ok: false, output: `알 수 없는 도구: ${name}` };
  const advisorOnly = { ok: false, output: '거부됨: 지금 역할(자문)에서는 파일 수정과 명령 실행을 할 수 없어. 의견만 내 줘.' };
  /** Asks, and looks once more: the turn may have been stopped, or the role changed, while the question was up. */
  const refusal = async (kind: 'edit' | 'execute', title: string, detail: string, about?: string): Promise<ToolResult | undefined> => {
    if (!(await ctx.ask(kind, title, detail, about))) return { ok: false, output: '사용자가 거부했어' };
    if (ctx.signal?.aborted) return { ok: false, output: '취소됨' };
    return ctx.canWrite ? undefined : advisorOnly;
  };
  try {
    if ((def.kind === 'edit' || def.kind === 'execute') && !ctx.canWrite) return advisorOnly;
    switch (name) {
      case 'list_files': {
        const dir = await readablePath(ctx.cwd, args?.path);
        const depth = Math.min(4, Math.max(1, Number(args?.depth) || 2));
        const out: string[] = [];
        await walk(dir, depth, out, dir, 400);
        return { ok: true, output: out.join('\n') + (out.length >= 400 ? '\n…(400개에서 자름)' : '') || '(비어 있음)' };
      }
      case 'read_file': {
        const file = await readablePath(ctx.cwd, args?.path);
        const bytes = await fs.readFile(file);
        const text = decodeText(bytes)?.text ?? bytes.toString('utf8');
        const lines = text.split(/\r?\n/);
        const start = Math.max(1, Number(args?.offset) || 1);
        const limit = Math.min(2000, Math.max(1, Number(args?.limit) || 400));
        const slice = lines.slice(start - 1, start - 1 + limit).map((l, i) => `${start + i}\t${l}`);
        let out = slice.join('\n');
        if (out.length > 100_000) out = out.slice(0, 100_000) + '\n…(100KB에서 자름)';
        if (start - 1 + limit < lines.length) out += `\n…(전체 ${lines.length}줄 중 ${start}-${start - 1 + limit}줄)`;
        return { ok: true, output: out };
      }
      case 'search_text': {
        const dir = await readablePath(ctx.cwd, args?.path);
        const hits = await searchText(dir, String(args?.pattern ?? ''), ctx.cwd, ctx.signal, ctx.searchTimeoutMs);
        return { ok: true, output: hits.join('\n') || '(일치 없음)' };
      }
      case 'write_file': {
        const file = await writablePath(ctx.cwd, args?.path);
        const content = String(args?.content ?? '');
        const no = await refusal('edit', `쓰기 ${path.relative(ctx.cwd, file)}`, content.slice(0, 4000));
        if (no) return no;
        // A file already there keeps its encoding.
        const had = await fs.readFile(file).then(decodeText, () => undefined);
        const bytes = encodeText(content, had?.encoding ?? 'utf8');
        if (!bytes) return { ok: false, output: cp949Refusal };
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, bytes);
        return { ok: true, output: `썼어: ${path.relative(ctx.cwd, file)} (${content.length}자)` };
      }
      case 'edit_file': {
        const file = await writablePath(ctx.cwd, args?.path);
        const oldText = String(args?.old_text ?? '');
        const newText = String(args?.new_text ?? '');
        // read_file shows lines without their \r, so in a CRLF file the model's lines come with LF: matched and written as
        // CRLF, so the file keeps one kind of line break.
        const locate = (text: string) => {
          const asFile = (s: string) => (text.includes('\r\n') ? s.replace(/\r?\n/g, '\r\n') : s);
          let find = oldText;
          let count = find ? text.split(find).length - 1 : 0;
          if (count === 0 && find.includes('\n') && asFile(find) !== find) {
            find = asFile(find);
            count = text.split(find).length - 1;
          }
          return { find, put: asFile(newText), count };
        };
        const read = async () => {
          const f = decodeText(await fs.readFile(file));
          if (!f) throw new Error('UTF-8도 CP949도 아닌 파일이라 고치면 내용이 깨져. 고치지 않았어');
          return f;
        };
        const before = locate((await read()).text);
        if (before.count !== 1) return { ok: false, output: `old_text가 정확히 한 번 나와야 해 (지금 ${before.count}번)` };
        const no = await refusal('edit', `수정 ${path.relative(ctx.cwd, file)}`, `- ${oldText.slice(0, 1500)}\n+ ${newText.slice(0, 1500)}`);
        if (no) return no;
        // Read again: the file may have changed while the user was deciding.
        const { text, encoding } = await read();
        const at = locate(text);
        if (at.count !== 1) return { ok: false, output: `기다리는 사이에 파일이 바뀌어서 old_text가 이제 ${at.count}번 나와. 다시 읽고 고쳐 줘.` };
        // Written in the encoding it has: as UTF-8, every Korean letter of a CP949 file would be lost.
        const bytes = encodeText(text.replace(at.find, () => at.put), encoding);
        if (!bytes) return { ok: false, output: cp949Refusal };
        await fs.writeFile(file, bytes);
        return { ok: true, output: `수정했어: ${path.relative(ctx.cwd, file)}` };
      }
      case 'run_command': {
        const command = String(args?.command ?? '');
        if (!command.trim()) return { ok: false, output: '명령이 비어 있어' };
        const no = await refusal('execute', command.slice(0, 200), command, typeof args?.description === 'string' ? oneLine(args.description) || undefined : undefined);
        if (no) return no;
        const timeout = Math.min(600, Math.max(5, Number(args?.timeout_sec) || 120)) * 1000;
        return await runPowerShell(command, ctx.cwd, timeout, ctx.signal, ctx.writes);
      }
    }
    return { ok: false, output: '구현되지 않은 도구' };
  } catch (e: any) {
    return { ok: false, output: `오류: ${e?.message ?? e}` };
  }
}
