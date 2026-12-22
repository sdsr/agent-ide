// The two choices that decide what happens to the next message, right under the message box: how the agents work
// together (mode), and what they may do without asking (approval).
import type { AgentProfile, RoomMode, RoomSettings } from '../core/types';
import { Icon, type IconName } from './icons';
import { arrowKeys, PopButton } from './Menu';
import { leaderOf, useApp } from './util';

export const MODES: { id: RoomMode; label: string; icon: IconName; text: string }[] = [
  { id: 'chat', label: '그룹 채팅', icon: 'chat', text: '여러 에이전트와 한 대화에서 이야기해요. 「수정 가능」인 에이전트만 파일을 고쳐요.' },
  { id: 'lead', label: '리더 + 자문', icon: 'users', text: '리더 한 명이 작업하고, 다른 에이전트는 의견만 내요.' },
  { id: 'parallel', label: '병렬 개발', icon: 'split', text: '에이전트마다 별도 브랜치에서 여러 작업을 동시에 해요.' },
];

const HOPS = [2, 4, 8, 12, 20];

export function ModeControl({ profiles }: { profiles: AgentProfile[] }) {
  const { state, act, showTab } = useApp();
  const s = state.room!.settings;
  const mode = MODES.find((m) => m.id === s.mode) ?? MODES[0];
  const patch = (p: Partial<RoomSettings>) => act('room.settings', { patch: p });
  const leader = leaderOf(profiles, s);
  const agentSelect = (value: string, onChange: (id: string) => void, auto?: string) => (
    <select className="sel" value={value} onChange={(e) => onChange(e.target.value)}>
      {auto && <option value="">{auto}</option>}
      {profiles.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
  const pick = async (id: RoomMode) => {
    if (id === s.mode) return;
    // The task list is where parallel work happens; this is the only time a panel opens by itself.
    if ((await patch({ mode: id })) !== undefined && id === 'parallel') showTab('tasks');
  };
  return (
    <PopButton
      className="ctl mode"
      side="top"
      popClass="ctl-pop"
      title="대화 방식"
      button={
        <>
          <Icon name={mode.icon} />
          <span className="ctl-text">
            {mode.label}
            {s.autoReview && ' · 자동 리뷰'}
          </span>
          <Icon name="chevronDown" size={12} />
        </>
      }
    >
      {() => (
        <>
          <div className="choices" role="radiogroup" onKeyDown={(e) => arrowKeys(e, e.currentTarget)} aria-label="대화 방식">
            {MODES.map((m) => (
              <button key={m.id} type="button" role="radio" aria-checked={s.mode === m.id} className={`choice ${s.mode === m.id ? 'on' : ''}`} onClick={() => void pick(m.id)}>
                <Icon name={m.icon} />
                <span>
                  <b>{m.label}</b>
                  <small>{m.text}</small>
                </span>
              </button>
            ))}
          </div>
          <hr />
          {s.mode !== 'chat' && (
            <label className="opt" title="파일을 고치는 에이전트">
              <span>리더</span>
              {agentSelect(leader ?? '', (id) => void patch({ leaderId: id }))}
            </label>
          )}
          {s.mode === 'parallel' && (
            <label className="opt" title="리더가 /task로 나눈 작업을 바로 시작하지 않고, 대화에 계획 카드로 보여 줘요. 고치고 승인하면 시작해요.">
              <span>작업 계획 승인</span>
              <input type="checkbox" checked={!!s.taskApproval} onChange={(e) => void patch({ taskApproval: e.target.checked })} />
            </label>
          )}
          <label className="opt" title="에이전트가 파일을 바꾸면 다른 에이전트가 그 변경을 읽기 전용으로 리뷰해요. 고칠 게 있으면 작성자에게 돌려보내요.">
            <span>자동 리뷰</span>
            <input type="checkbox" checked={!!s.autoReview} onChange={(e) => void patch({ autoReview: e.target.checked })} />
          </label>
          {s.autoReview && (
            <label className="opt" title="리뷰할 에이전트">
              <span>리뷰어</span>
              {agentSelect(s.reviewerId ?? '', (id) => void patch({ reviewerId: id }), '자동')}
            </label>
          )}
          <label className="opt" title="메시지 하나에 에이전트끼리 주고받을 수 있는 최대 횟수">
            <span>에이전트끼리 최대 왕복</span>
            <select className="sel" value={s.maxHops} onChange={(e) => void patch({ maxHops: Number(e.target.value) })}>
              {[...new Set([...HOPS, s.maxHops])]
                .sort((a, b) => a - b)
                .map((n) => (
                  <option key={n} value={n}>
                    {n}번
                  </option>
                ))}
            </select>
          </label>
        </>
      )}
    </PopButton>
  );
}

type Approval = { edits: boolean; commands: boolean; label: string; text: string };
const APPROVALS: Approval[] = [
  { edits: false, commands: false, label: '매번 확인', text: '파일을 고치거나 명령을 실행하기 전에 물어요.' },
  { edits: true, commands: false, label: '수정만 자동', text: '파일은 바로 고치고, 명령은 실행하기 전에 물어요.' },
  { edits: true, commands: true, label: '명령까지 자동', text: '파일 수정도 명령 실행도 묻지 않아요. 믿을 수 있는 폴더에서만 쓰세요.' },
];
/** Only a start setup or an older version leaves this pair; it is shown so the state is never hidden. */
const COMMANDS_ONLY: Approval = { edits: false, commands: true, label: '명령만 자동', text: '파일을 고치기 전에는 묻고, 명령은 묻지 않고 실행해요.' };

export function ApprovalControl() {
  const { state, act } = useApp();
  const s = state.room!.settings;
  const is = (a: Approval) => a.edits === s.autoApproveEdits && a.commands === s.autoApproveCommands;
  const now = APPROVALS.find(is) ?? COMMANDS_ONLY;
  const list = now === COMMANDS_ONLY ? [...APPROVALS, COMMANDS_ONLY] : APPROVALS;
  return (
    <PopButton
      className={`ctl${now.commands ? ' caution' : ''}`}
      side="top"
      popClass="ctl-pop"
      title="승인: 에이전트가 묻지 않고 할 수 있는 일"
      button={
        <>
          <Icon name={now.commands ? 'shieldAlert' : 'shield'} />
          <span className="ctl-text">{now.label}</span>
          <Icon name="chevronDown" size={12} />
        </>
      }
    >
      {(close) => (
        <div className="choices" role="radiogroup" onKeyDown={(e) => arrowKeys(e, e.currentTarget)} aria-label="승인">
          {list.map((a) => (
            <button
              key={a.label}
              type="button"
              role="radio"
              aria-checked={is(a)}
              className={`choice ${is(a) ? 'on' : ''}${a.commands ? ' caution' : ''}`}
              onClick={() => {
                close();
                if (!is(a)) void act('room.settings', { patch: { autoApproveEdits: a.edits, autoApproveCommands: a.commands } });
              }}
            >
              <Icon name={a.commands ? 'shieldAlert' : 'shield'} />
              <span>
                <b>{a.label}</b>
                <small>{a.text}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </PopButton>
  );
}
