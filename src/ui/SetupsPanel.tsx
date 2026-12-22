// Start setups ("rituals"): saved ways to start a project — agents on, room mode and approvals, terminals with their
// commands, the preview page — applied with one click, or whenever the project opens.
import { useEffect, useRef, useState } from 'react';
import type { RoomMode, StartSetup } from '../core/types';
import { Icon } from './icons';
import { call } from './api';
import { useUnsaved } from './unsaved';
import { LoadFailed, useApp, useModalKeys } from './util';

const MODE_LABEL: Record<RoomMode, string> = { chat: '그룹 채팅', lead: '리더 + 자문', parallel: '병렬 개발' };
const TAB_LABEL: Record<string, string> = { '': '그대로', diff: '변경', tasks: '작업', file: '파일', preview: '미리보기', term: '터미널', logs: '로그' };

interface Shell {
  id: string;
  name: string;
}

function summary(s: StartSetup, names: Map<string, string>): string {
  return [
    s.agents ? `에이전트 ${s.agents.map((id) => names.get(id) ?? id).join(', ') || '없음'}` : '',
    s.settings?.mode ? MODE_LABEL[s.settings.mode] : '',
    s.terminals.length ? `터미널 ${s.terminals.length}개${s.terminals.some((t) => t.command) ? ` (${s.terminals.filter((t) => t.command).map((t) => t.command.split('\n')[0]).join(', ')})` : ''}` : '',
    s.previewUrl ? `미리보기 ${s.previewUrl}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function Editor({ draft, shells, onSave, onCancel, onChanged }: { draft: StartSetup; shells: Shell[]; onSave: (s: StartSetup) => void; onCancel: () => void; onChanged: (changed: boolean) => void }) {
  const { state } = useApp();
  const profiles = state.config?.profiles ?? [];
  const [s, setS] = useState<StartSetup>(draft);
  const changed = JSON.stringify(s) !== JSON.stringify(draft);
  useUnsaved('시작 구성', changed);
  useEffect(() => {
    onChanged(changed);
  }, [changed]);
  const st = s.settings ?? {};
  const setSt = (patch: Partial<NonNullable<StartSetup['settings']>>) => setS({ ...s, settings: { ...st, ...patch } });
  const agents = s.agents ?? [];
  const name = (id: string) => profiles.find((p) => p.id === id)?.name ?? id;
  // Saved with the setup (from the room as it was) but not edited here: shown, so applying holds no surprise.
  const more = [
    st.leaderId ? `리더 ${name(st.leaderId)}` : '',
    st.executorIds ? `수정 가능 ${st.executorIds.map(name).join(', ') || '없음'}` : '',
    st.reviewerId ? `리뷰어 ${name(st.reviewerId)}` : '',
    st.maxConcurrentTasks !== undefined ? `동시 작업 ${st.maxConcurrentTasks}개` : '',
    st.maxHops !== undefined ? `에이전트끼리 최대 ${st.maxHops}턴` : '',
  ].filter(Boolean);
  const dropMore = () => {
    const rest = { ...st };
    for (const k of ['leaderId', 'executorIds', 'reviewerId', 'maxConcurrentTasks', 'maxHops'] as const) delete rest[k];
    setS({ ...s, settings: rest });
  };
  return (
    <div className="setup-edit">
      <label className="field">
        이름
        <input className="inp" value={s.name} maxLength={40} placeholder="예: 평소 개발" onChange={(e) => setS({ ...s, name: e.target.value })} autoFocus />
      </label>
      <div className="field">
        켤 에이전트{' '}
        <span className="hint">
          고르지 않은 에이전트는 꺼져요. 하나도 고르지 않으면 에이전트는 그대로 둬요. 에이전트 목록은 모든 프로젝트가 같이 써서, 다른 프로젝트에도 그대로 적용돼요.
        </span>
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {profiles.map((p) => (
            <label key={p.id} className={`agent-pick ${agents.includes(p.id) ? 'on' : ''}`}>
              <input type="checkbox" checked={agents.includes(p.id)} onChange={() => setS({ ...s, agents: agents.includes(p.id) ? agents.filter((x) => x !== p.id) : [...agents, p.id] })} />
              {p.name}
            </label>
          ))}
        </div>
      </div>
      <div className="field">
        대화방
        <div className="row" style={{ flexWrap: 'wrap', gap: 10 }}>
          <select className="sel" value={st.mode ?? ''} onChange={(e) => setSt({ mode: (e.target.value || undefined) as RoomMode | undefined })}>
            <option value="">모드 그대로</option>
            {(Object.keys(MODE_LABEL) as RoomMode[]).map((m) => (
              <option key={m} value={m}>
                {MODE_LABEL[m]}
              </option>
            ))}
          </select>
          <label className="chk">
            <input type="checkbox" checked={!!st.autoApproveEdits} onChange={(e) => setSt({ autoApproveEdits: e.target.checked })} /> 파일 수정 자동 승인
          </label>
          <label className="chk">
            <input type="checkbox" checked={!!st.autoApproveCommands} onChange={(e) => setSt({ autoApproveCommands: e.target.checked })} /> 명령 실행 자동 승인
          </label>
          <label className="chk">
            <input type="checkbox" checked={!!st.autoReview} onChange={(e) => setSt({ autoReview: e.target.checked })} /> 자동 리뷰
          </label>
        </div>
        {more.length > 0 && (
          <div className="row hint" style={{ gap: 8, marginTop: 4 }}>
            <span>함께 적용하는 설정: {more.join(' · ')}</span>
            <button className="btn small ghost" type="button" onClick={dropMore} title="이 설정들은 적용할 때 바꾸지 않아요">
              빼기
            </button>
          </div>
        )}
      </div>
      <div className="field">
        터미널 <span className="hint">프로젝트 폴더에서 열고 명령을 입력해요. 같은 명령이 이미 돌고 있는 터미널이 있으면 새로 열지 않아요.</span>
        {s.terminals.map((t, i) => (
          <div key={i} className="row" style={{ marginTop: 4 }}>
            <select className="sel" value={t.shell} onChange={(e) => setS({ ...s, terminals: s.terminals.map((x, j) => (j === i ? { ...x, shell: e.target.value } : x)) })}>
              {shells.map((sh) => (
                <option key={sh.id} value={sh.id}>
                  {sh.name}
                </option>
              ))}
            </select>
            <input
              className="inp mono"
              placeholder="명령 (비우면 셸만 열어요), 예: npm run dev"
              value={t.command}
              onChange={(e) => setS({ ...s, terminals: s.terminals.map((x, j) => (j === i ? { ...x, command: e.target.value } : x)) })}
            />
            <button className="icon-btn" title="빼기" aria-label="빼기" onClick={() => setS({ ...s, terminals: s.terminals.filter((_, j) => j !== i) })}>
              <Icon name="close" />
            </button>
          </div>
        ))}
        {s.terminals.length < 6 && (
          <button className="btn small ghost" style={{ marginTop: 4, alignSelf: 'flex-start' }} onClick={() => setS({ ...s, terminals: [...s.terminals, { shell: shells[0]?.id ?? 'powershell', command: '' }] })}>
            터미널 더하기
          </button>
        )}
      </div>
      <div className="row" style={{ gap: 10 }}>
        <label className="field" style={{ flex: 1 }}>
          미리보기 주소
          <input className="inp mono" placeholder="http://localhost:5173" value={s.previewUrl ?? ''} onChange={(e) => setS({ ...s, previewUrl: e.target.value || undefined })} />
        </label>
        <label className="field">
          적용 후 보여 줄 탭
          <select className="sel" value={s.tab ?? ''} onChange={(e) => setS({ ...s, tab: (e.target.value || undefined) as StartSetup['tab'] })}>
            {Object.entries(TAB_LABEL).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="modal-foot">
        <div className="spacer" />
        <button className="btn ghost" onClick={onCancel}>
          취소
        </button>
        <button className="btn primary" disabled={!s.name.trim()} onClick={() => onSave(s)}>
          저장
        </button>
      </div>
    </div>
  );
}

export function SetupsPanel({ onClose }: { onClose: () => void }) {
  const { state, act, toast, confirm } = useApp();
  const back = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<{ list: StartSetup[]; autoId?: string } | null>(null);
  const [shells, setShells] = useState<Shell[]>([]);
  const [editing, setEditing] = useState<StartSetup | null>(null);
  const room = state.room!;
  const busy = !!room.activeAgentId || room.queue.length > 0 || room.tasks.some((t) => t.status === 'running' || t.status === 'queued' || !!t.stage);
  const changed = useRef(false);
  const escape = async () => {
    if (!editing) return onClose();
    if (!changed.current || (await confirm({ title: '저장 안 한 시작 구성', body: '바꾼 내용을 저장하지 않고 돌아갈까요?', ok: '버리기', danger: true }))) setEditing(null);
  };
  useModalKeys(back, () => void escape());

  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    return act<{ list: StartSetup[]; autoId?: string }>('setups.list').then((d) => (d ? setData(d) : setFailed(true)));
  };
  useEffect(() => {
    void load();
    void call<{ shells: Shell[] }>('pty.info')
      .then((r) => setShells(r.shells))
      .catch(() => setShells([{ id: 'powershell', name: 'PowerShell' }]));
  }, []);
  const names = new Map((state.config?.profiles ?? []).map((p) => [p.id, p.name]));

  /** What is on now: agents, the room's settings, the project's terminals and their commands, the preview page. */
  const fromNow = async (): Promise<StartSetup> => {
    const info = await call<{ terms: { info: { shell: string; cwd: string; alive: boolean; taskId?: string; command?: string } }[] }>('pty.info').catch(() => ({ terms: [] }));
    const st = room.settings;
    const url = localStorage.getItem(`ai-de.preview:${room.projectDir}`) ?? '';
    return {
      id: '',
      name: '',
      agents: (state.config?.profiles ?? []).filter((p) => p.enabled).map((p) => p.id),
      settings: {
        mode: st.mode,
        leaderId: st.leaderId,
        executorIds: st.executorIds,
        autoApproveEdits: st.autoApproveEdits,
        autoApproveCommands: st.autoApproveCommands,
        autoReview: st.autoReview,
        reviewerId: st.reviewerId,
        maxConcurrentTasks: st.maxConcurrentTasks,
        maxHops: st.maxHops,
      },
      terminals: info.terms
        .map((t) => t.info)
        .filter((t) => t.alive && !t.taskId && t.cwd.toLowerCase() === room.projectDir.toLowerCase())
        .slice(0, 6)
        .map((t) => ({ shell: t.shell, command: t.command ?? '' })),
      previewUrl: /^https?:\/\//.test(url) ? url : undefined,
      tab: url ? 'preview' : undefined,
    };
  };

  const save = async (s: StartSetup) => {
    const r = await act<StartSetup>('setups.save', { setup: s });
    if (r) {
      setEditing(null);
      await load();
      toast(`시작 구성 「${r.name}」을 저장했어요`, 'info');
    }
  };
  const apply = async (s: StartSetup) => {
    const r = await act<{ opened: number; kept: number; failed: string[] }>('setups.apply', { id: s.id });
    if (r) {
      const done = `「${s.name}」을 적용했어요` + (r.opened ? ` · 터미널 ${r.opened}개 열었어요` : '') + (r.kept ? ` · 이미 돌던 터미널 ${r.kept}개는 그대로 뒀어요` : '');
      if (r.failed?.length) toast(`${done} · 적용하지 못한 것: ${r.failed.join(' / ')}`, 'error');
      else toast(done, 'info');
      onClose();
    }
  };
  const remove = async (s: StartSetup) => {
    if (!(await confirm({ title: '시작 구성 지우기', body: `「${s.name}」을 지울까요?`, ok: '지우기', danger: true }))) return;
    if ((await act('setups.delete', { id: s.id })) !== undefined) await load();
  };
  const setAuto = async (s: StartSetup) => {
    if ((await act('setups.auto', { id: data?.autoId === s.id ? '' : s.id })) !== undefined) await load();
  };

  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && !editing && onClose()}>
      <div className="modal wide setups">
        <h2>시작 구성</h2>
        <div className="hint" style={{ marginBottom: 10 }}>
          에이전트, 대화 방식과 승인, 터미널 명령, 미리보기 주소를 저장해 두고 한 번에 되돌려요. 「열 때 자동」을 켜면 프로젝트를 열 때마다 적용돼요.
        </div>
        {editing ? (
          <Editor draft={editing} shells={shells} onSave={save} onCancel={() => setEditing(null)} onChanged={(v) => (changed.current = v)} />
        ) : (
          <>
            {failed ? (
              <LoadFailed again={() => void load()} />
            ) : !data ? (
              <div className="hint">불러오는 중…</div>
            ) : data.list.length === 0 ? (
              <div className="note">저장한 시작 구성이 없어요. 지금 상태(켜진 에이전트, 모드, 열린 터미널, 미리보기 주소)로 하나 만들어 보세요.</div>
            ) : (
              data.list.map((s) => (
                <div key={s.id} className="task setup-row">
                  <div className="t-head">
                    <span className="t-title">{s.name}</span>
                    {data.autoId === s.id && <span className="st done">열 때 자동</span>}
                  </div>
                  <div className="hint">{summary(s, names) || '바꾸는 것이 없어요'}</div>
                  <div className="t-actions">
                    <button className="btn small primary" disabled={busy} onClick={() => apply(s)} title={busy ? '에이전트가 응답 중이거나 작업이 돌고 있어요' : ''}>
                      적용
                    </button>
                    <button className="btn small" onClick={() => setEditing(s)}>
                      편집
                    </button>
                    <button className="btn small ghost" onClick={() => setAuto(s)}>
                      {data.autoId === s.id ? '자동 적용 끄기' : '열 때 자동 적용'}
                    </button>
                    <button className="btn small ghost" onClick={() => remove(s)}>
                      지우기
                    </button>
                  </div>
                </div>
              ))
            )}
            <div className="modal-foot">
              <div className="spacer" />
              <button className="btn ghost" onClick={onClose}>
                닫기
              </button>
              <button className="btn primary" onClick={async () => setEditing(await fromNow())}>
                지금 상태로 새로 만들기
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
