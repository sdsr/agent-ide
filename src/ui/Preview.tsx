// A web page the agents are building, served by a dev server on this computer, shown beside the chat.
import { useEffect, useMemo, useRef, useState } from 'react';
import { EmptyState } from './Mascot';
import { Icon } from './icons';
import { useApp } from './util';

/**
 * Only pages served on this computer: the app's own address is never framed, and the frame is sandboxed without top
 * navigation, so a page in it can't take over the window. (The server's CSP frame-src allows the same hosts.)
 */
export function previewUrl(input: string): { url?: string; error?: string } {
  const raw = input.trim();
  if (!raw) return {};
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    return { error: '주소 형식이 이상해요' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'http 또는 https 주소만 열 수 있어요' };
  const h = u.hostname.toLowerCase();
  if (h !== 'localhost' && h !== '127.0.0.1' && !h.endsWith('.localhost')) return { error: '이 컴퓨터에서 도는 개발 서버(localhost, 127.0.0.1)만 미리 볼 수 있어요' };
  if (u.origin === location.origin) return { error: 'Ai-De 자신은 미리 볼 수 없어요' };
  return { url: u.href };
}

const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|[a-z0-9-]+\.localhost)(?::\d{2,5})?(?:\/[^\s)'"`<>\]]*)?/gi;

export function Preview({ hidden }: { hidden: boolean }) {
  const { state, act } = useApp();
  const room = state.room!;
  const key = `ai-de.preview:${room.projectDir}`;
  const [input, setInput] = useState(() => localStorage.getItem(key) ?? '');
  const [url, setUrl] = useState<string | undefined>(() => previewUrl(localStorage.getItem(key) ?? '').url);
  const [error, setError] = useState<string | undefined>();
  const [reach, setReach] = useState<'ok' | 'down' | undefined>();
  const [nonce, setNonce] = useState(0);
  const [autoReload, setAutoReload] = useState(() => localStorage.getItem('ai-de.preview.auto') !== '0');
  const frame = useRef<HTMLIFrameElement>(null);

  // A start setup set the address for this project.
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (d?.projectDir !== room.projectDir) return;
      const v = previewUrl(d.url).url;
      if (!v) return;
      setInput(v);
      setUrl(v);
      setError(undefined);
      setNonce((n) => n + 1);
      probe(v, Date.now() + 30000);
    };
    window.addEventListener('ai-de-preview', on);
    return () => window.removeEventListener('ai-de-preview', on);
  }, [room.projectDir]);

  // Addresses the agents mentioned lately (a dev server they started), newest first.
  const seen = useMemo(() => {
    if (hidden) return [];
    const out: string[] = [];
    for (const m of [...room.messages].reverse().slice(0, 60)) {
      const texts = [m.text, ...(m.tools ?? []).map((t) => `${t.title} ${t.brief ?? ''}`)];
      for (const t of texts)
        for (const hit of t.match(URL_RE) ?? []) {
          const v = previewUrl(hit.replace(/[.,;:]+$/, '')).url;
          if (v && !out.includes(v)) out.push(v);
        }
      if (out.length >= 5) break;
    }
    return out.slice(0, 5);
  }, [hidden || room.messages]);

  // Only the latest probe answers; one that waits for a dev server asks again every 2 s until `until`.
  const probeSeq = useRef(0);
  useEffect(() => () => void probeSeq.current++, []);
  const probe = (u: string, until = 0) => {
    const seq = ++probeSeq.current;
    setReach(undefined);
    let waited = false;
    const once = () =>
      void act<boolean>('preview.probe', { url: u }).then((ok) => {
        if (seq !== probeSeq.current) return;
        if (!ok && Date.now() < until) {
          waited = true;
          setTimeout(() => seq === probeSeq.current && once(), 2000);
          return;
        }
        setReach(ok ? 'ok' : 'down');
        // The frame loaded while the server was still starting: load it again.
        if (ok && waited) setNonce((n) => n + 1);
      });
    once();
  };
  const go = (value: string) => {
    const r = previewUrl(value);
    setError(r.error);
    if (!r.url) return;
    setInput(r.url);
    setUrl(r.url);
    setNonce((n) => n + 1);
    localStorage.setItem(key, r.url);
    probe(r.url);
  };
  useEffect(() => {
    const until = Number(sessionStorage.getItem(`ai-de.preview.wait:${room.projectDir}`)) || 0;
    if (url) probe(url, until);
  }, []);

  // A finished turn may have changed the page: load it again.
  // Behind another tab it waits until it is looked at: loading it runs the user's whole page.
  const lastActive = useRef(room.activeAgentId);
  const stale = useRef(false);
  useEffect(() => {
    if (lastActive.current && !room.activeAgentId) stale.current = true;
    lastActive.current = room.activeAgentId;
    if (hidden || !stale.current) return;
    stale.current = false;
    if (autoReload && url) setNonce((n) => n + 1);
  }, [room.activeAgentId, hidden]);

  return (
    <div className="preview" style={hidden ? { display: 'none' } : undefined}>
      <form
        className="preview-bar"
        onSubmit={(e) => {
          e.preventDefault();
          go(input);
        }}
      >
        <input className="inp" placeholder="http://localhost:5173" value={input} onChange={(e) => setInput(e.target.value)} />
        <button className="btn small" type="submit">
          열기
        </button>
        <button className="icon-btn" type="button" title="새로고침" aria-label="새로고침" disabled={!url} onClick={() => url && (setNonce((n) => n + 1), probe(url))}>
          <Icon name="refresh" />
        </button>
        <button className="icon-btn" type="button" title="기본 브라우저에서 열기" aria-label="기본 브라우저에서 열기" disabled={!url} onClick={() => url && window.open(url, '_blank', 'noopener')}>
          <Icon name="external" />
        </button>
      </form>
      <div className="preview-opts">
        <label className="check" title="에이전트가 답을 마치면 페이지를 다시 불러와요">
          <input
            type="checkbox"
            checked={autoReload}
            onChange={(e) => {
              setAutoReload(e.target.checked);
              localStorage.setItem('ai-de.preview.auto', e.target.checked ? '1' : '0');
            }}
          />
          답이 끝나면 새로고침
        </label>
        {seen
          .filter((s) => s !== url)
          .map((s) => (
            <button key={s} className="chip" title="대화에 나온 주소" onClick={() => go(s)}>
              {s.replace(/^https?:\/\//, '')}
            </button>
          ))}
      </div>
      {error && <div className="note">{error}</div>}
      {url && reach === 'down' && <div className="note">{url} 에서 응답이 없어요. 개발 서버가 켜져 있는지 확인해 주세요. (에이전트에게 "개발 서버 띄워 줘"라고 해도 돼요)</div>}
      {url ? (
        <iframe
          key={nonce}
          ref={frame}
          className="preview-frame"
          src={url}
          title="미리보기"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
          referrerPolicy="no-referrer"
        />
      ) : (
        <EmptyState pose="look" size={104}>
          에이전트가 띄운 개발 서버 주소(예: http://localhost:5173)를 넣으면 여기서 바로 볼 수 있어요.
        </EmptyState>
      )}
    </div>
  );
}
