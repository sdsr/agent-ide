// The app's log, in logs\ of the data folder. The installed server is a hidden program, so what it prints goes nowhere;
// this keeps what is needed to find the cause of a problem afterwards. app.log (3MB with its older parts) holds what
// happened and what failed, never what was said: no messages, file contents or request bodies. agents.log (2MB) holds
// what the agents' programs print. Keys, addresses' queries, mail addresses and the user's folder are taken out before a
// line is written.
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE_BYTES = 1024 * 1024;
const ENTRY_CHARS = 4000;
const AGENT_CHARS = 1000;
const CUT = 1000;
const FLUSH_MS = 500;
const QUEUE = 2000;
/** A minute's lines of one agent, and of one kind: something that repeats without end must not push the rest out. */
const AGENT_LINES = 120;
const KIND_LINES = 300;
const TOO_MANY = '… 너무 많아서 이번 1분 동안은 더 적지 않아요';

const HIDDEN = '(가림)';
const PATTERNS: [RegExp, string][] = [
  // It quotes the text it couldn't read.
  [/(Unexpected (?:token|non-whitespace|end|string|number)\b)[^\n]*? is not valid JSON/g, '$1 … is not valid JSON'],
  // An address's query may hold a login code or a token.
  [/(\bhttps?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, `$1?${HIDDEN}`],
  [/([?&#](?:t|code|state|key|sig|token|access_token)=)[^\s&"'<>]{4,}/gi, `$1${HIDDEN}`],
  [/\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@:"']{1,200}:[^\s/@"']{1,200}@/gi, `$1${HIDDEN}@`],
  [/\b(?:sk|pk|rk|gsk|xai|tvly|hf|glpat|npm)[-_][A-Za-z0-9_-]{12,}/g, HIDDEN],
  [/\b(?:gh[a-z]_|github_pat_)[A-Za-z0-9_]{12,}/g, HIDDEN],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, HIDDEN],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g, HIDDEN],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  [/((?:api[-_ ]?key|access[-_ ]?key|token|secret|password|passwd|authorization|cookie)["']?\s{0,3}[:=]\s{0,3}["']?)(?!\(가림\)|Bearer |Basic )[^\s"',;&]{6,}/gi, `$1${HIDDEN}`],
  [/[\w.+-]{1,64}@(?:[\w-]{1,63}\.){1,5}[A-Za-z]{2,24}\b/g, '(메일)'],
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A folder as it may be written: either slash, doubled in JSON, or as in an address (a stack trace's file:///C:/%ED%99%8D…). */
const folderPattern = (dir: string) => {
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  const name = (s: string) => (encodeURIComponent(s) === s ? escape(s) : `(?:${escape(s)}|${escape(encodeURI(s))}|${escape(encodeURIComponent(s))})`);
  return new RegExp(parts.map(name).join('(?:[\\\\/]|%5C|%2F){1,2}') + '(?![\\w-])', 'gi');
};

/** Takes out what must not end up in a log or a report. `known`: secret values to look for as they are. */
export function hideSecrets(text: string, known: string[] = [], home = os.homedir()): string {
  let s = text;
  for (const k of known) if (k.length >= 8) s = s.split(k).join(HIDDEN);
  for (const [re, to] of PATTERNS) s = s.replace(re, to);
  return home.length > 3 ? s.replace(folderPattern(home), '~') : s;
}

/** The text with a folder's path (the project's, say) written as `name`. */
export const hideFolder = (text: string, dir: string, name: string): string => text.replace(folderPattern(dir), () => name);

/** One log file and its older parts (app.log, app.1.log, …). Lines are written together, twice a second at most. */
class LogFile {
  private waiting: string[] = [];
  private timer?: NodeJS.Timeout;
  private size = 0;
  /** Why the last write failed, and how many lines that and a full queue have cost: the report says so. */
  failed = '';
  lost = 0;

  constructor(
    private dir: string,
    private name: string,
    private old: number,
  ) {
    try {
      this.size = statSync(this.part(0)).size;
    } catch {
      /* no log yet */
    }
  }

  private part(n: number): string {
    return path.join(this.dir, n ? `${this.name}.${n}.log` : `${this.name}.log`);
  }

  add(line: string): void {
    if (this.waiting.length >= QUEUE) return void this.lost++;
    this.waiting.push(line);
    this.timer ??= setTimeout(() => this.flush(), FLUSH_MS).unref();
  }

  /** Never throws: a log that can't be written must not take the app with it. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.waiting.length) return;
    const text = this.waiting.join('');
    const n = this.waiting.length;
    this.waiting = [];
    try {
      const bytes = Buffer.byteLength(text);
      if (this.size && this.size + bytes > FILE_BYTES) this.turnOver();
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.part(0), text, 'utf8');
      this.size += bytes;
    } catch (e: any) {
      // Disk full, or the file held by another program.
      this.failed = String(e?.code ?? e?.message ?? e);
      this.lost += n;
    }
  }

  private turnOver(): void {
    try {
      unlinkSync(this.part(this.old));
    } catch {
      /* none yet */
    }
    for (let n = this.old - 1; n >= 0; n--) {
      try {
        renameSync(this.part(n), this.part(n + 1));
      } catch {
        /* none yet, or held: tried again at the next write */
      }
    }
    try {
      this.size = statSync(this.part(0)).size;
    } catch {
      this.size = 0;
    }
  }

  /** The newest lines, oldest first. */
  tail(lines: number, chars: number): string {
    this.flush();
    let text = '';
    for (const n of [1, 0]) {
      try {
        text += readFileSync(this.part(n), 'utf8');
      } catch {
        /* not there */
      }
    }
    return lastLines(text, lines, chars);
  }
}

export class AppLog {
  readonly dir: string;
  private main: LogFile;
  /** What the agents' programs print. Apart, since it may hold parts of a conversation: a report takes it only when asked. */
  private printed: LogFile;
  /** Secret values the app has in use, asked for at each line. */
  known: () => string[] = () => [];
  private learned = new Set<string>(
    Object.entries(process.env).flatMap(([k, v]) => (v && v.length >= 8 && /key|token|secret|passw|credential/i.test(k) ? [v] : [])),
  );
  /** To the console alone, past the log (and past a console that is gone, which a plain write would throw about). */
  readonly print: (text: string) => void = console.log.bind(console);
  private counts = new Map<string, { until: number; n: number }>();

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'logs');
    this.main = new LogFile(this.dir, 'app', 2);
    this.printed = new LogFile(this.dir, 'agents', 1);
  }

  /** A value that must never be written, such as a key typed in for a check. */
  learn(value: string | undefined): void {
    if (value && value.length >= 8) this.learned.add(value);
  }

  hide(text: string): string {
    return hideSecrets(text, [...this.learned, ...this.known()]);
  }

  /** The line as it is written. Text cut short may end in half a key, which looks like nothing: its last part goes too. */
  private line(kind: string, text: string, max = ENTRY_CHARS): string {
    const whole = text.length <= max + CUT;
    let s = this.hide(whole ? text : text.slice(0, max + CUT));
    if (!whole) s = s.slice(0, -CUT);
    s = whole && s.length <= max ? s.trimEnd() : `${s.slice(0, max)} …`;
    return `${when()} [${kind}] ${s.replace(/\r?\n/g, '\n    ')}\n`;
  }

  /** At most `most` a minute of what `key` names. */
  private room(key: string, most: number): 'yes' | 'last' | 'no' {
    const now = Date.now();
    let c = this.counts.get(key);
    if (!c || now > c.until) this.counts.set(key, (c = { until: now + 60000, n: 0 }));
    c.n++;
    return c.n < most ? 'yes' : c.n === most ? 'last' : 'no';
  }

  /** Give it the whole text and `max`: cut before, it may end in half a key. */
  add(kind: string, text: string, max?: number): void {
    const ok = this.room(kind, KIND_LINES);
    if (ok === 'no') return;
    this.main.add(this.line(kind, text, max));
    if (ok === 'last') this.main.add(this.line(kind, TOO_MANY));
  }

  /** Written at once, whatever came before: the process is about to end. */
  fatal(text: string): void {
    this.print(text);
    this.main.add(this.line('치명', text));
    this.flush();
  }

  /** A line an agent's program printed, or the app about that program. */
  agent(id: string, line: string): void {
    const ok = this.room(`@${id}`, AGENT_LINES);
    if (ok !== 'no') this.printed.add(this.line(`@${id}`, ok === 'last' ? TOO_MANY : line, AGENT_CHARS));
  }

  flush(): void {
    this.main.flush();
    this.printed.flush();
  }

  tail(lines: number, chars: number): string {
    return this.main.tail(lines, chars);
  }

  agentTail(lines: number, chars: number): string {
    return this.printed.tail(lines, chars);
  }

  /** What is missing from the files, for the report; empty when nothing is. */
  gaps(): string {
    const lost = this.main.lost + this.printed.lost;
    return lost ? `로그 ${lost}줄을 적지 못했어요${this.main.failed || this.printed.failed ? ` (${this.main.failed || this.printed.failed})` : ''}` : '';
  }

  /** What the server prints goes to the log too. */
  takeConsole(): void {
    for (const [name, kind] of [['log', '앱'], ['warn', '주의'], ['error', '오류']] as const) {
      const print = console[name].bind(console);
      console[name] = (...a: unknown[]) => {
        print(...a);
        this.add(kind, a.map(errorText).join(' '));
      };
    }
  }
}

export function lastLines(text: string, lines: number, chars: number): string {
  const s = text.trimEnd().split('\n').slice(-lines).join('\n');
  return s.length <= chars ? s : s.slice(s.indexOf('\n', s.length - chars) + 1);
}

function when(d = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** An error with where it came from, or whatever else was thrown. */
export function errorText(e: unknown): string {
  if (e instanceof Error) return e.stack ?? `${e.name}: ${e.message}`;
  // Something else that was thrown (an agent's error answer, say): its message, not what else it carries.
  const o = e as { message?: unknown; code?: unknown } | null | undefined;
  return typeof o?.message === 'string' ? `${o.code ?? ''} ${o.message}`.trim() : String(e);
}
