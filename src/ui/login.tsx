import { useState } from 'react';
import type { LoginMethod } from '../core/acp-driver';

/** The account login of each agent the app connects, by the id it lists it under: Claude Code's, agy's and Codex's. */
const RECOMMENDED = ['claude-ai-login', 'oauth-personal', 'chat-gpt'];

/**
 * The one method shown as the login button, and the rest (behind 다른 방법). The agent's own methods come at run time, so
 * a known id wins, else the first one listed. A terminal method needs an open folder: without one, a method usable now
 * wins, and only when every method is a terminal one is the button there but off.
 */
export function splitLogin(methods: LoginMethod[], canTerminal: boolean): { main?: LoginMethod; rest: LoginMethod[] } {
  const usable = (m: LoginMethod) => canTerminal || m.kind !== 'terminal';
  const known = methods.filter((m) => RECOMMENDED.includes(m.id));
  const main = known.find(usable) ?? methods.find(usable) ?? known[0] ?? methods[0];
  return { main, rest: methods.filter((m) => m !== main) };
}

/** The install page an error points at (agy missing), opened in the default browser by a button next to it. */
export function InstallLink({ text }: { text?: string }) {
  const url = text?.match(/https:\/\/antigravity\.google\/[^\s)]+/)?.[0];
  if (!url) return null;
  return (
    <button className="btn small primary" onClick={() => window.open(url, '_blank', 'noopener')} title={url}>
      Antigravity CLI 설치 방법 열기
    </button>
  );
}

/** One login button, with the agent's other methods folded under 다른 방법. Used by the guide and the agent editor. */
export function LoginChoices({ methods, canTerminal, busy, onRun }: { methods: LoginMethod[]; canTerminal: boolean; busy?: string; onRun: (m: LoginMethod) => void }) {
  const [more, setMore] = useState(false);
  const { main, rest } = splitLogin(methods, canTerminal);
  const button = (m: LoginMethod, primary: boolean) => (
    <button
      key={m.id}
      className={`btn small${primary ? ' primary' : ''}`}
      disabled={!!busy || (m.kind === 'terminal' && !canTerminal)}
      onClick={() => onRun(m)}
      title={`${m.description ? m.description + '\n' : ''}${m.kind === 'terminal' ? (canTerminal ? '오른쪽 터미널 탭에서 로그인 명령을 실행해요' : '터미널 로그인은 폴더를 연 뒤에 할 수 있어요') : '에이전트에게 로그인을 맡겨요. 브라우저가 열릴 수 있어요.'}`}
    >
      {busy === m.id ? '로그인하는 중…' : m.name}
      {m.kind === 'terminal' && <span className="hint"> · 터미널</span>}
    </button>
  );
  return (
    <>
      {main && button(main, true)}
      {rest.length > 0 && (
        <button className="btn small ghost" onClick={() => setMore((x) => !x)} title="에이전트가 알려 준 다른 로그인 방법이에요 (API 키, 회사 계정 등)">
          {more ? '다른 방법 접기' : `다른 방법 ${rest.length}개`}
        </button>
      )}
      {more && rest.map((m) => button(m, false))}
    </>
  );
}
