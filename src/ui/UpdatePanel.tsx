import { useRef, useState } from 'react';
import { call } from './api';
import { Mascot } from './Mascot';
import { useApp, useModalKeys } from './util';

export function UpdatePanel({ onClose }: { onClose: () => void }) {
  const { state, act, confirm, toast } = useApp();
  const u = state.update;
  const [asked, setRestarting] = useState(false);
  // An error after that: the new version couldn't be started, and this one goes on.
  const restarting = asked && !u?.error;

  const apply = async () => {
    for (let stopCommands = false; ; stopCommands = true) {
      try {
        const r = await call<{ restarting: boolean }>('update.apply', { stopCommands });
        return void (r?.restarting && setRestarting(true));
      } catch (e: any) {
        if (e?.code !== 'COMMANDS') return toast(e?.message ?? String(e));
        if (!(await confirm({ title: '돌고 있는 명령', body: e.message, ok: '멈추고 업데이트', danger: true }))) return;
      }
    }
  };

  const busy = !!u?.checking || !!u?.applying || restarting;
  const canApply = !!u?.supported && ((u?.behind ?? 0) > 0 || !!u?.unfinished) && !u?.dirty && !u?.ahead && !busy;

  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back);
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal">
        <div className="about-head">
          <Mascot pose="star" size={64} />
          <div>
            <h2>Ai-De</h2>
            <div className="hint">여러 AI 에이전트가 한 대화방에서 같이 일하는 IDE예요.</div>
          </div>
        </div>
        <div className="form" style={{ gridTemplateColumns: '120px 1fr' }}>
          <label>현재 버전</label>
          <div>
            {u?.mode === 'release' ? `v${u.current} (설치본)` : (u?.current ?? state.buildId?.slice(0, 7) ?? '알 수 없음')}
            {u?.mode === 'git' && <span className="hint"> · git 폴더</span>}
          </div>
          <label>마지막 확인</label>
          <div>{u?.checkedAt ? new Date(u.checkedAt).toLocaleString('ko-KR') : '아직 안 함'}</div>
        </div>

        <div style={{ marginTop: 14 }}>
          {!u || (!u.supported && u.reason) ? (
            <div className="note">{u?.reason ?? '업데이트 정보를 불러오는 중이에요.'}</div>
          ) : restarting || (!state.connected && u.applying) ? (
            <div className="note">새 버전으로 다시 시작하는 중이에요. 잠시 뒤 창이 저절로 새로고침돼요.</div>
          ) : u.applying ? (
            <div className="note">업데이트하는 중이에요. 끝나면 앱이 다시 시작돼요.</div>
          ) : u.checking ? (
            <div className="note">업데이트를 확인하는 중…</div>
          ) : u.behind > 0 ? (
            <>
              <div className="note">{u.mode === 'release' ? `새 버전 ${u.latest}이 나왔어요.` : `새 커밋 ${u.behind}개가 있어요.`}</div>
              <div className="update-log">{u.commits.join('\n')}</div>
              {u.dirty && <div className="note" style={{ marginTop: 8, color: 'var(--warn)' }}>앱 폴더에 커밋하지 않은 수정이 있어서 자동 업데이트를 못 해요. 수정을 커밋하거나 되돌려 주세요.</div>}
              {u.ahead > 0 && <div className="note" style={{ marginTop: 8, color: 'var(--warn)' }}>앱 폴더에 GitHub에 없는 커밋이 {u.ahead}개 있어서 자동 업데이트를 못 해요. 직접 git pull 해 주세요.</div>}
            </>
          ) : u.unfinished ? (
            <div className="note">지난 업데이트에서 새 버전은 받았지만 설치나 빌드를 끝내지 못했어요. 업데이트를 누르면 이어서 해요.</div>
          ) : u.checkedAt && !u.error ? (
            <div className="note">최신 버전이에요.</div>
          ) : null}
          {u?.error && <div className="note" style={{ marginTop: 8, color: 'var(--err)', whiteSpace: 'pre-wrap' }}>{u.error}</div>}
          {!!u?.log.length && <div className="update-log">{u.log.join('\n')}</div>}
        </div>

        <div className="modal-foot">
          {/* Shown only when there is something to install; up to date, it would be a dead primary button. */}
          {(canApply || (u?.behind ?? 0) > 0 || !!u?.unfinished) && (
            <button className="btn primary" disabled={!canApply} onClick={apply} title="새 버전을 받아 설치하고 앱을 다시 시작해요. 진행 중인 대화 턴은 멈춰요.">
              업데이트하고 다시 시작
            </button>
          )}
          <button className="btn" disabled={busy || (!!u && !u.supported && !!u.reason)} onClick={() => act('update.check')}>
            업데이트 확인
          </button>
          <div className="spacer" />
          <button className="btn ghost" disabled={busy} onClick={onClose}>
            닫기
          </button>
        </div>
      </div>
    </div>
  );
}
