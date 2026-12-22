// The tasks tab: parallel tasks in their own git worktrees, and the per-project commands that prepare, check and follow them.
import { useEffect, useRef, useState } from 'react';
import type { DiffComment, TaskHooks, TaskInfo, TaskSchedule, TaskSpent, TaskStage } from '../core/types';
import { durationText } from './Chat';
import { call } from './api';
import { Chevron, Icon } from './icons';
import { EmptyState } from './Mascot';
import { MenuButton, type MenuEntry } from './Menu';
import { TaskFiles } from './TaskFiles';
import { DiffView, money, NoRepo, timeText, tokens, useApp, useDraft, useOneAtATime } from './util';

const ST_LABEL: Record<string, string> = { queued: '대기', running: '진행 중', done: '완료', failed: '실패', cancelled: '중단', merged: '병합됨', discarded: '폐기됨' };
const STAGE_LABEL: Record<TaskStage, string> = { setup: '작업 준비 중', check: '확인 중', merge: '병합 중', postMerge: '병합 후 명령 중', pr: 'PR 만드는 중', sync: '최신 반영 중' };
const NO_HOOKS: TaskHooks = { copy: [], setup: '', check: '', postMerge: '', dev: '' };

type Draft = { copy: string; setup: string; check: string; postMerge: string; dev: string };
const toDraft = (h: TaskHooks): Draft => ({ copy: h.copy.join('\n'), setup: h.setup, check: h.check, postMerge: h.postMerge, dev: h.dev });
const short = (s: string) => (s.split('\n').filter(Boolean).length > 1 ? `${s.split('\n')[0]} …` : s);

/** Per-project commands for task folders; kept in the app's data for this project, never in the repository. */
function HookSettings() {
  const { state, act, toast } = useApp();
  const hooks = state.room!.settings.hooks ?? NO_HOOKS;
  const [open, setOpen] = useDraft('hooks.open', false);
  // What was edited and not saved; folding the form or leaving the tab keeps it, 「닫기」 drops it.
  const [edited, setD] = useDraft<Draft | null>('hooks.edited', null);
  const d = edited ?? toDraft(hooks);
  const changed = JSON.stringify(d) !== JSON.stringify(toDraft(hooks));
  const set = (k: keyof Draft) => (e: React.ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => setD({ ...d, [k]: e.target.value });
  const parts = [
    hooks.copy.length ? `복사 ${hooks.copy.length}개` : '',
    hooks.setup ? `준비: ${short(hooks.setup)}` : '',
    hooks.check ? `확인: ${short(hooks.check)}` : '',
    hooks.postMerge ? `병합 후: ${short(hooks.postMerge)}` : '',
    hooks.dev ? `개발 서버: ${short(hooks.dev)}` : '',
  ].filter(Boolean);

  const save = async () => {
    const r = await act('room.settings', { patch: { hooks: { ...d, copy: d.copy.split(/\r?\n/) } } });
    if (r !== undefined) {
      toast('작업 준비·병합 설정을 저장했어요', 'info');
      setD(null);
      setOpen(false);
    }
  };

  return (
    <div className={`fold${open ? ' open' : ''}`}>
      <button type="button" className="fold-line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Chevron open={open} />
        작업 준비·병합 설정
        {!open && parts.length > 0 && <span className="hint hooks-sum">{parts.join(' · ')}</span>}
      </button>
      {open && (
        <div className="hooks-form">
          <label>
            새 작업 폴더에 복사할 파일 <span className="hint">한 줄에 하나, 프로젝트 기준 경로 (* 와 ? 는 마지막 이름에만)</span>
            <textarea className="inp mono" rows={3} placeholder={'.env\n.env.local\nconfig/*.local.json'} value={d.copy} onChange={set('copy')} />
          </label>
          <label>
            작업 준비 명령 <span className="hint">새 작업 폴더에서, 에이전트가 시작하기 전에</span>
            <textarea className="inp mono" rows={2} placeholder="npm ci" value={d.setup} onChange={set('setup')} />
          </label>
          <label>
            병합 전 확인 명령 <span className="hint">작업 폴더에서 병합 직전에. 실패하면 병합하지 않아요</span>
            <textarea className="inp mono" rows={2} placeholder="npm test" value={d.check} onChange={set('check')} />
          </label>
          <label>
            병합 후 명령 <span className="hint">프로젝트 폴더에서 병합한 뒤에</span>
            <textarea className="inp mono" rows={2} placeholder="npm install" value={d.postMerge} onChange={set('postMerge')} />
          </label>
          <label>
            개발 서버 명령 <span className="hint">작업 카드 메뉴의 「개발 서버 실행」이 작업 폴더의 PowerShell 터미널에서 실행해요</span>
            <textarea className="inp mono" rows={1} placeholder="npm run dev" value={d.dev} onChange={set('dev')} />
          </label>
          <div className="hint">
            명령은 Windows PowerShell로 한 줄씩 차례로 실행하고, 실패한 줄(종료 코드가 0이 아니거나 오류가 난 명령)에서 멈춰요. 입력을 기다리는 명령은 쓸 수 없어요. 환경 변수 AI_DE_PROJECT, AI_DE_TASK_DIR,
            AI_DE_TASK_BRANCH, AI_DE_TASK_ID를 쓸 수 있어요. 복사하거나 준비 명령이 만든 파일은 에이전트가 고치지 않는 한 작업 커밋에 들어가지 않아요. 이 설정은 이 컴퓨터의 앱 데이터에만 저장돼요.
          </div>
          <div className="t-actions">
            <button className="btn small primary" disabled={!changed} onClick={save}>
              저장
            </button>
            <button
              className="btn small ghost"
              onClick={() => {
                setD(null);
                setOpen(false);
              }}
            >
              닫기
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const daysText = (d: number[]) =>
  d.length === 7 ? '매일' : d.join() === '1,2,3,4,5' ? '평일' : d.join() === '0,6' ? '주말' : d.map((x) => DAYS[x]).join('·');

/** Tasks that start at a time of day while the app has this project open. */
function Schedules() {
  const { state, act, toast, confirm } = useApp();
  const room = state.room!;
  const list = room.settings.schedules ?? [];
  const enabled = (state.config?.profiles ?? []).filter((p) => p.enabled);
  const [open, setOpen] = useDraft('schedule.open', false);
  const [starting, startOnce] = useOneAtATime();
  const blank = (): TaskSchedule => ({ id: '', name: '', time: '09:00', days: [1, 2, 3, 4, 5], agentIds: enabled[0] ? [enabled[0].id] : [], description: '', enabled: true });
  const [draft, setDraft] = useDraft<TaskSchedule | null>('schedule.edited', null);
  const save = async (next: TaskSchedule[]) => (await act('room.settings', { patch: { schedules: next } })) !== undefined;
  const submit = async () => {
    if (!draft) return;
    const next = draft.id ? list.map((s) => (s.id === draft.id ? draft : s)) : [...list, draft];
    if (await save(next)) {
      setDraft(null);
      toast(draft.id ? '예약을 바꿨어요' : '예약을 만들었어요. 다음 시각부터 돌아요.', 'info');
    }
  };
  const set = (patch: Partial<TaskSchedule>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  return (
    <div className={`fold${open ? ' open' : ''}`}>
      <button type="button" className="fold-line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Chevron open={open} />
        예약 실행
        {!open && list.length > 0 && <span className="hint hooks-sum">{list.map((s) => `${s.enabled ? '' : '(꺼짐) '}${s.name} ${daysText(s.days)} ${s.time}`).join(' · ')}</span>}
      </button>
      {open && (
        <div className="hooks-form">
          <div className="hint">정한 요일·시각에 작업을 맡겨요. 앱이 켜져 있고 이 프로젝트가 열려 있을 때만 돌아요. 그 시각을 10분 넘게 놓치면 건너뛰고, 지난번 작업이 아직 돌고 있어도 건너뛰어요.</div>
          {list.map((s) => {
            // lastRun is also set when a schedule is made or changed (so it starts at its next time): the tasks say when it ran.
            const ran = Math.max(0, ...room.tasks.filter((t) => t.createdBy === `$schedule:${s.id}`).map((t) => t.createdAt));
            return (
              <div key={s.id} className="row sched" style={{ gap: 8, flexWrap: 'wrap' }}>
                <input type="checkbox" checked={s.enabled} title="켜기/끄기" onChange={(e) => save(list.map((x) => (x.id === s.id ? { ...x, enabled: e.target.checked } : x)))} />
                <div className="sched-main">
                  <div className="t-title" title={s.description}>
                    {s.name}
                  </div>
                  <div className="hint">
                    {daysText(s.days)} {s.time} · {s.agentIds.map((a) => `@${a}`).join(' ')}
                    {ran ? ` · 마지막 실행 ${timeText(ran)}` : ''}
                  </div>
                </div>
                <button className="btn small ghost" disabled={starting} onClick={() => startOnce(async () => (await act<string[]>('schedule.run', { id: s.id }))?.length && toast(`「${s.name}」 작업을 맡겼어요`, 'info'))}>
                  지금 실행
                </button>
                <button className="btn small ghost" onClick={() => setDraft({ ...s })}>
                  고치기
                </button>
                <button
                  className="btn small ghost"
                  onClick={async () => {
                    if (await confirm({ title: '예약 지우기', body: `예약 「${s.name}」을 지울까요? 이미 맡긴 작업은 그대로예요.`, ok: '지우기', danger: true })) save(list.filter((x) => x.id !== s.id));
                  }}
                >
                  지우기
                </button>
              </div>
            );
          })}
          {draft ? (
            <div className="sched-form">
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <input className="inp" style={{ flex: 1, minWidth: 160 }} placeholder="이름 (비우면 작업 첫 줄)" value={draft.name} onChange={(e) => set({ name: e.target.value })} />
                <input className="inp" type="time" value={draft.time} onChange={(e) => set({ time: e.target.value })} />
              </div>
              <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
                {EVERY_DAY.map((d) => (
                  <label key={d} className={`agent-pick ${draft.days.includes(d) ? 'on' : ''}`}>
                    <input type="checkbox" checked={draft.days.includes(d)} onChange={() => set({ days: draft.days.includes(d) ? draft.days.filter((x) => x !== d) : [...draft.days, d].sort() })} />
                    {DAYS[d]}
                  </label>
                ))}
                <span className="hint" style={{ marginLeft: 8 }}>맡길 에이전트</span>
                {enabled.map((p) => (
                  <label key={p.id} className={`agent-pick ${draft.agentIds.includes(p.id) ? 'on' : ''}`}>
                    <input
                      type="checkbox"
                      checked={draft.agentIds.includes(p.id)}
                      onChange={() => set({ agentIds: draft.agentIds.includes(p.id) ? draft.agentIds.filter((x) => x !== p.id) : [...draft.agentIds, p.id] })}
                    />
                    {p.name}
                  </label>
                ))}
              </div>
              <textarea className="inp" rows={3} style={{ width: '100%' }} placeholder="할 일 (예: 의존성 업데이트를 확인하고 테스트를 돌려 줘)" value={draft.description} onChange={(e) => set({ description: e.target.value })} />
              <div className="t-actions">
                <button className="btn small primary" disabled={!draft.description.trim() || !draft.days.length || !draft.agentIds.length} onClick={submit}>
                  {draft.id ? '저장' : '예약 만들기'}
                </button>
                <button className="btn small ghost" onClick={() => setDraft(null)}>
                  취소
                </button>
              </div>
            </div>
          ) : (
            <div className="t-actions">
              <button className="btn small" disabled={list.length >= 20} onClick={() => setDraft(blank())}>
                + 예약 추가
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** What a task's runs took: time, then cost and tokens as the agent reported them. */
function spentText(s: TaskSpent, runs?: number): string {
  const parts = [`${runs && runs > 1 ? `${runs}번 실행 · ` : ''}${durationText(s.ms)}`];
  if (s.cost) parts.push(`비용 ${money(s.cost)}${s.otherCost ? ` 외 다른 통화 ${s.otherCost}번` : ''}`);
  if (s.input || s.output) parts.push(`입력 ${tokens(s.input ?? 0)} · 출력 ${tokens(s.output ?? 0)}`);
  return parts.join(' · ');
}

/** The tasks of this project together; cost in each currency reported. */
function Totals({ tasks }: { tasks: TaskInfo[] }) {
  const done = tasks.filter((t) => t.spent);
  // One task's own line says the same.
  if (done.length < 2) return null;
  let ms = 0;
  let input = 0;
  let output = 0;
  const cost = new Map<string, number>();
  for (const t of done) {
    ms += t.spent!.ms;
    input += t.spent!.input ?? 0;
    output += t.spent!.output ?? 0;
    if (t.spent!.cost) cost.set(t.spent!.cost.currency, (cost.get(t.spent!.cost.currency) ?? 0) + t.spent!.cost.amount);
  }
  const parts = [`작업 ${done.length}개 · 실행 ${durationText(ms)}`];
  if (cost.size) parts.push(`비용 ${[...cost].map(([currency, amount]) => money({ currency, amount })).join(' + ')}`);
  if (input || output) parts.push(`입력 ${tokens(input)} · 출력 ${tokens(output)}`);
  return (
    <div className="hint totals" title="이 프로젝트의 작업이 지금까지 쓴 시간과, 에이전트가 알려 준 비용·토큰의 합이에요. 비용을 알려 주지 않는 에이전트는 빠져요.">
      합계: {parts.join(' · ')}
    </div>
  );
}

const PR_STATE: Record<string, string> = { OPEN: '열림', MERGED: '병합됨', CLOSED: '닫힘' };
const PR_REVIEW: Record<string, string> = { APPROVED: '승인됨', CHANGES_REQUESTED: '수정 요청', REVIEW_REQUIRED: '리뷰 필요' };

/** The task's pull request: its state, checks and review, as gh said (asked again when old). */
function PrLine({ t }: { t: TaskInfo }) {
  const { act } = useApp();
  const [busy, setBusy] = useState(false);
  const ask = async (force: boolean) => {
    setBusy(true);
    await act('task.prStatus', { id: t.id, force });
    setBusy(false);
  };
  // Once when the card shows: the server answers from what it asked lately.
  useEffect(() => {
    // Quietly: no gh, or no login, says so only when asked with the button.
    if (!t.pr || Date.now() - t.pr.at > 120000) call('task.prStatus', { id: t.id }).catch(() => undefined);
  }, [t.id]);
  const p = t.pr;
  return (
    <div className="row hint pr-line" style={{ gap: 8, flexWrap: 'wrap' }}>
      <span>
        PR:{' '}
        <a href={t.prUrl} target="_blank" rel="noopener noreferrer">
          {t.prUrl!.replace(/^https:\/\/github\.com\//, '')}
        </a>
      </span>
      {p && (
        <>
          <span className={`pr-state ${p.state.toLowerCase()}`}>{PR_STATE[p.state] ?? p.state}</span>
          {p.pass + p.fail + p.pending > 0 ? (
            <span>
              검사 <span className="ok">통과 {p.pass}</span>
              {p.fail > 0 && (
                <span className="err" title={p.failed.join('\n')}>
                  {' '}
                  · 실패 {p.fail}
                  {p.failed.length ? ` (${p.failed.slice(0, 2).join(', ')}${p.fail > 2 ? '…' : ''})` : ''}
                </span>
              )}
              {p.pending > 0 && <span> · 진행 중 {p.pending}</span>}
            </span>
          ) : (
            <span>검사 없음</span>
          )}
          {p.review && <span>리뷰: {PR_REVIEW[p.review] ?? p.review}</span>}
          <span title={new Date(p.at).toLocaleString()}>{timeText(p.at)} 기준</span>
        </>
      )}
      <button className="btn small ghost" disabled={busy} onClick={() => ask(true)} title="gh로 PR 상태를 다시 읽어요">
        {busy ? '읽는 중…' : '새로 고침'}
      </button>
    </div>
  );
}

/** What a person has to do before this task is merged; a merge waits until every one is ticked. */
function Todos({ t, adding, onClose }: { t: TaskInfo; adding: boolean; onClose: () => void }) {
  const { act } = useApp();
  const [text, setText] = useState('');
  const list = t.todos ?? [];
  const live = t.status !== 'merged' && t.status !== 'discarded';
  const [, once] = useOneAtATime();
  const add = () =>
    once(async () => {
      if (text.trim() && (await act('task.todo', { id: t.id, add: text })) !== undefined) setText('');
    });
  if (!list.length && !adding) return null;
  return (
    <div className="todos">
      {list.map((x) => (
        <div key={x.id} className={`todo ${x.done ? 'done' : ''}`}>
          <label>
            <input type="checkbox" checked={x.done} disabled={!live} onChange={() => act('task.todo', { id: t.id, toggle: x.id })} />
            {x.text}
          </label>
          {live && (
            <button className="icon-btn" onClick={() => act('task.todo', { id: t.id, remove: x.id })} title="지우기" aria-label="지우기">
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
      ))}
      {live && adding && (
        <div className="row" style={{ gap: 6 }}>
          <input
            className="inp"
            autoFocus
            placeholder="병합 전에 직접 확인할 일 (Enter로 추가)"
            value={text}
            maxLength={300}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void add();
              if (e.key === 'Escape') onClose();
            }}
          />
          <button className="btn small" disabled={!text.trim()} onClick={add}>
            추가
          </button>
        </div>
      )}
    </div>
  );
}

const FOLLOW_TIP = '같은 작업 폴더에서 에이전트에게 더 시켜요. 변경을 열고 줄을 누르면 코멘트를 달 수 있어요';

/** How much a task changed, from the last line of git's own summary: "1 file changed, 10 insertions(+), 2 deletions(-)". */
function DiffCount({ stat }: { stat: string }) {
  const n = (re: RegExp) => Number(re.exec(stat)?.[1] ?? 0);
  const files = n(/(\d+) files? changed/);
  if (!files) return null;
  return (
    <span className="lines" title={stat.trim()}>
      <span className="add">+{n(/(\d+) insertions?/)}</span> <span className="del">−{n(/(\d+) deletions?/)}</span>
    </span>
  );
}

const NO_COMMENTS: DiffComment[] = [];

function TaskCard({ t, diff, onDiff }: { t: TaskInfo; diff: string | null; onDiff: (t: TaskInfo) => void }) {
  const { state, act, toast, confirm, showTab } = useApp();
  const [files, setFiles] = useState(false);
  const [adding, setAdding] = useState(false);
  // The follow-up box (null: closed) and the comments on the diff that go with it.
  const [follow, setFollow] = useDraft<string | null>(`task:${t.id}:follow`, null);
  const [comments, setComments] = useDraft(`task:${t.id}:comments`, NO_COMMENTS);
  const [sending, sendOnce] = useOneAtATime();
  const terminal = async (dev = false) => {
    const r = await act('pty.open', { shell: localStorage.getItem('ai-de.shell') ?? 'powershell', cols: 80, rows: 24, taskId: t.id, dev });
    if (r !== undefined) showTab('term');
  };
  const hooks = state.room!.settings.hooks ?? NO_HOOKS;
  // The others that did the same work: picking this one discards them.
  const others = t.group ? state.room!.tasks.filter((x) => x.group === t.group && x.id !== t.id && x.status !== 'merged' && x.status !== 'discarded') : [];

  const merge = async (skipCheck = false) => {
    const check = hooks.check && !skipCheck ? `\n병합 전에 작업 폴더에서 확인 명령(${short(hooks.check)})을 먼저 실행해요.` : '';
    const body = t.group
      ? `작업 #${t.id}(@${t.agentId})을 ${skipCheck ? '병합 전 확인 없이 ' : ''}현재 브랜치에 병합할까요?` +
        (others.length ? `\n같은 일을 한 나머지 작업은 폐기해요(되돌릴 수 없어요): ${others.map((x) => `#${x.id} @${x.agentId} (${ST_LABEL[x.status]})`).join(', ')}` : '') +
        check
      : skipCheck
        ? `작업 #${t.id}을 병합 전 확인 없이 현재 브랜치에 병합할까요?`
        : `작업 #${t.id}의 브랜치를 현재 브랜치에 병합할까요?` + check;
    const ok = t.group ? (skipCheck ? '확인 없이 이걸로 병합' : '이걸로 병합') : skipCheck ? '확인 없이 병합' : '병합';
    if (!(await confirm({ title: t.group ? '이 결과로 병합' : '작업 병합', body, ok, danger: skipCheck || others.length > 0 }))) return;
    const action = t.group ? 'task.pick' : 'task.merge';
    let r: { discarded: string[] } | undefined;
    for (let dropUncommitted = false; ; dropUncommitted = true) {
      try {
        r = await call<{ discarded: string[] }>(action, { id: t.id, skipCheck, dropUncommitted });
        break;
      } catch (e: any) {
        // Changes in the task folder that no commit has: merging removes the folder with them. Asked again when more of
        // them turn up while this question is open.
        if (e?.code !== 'UNCOMMITTED') return toast(e?.message ?? String(e));
        if (!(await confirm({ title: '커밋 안 된 수정', body: e.message, ok: '버리고 병합', danger: true }))) return;
      }
    }
    if (r !== undefined) toast(`작업 #${t.id}을 병합했어요` + (r?.discarded?.length ? ` (나머지 ${r.discarded.length}개 폐기)` : ''), 'info');
  };
  const pr = async () => {
    const body =
      `작업 #${t.id}의 브랜치(${t.branch})를 origin에 올리고 GitHub PR을 만들까요?\n제목: ${t.title}\n` +
      `받을 브랜치: ${t.baseBranch ? `${t.baseBranch} (원격에 없으면 저장소 기본 브랜치)` : '저장소 기본 브랜치'}\n` +
      'GitHub CLI(gh)로 로그인돼 있어야 해요. 작업과 작업 폴더는 그대로 남아요.';
    if (!(await confirm({ title: 'PR 만들기', body, ok: 'PR 만들기' }))) return;
    const url = await act<string>('task.pr', { id: t.id });
    if (url) {
      toast('PR을 만들었어요', 'info');
      if (/^https:\/\//.test(url)) window.open(url, '_blank', 'noopener');
    }
  };
  const busy = !!t.stage || !!t.discarding;
  const finished = t.status === 'done' || t.status === 'failed' || t.status === 'cancelled';
  // The folder is there from the start of the run until a merge or discard (a restart cancels a running task, keeps it).
  const hasFolder = t.status === 'running' || finished;
  const canFollow = finished && !t.prUrl && !busy;
  const openTodos = (t.todos ?? []).filter((x) => !x.done).length;
  const sendFollow = () =>
    sendOnce(async () => {
      const r = await act('task.followup', { id: t.id, text: follow ?? '', comments });
      if (r === undefined) return;
      setFollow(null);
      setComments(NO_COMMENTS);
      toast(`작업 #${t.id}에 후속 지시를 보냈어요`, 'info');
    });

  const toggleFollow = () => setFollow(follow === null ? '' : null);
  const live = t.status !== 'merged' && t.status !== 'discarded';
  const discard = async () => {
    const body = `작업 #${t.id}의 worktree와 브랜치를 지울까요? 되돌릴 수 없어요.` + (t.prUrl ? '\nGitHub의 PR과 원격 브랜치는 그대로 남아요.' : '');
    if (await confirm({ title: '작업 폐기', body, ok: '폐기', danger: true })) act('task.discard', { id: t.id });
  };
  const folder = hasFolder && !t.discarding;
  const menu: MenuEntry[] = [
    { text: `브랜치 ${t.branch}` },
    canFollow && t.status === 'done' && { label: '후속 지시', icon: 'comment', title: FOLLOW_TIP, onClick: toggleFollow },
    t.status === 'done' && !t.prUrl && !!t.diffStat && { label: 'PR 만들기', icon: 'pr', disabled: busy, title: '작업 브랜치를 올리고 GitHub PR을 만들어요 (gh 필요)', onClick: () => void pr() },
    finished && !!hooks.check && { label: '확인 실행', icon: 'check', disabled: busy, title: `작업 폴더에서 실행: ${hooks.check}`, onClick: () => void act('task.check', { id: t.id }) },
    t.status === 'done' &&
      !!hooks.check &&
      !!t.check &&
      !t.check.ok && { label: t.group ? '확인 없이 이걸로 병합' : '확인 없이 병합', icon: 'alert', disabled: busy || openTodos > 0, onClick: () => void merge(true) },
    live && { label: '병합 전 할 일 적기', icon: 'list', title: '병합 전에 사람이 직접 할 일(화면 확인, 수동 테스트)을 적어요. 모두 체크해야 병합돼요', onClick: () => setAdding(true) },
    'line',
    folder && { label: '작업 폴더 파일 보기', icon: 'folder', title: '작업 폴더의 파일을 읽기 전용으로 봐요', onClick: () => setFiles(true) },
    folder && { label: '작업 폴더 터미널', icon: 'terminal', title: '이 작업 폴더에서 터미널을 열어요', onClick: () => void terminal() },
    folder && !!hooks.dev && { label: '개발 서버 실행', icon: 'eye', title: `작업 폴더의 터미널에서 실행: ${hooks.dev}`, onClick: () => void terminal(true) },
    'line',
    live && {
      label: '폐기',
      icon: 'trash',
      danger: true,
      disabled: !!t.discarding || (t.stage === 'merge' && !t.waiting) || t.stage === 'postMerge' || t.stage === 'pr' || t.stage === 'sync',
      onClick: () => void discard(),
    },
  ];

  return (
    <div className="task">
      <div className="t-head">
        <span className={`st ${t.status}`}>{ST_LABEL[t.status]}</span>
        <span className="t-title" title={t.description}>
          {t.title}
        </span>
        <MenuButton title={`작업 #${t.id} 메뉴`} items={menu} />
      </div>
      <div className="hint t-sub" title={`맡긴 시각 ${timeText(t.createdAt)} · 브랜치 ${t.branch}`}>
        #{t.id} @{t.agentId}
        {t.spent && ` · ${spentText(t.spent, t.runs)}`}
        {(t.discarding || t.stage) && <span className="stage"> · {t.discarding ? '폐기 중' : t.waiting ? '병합 대기' : STAGE_LABEL[t.stage!]}</span>}
      </div>
      {t.waiting && !t.discarding && (
        <div className="row hint" style={{ gap: 8 }}>
          <span>{t.waiting}</span>
          <button className="btn small ghost" onClick={() => act('task.cancel', { id: t.id })} title="이 작업의 병합을 줄에서 빼요. 작업은 그대로예요">
            대기 취소
          </button>
        </div>
      )}
      {t.error && <pre className="t-err">{t.error}</pre>}
      {t.note && (
        <div className="hint" style={{ color: 'var(--warn)' }}>
          {t.note}
        </div>
      )}
      {t.overlap?.tasks.map((o) => {
        const other = state.room!.tasks.find((x) => x.id === o.id);
        return (
          <div key={o.id} className="hint overlap">
            #{o.id}{other ? ` @${other.agentId}` : ''}와 같은 파일을 고쳤어요: {o.files.join(', ')}
          </div>
        );
      })}
      {!!t.overlap?.project.length && (
        <div className="hint overlap">작업을 시작한 뒤 프로젝트에서도 바뀐 파일이에요: {t.overlap.project.join(', ')}. 병합할 때 충돌할 수 있어요.</div>
      )}
      {!!t.behind && t.status === 'done' && (
        <div className="row hint" style={{ gap: 8 }}>
          <span>프로젝트에 이 작업에 없는 커밋이 {t.behind}개 있어요.</span>
          {!t.prUrl && (
            <button className="btn small ghost" disabled={busy} onClick={() => act('task.sync', { id: t.id })} title="프로젝트의 최신 커밋을 이 작업 브랜치에 합쳐요. 충돌하면 에이전트가 풀어요">
              최신 반영
            </button>
          )}
        </div>
      )}
      {t.prUrl && <PrLine t={t} />}
      <Todos t={t} adding={adding} onClose={() => setAdding(false)} />
      {t.check && t.status !== 'merged' && t.status !== 'discarded' && (
        <details className="t-check">
          <summary className={t.check.ok ? 'ok' : 'err'}>
            확인 {t.check.ok ? '통과' : '실패'} · {timeText(t.check.at)}
          </summary>
          <pre>{t.check.output || '(출력 없음)'}</pre>
        </details>
      )}
      <div className="t-actions">
        {t.status === 'done' && (
          <button className="btn small primary" disabled={busy || openTodos > 0} onClick={() => merge()} title={openTodos ? `끝나지 않은 할 일이 ${openTodos}개 있어요` : undefined}>
            {t.group ? '이걸로 병합' : '병합'}
          </button>
        )}
        {canFollow && t.check && !t.check.ok && (
          <button className="btn small" onClick={() => setFollow('병합 전 확인이 실패했어요. 원인을 찾아 고쳐 주세요.')} title="확인 결과를 붙여 같은 에이전트에게 고치게 해요">
            에이전트에게 고치게 하기
          </button>
        )}
        {/* A task that did not finish: carrying on is the next step. For a done one it is in the menu. */}
        {canFollow && t.status !== 'done' && (
          <button className="btn small" onClick={toggleFollow} title={FOLLOW_TIP}>
            후속 지시
          </button>
        )}
        {(t.status === 'running' || finished) && (
          <button className="btn small" aria-expanded={diff !== null} onClick={() => onDiff(t)}>
            {diff !== null ? '변경 닫기' : '변경 보기'}
            {diff === null && t.diffStat && <DiffCount stat={t.diffStat} />}
          </button>
        )}
        {(t.status === 'running' || t.status === 'queued') && !t.discarding && (
          <button className="btn small danger" onClick={() => act('task.cancel', { id: t.id })}>
            중단
          </button>
        )}
        {(t.stage === 'check' || t.stage === 'postMerge') && !t.discarding && (
          <button className="btn small danger" onClick={() => act('task.cancel', { id: t.id })}>
            명령 중지
          </button>
        )}
      </div>
      {follow !== null && canFollow && (
        <div className="followup">
          <textarea
            className="inp"
            rows={3}
            autoFocus
            placeholder="에이전트에게 더 시킬 일이나 고칠 점을 적어 주세요. 「변경 보기」에서 줄을 누르면 그 줄에 코멘트를 달 수 있어요."
            value={follow}
            readOnly={sending}
            onChange={(e) => setFollow(e.target.value)}
          />
          {comments.length > 0 && <div className="hint">줄 코멘트 {comments.length}개를 같이 보내요.</div>}
          <div className="t-actions">
            <button className="btn small primary" disabled={sending || (!follow.trim() && !comments.length)} onClick={sendFollow}>
              {sending ? '보내는 중…' : '보내기'}
            </button>
            <button className="btn small ghost" onClick={() => setFollow(null)}>
              닫기
            </button>
          </div>
        </div>
      )}
      {diff !== null && (
        <div style={{ marginTop: 8 }}>
          <DiffView
            diff={diff}
            comments={canFollow ? comments : undefined}
            onComment={
              canFollow
                ? (c) => {
                    setComments([...comments, c]);
                    if (follow === null) setFollow('');
                  }
                : undefined
            }
            onRemove={(c) => setComments(comments.filter((x) => x !== c))}
          />
        </div>
      )}
      {files && <TaskFiles task={t} onClose={() => setFiles(false)} />}
    </div>
  );
}

/** Tasks made together for the same work, side by side; the user keeps one. */
function TaskGroup({ tasks, diffOf, onDiff }: { tasks: TaskInfo[]; diffOf: { id: string; diff: string } | null; onDiff: (t: TaskInfo) => void }) {
  const open = tasks.filter((t) => t.status !== 'merged' && t.status !== 'discarded');
  const picked = tasks.find((t) => t.status === 'merged');
  return (
    <div className="task-group">
      <div className="tg-head">
        <span className="t-title" title={tasks[0].description}>
          같은 일 {tasks.length}명 · {tasks[0].title}
        </span>
      </div>
      <div className="hint" style={{ marginBottom: 6 }}>
        {picked
          ? `@${picked.agentId}의 결과(#${picked.id})를 병합했어요.`
          : open.some((t) => t.status === 'running' || t.status === 'queued')
            ? '에이전트마다 따로 작업하고 있어요. 끝나면 결과를 비교해 하나를 「이걸로 병합」하면 나머지는 폐기돼요.'
            : '결과를 비교하고 하나를 「이걸로 병합」하면 나머지는 폐기돼요.'}
      </div>
      {tasks.map((t) => (
        <TaskCard key={t.id} t={t} diff={diffOf?.id === t.id ? diffOf.diff : null} onDiff={onDiff} />
      ))}
    </div>
  );
}

export function TasksPanel() {
  const { state, act } = useApp();
  const room = state.room!;
  const enabled = (state.config?.profiles ?? []).filter((p) => p.enabled);
  const [picked, setPicked] = useDraft<string[] | null>('task.agents', null);
  const agents = (picked ?? enabled.slice(0, 1).map((p) => p.id)).filter((id) => enabled.some((p) => p.id === id));
  const [desc, setDesc] = useDraft('task.text', '');
  const [giving, giveOnce] = useOneAtATime();
  const [diffOf, setDiffOf] = useState<{ id: string; diff: string; key: string } | null>(null);
  // What the diff depends on: a follow-up or 「최신 반영」 changes it while it is open.
  const diffKey = (t: TaskInfo) => `${t.status}|${t.baseCommit}|${t.diffStat ?? ''}|${t.runs ?? 0}|${t.spent?.ms ?? 0}`;

  // Two asked for in a row can answer in the other order: only the last one asked for shows.
  const asked = useRef(0);
  const showDiff = async (t: TaskInfo) => {
    const mine = ++asked.current;
    if (diffOf?.id === t.id) return setDiffOf(null);
    const key = diffKey(t);
    const r = await act<{ diff: string }>('task.diff', { id: t.id });
    if (r && mine === asked.current) setDiffOf({ id: t.id, diff: r.diff, key });
  };
  const openTask = diffOf ? room.tasks.find((t) => t.id === diffOf.id) : undefined;
  const openKey = openTask ? diffKey(openTask) : '';
  useEffect(() => {
    if (!diffOf || !openTask || openKey === diffOf.key || openTask.status === 'running' || openTask.status === 'queued') return;
    let live = true;
    call<{ diff: string }>('task.diff', { id: diffOf.id })
      .then((r) => live && setDiffOf((d) => (d?.id === diffOf.id ? { id: d.id, diff: r.diff, key: openKey } : d)))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [openKey]);
  const toggle = (id: string) => setPicked(agents.includes(id) ? agents.filter((x) => x !== id) : [...agents, id]);

  // Newest first; a group shows once, where its newest task would be.
  const rows: ({ kind: 'one'; t: TaskInfo } | { kind: 'group'; id: string; tasks: TaskInfo[] })[] = [];
  const seen = new Set<string>();
  for (const t of [...room.tasks].reverse()) {
    if (!t.group) rows.push({ kind: 'one', t });
    else if (!seen.has(t.group)) {
      seen.add(t.group);
      rows.push({ kind: 'group', id: t.group, tasks: room.tasks.filter((x) => x.group === t.group) });
    }
  }

  return (
    <>
      {!room.isGitRepo && <NoRepo>병렬 작업은 git 저장소에서만 돼요.</NoRepo>}
      <div className="new-task">
        <textarea
          className="inp"
          rows={2}
          placeholder={agents.length > 1 ? '맡길 일을 적어 주세요. 고른 에이전트마다 따로 해서 비교할 수 있어요.' : '맡길 일을 적어 주세요. 별도 브랜치에서 작업해요.'}
          value={desc}
          onChange={(e) => setDesc(e.target.value)}
        />
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {enabled.map((p) => (
            <label key={p.id} className={`agent-pick ${agents.includes(p.id) ? 'on' : ''}`} title="여러 명을 고르면 같은 일을 각자 따로 해서 결과를 비교할 수 있어요">
              <input type="checkbox" checked={agents.includes(p.id)} onChange={() => toggle(p.id)} />
              {p.name}
            </label>
          ))}
          <div className="spacer" />
          <button
            className="btn primary small"
            disabled={giving || !desc.trim() || !agents.length || !room.isGitRepo}
            onClick={() =>
              giveOnce(async () => {
                const r = await act('task.create', { agentIds: agents, description: desc.trim() });
                if (r !== undefined) setDesc((now) => (now === desc ? '' : now));
              })
            }
          >
            {giving ? '맡기는 중…' : agents.length > 1 ? `${agents.length}명에게 맡기기` : '작업 맡기기'}
          </button>
        </div>
      </div>
      {!rows.length && room.isGitRepo && (
        <EmptyState pose="tasks" size={104}>
          아직 맡긴 작업이 없어요.
          <br />
          위에 적거나 대화에 <code>/task @이름 할 일</code>이라고 써 주세요.
        </EmptyState>
      )}
      {rows.map((r) =>
        r.kind === 'one' ? (
          <TaskCard key={r.t.id} t={r.t} diff={diffOf?.id === r.t.id ? diffOf.diff : null} onDiff={showDiff} />
        ) : (
          <TaskGroup key={r.id} tasks={r.tasks} diffOf={diffOf} onDiff={showDiff} />
        ),
      )}
      <Totals tasks={room.tasks} />
      {room.isGitRepo && <HookSettings />}
      {room.isGitRepo && <Schedules />}
    </>
  );
}
