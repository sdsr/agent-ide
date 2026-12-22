// The terminal tab: shells in a pseudo console (server/terminals.ts), drawn with xterm.js. Terminals outlive the tab:
// their xterm instances live here, and the server keeps recent output for a window that reconnects.
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { call } from './api';
import { EmptyState } from './Mascot';
import { useApp } from './util';

interface TermInfo {
  id: string;
  shell: string;
  title: string;
  cwd: string;
  alive: boolean;
  code?: number;
}

interface Live {
  xterm: XTerm;
  fit: FitAddon;
  host: HTMLDivElement;
  /** Input not sent yet: keys go out in order, one request at a time. */
  queue: string;
  sending: boolean;
}

const lives = new Map<string, Live>();
const listeners = new Set<(list: TermInfo[]) => void>();
/** Output that came before this window made the terminal's view (its first prompt). */
const early = new Map<string, string>();
let lastList: TermInfo[] = [];
/** Terminals this window has listed: one that appears later (a task's dev server) is brought to the front. */
const known = new Set<string>();

/** Server events for terminals; they skip the app's state, which re-renders on every change. */
export function ptyEvent(ev: any): boolean {
  if (ev.type === 'pty-data') {
    const live = lives.get(ev.id);
    if (live) live.xterm.write(ev.data);
    else early.set(ev.id, ((early.get(ev.id) ?? '') + ev.data).slice(-256 * 1024));
    return true;
  }
  if (ev.type === 'pty-exit') {
    lives.get(ev.id)?.xterm.write(`\r\n\x1b[90m[프로세스가 끝났어요${typeof ev.code === 'number' ? ` · 종료 코드 ${ev.code}` : ''}]\x1b[0m\r\n`);
    return true;
  }
  if (ev.type === 'pty-list') {
    lastList = ev.list;
    for (const id of [...early.keys()]) if (!lastList.some((t) => t.id === id)) early.delete(id);
    for (const l of listeners) l(lastList);
    return true;
  }
  return false;
}

function sendInput(id: string, live: Live): void {
  if (live.sending || !live.queue) return;
  const data = live.queue;
  live.queue = '';
  live.sending = true;
  void call('pty.input', { id, data })
    .catch(() => undefined)
    .finally(() => {
      live.sending = false;
      sendInput(id, live);
    });
}

function makeLive(id: string, initial: string): Live {
  const xterm = new XTerm({
    fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, "D2Coding", monospace',
    fontSize: 13,
    cursorBlink: true,
    scrollback: 5000,
    allowProposedApi: false,
    theme: { background: '#0f1218', foreground: '#d6dae3', cursor: '#d6dae3', selectionBackground: '#3a4a6a' },
  });
  const fit = new FitAddon();
  xterm.loadAddon(fit);
  const host = document.createElement('div');
  host.className = 'xterm-host';
  const live: Live = { xterm, fit, host, queue: '', sending: false };
  xterm.onData((d) => {
    live.queue += d;
    sendInput(id, live);
  });
  // Ctrl+C copies when text is selected (otherwise it interrupts); Ctrl+V pastes through the browser's paste event.
  xterm.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return true;
    const k = e.key.toLowerCase();
    if (k === 'c' && xterm.hasSelection()) {
      void navigator.clipboard?.writeText(xterm.getSelection()).catch(() => undefined);
      xterm.clearSelection();
      return false;
    }
    if (k === 'v' && !e.shiftKey) return false;
    return true;
  });
  xterm.onResize(({ cols, rows }) => void call('pty.resize', { id, cols, rows }).catch(() => undefined));
  const before = initial + (early.get(id) ?? '');
  early.delete(id);
  if (before) xterm.write(before);
  lives.set(id, live);
  return live;
}

function TermView({ id, active }: { id: string; active: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const live = lives.get(id);
    const el = box.current;
    if (!live || !el) return;
    el.appendChild(live.host);
    if (!live.xterm.element) live.xterm.open(live.host);
    const refit = () => {
      if (el.offsetWidth > 0 && el.offsetHeight > 0) {
        try {
          live.fit.fit();
        } catch {
          /* not laid out yet */
        }
      }
    };
    refit();
    const ro = new ResizeObserver(() => refit());
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (live.host.parentElement === el) el.removeChild(live.host);
    };
  }, [id]);
  useEffect(() => {
    if (!active) return;
    const live = lives.get(id);
    requestAnimationFrame(() => {
      try {
        live?.fit.fit();
      } catch {
        /* hidden */
      }
      live?.xterm.focus();
    });
  }, [active, id]);
  return <div className="term-box" ref={box} style={active ? undefined : { display: 'none' }} />;
}

export function TerminalPanel({ fallback }: { fallback: React.ReactNode }) {
  const { state, act } = useApp();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [shells, setShells] = useState<{ id: string; name: string }[]>([]);
  const [shell, setShell] = useState(() => localStorage.getItem('ai-de.shell') ?? 'powershell');
  const [list, setList] = useState<TermInfo[]>(lastList);
  const [current, setCurrent] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  // Until the server's list (with each terminal's earlier output) is in, no terminal is made empty from a list event.
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const l = (x: TermInfo[]) => setList([...x]);
    listeners.add(l);
    void call<{ available: boolean; shells: { id: string; name: string }[]; terms: { info: TermInfo; data: string }[] }>('pty.info')
      .then((r) => {
        setAvailable(r.available);
        setShells(r.shells);
        for (const t of r.terms)
          if (!lives.has(t.info.id)) {
            // The server's copy already has what came early.
            early.delete(t.info.id);
            makeLive(t.info.id, t.data);
          }
        lastList = r.terms.map((t) => t.info);
        setList(lastList);
        setReady(true);
      })
      .catch(() => setAvailable(false));
    return () => {
      listeners.delete(l);
    };
  }, []);

  // Forget terminals the server closed; show ones opened elsewhere (a task card's terminal).
  useEffect(() => {
    if (!ready) return;
    let added: string | undefined;
    for (const t of list) {
      // makeLive takes in what came early itself.
      if (!lives.has(t.id)) makeLive(t.id, '');
      if (!known.has(t.id)) {
        known.add(t.id);
        added = t.id;
      }
    }
    for (const id of [...known]) if (!list.some((t) => t.id === id)) known.delete(id);
    for (const id of [...lives.keys()])
      if (!list.some((t) => t.id === id)) {
        lives.get(id)!.xterm.dispose();
        lives.delete(id);
      }
    if (added) setCurrent(added);
    else if (!current || !list.some((t) => t.id === current)) setCurrent(list.at(-1)?.id ?? null);
  }, [list, ready]);

  const open = async () => {
    setOpening(true);
    try {
      const r = await act<TermInfo>('pty.open', { shell, cols: 80, rows: 24 });
      if (r) {
        if (!lives.has(r.id)) makeLive(r.id, '');
        lastList = [...lastList.filter((t) => t.id !== r.id), r];
        setList(lastList);
        setCurrent(r.id);
      }
    } finally {
      setOpening(false);
    }
  };
  const close = (id: string) => void act('pty.close', { id });

  if (available === null) return <div className="hint">터미널을 준비하는 중…</div>;
  if (!available) return <>{fallback}</>;
  return (
    <div className="terminal">
      <div className="term-tabs">
        {list.map((t) => (
          <span key={t.id} className={`term-tab ${t.id === current ? 'on' : ''} ${t.alive ? '' : 'dead'}`} onClick={() => setCurrent(t.id)} title={t.cwd}>
            {t.title}
            <button
              className="x"
              title="닫기 (셸과 그 안에서 띄운 프로그램을 모두 끝내요)"
              onClick={(e) => {
                e.stopPropagation();
                close(t.id);
              }}
            >
              <Icon name="close" size={12} />
            </button>
          </span>
        ))}
        <div className="spacer" />
        <select
          className="sel"
          value={shell}
          onChange={(e) => {
            setShell(e.target.value);
            localStorage.setItem('ai-de.shell', e.target.value);
          }}
        >
          {shells.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <button className="btn small" disabled={opening || !state.room} onClick={open} title="프로젝트 폴더에서 새 터미널을 열어요">
          {opening ? '여는 중…' : '새 터미널'}
        </button>
      </div>
      {list.length === 0 && <EmptyState face>「새 터미널」을 누르면 프로젝트 폴더에서 셸이 열려요. 에이전트가 띄운 개발 서버를 직접 돌려 보거나 git, npm 명령을 칠 수 있어요.</EmptyState>}
      {list.map((t) => lives.has(t.id) && <TermView key={t.id} id={t.id} active={t.id === current} />)}
    </div>
  );
}
