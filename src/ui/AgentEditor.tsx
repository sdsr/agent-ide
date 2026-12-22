import { useEffect, useMemo, useRef, useState } from 'react';
import { ALL_PRESETS } from '../core/presets';
import { profileFromEntry, type RegistryEntry } from '../core/acp-registry';
import type { AgentProfile, Role } from '../core/types';
import { Chevron } from './icons';
import { call } from './api';
import { InstallLink, LoginChoices } from './login';
import { useUnsaved } from './unsaved';
import { useApp, useModalKeys } from './util';

const BLANK_ACP: AgentProfile = { id: '', name: '', color: '#c792ea', enabled: true, driver: 'acp', command: '', args: [], modes: {}, model: '' };
const BLANK_API: AgentProfile = { id: '', name: '', color: '#82aaff', enabled: true, driver: 'api', apiFormat: 'openai', baseUrl: '', model: '', apiKeyRef: '' };

const linesToArgs = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
const envToText = (env?: Record<string, string>) => Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
const textToEnv = (s: string) => {
  const out: Record<string, string> = {};
  for (const line of s.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
};

export function AgentEditor({ id, onClose }: { id: string; onClose: () => void }) {
  const { state, act, toast, confirm, showTab } = useApp();
  const room = state.room;
  const profiles = state.config?.profiles ?? [];
  const existing = id === 'new' ? undefined : profiles.find((p) => p.id === id);
  const [p, setP] = useState<AgentProfile>(() => structuredClone(existing ?? BLANK_ACP));
  const [argsText, setArgsText] = useState((existing?.args ?? []).join('\n'));
  const [envText, setEnvText] = useState(envToText(existing?.env));
  const [apiKey, setApiKey] = useState('');
  const keyRef = p.driver === 'api' ? p.apiKeyRef?.trim() : undefined;
  const keyName = keyRef && !keyRef.startsWith('env:') ? keyRef : undefined;
  type Check = { agent: string; models: { id: string; name: string }[]; currentModel?: string; modes: string[]; images: boolean; modelFound?: boolean; ms: number };
  const [check, setCheck] = useState<{ id: string; result?: Check; error?: string } | null>(null);
  const checking = !!check && !check.result && !check.error;
  const [saving, setSaving] = useState(false);
  const asIs = JSON.stringify([p, argsText, envText, apiKey]);
  const [opened] = useState(asIs);
  useUnsaved(existing ? `${existing.name} 설정` : '새 에이전트', asIs !== opened);
  /** A click beside the window: what was changed in it is asked about first. */
  const leave = async () => {
    if (asIs === opened || (await confirm({ title: '저장 안 한 설정', body: '바꾼 내용을 저장하지 않고 닫을까요?', ok: '버리고 닫기', danger: true }))) onClose();
  };
  // Call name, colour, command, mode names, environment and the like: open for a new agent or one with no command,
  // and when a check fails; folded otherwise.
  const [advanced, setAdvanced] = useState(!existing || (existing.driver === 'acp' && !existing.command));

  const presets = useMemo(() => ALL_PRESETS.filter((d) => !profiles.some((x) => x.id === d.id)), [profiles]);
  const pluginPresets = useMemo(
    () => state.plugins.filter((x) => x.enabled).flatMap((x) => x.agents.map((a) => ({ value: `plugin:${x.key}:${a.id}`, label: `${a.name} (플러그인 ${x.name})`, profile: a }))),
    [state.plugins],
  );
  // A typed key belongs to the current connection. A late check also loses its id when that connection changes.
  const changeKey = (value: string) => {
    setApiKey(value);
    setCheck(null);
  };
  const set = <K extends keyof AgentProfile>(k: K, v: AgentProfile[K]) => {
    if (p[k] !== v && ['driver', 'apiFormat', 'baseUrl', 'apiKeyRef'].includes(k)) changeKey('');
    setP((o) => ({ ...o, [k]: v }));
  };
  const setMode = (role: Role, v: string) => setP((o) => ({ ...o, modes: { ...(o.modes ?? {}), [role]: v } }));

  const applyPreset = (value: string) => {
    const base =
      value === 'blank-acp'
        ? BLANK_ACP
        : value === 'blank-api'
          ? BLANK_API
          : (pluginPresets.find((x) => x.value === value)?.profile ?? ALL_PRESETS.find((d) => d.id === value));
    if (!base) return;
    const copy = structuredClone({ ...base, enabled: true });
    changeKey('');
    setP(copy);
    setArgsText((copy.args ?? []).join('\n'));
    setEnvText(envToText(copy.env));
    if (value === 'blank-acp' || value === 'blank-api') setAdvanced(true);
  };

  const save = async () => {
    const next: AgentProfile = { ...p, id: p.id.trim().toLowerCase(), name: p.name.trim() || p.id };
    if (next.driver === 'acp') {
      next.args = linesToArgs(argsText);
      next.env = textToEnv(envText);
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(next.id)) {
      toast('호출 이름은 영어 소문자, 숫자, -, _ 로 써 주세요 (예: claude, gpt-api)');
      return;
    }
    setSaving(true);
    const list = existing ? profiles.map((x) => (x.id === existing.id ? next : x)) : [...profiles, next];
    // Together: the key that can't be saved leaves the agent as it was, and this window open with what was typed.
    const key = apiKey && keyName ? { name: keyName, value: apiKey } : undefined;
    const ok = await act('agents.save', { profiles: list, key });
    setSaving(false);
    if (ok !== undefined) onClose();
  };

  const remove = async () => {
    if (!existing || !(await confirm({ title: '에이전트 삭제', body: `${existing.name} 에이전트를 목록에서 지울까요?`, ok: '삭제', danger: true }))) return;
    const ok = await act('agents.save', { profiles: profiles.filter((x) => x.id !== existing.id) });
    if (ok !== undefined) onClose();
  };

  const keySaved = !!keyName && state.secretNames.includes(keyName);
  const [registry, setRegistry] = useState(false);
  const pickEntry = (e: RegistryEntry) => {
    const copy = profileFromEntry(e, profiles.map((x) => x.id));
    changeKey('');
    setP(copy);
    setArgsText((copy.args ?? []).join('\n'));
    setEnvText(envToText(copy.env));
    setRegistry(false);
    setAdvanced(true);
  };

  /** The profile as the form shows it now, saved or not. */
  const draft = (): AgentProfile => {
    const next: AgentProfile = { ...p, id: p.id.trim().toLowerCase() };
    if (next.driver === 'acp') {
      next.args = linesToArgs(argsText);
      next.env = textToEnv(envText);
    }
    return next;
  };

  type LoginMethod = { id: string; name: string; description: string; kind: 'terminal' | 'agent' };
  type LoginInfo = { agent: string; methods: LoginMethod[]; status?: 'authenticated' | 'unauthenticated'; account?: string };
  const [login, setLogin] = useState<{ info?: LoginInfo; error?: string; busy?: string; done?: string } | null>(null);
  const loadLogin = async () => {
    setLogin({});
    try {
      setLogin({ info: await call<LoginInfo>('agents.loginInfo', { profile: draft() }) });
    } catch (e: any) {
      setLogin({ error: String(e?.message ?? e) });
    }
  };
  const runLogin = async (m: LoginMethod) => {
    setLogin((l) => ({ ...l, error: undefined, done: undefined, busy: m.id }));
    try {
      const r = await call<{ terminal?: string; notYet?: string }>('agents.login', { profile: draft(), methodId: m.id });
      if (r.terminal) {
        // The window stays (it may hold changes not saved yet); the terminal tab is ready behind it.
        showTab('term');
        setLogin((l) => ({ ...l, busy: undefined, done: `오른쪽 「터미널」 탭에서 로그인 명령을 실행했어요. 이 창을 닫고 터미널의 안내를 따라 주세요. 끝나면 「로그인」을 다시 눌러 확인할 수 있어요.` }));
        return;
      }
      if (r.notYet) {
        setLogin((l) => ({ ...l, busy: undefined, error: `${m.name}을(를) 골랐지만 아직 세션을 열 수 없어요. API 키 방법이면 에이전트의 환경 변수에 키를 넣어 주세요.\n\n${r.notYet}` }));
        return;
      }
      setLogin((l) => ({ ...l, info: l?.info && { ...l.info, status: 'authenticated' }, busy: undefined, done: `${m.name}(으)로 로그인했어요. 세션도 열려요.` }));
    } catch (e: any) {
      setLogin((l) => ({ ...l, busy: undefined, error: String(e?.message ?? e) }));
    }
  };

  const runCheck = async () => {
    const next = draft();
    const checkId = Math.random().toString(36).slice(2);
    setCheck({ id: checkId });
    try {
      const result = await call<Check>('agents.check', { profile: next, apiKey: keyName ? apiKey : undefined, checkId });
      setCheck((c) => (c?.id === checkId ? { id: checkId, result } : c));
    } catch (e: any) {
      setCheck((c) => (c?.id === checkId ? { id: checkId, error: String(e?.message ?? e) } : c));
      setAdvanced(true);
    }
  };
  const stopCheck = () => {
    if (check) void act('agents.checkCancel', { checkId: check.id });
  };

  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back);
  if (registry) return <RegistryPicker onPick={pickEntry} onClose={() => setRegistry(false)} />;

  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && void leave()}>
      <div className="modal">
        <h2>{existing ? `${existing.name} 설정` : '에이전트 직접 추가'}</h2>
        {p.note && <div className="note" style={{ marginBottom: 12 }}>{p.note}</div>}
        <div className="form">
          {!existing && (
            <>
              <label>프리셋</label>
              <select className="sel" defaultValue="" onChange={(e) => applyPreset(e.target.value)}>
                <option value="" disabled>
                  골라서 채우기…
                </option>
                {presets.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name.endsWith('(API)') ? d.name : `${d.name} (${d.driver === 'acp' ? 'CLI' : 'API'})`}
                  </option>
                ))}
                {pluginPresets.map((x) => (
                  <option key={x.value} value={x.value}>
                    {x.label}
                  </option>
                ))}
                <option value="blank-acp">빈 CLI(ACP) 에이전트</option>
                <option value="blank-api">빈 API 에이전트</option>
              </select>
              <label>ACP 레지스트리</label>
              <div>
                <button className="btn small" onClick={() => setRegistry(true)} title="Agent Client Protocol 레지스트리에 올라온 에이전트를 골라 채워요. 저장하기 전에 명령과 환경 변수를 확인할 수 있어요">
                  레지스트리에서 고르기…
                </button>
              </div>
            </>
          )}
          <label>이름</label>
          <input className="inp" value={p.name} onChange={(e) => set('name', e.target.value)} placeholder="Claude" />
          <label>모델</label>
          <input className="inp" value={p.model ?? ''} onChange={(e) => set('model', e.target.value)} placeholder={p.driver === 'acp' ? '비우면 에이전트 기본 모델' : '모델 이름'} />
          {keyName && (
            <>
              <label>API 키</label>
              <input className="inp" type="password" value={apiKey} onChange={(e) => changeKey(e.target.value)} placeholder={keySaved ? '저장된 키 있음 (바꾸려면 입력)' : '키 붙여넣기 (Windows DPAPI로 암호화해 저장)'} />
            </>
          )}
          <label>지침</label>
          <textarea className="inp" value={p.instructions ?? ''} onChange={(e) => set('instructions', e.target.value)} placeholder="이 에이전트에게만 주는 지침 (예: 리뷰할 때 보안 문제를 먼저 봐)" />
          <div className="full">
            <button className="btn small ghost" onClick={() => setAdvanced((x) => !x)}>
              <Chevron open={advanced} />
              고급 설정
            </button>
            {!advanced && <span className="hint"> {p.driver === 'api' ? '호출 이름, 색, API 형식·주소, 키 이름, 최대 토큰, 이미지, 메모' : '호출 이름, 색, 실행 명령, 인자, 모드 이름, 환경 변수, 메모'}</span>}
          </div>
          {advanced && (
            <>
              <label>호출 이름</label>
              <input className="inp" value={p.id} onChange={(e) => set('id', e.target.value)} placeholder="claude → 대화에서 @claude" />
              <label>색</label>
              <input type="color" value={p.color} onChange={(e) => set('color', e.target.value)} style={{ width: 60, height: 28, background: 'none', border: 0 }} />
              <label>연결 방식</label>
              <div className="seg" style={{ width: 'fit-content' }}>
                <button className={p.driver === 'acp' ? 'on' : ''} onClick={() => set('driver', 'acp')}>
                  CLI (ACP, 구독)
                </button>
                <button className={p.driver === 'api' ? 'on' : ''} onClick={() => set('driver', 'api')}>
                  API 키
                </button>
              </div>
              {p.driver === 'acp' ? (
                <>
                  <label>실행 명령</label>
                  <input className="inp" value={p.command ?? ''} onChange={(e) => set('command', e.target.value)} placeholder="$claude 또는 실행 파일 경로" />
                  <label>인자 (줄마다 하나)</label>
                  <textarea className="inp" value={argsText} onChange={(e) => setArgsText(e.target.value)} placeholder="acp" />
                  <label>자문 모드</label>
                  <input className="inp" value={p.modes?.advisor ?? ''} onChange={(e) => setMode('advisor', e.target.value)} placeholder="plan" />
                  <label>리더 모드</label>
                  <input className="inp" value={p.modes?.leader ?? ''} onChange={(e) => setMode('leader', e.target.value)} placeholder="default" />
                  <label>작업자 모드</label>
                  <input className="inp" value={p.modes?.worker ?? ''} onChange={(e) => setMode('worker', e.target.value)} placeholder="acceptEdits" />
                  <label>환경변수</label>
                  <textarea className="inp" value={envText} onChange={(e) => setEnvText(e.target.value)} placeholder="KEY=VALUE (줄마다 하나)" />
                  <div className="full hint">
                    $claude·$codex·$grok·$kimi·$qwen은 이 PC에 깔린 각 회사의 프로그램이고, 뒤에 -app을 붙이면(예: $claude-app) 앱 전용으로 설치한 프로그램이에요. Gemini는 Antigravity CLI(%LOCALAPPDATA%\agy\bin\agy.exe, 인자 acp)를 써요. 모드 이름은 에이전트마다 달라요. 틀리면 로그 탭에 쓸 수 있는 모드 목록이 나와요.
                  </div>
                </>
              ) : (
                <>
                  <label>API 형식</label>
                  <select className="sel" value={p.apiFormat ?? 'openai'} onChange={(e) => set('apiFormat', e.target.value as any)}>
                    <option value="openai">OpenAI 호환 (OpenAI, Gemini, Grok, DeepSeek, Kimi, Ollama 등)</option>
                    <option value="anthropic">Anthropic (Claude API)</option>
                  </select>
                  <label>API 주소</label>
                  <input className="inp" value={p.baseUrl ?? ''} onChange={(e) => set('baseUrl', e.target.value)} placeholder="https://api.openai.com/v1" />
                  <label>키 이름</label>
                  <input className="inp" value={p.apiKeyRef ?? ''} onChange={(e) => set('apiKeyRef', e.target.value)} placeholder="openai (또는 env:OPENAI_API_KEY)" />
                  <label>최대 토큰</label>
                  <input className="inp" type="number" value={p.maxTokens ?? ''} onChange={(e) => set('maxTokens', e.target.value ? Number(e.target.value) : undefined)} placeholder="비우면 기본값" />
                  {p.apiFormat === 'anthropic' && (
                    <>
                      <label>effort</label>
                      <select className="sel" value={p.effort ?? ''} onChange={(e) => set('effort', (e.target.value || undefined) as any)}>
                        <option value="">기본</option>
                        {['low', 'medium', 'high', 'xhigh', 'max'].map((x) => (
                          <option key={x} value={x}>
                            {x}
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                  <label>이미지</label>
                  <label className="check">
                    <input type="checkbox" checked={p.sendImages ?? p.apiFormat === 'anthropic'} onChange={(e) => set('sendImages', e.target.checked)} />
                    첨부한 이미지를 모델에 보내요 (이미지를 받는 모델만 켜 주세요)
                  </label>
                  <div className="full hint">API 에이전트에는 Ai-De의 도구(파일 목록·읽기·검색·쓰기·수정·명령 실행)가 붙어요. 쓰기와 실행은 역할과 승인 규칙을 따라요.</div>
                </>
              )}
              <label>메모</label>
              <input className="inp" value={p.note ?? ''} onChange={(e) => set('note', e.target.value)} placeholder="화면에만 보여요. 에이전트에게는 안 보내요." />
            </>
          )}
        </div>
        <div className="row agent-try">
          {checking ? (
            <button className="btn small" onClick={stopCheck}>
              확인 멈추기
            </button>
          ) : (
            <button className="btn small" title="저장하기 전에 이 설정으로 에이전트가 뜨는지 확인해요. 메시지는 보내지 않아서 사용량이 들지 않아요." onClick={runCheck}>
              연결 확인
            </button>
          )}
          {p.driver === 'acp' && (
            <button className="btn small" disabled={!!login && !login.info && !login.error} title="이 에이전트가 알려 주는 로그인 방법을 보여 줘요. 메시지는 보내지 않아요." onClick={() => void loadLogin()}>
              로그인
            </button>
          )}
        </div>
        {check && (
          <div className={`check-result ${check.error ? 'bad' : check.result ? 'good' : ''}`}>
            {checking && <>확인 중이에요… 에이전트를 띄워서 세션을 만들어 보고 바로 끌게요. 메시지는 보내지 않아요.</>}
            {check.error && (
              <>
                <b>연결하지 못했어요</b>
                <pre>{check.error}</pre>
                <InstallLink text={check.error} />
              </>
            )}
            {check.result && (
              <>
                <b>연결됐어요</b> · {check.result.agent} · {(check.result.ms / 1000).toFixed(1)}초
                {check.result.models.length > 0 && (
                  <div>
                    모델 {check.result.models.length}개
                    {check.result.currentModel ? ` (지금 ${check.result.currentModel})` : ''}
                    {check.result.modelFound === false && <span className="warn-text"> · 설정한 모델 "{p.model}"은 목록에 없어요</span>}
                  </div>
                )}
                {check.result.modes.length > 0 && <div>모드: {check.result.modes.join(', ')}</div>}
                {p.driver === 'acp' && <div>이미지: {check.result.images ? '받아요' : '안 받아요 (파일 경로만 전해요)'}</div>}
              </>
            )}
          </div>
        )}
        {login && (
          <div className={`check-result login-box ${login.error ? 'bad' : login.done || login.info?.status === 'authenticated' ? 'good' : ''}`}>
            {!login.info && !login.error && <>로그인 방법을 확인하는 중이에요… 에이전트를 띄워서 물어보고 바로 끌게요.</>}
            {login.info && (
              <>
                <b>
                  {login.info.status === 'authenticated'
                    ? `로그인돼 있어요${login.info.account ? ` (${login.info.account})` : ''}`
                    : login.info.status === 'unauthenticated'
                      ? '로그인돼 있지 않아요'
                      : '로그인 방법'}
                </b>
                {login.info.methods.length === 0 ? (
                  <div>이 에이전트는 앱에서 로그인할 방법을 알려 주지 않아요. 에이전트의 CLI에서 직접 로그인해 주세요.</div>
                ) : (
                  <>
                    <div className="hint">로그인은 {login.info.agent}이(가) 직접 하고, 앱은 비밀번호나 토큰을 보지 않아요.</div>
                    <div className="login-methods">
                      <LoginChoices methods={login.info.methods} canTerminal={!!room} busy={login.busy} onRun={(m) => void runLogin(m)} />
                    </div>
                    {login.busy && <div className="hint">브라우저가 열리면 거기서 로그인을 마쳐 주세요. 4분 안에 끝나지 않으면 멈춰요.</div>}
                  </>
                )}
              </>
            )}
            {login.done && <div>{login.done}</div>}
            {login.error && <pre>{login.error}</pre>}
            <InstallLink text={login.error} />
          </div>
        )}
        <div className="modal-foot">
          {existing ? (
            <button className="btn danger" onClick={remove}>
              삭제
            </button>
          ) : null}
          <div className="spacer" />
          <button className="btn" onClick={onClose}>
            취소
          </button>
          <button className="btn primary" disabled={saving || !p.id} onClick={save}>
            저장
          </button>
        </div>
      </div>
    </div>
  );
}

/** The ACP registry's agents: one picked fills the editor, where its command and environment are seen before saving. */
function RegistryPicker({ onPick, onClose }: { onPick: (e: RegistryEntry) => void; onClose: () => void }) {
  const [list, setList] = useState<RegistryEntry[] | null>(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const load = async (force = false) => {
    setError('');
    try {
      setList(await call<RegistryEntry[]>('agents.registry', { force }));
    } catch (e: any) {
      setError(String(e?.message ?? e));
    }
  };
  useEffect(() => {
    void load();
  }, []);
  const shown = (list ?? []).filter((e) => !q.trim() || `${e.name} ${e.id} ${e.description}`.toLowerCase().includes(q.trim().toLowerCase()));
  const cmd = (e: RegistryEntry) => (e.run ? [e.run.runner, ...(e.run.runner === 'npx' ? ['-y'] : []), e.run.package, ...e.run.args].join(' ') : '');
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back);
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal registry">
        <h2>ACP 레지스트리</h2>
        <div className="hint" style={{ marginBottom: 8 }}>
          agentclientprotocol.com의 에이전트 목록이에요. 고르면 에이전트 설정에 채워지고, 저장은 직접 해요. 앱이 확인해 본 에이전트가 아니에요. 고른 명령은 npx나 uvx가 패키지를 받아 실행해요.
        </div>
        <div className="row" style={{ gap: 6, marginBottom: 8 }}>
          <input className="inp" style={{ flex: 1 }} placeholder="이름으로 찾기" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
          <button className="btn small ghost" onClick={() => load(true)}>
            새로 받기
          </button>
        </div>
        {error && <div className="note" style={{ color: 'var(--err)' }}>{error}</div>}
        {!list && !error && <div className="hint">받는 중…</div>}
        <div className="reg-list">
          {shown.map((e) => (
            <div key={e.id} className="reg-item">
              <div className="row" style={{ gap: 8 }}>
                <b>{e.name}</b>
                <span className="hint">
                  {e.id} {e.version}
                  {e.license ? ` · ${e.license}` : ''}
                </span>
                <div className="spacer" />
                {(e.website || e.repository) && (
                  <a href={e.website ?? e.repository} target="_blank" rel="noopener noreferrer" className="hint">
                    소개
                  </a>
                )}
                {e.run ? (
                  <button className="btn small" onClick={() => onPick(e)}>
                    고르기
                  </button>
                ) : (
                  e.download && (
                    <a href={e.download} target="_blank" rel="noopener noreferrer" className="btn small ghost">
                      실행 파일 받기
                    </a>
                  )
                )}
              </div>
              {e.description && <div className="hint">{e.description}</div>}
              {e.run ? (
                <div className="mono reg-cmd">
                  {cmd(e)}
                  {Object.keys(e.run.env).length > 0 && <div>환경 변수: {Object.entries(e.run.env).map(([k, v]) => `${k}=${v}`).join(' ')}</div>}
                </div>
              ) : (
                <div className="hint" style={{ color: 'var(--warn)' }}>{e.why}</div>
              )}
            </div>
          ))}
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <div className="spacer" />
          <button className="btn" onClick={onClose}>
            닫기
          </button>
        </div>
      </div>
    </div>
  );
}
