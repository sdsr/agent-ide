import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AgentEditor } from './AgentEditor';
import { AiConnectWindow } from './AiConnect';
import { ptyEvent } from './Terminal';
import { InstructionsPanel } from './InstructionsPanel';
import { Mascot } from './Mascot';
import { MenuButton, PopButton } from './Menu';
import { PluginsPanel } from './PluginsPanel';
import { UpdatePanel } from './UpdatePanel';
import { call, connectEvents } from './api';
import { Boundary } from './Boundary';
import { Chat } from './Chat';
import { FolderPicker } from './FolderPicker';
import { Guide } from './Guide';
import { editorGuard } from './FileEditor';
import { longDraft, unsavedForms } from './unsaved';
import { RightPanel } from './RightPanel';
import { SetupsPanel } from './SetupsPanel';
import { EnvPanel } from './EnvPanel';
import { ReportPanel } from './ReportPanel';
import { Icon } from './icons';
import { Sidebar } from './Sidebar';
import { useNotifications } from './notify';
import { initialState, reducer } from './store';
import type { GitStatus } from '../server/gitops';
import { AppCtx, sendUiCommand, useApp, useGitVersion, useModalKeys, type Ctx, type DialogOpts, type FolderPickOpts, type Panel, type RightTab } from './util';

interface DialogState extends DialogOpts {
  input?: { value: string; placeholder?: string };
  resolve: (v: string | boolean | null) => void;
}

/** Whether the right panel is open: closed the first time, then as the user left it. */
const RIGHT_KEY = 'ai-de.right';

/** A start setup was applied (server event): keep its preview address for the project, then let the window show it. */
function setupEvent(ev: any): boolean {
  if (ev.type !== 'setup-applied') return false;
  if (ev.previewUrl && ev.projectDir) {
    localStorage.setItem(`ai-de.preview:${ev.projectDir}`, ev.previewUrl);
    // Its dev server was just started: the preview waits for it a while before saying it doesn't answer.
    sessionStorage.setItem(`ai-de.preview.wait:${ev.projectDir}`, String(Date.now() + 30000));
    window.dispatchEvent(new CustomEvent('ai-de-preview', { detail: { projectDir: ev.projectDir, url: ev.previewUrl } }));
  }
  window.dispatchEvent(new CustomEvent('ai-de-setup', { detail: ev }));
  return true;
}

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [toastMsg, setToastMsg] = useState<{ text: string; kind: 'error' | 'info' } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [tab, setTab] = useState<RightTab>('diff');
  const [fileRel, setFileRel] = useState<string | null>(null);
  const [rightOpen, setRightState] = useState(() => localStorage.getItem(RIGHT_KEY) === '1');
  const setRightOpen = useCallback((open: boolean) => {
    localStorage.setItem(RIGHT_KEY, open ? '1' : '0');
    setRightState(open);
  }, []);
  const [everConnected, setEverConnected] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  /** The first-run guide: open, out of the way while a terminal login runs, or closed. */
  const [guide, setGuide] = useState<'open' | 'away' | null>(null);
  /** The AI 연결 window, the same way. */
  const [connect, setConnect] = useState<'open' | 'away' | null>(null);
  const guideChecked = useRef(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const openDialog = useRef<DialogState | null>(null);
  /** One question at a time: a new one takes the place of the one open, which then counts as cancelled. */
  const ask = useCallback((d: DialogState | null) => {
    if (d) openDialog.current?.resolve(null);
    openDialog.current = d;
    setDialog(d);
  }, []);
  const [picker, setPicker] = useState<(FolderPickOpts & { resolve: (dir: string | null) => void }) | null>(null);
  const firstBuild = useRef<string | undefined>(undefined);
  /** The server runs a newer build than this page, which was not reloaded because something in it isn't saved. */
  const [newBuild, setNewBuild] = useState(false);
  /** The question before the window closes is open. */
  const closing = useRef(false);
  const fileRelRef = useRef<string | null>(null);
  fileRelRef.current = fileRel;

  /**
   * Unsaved edits in the open file are asked about before they are dropped. True: none, or the user lets them go. The
   * editor clears its own flag when it really drops them (another file, unmounted), so a switch that then fails leaves
   * them guarded.
   */
  const dropEdits = useCallback(async (then: string): Promise<boolean> => {
    if (!editorGuard.dirty) return true;
    return new Promise<boolean>((resolve) =>
      ask({ title: '저장 안 한 편집', body: `${fileRelRef.current ?? ''}\n저장하지 않은 편집을 버리고 ${then}?`, ok: '버리고 계속', danger: true, resolve: (v) => resolve(v === true) }),
    );
  }, []);

  // The editor lives in the right panel: closing the panel drops it, so its unsaved edits are asked about first.
  const toggleRight = useRef<() => Promise<void>>(async () => undefined);
  toggleRight.current = async () => {
    if (rightOpen && !(await dropEdits('오른쪽 패널을 닫을까요'))) return;
    setRightOpen(!rightOpen);
  };

  // Another project: the open file was this project's (its edits were asked about before the switch).
  const projectDir = state.room?.projectDir;
  useEffect(() => setFileRel(null), [projectDir]);

  // After an update the server restarts with a new build; reload so the window runs the new UI too.
  useEffect(() => {
    if (!state.buildId) return;
    if (!firstBuild.current) firstBuild.current = state.buildId;
    else if (firstBuild.current !== state.buildId) {
      // Edits and changed settings would go with the page: the user reloads it when they are ready.
      if (editorGuard.dirty || unsavedForms().length) setNewBuild(true);
      else location.reload();
    }
  }, [state.buildId]);

  /** What a close or a reload of the page would lose. */
  const unsavedNow = () => [...(editorGuard.dirty ? [`${fileRelRef.current ?? '파일'} 편집`] : []), ...unsavedForms()];

  // The app window's close button (and Alt+F4) asks here first: see installer/Window.cs.
  const askClose = useRef<() => Promise<void>>(async () => undefined);
  askClose.current = async () => {
    const host = (window as any).chrome?.webview;
    if (closing.current) return host.postMessage('asking');
    const w = await Promise.race([
      call<{ work: string[] }>('app.closing').catch(() => undefined),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 1200)),
    ]);
    const lost = [...unsavedNow(), ...(longDraft() ? ['쓰고 있던 글'] : [])];
    const work = w?.work ?? [];
    if (!lost.length && !work.length) return host.postMessage('close');
    closing.current = true;
    host.postMessage('asking');
    dialog?.resolve(null);
    const body = [lost.length ? `저장하지 않은 것: ${lost.join(', ')}` : '', work.length ? `닫으면 멈추는 것: ${work.join(', ')}` : ''].filter(Boolean).join('\n');
    const yes = await new Promise<boolean>((resolve) => ask({ title: '창을 닫을까요?', body, ok: '닫기', danger: true, resolve: (v) => resolve(v === true) }));
    closing.current = false;
    if (yes) host.postMessage('close');
  };
  useEffect(() => {
    const host = (window as any).chrome?.webview;
    const onHost = (e: { data: unknown }) => {
      if (e.data === 'close?') void askClose.current();
    };
    host?.addEventListener('message', onHost);
    // A browser asks with its own words; it can't be told what is at stake.
    const onLeave = (e: BeforeUnloadEvent) => {
      if (unsavedNow().length || (!host && (live.current.busy || live.current.working))) e.preventDefault();
    };
    window.addEventListener('beforeunload', onLeave);
    return () => {
      host?.removeEventListener('message', onHost);
      window.removeEventListener('beforeunload', onLeave);
    };
  }, []);

  useEffect(
    () =>
      connectEvents(
        (ev) => ptyEvent(ev) || setupEvent(ev) || dispatch({ type: 'event', ev }),
        (c) => {
          dispatch({ type: 'connected', value: c });
          if (c) setEverConnected(true);
        },
      ),
    [],
  );

  // A start setup was applied: its preview page and tab, here and in every other window of the app.
  useEffect(() => {
    const on = (e: Event) => {
      const ev = (e as CustomEvent).detail;
      if (ev.tab) {
        setTab(ev.tab);
        setRightOpen(true);
      }
    };
    window.addEventListener('ai-de-setup', on);
    return () => window.removeEventListener('ai-de-setup', on);
  }, []);

  const [quickOpen, setQuickOpen] = useState(false);
  const [keysHelp, setKeysHelp] = useState(false);
  // The key handler is set up once; it reads the latest state from here.
  const live = useRef({ state, busy: false, working: false });
  live.current = {
    state,
    busy: !!state.room?.activeAgentId || (state.room?.queue.length ?? 0) > 0,
    working: !!state.room?.tasks.some((t) => t.status === 'running' || t.status === 'queued' || !!t.stage),
  };

  // Window-wide keys. In the Edge fallback window the browser may keep some of them for itself.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { state: st, busy } = live.current;
      if (e.isComposing || e.keyCode === 229) return;
      // Keys typed into a terminal belong to the shell (Ctrl+L, Ctrl+P, Esc...).
      if ((e.target as HTMLElement | null)?.closest?.('.xterm')) return;
      const modalOpen = !!document.querySelector('.modal-back');
      if (e.key === 'Escape') {
        // Stops the agents only from the chat itself: never while a dialog, menu or popup takes the key.
        if (e.defaultPrevented || modalOpen || !busy) return;
        const t = e.target as HTMLElement | null;
        const fromChat = !t || t === document.body || t.classList?.contains('composer-input') || !!t.closest?.('.messages');
        if (!fromChat) return;
        e.preventDefault();
        void act('room.stop');
        return;
      }
      // A key the focused editor already used (its own find, select line) stays with it.
      if (!(e.ctrlKey && !e.altKey && !e.metaKey) || modalOpen || e.defaultPrevented) return;
      const k = e.key.toLowerCase();
      const hit = (f: () => void) => {
        e.preventDefault();
        f();
      };
      if (!e.shiftKey && k === 'f' && st.room) hit(() => sendUiCommand('find'));
      else if (!e.shiftKey && k === 'p' && st.room) hit(() => setQuickOpen(true));
      else if (!e.shiftKey && k === 'n' && st.room)
        hit(() => {
          if (busy) toast('에이전트가 답하는 중에는 새 대화를 만들 수 없어요');
          else void act('session.new');
        });
      else if (!e.shiftKey && k === 'l' && st.room) hit(() => sendUiCommand('focus-composer'));
      else if (!e.shiftKey && k === 'b') hit(() => void toggleRight.current());
      else if (k === '/' || e.code === 'Slash') hit(() => setKeysHelp(true));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const toast = useCallback((text: string, kind: 'error' | 'info' = 'error') => {
    setToastMsg({ text, kind });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), kind === 'error' ? 6000 : 2500);
  }, []);

  const act = useCallback(
    async <T,>(action: string, body: Record<string, unknown> = {}): Promise<T | undefined> => {
      // Wherever a project switch starts, the open file's unsaved edits are asked about first.
      if (action === 'project.open' && !(await dropEdits('다른 프로젝트를 열까요'))) return undefined;
      for (;;) {
        try {
          return await call<T>(action, body);
        } catch (e: any) {
          // A folder whose own git settings start programs: opened only when the user says so (asked again if they changed).
          if (e?.code === 'GIT_PROGRAMS') {
            const yes = await new Promise<boolean>((resolve) =>
              ask({ title: '믿는 폴더인가요?', body: e.message, ok: '믿고 열기', danger: true, resolve: (v) => resolve(v === true) }),
            );
            if (!yes) return undefined;
            body = { ...body, trustGit: true };
            continue;
          }
          toast(e?.message ?? String(e));
          return undefined;
        }
      }
    },
    [toast, dropEdits],
  );

  const ctx: Ctx = {
    state,
    dispatch,
    act,
    toast,
    openFile: async (rel) => {
      if (rel !== fileRel && !(await dropEdits('다른 파일을 열까요'))) return;
      setFileRel(rel);
      if (rel) {
        setTab('file');
        setRightOpen(true);
      }
    },
    openAgent: (id) => setEditing(id),
    openConnect: () => setConnect('open'),
    showTab: (t) => {
      setTab(t);
      setRightOpen(true);
    },
    confirm: (o) => new Promise<boolean>((resolve) => ask({ ...o, resolve: (v) => resolve(v === true) })),
    promptText: (o) =>
      new Promise<string | null>((resolve) =>
        ask({ ...o, input: { value: o.value ?? '', placeholder: o.placeholder }, resolve: (v) => resolve(typeof v === 'string' ? v : null) }),
      ),
    openPanel: (p) => setPanel(p),
    pickFolder: (o) => new Promise<string | null>((resolve) => setPicker({ ...o, resolve })),
  };

  const room = state.room;
  // Before a project is open there is nothing to show there but the agents' logs.
  const showRight = rightOpen && (!!room || tab === 'logs');
  const running = room?.tasks.filter((t) => t.status === 'running' || t.status === 'queued').length ?? 0;
  const bell = useNotifications(state);

  // The guide opens by itself for someone new: it was never closed and no project was ever opened.
  useEffect(() => {
    if (guideChecked.current || !state.config) return;
    guideChecked.current = true;
    if (!state.config.guideSeen && !state.config.recentProjects.length) setGuide('open');
  }, [state.config]);
  const closeGuide = () => {
    setGuide(null);
    void act('guide.seen');
  };

  /** After an error in one of the windows on top of the page: which one it was isn't known. */
  const closeWindows = () => {
    if (guide) closeGuide();
    setConnect(null);
    setEditing(null);
    setPanel(null);
    setQuickOpen(false);
    setKeysHelp(false);
  };

  const pickProject = async () => {
    const dir = await ctx.pickFolder({ title: '프로젝트 폴더 열기', ok: '이 폴더 열기' });
    if (dir) await act('project.open', { dir });
  };

  const toggleBell = async () => {
    const err = await bell.click();
    if (err) toast(err);
  };

  return (
    <AppCtx.Provider value={ctx}>
      <div className="app">
        <header className="header">
          <button className="brand" title="앱 정보와 업데이트" onClick={() => setPanel('update')}>
            <div className="dots">
              <i style={{ background: '#d97757' }} />
              <i style={{ background: '#4285f4' }} />
              <i style={{ background: '#10a37f' }} />
            </div>
            Ai-De
          </button>
          {!!state.update?.behind && state.update.supported && (
            <button className="btn small update-badge" onClick={() => setPanel('update')} title="새 버전이 있어요">
              <Icon name="update" size={14} />
              {state.update.mode === 'release' ? `${state.update.latest} 업데이트` : `업데이트 ${state.update.behind}`}
            </button>
          )}
          <PopButton
            className="head-btn project-btn"
            title={room?.projectDir ?? '프로젝트 열기'}
            popClass="project-pop"
            button={
              <>
                <Icon name="folder" />
                <span>{room ? folderName(room.projectDir) : '프로젝트 열기'}</span>
                <Icon name="chevronDown" size={12} />
              </>
            }
          >
            {(close) => <ProjectMenu onPick={pickProject} onClose={close} />}
          </PopButton>
          {room && <BranchChip />}
          <div className="spacer" />
          {!state.connected && everConnected && <span className="conn-off">서버 연결 끊김</span>}
          {running > 0 && !(showRight && tab === 'tasks') && (
            <button className="head-btn" onClick={() => ctx.showTab('tasks')} title="작업 탭 열기">
              <Icon name="split" />
              작업 {running}개 진행 중
            </button>
          )}
          <MenuButton
            title="메뉴"
            items={[
              room && { label: '이 대화에서 찾기', icon: 'search', hint: 'Ctrl+F', onClick: () => sendUiCommand('find') },
              'line',
              { label: '지침', icon: 'book', title: '에이전트가 따를 지침 (전체, 프로젝트, 에이전트별)', onClick: () => setPanel('instructions') },
              { label: '플러그인', icon: 'puzzle', title: '명령, 지침, 에이전트, MCP 서버를 더해요', onClick: () => setPanel('plugins') },
              room && { label: '시작 구성', icon: 'layers', title: '켤 에이전트, 모드, 터미널과 명령, 미리보기를 저장해 두고 한 번에 적용해요', onClick: () => setPanel('setups') },
              'line',
              { label: '알림', icon: bell.active ? 'bell' : 'bellOff', hint: bell.active ? '켜짐' : '꺼짐', title: bell.title, onClick: () => void toggleBell() },
              { label: '환경 점검', icon: 'pulse', title: 'git, GitHub CLI, Node.js, 에이전트, 터미널이 제대로 준비됐는지 확인해요', onClick: () => setPanel('env') },
              { label: '에이전트 로그', icon: 'list', title: '에이전트 프로세스의 로그 (문제 진단용)', onClick: () => ctx.showTab('logs') },
              { label: '문제 알리기', icon: 'flag', title: '무슨 일이 있었는지 적고, 버전과 최근 로그를 모아 복사하거나 저장해요', onClick: () => setPanel('report') },
              'line',
              { label: '처음 설정 안내', icon: 'help', title: '폴더 열기, AI 연결, git과 GitHub, 대화 방식', onClick: () => setGuide('open') },
              { label: '단축키', icon: 'keyboard', hint: 'Ctrl+/', onClick: () => setKeysHelp(true) },
              { label: '앱 정보와 업데이트', icon: 'update', onClick: () => setPanel('update') },
            ]}
          />
          {/* Without a project the panel has nothing to show, except the log once it was asked for. */}
          {(room || tab === 'logs') && (
            <button className={`icon-btn${showRight ? ' on' : ''}`} aria-pressed={showRight} aria-label="오른쪽 패널" title="오른쪽 패널: 변경, 작업, 미리보기, 터미널 (Ctrl+B)" onClick={() => void toggleRight.current()}>
              <Icon name="panelRight" />
            </button>
          )}
        </header>
        <div className={`main ${showRight ? '' : 'right-closed'}`}>
          <Boundary name="왼쪽 목록" of={room?.projectDir}>
            <Sidebar selectedFile={fileRel} />
          </Boundary>
          <Boundary name="대화" of={`${room?.projectDir} ${state.sessions?.activeId}`}>
            {room ? <Chat /> : <Welcome onPick={pickProject} onGuide={() => setGuide('open')} />}
          </Boundary>
          {showRight && (
            <Boundary name="오른쪽 패널" of={`${room?.projectDir} ${tab} ${fileRel}`}>
              <RightPanel tab={tab} setTab={setTab} fileRel={fileRel} />
            </Boundary>
          )}
        </div>
        {/* Before the agent editor, folder picker and dialogs, so the guide's buttons open those on top of it. */}
        <Boundary name="열린 창" onClose={closeWindows}>
          {guide && <Guide hidden={guide === 'away'} onClose={closeGuide} onAway={() => setGuide('away')} />}
          {guide === 'away' && (
            <button className="guide-pill" onClick={() => setGuide('open')}>
              설정 안내로 돌아가기
            </button>
          )}
          {connect && <AiConnectWindow hidden={connect === 'away'} onClose={() => setConnect(null)} onAway={() => setConnect('away')} />}
          {connect === 'away' && (
            <button className="guide-pill" onClick={() => setConnect('open')}>
              AI 연결로 돌아가기
            </button>
          )}
          {editing && <AgentEditor id={editing} onClose={() => setEditing(null)} />}
          {panel === 'update' && <UpdatePanel onClose={() => setPanel(null)} />}
          {panel === 'instructions' && <InstructionsPanel onClose={() => setPanel(null)} />}
          {panel === 'plugins' && <PluginsPanel onClose={() => setPanel(null)} />}
          {panel === 'setups' && room && <SetupsPanel onClose={() => setPanel(null)} />}
          {panel === 'env' && <EnvPanel onClose={() => setPanel(null)} />}
          {panel === 'report' && <ReportPanel onClose={() => setPanel(null)} />}
          {quickOpen && room && <QuickOpen onClose={() => setQuickOpen(false)} />}
          {keysHelp && <KeysHelp onClose={() => setKeysHelp(false)} />}
        </Boundary>
        {picker && (
          <FolderPicker
            o={picker}
            done={(dir) => {
              setPicker(null);
              picker.resolve(dir);
            }}
          />
        )}
        {dialog && (
          <Dialog
            d={dialog}
            done={(v) => {
              ask(null);
              dialog.resolve(v);
            }}
          />
        )}
        {newBuild && (
          <div className="warn-banner" role="alert">
            <div className="warn-text">앱이 새 버전으로 바뀌었어요. 저장하지 않은 것을 저장한 뒤에 새로고침해 주세요.</div>
            <button className="btn" onClick={() => location.reload()}>
              새로고침
            </button>
          </div>
        )}
        {state.warnings.length > 0 && !newBuild && (
          <div className="warn-banner" role="alert">
            <div className="warn-text">
              {state.warnings.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
            <button className="btn" onClick={() => act('warnings.dismiss')}>
              확인
            </button>
          </div>
        )}
        {state.lastCrash && !state.lastCrash.seen && !state.warnings.length && !newBuild && (
          <div className="warn-banner" role="alert">
            <div className="warn-text">
              <div>지난번에 앱이 갑자기 꺼졌어요 ({new Date(state.lastCrash.at).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' })}쯤).</div>
              <div>{state.lastCrash.why ? state.lastCrash.why.split('\n')[0].slice(0, 200) : 'PC가 꺼지면서 같이 꺼진 거라면 넘어가도 돼요.'}</div>
            </div>
            <button
              className="btn"
              onClick={() => {
                setPanel('report');
                void act('crash.seen');
              }}
            >
              기록 보기
            </button>
            <button className="btn ghost" onClick={() => act('crash.seen')}>
              확인
            </button>
          </div>
        )}
        {toastMsg && <div className={`toast ${toastMsg.kind === 'info' ? 'info' : ''}`}>{toastMsg.text}</div>}
      </div>
    </AppCtx.Provider>
  );
}

/** Scores a fuzzy match of the query's letters, in order, in the path; higher is better, -1 is no match. */
function fuzzyScore(path: string, q: string): number {
  const p = path.toLowerCase();
  const name = p.slice(p.lastIndexOf('/') + 1);
  if (name.startsWith(q)) return 1000 - name.length;
  if (name.includes(q)) return 800 - name.length;
  if (p.includes(q)) return 600 - p.length / 10;
  let at = 0;
  let gaps = 0;
  for (const ch of q) {
    const i = p.indexOf(ch, at);
    if (i < 0) return -1;
    gaps += i - at;
    at = i + 1;
  }
  return 300 - gaps - p.length / 10;
}

/** Ctrl+P: open a project file by name. */
function QuickOpen({ onClose }: { onClose: () => void }) {
  const { act, openFile } = useApp();
  const [files, setFiles] = useState<string[] | null>(null);
  const [capped, setCapped] = useState(false);
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void act<{ files: string[]; capped: boolean }>('fs.files').then((r) => {
      setFiles(r?.files ?? []);
      setCapped(!!r?.capped);
    });
  }, []);
  const shown = useMemo(() => {
    if (!files) return [];
    const needle = q.trim().toLowerCase().replace(/\\/g, '/');
    if (!needle) return files.slice(0, 60);
    return files
      .map((f) => ({ f, s: fuzzyScore(f, needle) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 60)
      .map((x) => x.f);
  }, [files, q]);
  useEffect(() => {
    listRef.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }, [idx]);
  const pick = (rel: string | undefined) => {
    if (!rel) return;
    onClose();
    void openFile(rel);
  };
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, onClose);
  return (
    <div ref={back} className="modal-back quick" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal quick-open" role="dialog" aria-label="파일 열기">
        <input
          className="inp"
          autoFocus
          placeholder={files ? `파일 이름으로 찾기 (${files.length}개${capped ? '+' : ''})` : '파일 목록을 읽는 중…'}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const d = e.key === 'ArrowDown' ? 1 : -1;
              if (shown.length) setIdx((i) => (i + d + shown.length) % shown.length);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pick(shown[idx]);
            }
          }}
        />
        <div className="quick-list" ref={listRef}>
          {files && !shown.length && <div className="hint">맞는 파일이 없어요</div>}
          {shown.map((f, i) => {
            const cut = f.lastIndexOf('/');
            return (
              <button key={f} className={`quick-item ${i === idx ? 'on' : ''}`} onMouseEnter={() => setIdx(i)} onClick={() => pick(f)}>
                <span className="qn">{f.slice(cut + 1)}</span>
                {cut > 0 && <span className="qd">{f.slice(0, cut)}</span>}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const SHORTCUTS: [string, string][] = [
  ['Enter', '보내기 (Shift+Enter 줄바꿈)'],
  ['Esc', '답하는 중인 에이전트 멈추기 (대화 화면에서)'],
  ['Ctrl+F', '대화에서 찾기'],
  ['Ctrl+P', '파일 빠르게 열기'],
  ['Ctrl+N', '새 대화'],
  ['Ctrl+L', '입력창으로 가기'],
  ['Ctrl+B', '오른쪽 패널 열고 닫기'],
  ['Ctrl+/', '이 단축키 목록'],
  ['@이름', '특정 에이전트 부르기'],
  ['/', '명령 고르기'],
];

function KeysHelp({ onClose }: { onClose: () => void }) {
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, onClose);
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal dialog" role="dialog" aria-label="단축키" tabIndex={-1} ref={(el) => el?.focus()}>
        <h2>단축키</h2>
        <table className="keys">
          <tbody>
            {SHORTCUTS.map(([k, d]) => (
              <tr key={k}>
                <td>
                  <kbd>{k}</kbd>
                </td>
                <td>{d}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="modal-foot">
          <div className="spacer" />
          <button className="btn primary" onClick={onClose}>
            닫기
          </button>
        </div>
      </div>
    </div>
  );
}

/** The project's current branch; opens the changes tab. */
function BranchChip() {
  const { state, act, showTab } = useApp();
  const gv = useGitVersion();
  const [st, setSt] = useState<GitStatus | null>(null);
  useEffect(() => {
    void act<GitStatus>('git.status').then((r) => setSt(r ?? null));
  }, [gv, state.room?.projectDir]);
  if (!st?.isRepo) return null;
  return (
    <button className="head-btn branch-chip" title={`브랜치${st.upstream ? ` · 원격 ${st.upstream}` : ''} · 바뀐 파일 ${st.files.length}개 (누르면 변경 탭)`} onClick={() => showTab('diff')}>
      <Icon name="branch" />
      <span>{st.detached ? '(브랜치 아님)' : st.branch}</span>
      {st.files.length > 0 && <span className="count">변경 {st.files.length}</span>}
      {st.ahead > 0 && <span className="ahead">↑{st.ahead}</span>}
    </button>
  );
}

function ProjectMenu({ onPick, onClose }: { onPick: () => void; onClose: () => void }) {
  const { state, act } = useApp();
  const [path, setPath] = useState('');
  const open = async (dir: string) => {
    onClose();
    await act('project.open', { dir });
  };
  return (
    <>
      <button
        className="btn primary"
        onClick={() => {
          onClose();
          onPick();
        }}
      >
        폴더 고르기
      </button>
      <div className="row" style={{ marginBottom: 8 }}>
        <input className="inp" placeholder="경로 붙여넣기 (예: C:\Users\...\MyGame)" value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && path && open(path)} />
        <button className="btn" disabled={!path} onClick={() => open(path)}>
          열기
        </button>
      </div>
      {!!state.config?.recentProjects.length && <div className="menu-text">최근 프로젝트</div>}
      {(state.config?.recentProjects ?? []).map((p) => (
        <button key={p} type="button" onClick={() => open(p)} title={p}>
          <RecentPath dir={p} />
        </button>
      ))}
    </>
  );
}

const folderName = (dir: string) => dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir;

/** A recent project as its folder name, then the folder it is in (the end of that path when it is cut). */
function RecentPath({ dir }: { dir: string }) {
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/);
  const name = parts.pop() || dir;
  return (
    <span className="recent-path">
      <b>{name}</b>
      {parts.length > 0 && <span>{parts.join('\\')}</span>}
    </span>
  );
}

function Welcome({ onPick, onGuide }: { onPick: () => void; onGuide: () => void }) {
  const { state, act } = useApp();
  const [path, setPath] = useState('');
  return (
    <div className="welcome">
      <div className="welcome-card">
        <div className="welcome-hero">
          <Mascot pose="star" size={128} />
          <div>
            <h1>여러 AI 에이전트와 함께 개발하기</h1>
            <p>프로젝트 폴더를 열면 Claude, GPT, Gemini 같은 AI들이 한 대화방에서 서로 의견을 나누고 코드를 고쳐요.</p>
          </div>
        </div>
        <div className="row">
          <button className="btn primary" onClick={onPick}>
            프로젝트 폴더 열기
          </button>
          <input className="inp" placeholder="또는 경로 붙여넣기" value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && path && act('project.open', { dir: path })} />
          <button className="btn" disabled={!path} onClick={() => act('project.open', { dir: path })}>
            열기
          </button>
        </div>
        {!!state.config?.recentProjects.length && (
          <div className="recent">
            <div className="hint">최근 프로젝트</div>
            {state.config.recentProjects.map((p) => (
              <button key={p} onClick={() => act('project.open', { dir: p })} title={p}>
                <RecentPath dir={p} />
              </button>
            ))}
          </div>
        )}
        <button className="btn ghost welcome-guide" onClick={onGuide}>
          처음이세요? 설정 안내 보기
        </button>
      </div>
    </div>
  );
}

function Dialog({ d, done }: { d: DialogState; done: (v: string | boolean | null) => void }) {
  const [value, setValue] = useState(d.input?.value ?? '');
  const back = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const cancel = () => done(d.input ? null : false);
  useModalKeys(back, cancel);
  // Something that can't be taken back starts on 「취소」: an Enter meant for the message box must not confirm it.
  useEffect(() => {
    if (!d.input) first.current?.focus();
  }, []);
  const ok = () => done(d.input ? value : true);
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && cancel()}>
      <div className="modal dialog" role="dialog" aria-modal="true" aria-label={d.title}>
        <h2>{d.title}</h2>
        {d.body && <p className="dialog-body">{d.body}</p>}
        {d.input && (
          <input
            className="inp"
            style={{ width: '100%' }}
            autoFocus
            value={value}
            placeholder={d.input.placeholder}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && value.trim() && ok()}
          />
        )}
        <div className="modal-foot">
          <div className="spacer" />
          <button ref={d.danger ? first : undefined} className="btn" onClick={cancel}>
            취소
          </button>
          <button ref={d.danger ? undefined : first} className={`btn ${d.danger ? 'danger-fill' : 'primary'}`} disabled={!!d.input && !value.trim()} onClick={ok}>
            {d.ok ?? '확인'}
          </button>
        </div>
      </div>
    </div>
  );
}
