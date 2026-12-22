import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { providerOf } from '../core/providers';
import type { AgentProfile, DiffComment, Role, RoomSettings, UsageInfo } from '../core/types';
import { Icon, type IconName } from './icons';
import type { Action, UiState } from './store';
import { drafts } from './unsaved';

export interface Ctx {
  state: UiState;
  dispatch: (a: Action) => void;
  act: <T = any>(action: string, body?: Record<string, unknown>) => Promise<T | undefined>;
  toast: (text: string, kind?: 'error' | 'info') => void;
  openFile: (rel: string | null) => void;
  openAgent: (id: string | 'new') => void;
  /** The AI 연결 window. */
  openConnect: () => void;
  showTab: (tab: RightTab) => void;
  /** In-app confirm dialog (window.confirm can't be clicked by automation and looks out of place). */
  confirm: (o: DialogOpts) => Promise<boolean>;
  /** In-app one-line text prompt; null when cancelled. */
  promptText: (o: DialogOpts & { value?: string; placeholder?: string }) => Promise<string | null>;
  openPanel: (p: Panel) => void;
  /** In-app folder picker; null when cancelled. */
  pickFolder: (o: FolderPickOpts) => Promise<string | null>;
}

/** A name with 이 or 가 as it is read out: Korean by its last letter, English roughly by its sound (GPT가, Grok이). */
export function subject(name: string): string {
  const word = /[\p{L}\p{N}]+(?=[^\p{L}\p{N}]*$)/u.exec(name)?.[0] ?? '';
  const c = word.at(-1) ?? '';
  const closed = /[가-힣]/.test(c)
    ? (c.charCodeAt(0) - 0xac00) % 28 > 0
    : /\d/.test(c)
      ? '013678'.includes(c)
      : word === word.toUpperCase()
        ? /[LMNR]$/.test(word)
        : /([lmn]|ng|o[kt]|[aio]p)$/i.test(word);
  return name + (closed ? '이' : '가');
}

/** In the place of what couldn't be loaded (why was in the notice), with a way to try again. */
export function LoadFailed({ again }: { again: () => void }) {
  return (
    <div className="hint load-failed">
      불러오지 못했어요.
      <button className="btn small" onClick={again}>
        다시 시도
      </button>
    </div>
  );
}

export interface FolderPickOpts {
  title: string;
  hint?: string;
  ok?: string;
  /** Folder to start in (default: next to the last project). */
  start?: string;
}

export type Panel = 'instructions' | 'plugins' | 'update' | 'setups' | 'env' | 'report';

export interface DialogOpts {
  title: string;
  body?: string;
  ok?: string;
  danger?: boolean;
}

export type RightTab = 'diff' | 'tasks' | 'file' | 'preview' | 'term' | 'logs';

export const AppCtx = createContext<Ctx>(null as any);

// The file tree reloads its open folders when files are created, renamed or deleted in the app.
let fsVersion = 0;
const fsListeners = new Set<(v: number) => void>();
export function bumpFs(): void {
  fsVersion++;
  for (const l of fsListeners) l(fsVersion);
}
export function useFsVersion(): number {
  const [v, setV] = useState(fsVersion);
  useEffect(() => {
    fsListeners.add(setV);
    return () => {
      fsListeners.delete(setV);
    };
  }, []);
  return v;
}
export const useApp = () => useContext(AppCtx);

// What the user is writing (a message, a commit message, a task) outlives the place it is written in: another tab, a closed
// panel or another project takes that place off the screen. Kept in memory, for the project it was written in.
const draftListeners = new Set<() => void>();
const onDrafts = (l: () => void) => {
  draftListeners.add(l);
  return () => {
    draftListeners.delete(l);
  };
};

/**
 * Like useState, for something half written: `key` names it within the open project. The setter keeps writing to the
 * project (and key) it was made for, so an answer that comes late never lands in another one.
 */
export function useDraft<T>(key: string, initial: T): [T, (v: T | ((old: T) => T)) => void] {
  const full = `${useApp().state.room?.projectDir ?? ''}\n${key}`;
  const get = (): T => (drafts.has(full) ? (drafts.get(full) as T) : initial);
  useSyncExternalStore(onDrafts, () => drafts.get(full));
  const set = (v: T | ((old: T) => T)) => {
    const next = typeof v === 'function' ? (v as (old: T) => T)(get()) : v;
    if (next === initial) drafts.delete(full);
    else drafts.set(full, next);
    for (const l of draftListeners) l();
  };
  return [get(), set];
}

/** Runs one thing at a time: a second click (or a held Enter) while the first is on its way does nothing. */
export function useOneAtATime(): [boolean, (f: () => Promise<unknown>) => Promise<void>] {
  const going = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = async (f: () => Promise<unknown>) => {
    if (going.current) return;
    going.current = true;
    setBusy(true);
    try {
      await f();
    } finally {
      going.current = false;
      setBusy(false);
    }
  };
  return [busy, run];
}

// Git state is read in the header and the changes tab; any git action or finished turn asks both to read it again.
let gitVersion = 0;
const gitListeners = new Set<(v: number) => void>();
export function bumpGit(): void {
  gitVersion++;
  for (const l of gitListeners) l(gitVersion);
}
export function useGitVersion(): number {
  const [v, setV] = useState(gitVersion);
  useEffect(() => {
    gitListeners.add(setV);
    return () => {
      gitListeners.delete(setV);
    };
  }, []);
  return v;
}

export function profileOf(state: UiState, id: string): AgentProfile | undefined {
  return state.config?.profiles.find((p) => p.id === id);
}

export function leaderOf(profiles: AgentProfile[], settings: RoomSettings): string | undefined {
  const enabled = profiles.filter((p) => p.enabled);
  if (settings.leaderId && enabled.some((p) => p.id === settings.leaderId)) return settings.leaderId;
  return enabled[0]?.id;
}

export function roleOf(profiles: AgentProfile[], settings: RoomSettings, id: string): Role {
  if (settings.mode === 'chat') return settings.executorIds.includes(id) ? 'leader' : 'advisor';
  return id === leaderOf(profiles, settings) ? 'leader' : 'advisor';
}

/** The picture of each AI the app connects, by its id in PROVIDERS. */
const AI_ICONS: Record<string, IconName> = {
  claude: 'quill',
  gpt: 'chat',
  gemini: 'twins',
  grok: 'bolt',
  deepseek: 'search',
  kimi: 'rocket',
  local: 'monitor',
  mistral: 'wind',
  qwen: 'question',
  openrouter: 'signpost',
};
export const aiIcon = (id: string | undefined): IconName | undefined => (id === undefined ? undefined : AI_ICONS[id]);
export const agentIcon = (p: AgentProfile | undefined): IconName | undefined => p && aiIcon(providerOf(p)?.id);

/** The mark of an agent or an AI: its picture, or the first letter of its name when there is none. */
export function Avatar({ name, color, icon, size = 28 }: { name: string; color: string; icon?: IconName; size?: number }) {
  return (
    <div className="avatar" style={{ background: color, width: size, height: size }}>
      {icon ? <Icon name={icon} size={Math.round(size * 0.7)} /> : (name.trim()[0] ?? '?').toUpperCase()}
    </div>
  );
}

interface DiffRow {
  text: string;
  cls: string;
  /** A line of a file (added, removed or context): where it is, for a comment. */
  at?: Omit<DiffComment, 'text'>;
}

/** What a line of git's header above the first hunk says to a reader; null when the file name says it already. */
function headerText(l: string): string | null {
  if (/^(index |--- |\+\+\+ |similarity index |rename to |$)/.test(l)) return null;
  if (l.startsWith('new file mode')) return '새 파일';
  if (l.startsWith('deleted file mode')) return '삭제된 파일';
  if (l.startsWith('rename from ')) return `이전 이름: ${l.slice(12)}`;
  if (/^(Binary files |GIT binary patch)/.test(l)) return '글자가 아닌 파일이라 내용은 보여 드릴 수 없어요';
  return l;
}

/** Splits the lines of a unified diff into rows, following file names and line numbers through each hunk. */
function diffRows(lines: string[]): DiffRow[] {
  let file = '';
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  return lines.map((l) => {
      if (l.startsWith('diff --git')) {
        inHunk = false;
        file = / b\/(.+)$/.exec(l)?.[1] ?? '';
        return { text: file || l, cls: 'file' };
      }
      if (l.startsWith('@@')) {
        const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
        if (m) {
          oldNo = Number(m[1]);
          newNo = Number(m[2]);
          inHunk = true;
        }
        return { text: l, cls: 'hunk' };
      }
      if (!inHunk) {
        if (l.startsWith('+++ b/')) file = l.slice(6);
        // The name is in the line above; what is left says something only for a new, removed, renamed or binary file.
        const said = headerText(l);
        return { text: said ?? '', cls: said === null ? 'skip' : 'sub' };
      }
      if (l.startsWith('+')) return { text: l, cls: 'add', at: { path: file, line: newNo++, side: 'new', code: l.slice(1) } };
      if (l.startsWith('-')) return { text: l, cls: 'del', at: { path: file, line: oldNo++, side: 'old', code: l.slice(1) } };
      if (l.startsWith(' ')) {
        oldNo++;
        return { text: l, cls: '', at: { path: file, line: newNo++, side: 'new', code: l.slice(1) } };
      }
      return { text: l, cls: '' };
    });
}

/** So many lines of a diff are drawn at first; a button shows the rest. */
const DIFF_LINES = 6000;

const sameLine = (a: Omit<DiffComment, 'text'>, b: Omit<DiffComment, 'text'>) => a.path === b.path && a.line === b.line && (a.side ?? 'new') === (b.side ?? 'new');

/** A unified diff. With onComment, a click on a line of a file opens a box to comment on it; comments show under their lines. */
export function DiffView({ diff, comments, onComment, onRemove }: { diff: string; comments?: DiffComment[]; onComment?: (c: DiffComment) => void; onRemove?: (c: DiffComment) => void }) {
  const [open, setOpen] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [shown, setShown] = useState(DIFF_LINES);
  const lines = useMemo(() => diff.trimEnd().split('\n'), [diff]);
  const rows = useMemo(() => diffRows(lines.slice(0, shown)), [lines, shown]);
  if (!diff.trim()) return <div className="hint">변경 사항이 없어요.</div>;
  const rest = lines.length - shown;
  const restFiles = rest > 0 ? lines.slice(shown).filter((l) => l.startsWith('diff --git')).length : 0;
  const add = (at: Omit<DiffComment, 'text'>) => {
    if (!text.trim()) return;
    onComment?.({ ...at, text: text.trim() });
    setText('');
    setOpen(null);
  };
  return (
    <div className="diff">
      {rows.map((r, i) => {
        const can = !!onComment && !!r.at?.path;
        if (r.cls === 'skip') return null;
        const here = r.at && comments ? comments.filter((c) => sameLine(c, r.at!)) : [];
        return (
          <div key={i} className="diff-row">
            <div
              className={`${r.cls}${can ? ' commentable' : ''}`}
              title={can ? '클릭해서 이 줄에 코멘트를 달아요' : undefined}
              onClick={
                can
                  ? () => {
                      setOpen(open === i ? null : i);
                      setText('');
                    }
                  : undefined
              }
            >
              {r.text || ' '}
            </div>
            {here.map((c, k) => (
              <div key={k} className="diff-cmt">
                <span>{c.text}</span>
                {onRemove && (
                  <button className="icon-btn" onClick={() => onRemove(c)} title="코멘트를 지워요" aria-label="코멘트를 지워요">
                    <Icon name="close" size={14} />
                  </button>
                )}
              </div>
            ))}
            {open === i && r.at && (
              <div className="diff-cmt edit">
                <textarea
                  className="inp"
                  autoFocus
                  rows={2}
                  placeholder={`${r.at.path}:${r.at.line}에 대한 코멘트 (Ctrl+Enter로 추가)`}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) add(r.at!);
                    if (e.key === 'Escape') setOpen(null);
                  }}
                />
                <div className="row" style={{ gap: 6 }}>
                  <button className="btn small primary" disabled={!text.trim()} onClick={() => add(r.at!)}>
                    코멘트 추가
                  </button>
                  <button className="btn small ghost" onClick={() => setOpen(null)}>
                    닫기
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
      {rest > 0 && (
        <div className="diff-rest">
          <span>
            아직 {rest.toLocaleString('ko-KR')}줄이 더 있어요{restFiles ? ` (파일 ${restFiles}개 포함)` : ''}.
          </span>
          <button className="btn small" onClick={() => setShown(shown + DIFF_LINES)}>
            {Math.min(rest, DIFF_LINES).toLocaleString('ko-KR')}줄 더 보기
          </button>
        </div>
      )}
    </div>
  );
}

/** This folder is not a git repository yet: why that matters here, and the check that can make it one. */
export function NoRepo({ children }: { children: ReactNode }) {
  const { openPanel } = useApp();
  return (
    <div className="note no-repo">
      <span>{children} 환경 점검에서 이 폴더를 저장소로 만들 수 있어요.</span>
      <button className="btn small" onClick={() => openPanel('env')}>
        환경 점검
      </button>
    </div>
  );
}

export function timeText(ts: number): string {
  return new Date(ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}

export const ROLE_LABEL: Record<Role, string> = { leader: '리더', advisor: '자문', worker: '작업자' };

// A search result asks the chat to show one message; the chat scrolls to it once it is there (maybe after a switch).
let wantedMessage: string | null = null;
const focusListeners = new Set<(id: string | null) => void>();
export function focusMessage(id: string): void {
  wantedMessage = id;
  for (const l of focusListeners) l(id);
}
export function takeWantedMessage(): string | null {
  return wantedMessage;
}
export function clearWantedMessage(): void {
  wantedMessage = null;
}
export function onFocusMessage(l: (id: string | null) => void): () => void {
  focusListeners.add(l);
  return () => {
    focusListeners.delete(l);
  };
}

// Commands the keyboard shortcuts send to parts of the window.
type UiCommand = 'find' | 'focus-composer' | 'quick-open';
const commandListeners = new Set<(c: UiCommand) => void>();
export function sendUiCommand(c: UiCommand): void {
  for (const l of commandListeners) l(c);
}
export function onUiCommand(l: (c: UiCommand) => void): () => void {
  commandListeners.add(l);
  return () => {
    commandListeners.delete(l);
  };
}

export const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
export const money = (c: { amount: number; currency: string }) => `${c.currency === 'USD' ? '$' : c.currency + ' '}${c.amount.toFixed(c.amount < 1 ? 3 : 2)}`;

export function usageText(u: UsageInfo): string {
  const parts: string[] = [];
  if (u.used && u.size) parts.push(`컨텍스트 ${tokens(u.used)}/${tokens(u.size)} (${Math.round((u.used / u.size) * 100)}%)`);
  else if (u.used) parts.push(`컨텍스트 ${tokens(u.used)}`);
  if (u.input || u.output) parts.push(`이번 답 입력 ${tokens(u.input ?? 0)} · 출력 ${tokens(u.output ?? 0)}`);
  if (u.cost) parts.push(`비용 ${money(u.cost)}`);
  return parts.join(' · ');
}

/** Saves text as a file through the browser's download (the app window's download list). */
export function downloadText(name: string, text: string, mime = 'text/markdown'): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function exportConversation(act: <T>(a: string, b?: Record<string, unknown>) => Promise<T | undefined>, id: string): Promise<void> {
  const r = await act<{ name: string; markdown: string }>('session.export', { id });
  if (r) downloadText(r.name, r.markdown);
}

/** What Tab reaches inside an element, in order. */
export function tabStops(box: HTMLElement): HTMLElement[] {
  return [...box.querySelectorAll<HTMLElement>('button, input, select, textarea, summary, a[href], [tabindex]')].filter((x) => x.tabIndex >= 0 && !(x as HTMLButtonElement).disabled && x.checkVisibility());
}

/**
 * The keys of an in-app window. Esc closes it wherever the focus is, unless a window opened over it is the one on top
 * (that one closes); a form that a slip must not throw away passes no `close`. Tab stays inside, and closing gives the
 * focus back to where it was. `back` is its .modal-back.
 */
export function useModalKeys(back: RefObject<HTMLElement | null>, close?: () => void): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  // Read before anything in the window takes the focus (autoFocus runs before effects).
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(
    () => () => {
      // Not when closing it already sent the focus somewhere (a file opened, say).
      const now = document.activeElement;
      if ((!now || now === document.body) && before?.isConnected) before.focus({ preventScroll: true });
    },
    [],
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        const all = document.querySelectorAll('.modal-back');
        const box = back.current;
        const at = document.activeElement as HTMLElement | null;
        // A menu opened from the window has keys of its own (see Popover).
        if (!box || all[all.length - 1] !== box || at?.closest('.popover')) return;
        const stops = tabStops(box);
        const edge = e.shiftKey ? stops[0] : stops.at(-1);
        if (stops.length && at !== edge && box.contains(at)) return;
        e.preventDefault();
        (e.shiftKey ? stops.at(-1) : stops[0])?.focus();
        return;
      }
      if (e.key !== 'Escape' || e.isComposing || !closeRef.current) return;
      // By now React may have taken a window over this one out of the page already, so look at where the key came from.
      const from = (e.target as Element | null)?.closest?.('.modal-back');
      if (from && from !== back.current) return;
      const all = document.querySelectorAll('.modal-back');
      if (!from && all[all.length - 1] !== back.current) return;
      e.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
