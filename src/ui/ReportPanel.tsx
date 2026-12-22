// 문제 알리기: what happened in the user's words, and what the app gathers with it (versions, the environment check, the
// log's last lines). Everything is shown first and can be edited; it leaves the computer only when the user sends it.
import { useEffect, useRef, useState } from 'react';
import { call } from './api';
import { downloadText, LoadFailed, useApp, useDraft, useModalKeys } from './util';

const ISSUES = 'https://github.com/hanpanlab/Ai-De/issues/new';

export function ReportPanel({ onClose }: { onClose: () => void }) {
  const { state, act, toast } = useApp();
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, onClose);
  const [note, setNote] = useDraft('report', '');
  const [found, setFound] = useState<string | null>(null);
  const [withAgents, setWithAgents] = useState(false);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);

  const gather = async () => {
    setFailed(false);
    setFound(null);
    try {
      const r = await call<{ text: string }>('report.make', { inAppWindow: !!(window as any).chrome?.webview, browser: navigator.userAgent });
      if (!alive.current) return;
      setFound(r.text);
    } catch {
      if (alive.current) setFailed(true);
    }
  };
  useEffect(() => {
    alive.current = true;
    void gather();
    return () => {
      alive.current = false;
    };
  }, []);

  /** What the agents' programs printed: it may hold parts of the conversation, so only when the user asks for it. */
  const addAgents = async () => {
    setWithAgents(true);
    try {
      const r = await call<{ text: string }>('report.agents');
      if (alive.current) setFound((t) => `${(t ?? '').trimEnd()}\n\n${r.text}`);
    } catch (e: any) {
      toast(e?.message ?? String(e));
      if (alive.current) setWithAgents(false);
    }
  };

  const text = () => `## 무슨 일이 있었나요\n\n${note.trim() || '(적지 않음)'}\n\n${found ?? ''}`.trimEnd() + '\n';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text());
      toast('복사했어요. 이슈나 대화창에 붙여 넣으세요.', 'info');
    } catch {
      toast('복사하지 못했어요. 파일로 저장해 주세요.');
    }
  };
  const save = () => {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    downloadText(`Ai-De 문제 ${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.md`, text());
  };

  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal wide report">
        <h2>문제 알리기</h2>
        {state.lastCrash && (
          <div className="note">
            {new Date(state.lastCrash.at).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' })}쯤 앱이 갑자기 꺼졌던 기록도 들어 있어요.
          </div>
        )}
        <label className="report-label" htmlFor="report-note">
          무슨 일이 있었나요?
        </label>
        <textarea
          id="report-note"
          className="inp report-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="무엇을 하다가, 어떻게 됐는지 적어 주세요. 예: 병렬 작업을 병합했는데 멈춘 것 같아요."
        />
        <label className="report-label" htmlFor="report-found">
          같이 보낼 내용
        </label>
        <div className="hint">버전, 환경 점검, 최근 로그예요. 보내기 전에 읽어 보고, 빼고 싶은 줄은 여기서 지우세요. 저절로 보내지는 않아요.</div>
        {failed ? (
          <LoadFailed again={() => void gather()} />
        ) : (
          <textarea id="report-found" className="inp report-found" spellCheck={false} readOnly={found === null} value={found ?? '모으는 중…'} onChange={(e) => setFound(e.target.value)} />
        )}
        {found !== null && !withAgents && (
          <button
            className="btn small report-more"
            onClick={() => void addAgents()}
            title="에이전트 프로그램이 출력한 글이라 대화나 파일의 일부가 섞여 있을 수 있어요. 넣은 뒤에 꼭 읽어 보세요."
          >
            에이전트 로그도 넣기
          </button>
        )}
        <div className="modal-foot">
          <button className="btn ghost" onClick={() => void act('log.open')}>
            로그 폴더 열기
          </button>
          <a className="btn ghost" href={ISSUES} target="_blank" rel="noreferrer" title="GitHub의 새 이슈 화면을 브라우저로 열어요. 내용은 직접 붙여 넣어요.">
            GitHub 이슈 열기
          </a>
          <div className="spacer" />
          <button className="btn ghost" onClick={onClose}>
            닫기
          </button>
          <button className="btn" disabled={found === null} onClick={save}>
            파일로 저장
          </button>
          <button className="btn primary" disabled={found === null} onClick={() => void copy()}>
            복사
          </button>
        </div>
      </div>
    </div>
  );
}
