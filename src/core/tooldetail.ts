// Readable details of an agent's tool calls: what went in, what came out, and what an edit changed.
import type { ToolDetail, ToolEvent } from './types';

export const MAX_INPUT = 4000;
export const MAX_OUTPUT = 6000;
export const MAX_DIFF = 6000;
const MAX_DIFFS = 4;
const MAX_EDITS = 6;
/** Stands for output that only the agent's own terminal has. */
export const IN_TERMINAL = '(터미널 출력은 에이전트 쪽 터미널에 있어요)';

export function cap(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + `\n… (${text.length - max}자 더 있음)` : text;
}

function lines(text: string): string[] {
  if (!text) return [];
  const out = text.replace(/\r\n/g, '\n').split('\n');
  if (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

/** Lines added and removed between two texts, counted as multisets (close to a real diff, and cheap on big files). */
export function lineCounts(oldText: string, newText: string): { added: number; removed: number } {
  const left = new Map<string, number>();
  for (const l of lines(oldText)) left.set(l, (left.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of lines(newText)) {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of left.values()) removed += n;
  return { added, removed };
}

/** The changed middle of a file with three lines of context around it, in unified diff style. */
export function shortDiff(oldText: string, newText: string): string {
  const a = lines(oldText);
  const b = lines(newText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ctx = 3;
  const from = Math.max(0, head - ctx);
  const out: string[] = [`@@ ${from + 1}번째 줄부터 @@`];
  for (let i = from; i < head; i++) out.push(' ' + a[i]);
  for (let i = head; i < a.length - tail; i++) out.push('-' + a[i]);
  for (let i = head; i < b.length - tail; i++) out.push('+' + b[i]);
  for (let i = b.length - tail; i < Math.min(b.length, b.length - tail + ctx); i++) out.push(' ' + b[i]);
  return cap(out.join('\n'), MAX_DIFF);
}

/** Shows a tool's raw input readably: multi-line strings keep real line breaks instead of JSON escapes. */
export function formatRawInput(raw: unknown, max = 4000): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return cap(JSON.stringify(raw, null, 2) ?? '', max);
  const parts: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') parts.push(v.includes('\n') ? `${k}:\n${v}` : `${k}: ${v}`);
    else parts.push(`${k}: ${JSON.stringify(v)}`);
  }
  return cap(parts.join('\n'), max);
}

function textOfOutput(raw: unknown): string {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw.map(textOfOutput).filter(Boolean).join('\n');
  if (typeof raw === 'object') {
    const o = raw as any;
    // Its picture is kept apart (imagesOf); here it is only named.
    if (o.type === 'image') return '[이미지]';
    if (typeof o.text === 'string') return o.text;
    if (typeof o.output === 'string') return o.output;
    if (typeof o.stdout === 'string') return [o.stdout, typeof o.stderr === 'string' ? o.stderr : ''].filter(Boolean).join('\n');
    if (o.content !== undefined) return textOfOutput(o.content);
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return '';
    }
  }
  return String(raw);
}

/** The command a tool ran, or the first path it names: a one-line hint under its title. */
function briefOf(rawInput: any, paths: string[]): string | undefined {
  const cmd = rawInput && typeof rawInput === 'object' ? (rawInput.command ?? rawInput.cmd ?? rawInput.CommandLine) : undefined;
  let s = typeof cmd === 'string' ? cmd : Array.isArray(cmd) ? cmd.join(' ') : paths[0];
  if (!s) {
    const p = rawInput && typeof rawInput === 'object' ? (rawInput.file_path ?? rawInput.path ?? rawInput.pattern ?? rawInput.url ?? rawInput.query) : undefined;
    if (typeof p === 'string') s = p;
  }
  if (!s) return undefined;
  const first = s.split(/\r?\n/)[0];
  return first.length > 160 ? first.slice(0, 160) + '…' : first + (s.includes('\n') ? ' …' : '');
}

/** The pictures in a block: ACP's and MCP's {type: image, data}, and the Anthropic API's {type: image, source: {data}}. */
function imageData(o: any): string | undefined {
  if (!o || typeof o !== 'object' || o.type !== 'image') return undefined;
  const d = typeof o.data === 'string' ? o.data : o.source?.type === 'base64' && typeof o.source.data === 'string' ? o.source.data : undefined;
  return d && d.length > 32 ? d : undefined;
}

/** Base64 images in an ACP tool update: in its content, and in its raw output (an MCP tool's result as the agent passed it). */
export function imagesOf(u: any): string[] {
  const out: string[] = [];
  const add = (d?: string) => d && !out.includes(d) && out.push(d);
  for (const c of Array.isArray(u?.content) ? u.content : []) if (c?.type === 'content') add(imageData(c.content));
  const walk = (v: any, depth: number) => {
    if (!v || typeof v !== 'object' || depth > 4 || out.length >= 8) return;
    const d = imageData(v);
    if (d) return add(d);
    for (const x of Array.isArray(v) ? v.slice(0, 50) : Object.values(v).slice(0, 50)) walk(x, depth + 1);
  };
  walk(u?.rawOutput, 0);
  return out.slice(0, 8);
}

/**
 * Folds an ACP tool_call / tool_call_update into what the room keeps. Updates carry only what changed, so the
 * previous event and detail fill the gaps.
 */
export function acpToolUpdate(u: any, prev?: ToolEvent, prevDetail?: ToolDetail): { event: Partial<ToolEvent>; detail: ToolDetail } {
  const detail: ToolDetail = { ...(prevDetail ?? {}) };
  const raw = u.rawInput ?? u.args;
  if (raw !== undefined && raw !== null && !(typeof raw === 'object' && !Array.isArray(raw) && !Object.keys(raw).length)) detail.input = formatRawInput(raw, MAX_INPUT);
  const paths: string[] = Array.isArray(u.locations) ? u.locations.map((l: any) => String(l?.path ?? '')).filter(Boolean) : [];
  let edits = prev?.edits;
  if (Array.isArray(u.content)) {
    const texts: string[] = [];
    const diffs: { path: string; text: string }[] = [];
    const counts: { path: string; added: number; removed: number }[] = [];
    for (const c of u.content) {
      if (c?.type === 'content') {
        const t = c.content?.type === 'text' ? String(c.content.text ?? '') : c.content?.type === 'image' ? '[이미지]' : c.content?.type ? `[${c.content.type}]` : '';
        if (t) texts.push(t);
      } else if (c?.type === 'diff' && typeof c.path === 'string') {
        const oldText = typeof c.oldText === 'string' ? c.oldText : '';
        const newText = typeof c.newText === 'string' ? c.newText : '';
        if (!paths.includes(c.path)) paths.push(c.path);
        if (counts.length < MAX_EDITS) counts.push({ path: c.path, ...lineCounts(oldText, newText) });
        if (diffs.length < MAX_DIFFS) diffs.push({ path: c.path, text: shortDiff(oldText, newText) });
      } else if (c?.type === 'terminal') {
        texts.push(IN_TERMINAL);
      }
    }
    if (texts.length) detail.output = cap(texts.join('\n'), MAX_OUTPUT);
    if (diffs.length) detail.diffs = diffs;
    if (counts.length) edits = counts;
  }
  if (!detail.output && u.rawOutput !== undefined && u.rawOutput !== null) {
    const t = textOfOutput(u.rawOutput);
    if (t) detail.output = cap(t, MAX_OUTPUT);
  }
  const event: Partial<ToolEvent> = {};
  const brief = briefOf(raw, paths) ?? prev?.brief;
  if (brief) event.brief = brief;
  if (edits?.length) event.edits = edits;
  if (detail.input || detail.output || detail.diffs?.length || detail.images?.length) event.hasDetail = true;
  return { event, detail };
}
