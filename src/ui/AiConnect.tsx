// Connecting an AI: pick one, and the app does the rest in one go. An account way uses the maker's agent program on this
// PC: it is installed or updated when needed (told before, done on the button), then the login and the agent switched on.
// Behind it are the app's own copy of that program and an API key, which picks a model; a local AI is found by what runs
// on this computer. The guide's AI step and the AI 연결 window show this.
import { useEffect, useRef, useState } from 'react';
import type { LoginMethod } from '../core/acp-driver';
import { agentOf, chatModels, connectedProfile, LOCAL_SERVERS, PROVIDERS, recommendModel, TOOLS, usesWay, withProfile, type Provider, type Way } from '../core/providers';
import type { AgentProfile } from '../core/types';
import type { InstallInfo, LocalServer, ToolState } from '../server/tools';
import { call } from './api';
import { Chevron, Icon } from './icons';
import { LoginChoices, splitLogin } from './login';
import { aiIcon, Avatar, useApp, useModalKeys } from './util';

type LoginInfo = { agent: string; methods: LoginMethod[]; status?: 'authenticated' | 'unauthenticated'; account?: string };

type Phase =
  | { at: 'idle' }
  /** The program is being installed; the login goes on by itself when it is there. */
  | { at: 'install' }
  | { at: 'check' }
  /** Waiting for a login in the browser. */
  | { at: 'login' }
  /** The login runs in the terminal; the user comes back when done. */
  | { at: 'terminal' }
  | { at: 'methods'; methods: LoginMethod[]; note?: string }
  | { at: 'pick'; models: string[]; model: string }
  | { at: 'done'; id: string; models?: string[] }
  | { at: 'error'; text: string };

const MANUAL_NOTE = '로그인을 마쳤으면 「확인」을 눌러 주세요.';

/** What an account way's program needs before it can be used. */
function needs(w: Way | undefined, tools: ToolState | undefined): 'install' | 'update' | undefined {
  const t = w?.tool && tools?.[w.tool];
  if (!t) return undefined;
  if (w.kind === 'app') return t.app ? undefined : 'install';
  return !t.cli ? 'install' : t.old ? 'update' : undefined;
}

const installFor = (w: Way, installs: InstallInfo[]) => installs.find((i) => i.tool === w.tool && !!i.app === (w.kind === 'app'));

/** It didn't get installed the last time, and still isn't: why is told again to who was away then. */
function failedInstall(w: Way, state: { tools?: ToolState; installs: InstallInfo[] }): InstallInfo | undefined {
  const i = needs(w, state.tools) && installFor(w, state.installs);
  return i && i.state === 'failed' ? i : undefined;
}

/** `hidden`: out of the way while a terminal login runs; shown again, it checks that login. */
export function AiConnect({ hidden, onAway, onManual }: { hidden: boolean; onAway: () => void; onManual: () => void }) {
  const { state } = useApp();
  const [open, setOpen] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const profiles = state.config?.profiles ?? [];
  // One may have been installed or updated outside the app since the last look.
  useEffect(() => void call('tools.look').catch(() => undefined), []);
  const v = PROVIDERS.find((x) => x.id === open);
  if (v) return <Connect key={v.id} v={v} hidden={hidden} onAway={onAway} onBack={() => setOpen(null)} />;

  const card = (x: Provider) => {
    const p = agentOf(profiles, x);
    const on = !!p?.enabled;
    const way = p && x.ways.find((w) => usesWay(p, w));
    const lacks = on ? needs(way, state.tools) : undefined;
    const installing = x.ways.some((w) => w.tool && state.installs.some((i) => i.tool === w.tool && i.state === 'running'));
    const failed = (!on || lacks) && x.ways.some((w) => failedInstall(w, state));
    const says = installing ? '설치하는 중…' : failed ? '설치 실패' : lacks ? (lacks === 'update' ? '업데이트 필요' : '설치 필요') : on ? '✓ 연결됨' : '';
    return (
      <button key={x.id} className={`ai-card${on && !lacks ? ' on' : ''}`} onClick={() => setOpen(x.id)}>
        <Avatar name={x.name} color={x.color} icon={aiIcon(x.id)} size={28} />
        <span className="ai-text">
          <b>{x.name}</b>
          <span>{x.hint}</span>
        </span>
        {says && <span className="ai-state">{says}</span>}
      </button>
    );
  };
  return (
    <div className="ai-list">
      <div className="ai-grid">
        {PROVIDERS.filter((x) => !x.more || more || agentOf(profiles, x)?.enabled).map(card)}
        <button className="ai-card plain" aria-expanded={more} onClick={() => setMore((m) => !m)}>
          <Chevron open={more} />
          {more ? '접기' : '다른 AI 더 보기'}
        </button>
      </div>
      {more && (
        <button className="btn small ghost" onClick={onManual} title="목록에 없는 CLI 에이전트나 API를 직접 적어서 추가해요">
          직접 설정해서 추가하기
        </button>
      )}
    </div>
  );
}

function Connect({ v, hidden, onAway, onBack }: { v: Provider; hidden: boolean; onAway: () => void; onBack: () => void }) {
  const { state, act, toast, showTab } = useApp();
  const profiles = state.config?.profiles ?? [];
  const now = useRef(profiles);
  now.current = profiles;
  const agent = agentOf(profiles, v);
  const installOf = (x: Way) => installFor(x, state.installs);
  // Opened again while it installs, or after that ended: that way is shown.
  const [wayAt, setWayAt] = useState(() => {
    const running = v.ways.findIndex((x) => installOf(x)?.state === 'running');
    if (running >= 0) return running;
    if (agent) return Math.max(0, v.ways.findIndex((x) => usesWay(agent, x)));
    const ended = v.ways.findIndex((x) => failedInstall(x, state) || (installOf(x)?.state === 'done' && !needs(x, state.tools)));
    return Math.max(0, ended);
  });
  const w = v.ways[wayAt];
  const connected = !!agent?.enabled && usesWay(agent, w);
  const tool = w.tool;
  const program = tool && TOOLS[tool];
  const account = w.kind === 'cli' || w.kind === 'app';
  const lacks = needs(w, state.tools);
  const install = installOf(w);
  const notInstalled = (why?: string): Phase => ({ at: 'error', text: `${program!.name} 설치가 끝나지 못했어요.\n${why ?? ''}` });
  const [phase, setPhase] = useState<Phase>(() => (install?.state === 'running' ? { at: 'install' } : failedInstall(w, state) ? notInstalled(install?.error) : { at: 'idle' }));
  /** What runs now; a newer step or leaving makes an older one's answer count for nothing. */
  const turn = useRef('');
  const begin = () => (turn.current = `connect-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const stop = () => {
    const id = turn.current;
    turn.current = '';
    if (id) void call('agents.checkCancel', { checkId: id }).catch(() => undefined);
  };
  useEffect(() => stop, []);

  const fail = (id: string, e: any) => {
    if (turn.current === id) setPhase({ at: 'error', text: String(e?.message ?? e) });
  };

  /** Puts the agent in the list, switched on. */
  const save = async (id: string, profile: AgentProfile, models?: string[], key?: { name: string; value: string }) => {
    await call('agents.save', { profiles: withProfile(now.current, profile), key });
    if (turn.current === id) setPhase({ at: 'done', id: profile.id, models });
  };

  // ---------------------------------------------------------------- with an account

  /** Logged in already: switched on. Else the login starts, in the browser or the terminal. */
  const signIn = async (after?: 'terminal') => {
    const id = begin();
    setPhase({ at: 'check' });
    try {
      const profile = connectedProfile(now.current, v, w);
      const info = await call<LoginInfo>('agents.loginInfo', { profile });
      if (turn.current !== id) return;
      if (info.status === 'authenticated') return await save(id, profile);
      if (!info.status) {
        try {
          await call('agents.check', { profile, checkId: id });
          return await save(id, profile);
        } catch (e: any) {
          if (!/로그인이 필요해요/.test(String(e?.message ?? e))) throw e;
        }
      }
      if (turn.current !== id) return;
      const { main } = splitLogin(info.methods, !!state.room);
      if (after || !main || (main.kind === 'terminal' && !state.room)) return setPhase({ at: 'methods', methods: info.methods, note: after && '아직 로그인되지 않았어요.' });
      await logIn(main, info.methods);
    } catch (e) {
      fail(id, e);
    }
  };

  const logIn = async (m: LoginMethod, methods: LoginMethod[]) => {
    const id = begin();
    setPhase({ at: 'login' });
    try {
      const profile = connectedProfile(now.current, v, w);
      const r = await call<{ terminal?: string; notYet?: string }>('agents.login', { profile, methodId: m.id, loginId: id });
      if (turn.current !== id) return;
      if (r.terminal) {
        setPhase({ at: 'terminal' });
        onAway();
        showTab('term');
        toast(`오른쪽 터미널에서 ${v.name}의 로그인 안내를 따라 주세요. 끝나면 왼쪽 아래 버튼으로 돌아오면 돼요.`, 'info');
        return;
      }
      if (r.notYet) return setPhase({ at: 'methods', methods, note: `로그인했지만 아직 쓸 수 없어요 (${m.name}).\n${r.notYet}` });
      await save(id, profile);
    } catch (e) {
      fail(id, e);
    }
  };

  /** The install before the one asked for here: how that ended is not this one's answer. */
  const last = useRef<number | undefined>(undefined);
  const updating = useRef(false);
  const startInstall = (update = false) => {
    last.current = install?.startedAt;
    updating.current = update;
    setPhase({ at: 'install' });
    void call('tools.install', { tool, app: w.kind === 'app' }).catch((e) => setPhase({ at: 'error', text: String(e?.message ?? e) }));
  };
  const startAccount = () => (lacks ? startInstall() : void signIn());
  // Installed: straight on to the login. An update of a program in use only says it is done.
  useEffect(() => {
    if (phase.at !== 'install' || !install || install.startedAt === last.current) return;
    if (install.state === 'done') {
      if (updating.current) {
        updating.current = false;
        setPhase({ at: 'idle' });
        toast(`${program!.name} 업데이트를 마쳤어요. 다음에 시작할 때부터 새 버전이에요.`, 'info');
      } else void signIn();
    } else if (install.state === 'failed') setPhase(notInstalled(install.error));
    else if (install.state === 'cancelled') setPhase({ at: 'idle' });
  }, [install?.state, install?.startedAt, phase.at]);
  // Back from the terminal: the login is checked without another click.
  useEffect(() => {
    if (!hidden && phase.at === 'terminal') void signIn('terminal');
  }, [hidden]);

  // ---------------------------------------------------------------- with a key, or a server on this computer

  const [key, setKey] = useState('');
  const ref = w.connection.apiKeyRef;
  const keySaved = !!ref && state.secretNames.includes(ref);
  const keyToSave = () => (key.trim() && ref ? { name: ref, value: key.trim() } : undefined);

  const withKey = async () => {
    const id = begin();
    setPhase({ at: 'check' });
    try {
      const profile = connectedProfile(now.current, v, w);
      const r = await call<{ models: { id: string }[] }>('agents.check', { profile, apiKey: key.trim(), checkId: id });
      if (turn.current !== id) return;
      const all = r.models.map((m) => m.id);
      const models = chatModels(all);
      if (!models.length) throw new Error(`키는 확인했는데 ${v.name}에서 쓸 수 있는 대화 모델이 없어요. 키의 권한이나 요금제를 확인해 주세요.`);
      const model = profile.model && all.includes(profile.model) ? profile.model : recommendModel(all, w.prefer);
      if (!model) return setPhase({ at: 'pick', models, model: '' });
      await save(id, { ...profile, model }, models, keyToSave());
      setKey('');
    } catch (e) {
      fail(id, e);
    }
  };

  const [servers, setServers] = useState<LocalServer[] | null>(null);
  const [server, setServer] = useState('');
  const find = async () => {
    setServers(null);
    setPhase({ at: 'idle' });
    const list = await call<LocalServer[]>('local.find').catch(() => []);
    setServers(list);
    const first = list.find((x) => x.models.length) ?? list[0];
    setServer(first?.id ?? '');
    const kept = first && agent && usesWay(agent, w) && first.models.includes(agent.model ?? '') ? agent.model! : undefined;
    setPhase({ at: 'pick', models: first?.models ?? [], model: kept ?? first?.models[0] ?? '' });
  };
  useEffect(() => {
    if (w.kind === 'local') void find();
  }, [w.kind]);

  const withModel = async (model: string) => {
    const id = begin();
    const models = phase.at === 'pick' ? phase.models : undefined;
    try {
      const baseUrl = w.kind === 'local' ? servers?.find((x) => x.id === server)?.baseUrl : undefined;
      const profile = connectedProfile(now.current, v, w, { model, baseUrl });
      await save(id, profile, models, keyToSave());
      setKey('');
      // The sidebar's model list comes from a check.
      if (w.kind === 'local') void call('agents.check', { profile }).catch(() => undefined);
    } catch (e) {
      fail(id, e);
    }
  };

  // ---------------------------------------------------------------- the view

  const leave = () => {
    stop();
    setPhase({ at: 'idle' });
  };
  const pickWay = (n: number) => {
    leave();
    setWayAt(n);
  };
  const busy = phase.at === 'install' || phase.at === 'check' || phase.at === 'login';
  const chosen = agent && profiles.find((p) => p.id === (phase.at === 'done' ? phase.id : agent.id));
  const site = (url: string, label: string, primary = false) => (
    <button className={`btn${primary ? ' primary' : ''}`} onClick={() => window.open(url, '_blank', 'noopener')} title={url}>
      {label} <Icon name="external" size={13} />
    </button>
  );

  return (
    <div className="ai-one">
      <div className="ai-head">
        <button className="btn small ghost" onClick={onBack} disabled={phase.at === 'login' || phase.at === 'check'}>
          ‹ 목록
        </button>
        <Avatar name={v.name} color={v.color} icon={aiIcon(v.id)} size={24} />
        <b>{v.name}</b>
        {connected && !lacks && phase.at !== 'done' && <span className="ai-state">✓ 연결됨</span>}
      </div>

      {phase.at === 'done' ? (
        <div className="ai-done">
          <b>✓ {v.name} 연결 완료</b>
          {phase.models && phase.models.length > 0 && chosen && (
            <label className="ai-model">
              모델
              <select className="sel" value={chosen.model ?? ''} onChange={(e) => void act('agents.setModel', { id: chosen.id, model: e.target.value })}>
                {phase.models.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
          )}
          <button className="btn small" onClick={onBack}>
            다른 AI도 연결하기
          </button>
        </div>
      ) : (
        <>
          <p>{w.about}</p>

          {account && program && (
            <>
              {phase.at === 'idle' && lacks && (
                <div className="guide-note">
                  {w.kind === 'app' ? (
                    <>
                      버튼을 누르면 앱이 npm의 공식 패키지(<b>{program.npm!.pkg}</b>)로 받아요. 관리자 권한은 쓰지 않아요. 크기는 {program.npm!.size}예요.
                    </>
                  ) : lacks === 'update' ? (
                    <>
                      이 PC의 <b>{program.name}</b>는 버전이 낮아요 (지금 {state.tools![tool].version}, 필요한 버전 {program.min} 이상). 버튼을 누르면 {program.from}의 공식 설치 프로그램으로 업데이트해요.{program.updateNote && ` ${program.updateNote}`}
                    </>
                  ) : (
                    <>
                      이 PC에 <b>{program.name}</b>가 없어요. 버튼을 누르면 {program.from}의 공식 설치 프로그램({new URL(program.installer).host})으로 설치해요. 관리자 권한은 쓰지 않고, 앱 밖에서도 쓸 수 있어요.
                    </>
                  )}
                </div>
              )}
              {phase.at === 'idle' && (
                <button className="btn primary" disabled={!state.tools} onClick={startAccount}>
                  {lacks ? (lacks === 'update' ? '업데이트하고 연결하기' : '설치하고 연결하기') : connected ? '연결 다시 확인하기' : w.kind === 'app' ? '연결' : w.label}
                </button>
              )}
              {phase.at === 'install' && (
                <div className="ai-wait">
                  <span className="spin" />
                  <span>
                    {program.name} 설치하는 중… <Elapsed from={install?.startedAt} />
                    <span className="hint"> 인터넷 속도에 따라 몇 분 걸려요. 창을 닫아도 계속돼요.</span>
                  </span>
                  <button className="btn small ghost" onClick={() => void act('tools.cancel', { tool })}>
                    멈추기
                  </button>
                </div>
              )}
              {phase.at === 'login' && (
                <div className="ai-wait">
                  <span className="spin" />
                  <span>브라우저가 열리면 로그인해 주세요. 끝나면 자동으로 넘어가요.</span>
                  <button className="btn small ghost" onClick={leave}>
                    멈추기
                  </button>
                </div>
              )}
              {phase.at === 'login' && <img className="guide-pic" src="/assets/guide/login.png" alt="" draggable={false} />}
              {phase.at === 'terminal' && (
                <div className="ai-row">
                  <span className="hint">{MANUAL_NOTE}</span>
                  <button className="btn primary" onClick={() => void signIn('terminal')}>
                    확인
                  </button>
                </div>
              )}
              {phase.at === 'methods' && (
                <>
                  {phase.note && <div className="guide-note">{phase.note}</div>}
                  {!state.room && phase.methods.some((m) => m.kind === 'terminal') && <div className="guide-note">로그인은 앱의 터미널에서 해요. 프로젝트 폴더를 먼저 열어 주세요.</div>}
                  {!phase.methods.length && <div className="guide-note">이 프로그램은 앱에서 로그인할 방법을 알려 주지 않아요. 터미널에서 {program.name}를 직접 켜서 로그인한 뒤 「다시 확인」을 눌러 주세요.</div>}
                  <div className="ai-row">
                    <LoginChoices methods={phase.methods} canTerminal={!!state.room} onRun={(m) => void logIn(m, phase.methods)} />
                    <button className="btn small ghost" title={MANUAL_NOTE} onClick={() => void signIn('terminal')}>
                      다시 확인
                    </button>
                  </div>
                </>
              )}
            </>
          )}

          {w.kind === 'api' && phase.at !== 'pick' && (
            <>
              <div className="ai-key">
                <input
                  className="inp"
                  type="password"
                  autoComplete="off"
                  aria-label={`${v.name} API 키`}
                  placeholder={keySaved ? '저장된 키가 있어요 (바꾸려면 붙여넣기)' : 'API 키 붙여넣기'}
                  value={key}
                  disabled={busy}
                  onChange={(e) => setKey(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && (key.trim() || keySaved) && void withKey()}
                />
                <button className="btn primary" disabled={busy || (!key.trim() && !keySaved)} onClick={() => void withKey()}>
                  연결
                </button>
              </div>
              <div className="ai-row">
                {site(w.keyUrl!, 'API 키 만들러 가기')}
                <span className="hint">키는 이 PC에 암호화해서 저장해요.</span>
              </div>
            </>
          )}

          {w.kind === 'local' && phase.at !== 'error' && !servers && <div className="hint">내 컴퓨터에서 찾는 중…</div>}
          {w.kind === 'local' && servers && !servers.length && (
            <>
              <div className="guide-note">켜져 있는 Ollama나 LM Studio를 찾지 못했어요. 설치했다면 켜 주세요. LM Studio는 Developer 탭에서 서버도 켜야 해요.</div>
              <div className="ai-row">
                {LOCAL_SERVERS.map((s) => (
                  <span key={s.id}>{site(s.site, `${s.name} 받기`)}</span>
                ))}
                <button className="btn primary" onClick={() => void find()}>
                  다시 찾기
                </button>
              </div>
            </>
          )}
          {phase.at === 'pick' && (w.kind !== 'local' || !!servers?.length) && (
            <>
              <div className="ai-key">
                {servers && servers.length > 1 && (
                  <select
                    className="sel"
                    aria-label="서버"
                    value={server}
                    onChange={(e) => {
                      const s = servers.find((x) => x.id === e.target.value)!;
                      setServer(s.id);
                      setPhase({ at: 'pick', models: s.models, model: s.models[0] ?? '' });
                    }}
                  >
                    {servers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                )}
                <select className="sel" aria-label="모델" value={phase.model} onChange={(e) => setPhase({ ...phase, model: e.target.value })}>
                  <option value="" disabled>
                    {phase.models.length ? '모델 고르기' : '받아 둔 모델이 없어요'}
                  </option>
                  {phase.models.map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
                <button className="btn primary" disabled={!phase.model} onClick={() => void withModel(phase.model)}>
                  연결
                </button>
              </div>
              {w.kind === 'local' && (
                <div className="hint">
                  {servers!.find((s) => s.id === server)?.name ?? '서버'}에서 찾았어요. {phase.models.length ? '도구를 쓸 줄 아는 모델을 골라 주세요. ' : '모델을 하나 받은 뒤 다시 찾아 주세요. '}
                  {server === 'ollama' && phase.models.length > 0 && 'Ollama 설정에서 Context length를 64k 이상으로 올려야 파일 작업이 잘 돼요. '}
                  <button className="btn small ghost" onClick={() => void find()}>
                    다시 찾기
                  </button>
                </div>
              )}
            </>
          )}

          {phase.at === 'check' && (
            <div className="ai-wait">
              <span className="spin" />
              {account ? '로그인돼 있는지 확인하는 중…' : '키를 확인하는 중…'}
              <button className="btn small ghost" onClick={leave}>
                멈추기
              </button>
            </div>
          )}
          {phase.at === 'error' && (
            <>
              <div className="guide-note bad">{phase.text}</div>
              {(account || w.kind === 'local') && (
                <button className="btn" onClick={account ? startAccount : () => void find()}>
                  {account ? '다시 하기' : '다시 찾기'}
                </button>
              )}
            </>
          )}

          {!busy && phase.at !== 'terminal' && (
            <div className="ai-foot">
              {v.ways.map((x, n) =>
                n === wayAt ? null : (
                  <button key={x.kind} className="btn small ghost" title={x.about} onClick={() => pickWay(n)}>
                    {x.label}
                  </button>
                ),
              )}
              {connected && w.kind === 'app' && state.tools?.[tool!].app && (
                <button className="btn small ghost" title={`지금 ${state.tools[tool!].app}`} onClick={() => startInstall(true)}>
                  {program!.name} 업데이트
                </button>
              )}
              {connected && (
                <button className="btn small ghost" onClick={() => void act('agents.save', { profiles: profiles.map((p) => (p.id === agent!.id ? { ...p, enabled: false } : p)) })}>
                  연결 끄기
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Elapsed({ from }: { from?: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, []);
  if (!from) return null;
  const s = Math.max(0, Math.round((Date.now() - from) / 1000));
  return <>{s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`}</>;
}

/** The AI 연결 window, from the sidebar. */
export function AiConnectWindow({ hidden, onClose, onAway }: { hidden: boolean; onClose: () => void; onAway: () => void }) {
  const { openAgent } = useApp();
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, hidden ? () => undefined : onClose);
  return (
    <div ref={back} className={hidden ? 'guide-hidden' : 'modal-back'} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal guide connect" role="dialog" aria-label="AI 연결">
        <button className="icon-btn guide-x" title="닫기 (Esc)" aria-label="닫기" onClick={onClose}>
          <Icon name="close" />
        </button>
        <h2>AI 연결</h2>
        <AiConnect
          hidden={hidden}
          onAway={onAway}
          onManual={() => {
            onClose();
            openAgent('new');
          }}
        />
      </div>
    </div>
  );
}
