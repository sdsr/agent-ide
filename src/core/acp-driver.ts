// Generic ACP (Agent Client Protocol) client driver: agy acp, Claude ACP adapter, codex-acp, ...
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { commandIn, oneLine } from './command';
import { JsonRpcPeer } from './jsonrpc';
import { killTree, missingProgram, resolveCommand, spawnResolved, tooOld } from './proc';
import { acpToolUpdate, formatRawInput, IN_TERMINAL, imagesOf } from './tooldetail';
import { NotSentError, type AgentDriver, type AgentProfile, type DriverEvents, type PermissionAsk, type PlanEntry, type PromptExtra, type PromptResult, type Role, type ToolDetail, type ToolEvent } from './types';

export { formatRawInput };

declare const __APP_VERSION__: string | undefined;
const CLIENT_INFO = { name: 'ai-de', title: 'Ai-De', version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0' };
/** How long an agent gets to end its turn after session/cancel before its process is killed. */
export const CANCEL_GRACE_MS = 10000;
/** What an advisor is told when it ended its turn at a refused request, and how often in one turn. */
const GO_ON = '방금 하려던 작업은 자문 역할이라 앱이 거부했어. 그 작업은 하지 말고, 지금까지 확인한 내용으로 이어서 답해 줘.';
const GO_ON_MAX = 3;
/** More of a printed line than is shown: the log looks for keys in it before it cuts (src/server/log.ts). */
const LINE_CHARS = 3000;
/** What an agent is told when the user changed its role while it answered: an advisor from now on, or a leader after all. */
const NOW_ADVISOR = '방금 사용자가 네 역할을 자문으로 바꿨어. 이제 파일을 고치거나 명령을 실행하지 말고, 지금까지 하고 확인한 내용을 정리해서 답해 줘.';
const NOW_LEADER = '방금 멈춘 데서 이어서 해 줘.';
let instances = 0;

/** A way to log in that an agent lists at initialize. terminal: the app runs a command in its terminal tab; agent: the
 * app asks the agent (authenticate) and the agent does the rest, e.g. opens the browser. */
export interface LoginMethod {
  id: string;
  name: string;
  description: string;
  kind: 'terminal' | 'agent';
}

function loginMethod(m: any): LoginMethod | undefined {
  if (!m || typeof m.id !== 'string') return undefined;
  const terminal = m.type === 'terminal' || !!m._meta?.['terminal-auth']?.command;
  return { id: m.id, name: String(m.name ?? m.id), description: String(m.description ?? '').trim(), kind: terminal ? 'terminal' : 'agent' };
}

/** Words an agent uses when the error is a missing login. */
function saysAuth(e: any): boolean {
  return /auth|log ?in|sign ?in|api key|credential|unauthori[sz]ed/i.test(String(e?.message ?? ''));
}

/** Not sent: the agent did nothing with the prompt, so the room keeps its messages for the next turn. */
function loginNeeded(name: string, e: any): Error {
  const err: NotSentError & { code?: string } = new NotSentError(`${name}: 로그인이 필요해요. 왼쪽 에이전트 이름을 누르고 「설정」의 「로그인」에서 로그인한 뒤 다시 보내 주세요. (${String(e?.message ?? e)})`);
  err.code = 'auth_required';
  return err;
}

/** What a tool call said when it began, for a request that leaves some of it out: its files, and what it sent as it came. */
interface CallInfo {
  paths: string[];
  raw: RawCall;
}

/** A field of a tool's input that holds a path (file_path, files), not what goes into the file (file_text) or its kind. */
const pathField = (k: string): boolean => /path|file/i.test(k) && !/text|content|body|data|diff|encoding|profile|(type|mode|action|kind|format)$/i.test(k);

/** The paths an input names, also in a list of edits, or as names of fields ({ changes: { "src/a.ts": … } }). */
function namedIn(v: any, isPath = false, depth = 0): unknown[] {
  if (Array.isArray(v)) return v.flatMap((x) => namedIn(x, isPath, depth));
  if (!v || typeof v !== 'object') return isPath ? [v] : [];
  return depth > 8 ? [] : Object.entries(v).flatMap(([k, x]) => [...(/[\\/.]/.test(k) ? [k] : []), ...namedIn(x, pathField(k), depth + 1)]);
}

/** The files a tool call says it is about: its locations, the files of the changes it shows, and those its input names. */
function pathsOf(u: any): string[] {
  const of = (list: any) => (Array.isArray(list) ? list : []).map((x: any) => x?.path);
  const named = namedIn(u?.rawInput ?? u?.args);
  return [...new Set([...of(u?.locations), ...of(u?.content), ...named])].filter((p): p is string => typeof p === 'string' && !!p);
}

/**
 * A tool call's input and content as they came: two that look alike on a card differ here ("1" and 1, a picture, a
 * change too long to show). A terminal in it has a new id each time.
 */
function rawOf(u: any): RawCall {
  const input = u?.rawInput ?? u?.args;
  const content = (Array.isArray(u?.content) ? u.content : []).filter((c: any) => c?.type !== 'terminal');
  const none = input === undefined || input === null || (typeof input === 'object' && !Object.keys(input).length);
  return { tool: u?._meta?.claudeCode?.toolName ?? u?.name, input: none ? undefined : JSON.stringify(input), content: content.length ? JSON.stringify(content) : undefined };
}
interface RawCall {
  tool?: string;
  input?: string;
  content?: string;
}

/** A request with what its call sent before; undefined when neither told more than a title and files. */
const rawKey = (a: RawCall, b?: RawCall): string | undefined =>
  [a.input, a.content, b?.input, b?.content].some(Boolean) ? JSON.stringify([a.tool, a.input, a.content, b?.tool, b?.input, b?.content]) : undefined;

/** The text has this path, whole: not as the end or the start of another ("a.ts" in "src/a.ts"). */
function tells(text: string, p: string): boolean {
  for (let i = text.indexOf(p); i >= 0; i = text.indexOf(p, i + 1))
    if (!/[\p{L}\p{N}_.\\/-]$/u.test(text.slice(Math.max(0, i - 2), i)) && !/^([\p{L}\p{N}_\\/-]|\.[\p{L}\p{N}_])/u.test(text.slice(i + p.length, i + p.length + 3))) return true;
  return false;
}

/**
 * What a request asks to do, for its card: the tool's input, then the text (Kimi Code's command) and the changes that
 * say more than it, then the files not named so far. What the request leaves out comes from when the call began.
 */
function askedFor(tc: any, paths: string[], cwd: string, began?: ToolDetail): string | undefined {
  const own = acpToolUpdate(tc).detail;
  const parts: string[] = [];
  const add = (s?: string) => s && s !== IN_TERMINAL && !parts.some((p) => p.includes(s)) && parts.push(s);
  const input = own.input ?? began?.input;
  add(input);
  add([own.output, began?.output].find((s) => s && s !== IN_TERMINAL));
  for (const d of own.diffs ?? began?.diffs ?? []) {
    const changed = d.text.split('\n').filter((l) => /^[+-]/.test(l));
    if (!input || !changed.every((l) => input.includes(l.slice(1)))) add(`${d.path}\n${d.text}`);
  }
  const said = new Set(paths.filter((p) => parts.some((s) => tells(s, p))).map((p) => path.resolve(cwd, p)));
  const rest = paths.filter((p) => !said.has(path.resolve(cwd, p)));
  if (rest.length) parts.push(`파일:\n${rest.map((p) => (p.length > 300 ? `${p.slice(0, 300)}…` : p).replace(/\s+/g, ' ')).join('\n')}`);
  return parts.join('\n\n') || undefined;
}

/**
 * The command a request is about, what the agent says it is for, and what it tells besides. From its input or, where the
 * request only names its call, from when that began; Kimi Code tells a command as text alone.
 */
function commandOf(tc: any, kind: string | undefined, title: string, paths: string[], cwd: string, began?: RawCall, told?: ToolDetail): Pick<PermissionAsk, 'command' | 'about' | 'beside'> {
  if (kind && kind !== 'execute' && kind !== 'other') return {};
  const own = tc.rawInput ?? tc.args;
  const found = commandIn(own) ?? (began?.input ? commandIn(JSON.parse(began.input)) : undefined);
  if (!found) {
    if (kind !== 'execute' || began?.input || (own && Object.keys(own).length) || !/^(bash|shell|powershell|terminal|command)\b/i.test(title)) return {};
    const texts = (Array.isArray(tc.content) ? tc.content : []).map((c: any) => (c?.type === 'content' && c.content?.type === 'text' ? c.content.text : undefined));
    return texts.length === 1 && typeof texts[0] === 'string' && texts[0].trim() ? { command: texts[0] } : {};
  }
  const rest = { ...tc, args: undefined, rawInput: Object.keys(found.rest).length ? found.rest : undefined };
  const beside = askedFor(rest, paths.filter((p) => !tells(found.command, p)), cwd, told && { ...told, input: undefined });
  // Claude's adapter tells the description once more as text.
  const more = beside?.split('\n\n').filter((s) => oneLine(s) !== found.about && s !== found.command).join('\n\n');
  return { command: found.command, about: found.about, beside: more || undefined };
}

export class AcpDriver implements AgentDriver {
  private child?: ChildProcess;
  private rpc?: JsonRpcPeer;
  private sessionId?: string;
  private session: any;
  private starting?: Promise<void>;
  private role: Role = 'advisor';
  private appliedMode?: string;
  /** The mode the agent began its session in, and the role its mode was last set for. */
  private startMode?: string;
  private modeRole?: Role;
  private modeChange: Promise<void> = Promise.resolve();
  /** session/prompt is on the wire. */
  private busy = false;
  /** A prompt() call is under way, its start and mode switch included. */
  private prompting = false;
  private cancelled = false;
  /** Made an advisor while its prompt ran: that prompt is being ended, and it goes on in the mode of its new role. */
  private demoted = false;
  /** Its process was ended for not answering a stop. */
  private cutOff = false;
  private killTimer?: NodeJS.Timeout;
  private events?: DriverEvents;
  private tools = new Map<string, ToolEvent>();
  private details = new Map<string, ToolDetail>();
  /** What each tool of this turn said when it began. */
  private began = new Map<string, CallInfo>();
  /** Images already kept, per tool of this turn. */
  private imagesSeen = new Map<string, Set<string>>();
  private disposed = false;
  private readonly instance = ++instances;
  /** Counts agent sessions; a new one remembers nothing of the old. */
  private epoch = 0;
  /** The agent takes image blocks in prompts (promptCapabilities.image). */
  private imageOk = false;

  constructor(
    public profile: AgentProfile,
    public readonly cwd: string,
    private log: (line: string) => void,
    /** MCP servers to give the agent; httpOk says whether it advertised http transport. */
    private mcpServers?: (httpOk: boolean) => any[],
  ) {}

  isBusy(): boolean {
    return this.prompting;
  }

  private agentInfo = '';

  /** What the started session offers: models and modes to pick from, and whether it takes images. */
  describe(): { agent: string; models: { id: string; name: string }[]; currentModel?: string; modes: string[]; images: boolean } {
    const s = this.session ?? {};
    let models: { id: string; name: string }[] = (s.models?.availableModels ?? []).map((m: any) => ({ id: String(m.modelId), name: String(m.name ?? m.modelId) }));
    let currentModel: string | undefined = s.models?.currentModelId;
    const opt = (s.configOptions ?? []).find((o: any) => o?.id === 'model');
    if (!models.length && opt) {
      models = (opt.options ?? []).map((o: any) => ({ id: String(o.value), name: String(o.name ?? o.value) }));
      currentModel = opt.currentValue ?? currentModel;
    }
    return {
      agent: this.agentInfo,
      models,
      currentModel: this.liveModel ?? currentModel,
      modes: ((s.modes?.availableModes ?? []) as any[]).map((m) => String(m?.id)).filter(Boolean),
      images: this.imageOk,
    };
  }

  /** The model set on the running session, when it changed after the start. */
  private liveModel?: string;

  sessionKey(): string {
    return `${this.instance}:${this.epoch}`;
  }

  start(): Promise<void> {
    if (this.sessionId) return Promise.resolve();
    if (!this.starting) {
      this.starting = this.doStart().catch((e) => {
        this.starting = undefined;
        void this.kill();
        throw e;
      });
    }
    return this.starting;
  }

  /** The ways to log in that the agent listed at initialize. */
  private authMethods: any[] = [];
  /** A permission request of the running prompt was refused. */
  private refused = false;

  /** Starts the agent and says how it can log in, without opening a session (no prompt, no usage). */
  async loginInfo(): Promise<{ agent: string; methods: LoginMethod[]; status?: 'authenticated' | 'unauthenticated'; account?: string }> {
    const { exited } = await this.connect();
    let status: 'authenticated' | 'unauthenticated' | undefined;
    let account: string | undefined;
    try {
      const r: any = await Promise.race([this.rpc!.request('auth/status', {}, 20000), exited]);
      if (r?.state === 'authenticated' || r?.state === 'unauthenticated') status = r.state;
      const a = r?.accounts?.[0];
      if (a) account = String(a.email ?? a.name ?? a.label ?? a.kind ?? '').trim() || undefined;
    } catch {
      /* the agent has no auth/status */
    }
    return { agent: this.agentInfo, methods: this.authMethods.map(loginMethod).filter((m): m is LoginMethod => !!m), status, account };
  }

  /** Whether the agent says no one is logged in (`auth/status`); false when it can't tell. */
  private async loggedOut(): Promise<boolean> {
    try {
      const r: any = await this.rpc?.request('auth/status', {}, 5000);
      return r?.state === 'unauthenticated';
    } catch {
      return false;
    }
  }

  /**
   * The command a terminal login method runs: the agent's own command with the method's arguments (`type: "terminal"`),
   * or the command it names in `_meta["terminal-auth"]`. The login itself is the agent's: the app only runs it.
   */
  terminalLogin(methodId: string): { file: string; args: string[]; env: Record<string, string> } {
    const m = this.authMethods.find((x) => x?.id === methodId);
    if (!m) throw new Error(`${this.profile.name}: 로그인 방법(${methodId})이 없어요`);
    const meta = m._meta?.['terminal-auth'];
    const own = resolveCommand(this.profile.command ?? '', this.profile.args ?? []);
    const extraEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...own.set, ...(this.profile.env ?? {}), ...(m.env ?? {}), ...(meta?.env ?? {}) })) if (typeof v === 'string') extraEnv[k] = v;
    // The terminal quotes for PowerShell, so a .cmd agent's file and args go as they are, not quoted for cmd.exe.
    if (m.type === 'terminal') {
      const c = own.plain ?? own;
      return { file: c.file, args: [...c.args, ...((m.args ?? []) as unknown[]).map(String)], env: extraEnv };
    }
    if (meta?.command) {
      const rc = resolveCommand(String(meta.command), ((meta.args ?? []) as unknown[]).map(String));
      const c = rc.plain ?? rc;
      return { file: c.file, args: c.args, env: extraEnv };
    }
    throw new Error(`${this.profile.name}: 이 로그인 방법은 터미널에서 하지 않아요`);
  }

  /** Asks the agent to log in with one of its methods (agy opens the browser itself for its Google login). */
  async authenticate(methodId: string, timeoutMs = 10 * 60000): Promise<void> {
    const { exited } = await this.connect();
    await Promise.race([this.rpc!.request('authenticate', { methodId }, timeoutMs), exited]);
  }

  /** Holds `exited` in an object: a promise resolved with a promise would wait for that one to settle. */
  private connected?: Promise<{ exited: Promise<never> }>;
  /** Spawns the agent and runs initialize once; `exited` rejects when the process ends. */
  private connect(): Promise<{ exited: Promise<never> }> {
    if (!this.connected) {
      this.connected = this.doConnect().catch((e) => {
        this.connected = undefined;
        throw e;
      });
    }
    return this.connected;
  }

  private async doStart(): Promise<void> {
    const { exited } = await this.connect();
    const rpc = this.rpc!;
    const init = this.init;
    let mcp: any[] = [];
    try {
      mcp = this.mcpServers?.(!!init?.agentCapabilities?.mcpCapabilities?.http) ?? [];
    } catch (e: any) {
      this.log(`MCP 서버 설정을 만들지 못했어요: ${e?.message ?? e}`);
    }
    if (mcp.length) this.log(`MCP 서버: ${mcp.map((s) => s.name).join(', ')}`);
    const open = (servers: any[]) => Promise.race([rpc.request('session/new', { cwd: this.cwd, mcpServers: servers }, 180000), exited]);
    // Grok Build lists its saved login as a method (cached_token), to be chosen before a session: nothing is asked.
    let saved = this.authMethods.some((m) => m?.id === 'cached_token');
    const newSession = async (servers: any[]) => {
      try {
        return await open(servers);
      } catch (e: any) {
        if (!saved || !this.child || (e?.code !== -32000 && !saysAuth(e))) throw e;
        saved = false;
        await Promise.race([rpc.request('authenticate', { methodId: 'cached_token', _meta: { headless: true } }, 60000), exited]);
        return await open(servers);
      }
    };
    let sess: any;
    try {
      try {
        sess = await newSession(mcp);
      } catch (e: any) {
        // A broken plugin server must not take the agent down with it. Its error can be -32000 or talk about auth
        // (an MCP server's own login), so a missing login is only decided by the session without MCP below.
        if (!mcp.length || !this.child) throw e;
        this.log(`MCP 서버와 함께 세션을 만들지 못해서 MCP 없이 시작해요: ${e?.message ?? e}`);
        sess = await newSession([]);
      }
    } catch (e: any) {
      // ACP's "authentication required" is -32000. Here nothing else is in play: no MCP server, no prompt.
      if (e?.code === -32000 || saysAuth(e)) throw loginNeeded(this.profile.name, e);
      throw e;
    }
    this.sessionId = sess.sessionId;
    this.session = sess;
    this.epoch++;
    const current = sess?.modes?.currentModeId;
    this.startMode = this.appliedMode = typeof current === 'string' ? current : undefined;
    this.modeRole = undefined;
    await this.applyModel();
    await this.applyMode();
  }

  private init: any;

  private async doConnect(): Promise<{ exited: Promise<never> }> {
    if (this.disposed) throw new Error('이미 종료된 에이전트예요');
    if (!this.profile.command) throw new Error(`${this.profile.name}: 실행 명령이 비어 있어요`);
    // In-turn questions to another agent (ask_agent) can take minutes; Claude Code's MCP client honours this.
    const rc = resolveCommand(this.profile.command, this.profile.args ?? [], { MCP_TOOL_TIMEOUT: '1800000', ...(this.profile.env ?? {}) });
    const missing = missingProgram(this.profile.name, rc) ?? (await tooOld(this.profile.command));
    if (missing) throw new Error(missing);
    if (this.disposed) throw new Error('이미 종료된 에이전트예요');
    const child = spawnResolved(rc, this.cwd);
    this.child = child;
    // An agent that dies while a message is still being written breaks the pipe. Its exit is reported below; unhandled,
    // the broken pipe would stop the whole app, every conversation and task with it.
    child.stdin?.on('error', (e) => this.log(`입력 연결이 끊겼어요: ${e.message}`));
    const rpc = new JsonRpcPeer(
      (line) => {
        if (child.stdin && !child.stdin.destroyed) child.stdin.write(line + '\n');
      },
      { onRequest: (m, p) => this.onRequest(m, p), onNotification: (m, p) => this.onNotification(m, p) },
      (bad) => this.log(`[stdout] ${bad.slice(0, LINE_CHARS)}`),
    );
    this.rpc = rpc;
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => rpc.feed(d));
    child.stderr!.setEncoding('utf8');
    // Whole lines, however they arrive: the log looks for keys in each, and would miss one in two halves.
    let rest = '';
    const print = (line: string) => line.trim() && this.log(line.slice(0, LINE_CHARS));
    child.stderr!.on('data', (d: string) => {
      const lines = (rest + d).split(/\r?\n/);
      rest = lines.pop()!.slice(0, LINE_CHARS);
      lines.forEach(print);
    });
    child.stderr!.on('end', () => print(rest));
    const exited = new Promise<never>((_, reject) => {
      child.on('error', (err) => reject(new Error(`${this.profile.name} 실행 실패: ${err.message}`)));
      child.on('exit', (code) => reject(new Error(`${this.profile.name} 프로세스가 종료됐어요 (코드 ${code})`)));
    });
    exited.catch(() => undefined);
    child.on('exit', (code) => {
      this.log(`프로세스 종료 (코드 ${code})`);
      rpc.failAll(new Error(`${this.profile.name} 프로세스가 종료됐어요 (코드 ${code})`));
      if (this.rpc !== rpc) return; // an old process; a new one may already run
      this.connected = undefined;
      this.sessionId = undefined;
      this.starting = undefined;
      this.appliedMode = undefined;
      this.child = undefined;
      this.busy = false;
    });

    const init: any = await Promise.race([
      rpc.request('initialize', {
        protocolVersion: 1,
        // auth.terminal: the agent may list logins the app runs in its terminal tab (the Claude adapter does).
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: true } },
        clientInfo: CLIENT_INFO,
      }, 90000),
      exited,
    ]);
    this.init = init;
    this.authMethods = Array.isArray(init?.authMethods) ? init.authMethods : [];
    // Grok Build says only its version, outside agentInfo.
    this.agentInfo = `${init?.agentInfo?.name ?? this.profile.name} ${init?.agentInfo?.version ?? init?._meta?.agentVersion ?? ''}`.trim();
    this.log(`연결됨: ${this.agentInfo}`);
    this.imageOk = !!init?.agentCapabilities?.promptCapabilities?.image;
    return { exited };
  }

  async setModel(model: string | undefined): Promise<boolean> {
    const want = model?.trim() || undefined;
    if (!this.rpc || !this.sessionId) {
      this.profile = { ...this.profile, model: want };
      return true;
    }
    // The agent's own default has no id to go back to on a running session.
    if (!want) return false;
    const models: any[] = this.session?.models?.availableModels ?? [];
    const opt = (this.session?.configOptions ?? []).find((o: any) => o.id === 'model');
    try {
      if (models.some((m) => m.modelId === want)) {
        await this.rpc.request('session/set_model', { sessionId: this.sessionId, modelId: want }, 30000);
      } else if (opt && (opt.options ?? []).some((o: any) => o.value === want)) {
        await this.rpc.request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: want }, 30000);
      } else {
        return false;
      }
    } catch (e: any) {
      this.log(`모델 바꾸기 실패: ${e.message}`);
      return false;
    }
    this.profile = { ...this.profile, model: want };
    this.liveModel = want;
    this.log(`모델: ${want}`);
    return true;
  }

  private async applyModel(): Promise<void> {
    const want = this.profile.model?.trim();
    if (!want || !this.rpc || !this.sessionId) return;
    try {
      const models: any[] = this.session?.models?.availableModels ?? [];
      if (models.some((m) => m.modelId === want)) {
        await this.rpc.request('session/set_model', { sessionId: this.sessionId, modelId: want }, 30000);
        this.liveModel = want;
        this.log(`모델: ${want}`);
        return;
      }
      const opt = (this.session?.configOptions ?? []).find((o: any) => o.id === 'model');
      if (opt && (opt.options ?? []).some((o: any) => o.value === want)) {
        await this.rpc.request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: want }, 30000);
        this.liveModel = want;
        this.log(`모델: ${want}`);
        return;
      }
      this.log(`모델 "${want}"을 이 에이전트가 지원하지 않아서 기본 모델을 써요`);
    } catch (e: any) {
      this.log(`모델 설정 실패: ${e.message}`);
    }
  }

  /**
   * One change of mode at a time: a stopped turn's may still be on its way, and the next turn has to come after it.
   * Until the agent has confirmed one, its mode is not known.
   */
  private async applyMode(): Promise<void> {
    this.modeChange = this.modeChange.then(() => this.changeMode());
    // The role may change again meanwhile: only the last one counts.
    for (let last: Promise<void> | undefined; last !== this.modeChange; ) await (last = this.modeChange);
  }

  /** A role without a mode of its own gets the agent's first one, not what another role left. */
  private modeFor(role: Role): string | undefined {
    return this.profile.modes?.[role] || (role === 'advisor' || role !== this.modeRole ? this.startMode : undefined);
  }

  private async changeMode(): Promise<void> {
    if (!this.rpc || !this.sessionId) return;
    const want = this.modeFor(this.role);
    if (!want || want === this.appliedMode) return void (this.modeRole = this.role);
    const available: any[] = this.session?.modes?.availableModes ?? [];
    if (available.length && !available.some((m) => m.id === want)) {
      this.log(`모드 "${want}"가 없어서 건너뛰어요 (가능: ${available.map((m) => m.id).join(', ')})`);
      return;
    }
    const [session, role, was] = [this.sessionId, this.role, this.appliedMode];
    try {
      this.appliedMode = undefined;
      await this.rpc.request('session/set_mode', { sessionId: session, modeId: want }, 30000);
      if (this.sessionId !== session) return;
      this.appliedMode = want;
      this.modeRole = role;
      this.log(`모드: ${want} (역할 ${role})`);
    } catch (e: any) {
      // The agent said no: it is in the mode it was in. Without an answer, that is not known.
      if (typeof e?.code === 'number' && this.sessionId === session) this.appliedMode ??= was;
      this.log(`모드 설정 실패: ${e.message}`);
    }
  }

  /**
   * An agent made an advisor while it answers stops at once and goes on as one: in the leader's mode it may edit without
   * asking, and one that only takes the new mode at its next prompt would do so to the end of this one.
   */
  async setRole(role: Role): Promise<void> {
    const stop = this.busy && !this.cancelled && role === 'advisor' && this.role !== 'advisor';
    this.role = role;
    if (stop) {
      this.demoted = true;
      this.interrupt();
    }
    if (this.sessionId) await this.applyMode();
  }

  /**
   * An advisor must not run in the leader's mode: in modes like acceptEdits or auto the agent edits files without asking,
   * so the room's automatic rejection never sees the edit. When the advisor mode can't be set, the turn doesn't run.
   */
  private modeProblem(): string | undefined {
    if (this.role !== 'advisor') return undefined;
    const want = this.modeFor('advisor');
    if (!want || this.appliedMode === want) return undefined;
    const ids = ((this.session?.modes?.availableModes ?? []) as any[]).map((m) => m?.id).filter(Boolean);
    return (
      `${this.profile.name}을(를) 자문용 모드 "${want}"로 바꾸지 못해서 이번 자문 차례는 보내지 않았어요. 다른 모드로는 파일을 고칠 수 있어서예요. ` +
      (ids.length ? `이 에이전트가 지원하는 모드: ${ids.join(', ')}. ` : '') +
      '에이전트 설정에서 자문 모드를 고쳐 주세요.'
    );
  }

  async prompt(text: string, ev: DriverEvents, extra?: PromptExtra): Promise<PromptResult> {
    if (this.prompting) throw new NotSentError(`${this.profile.name}은(는) 이미 다른 요청을 처리하는 중이에요`);
    this.prompting = true;
    this.cancelled = false;
    this.demoted = false;
    this.cutOff = false;
    const role = this.role;
    try {
      try {
        await this.start();
        if (!this.cancelled) await this.applyMode();
      } catch (e: any) {
        if (this.cancelled) return { stopReason: 'cancelled', notSent: true };
        throw new NotSentError(String(e?.message ?? e));
      }
      // Stopped while the agent was starting: the prompt never goes out.
      if (this.cancelled) return { stopReason: 'cancelled', notSent: true };
      const bad = this.modeProblem();
      if (bad) throw new NotSentError(bad);
      if (!this.rpc || !this.sessionId) throw new NotSentError('세션이 없어요');
      // The role changed while the mode was being set: the prompt was written for the one before.
      if (this.role === 'advisor' && role !== 'advisor') text += `\n\n${NOW_ADVISOR}`;
      this.busy = true;
      this.events = ev;
      this.tools.clear();
      this.details.clear();
      this.began.clear();
      this.imagesSeen.clear();
      this.refused = false;
      try {
        const prompt: any[] = [{ type: 'text', text }];
        // Agents that can't take images still get each file's path in the text.
        if (this.imageOk) for (const img of extra?.images ?? []) prompt.push({ type: 'image', mimeType: img.mime, data: img.data });
        let r: any = await this.rpc.request('session/prompt', { sessionId: this.sessionId, prompt });
        // Grok Build and Codex end their turn at a refused request, to hear what to do instead. The app refuses an
        // advisor's with nobody there to say: it is asked to go on without that, or its answer would be lost.
        for (let i = 0; i < GO_ON_MAX && (this.demoted || (this.role === 'advisor' && this.refused)) && r?.stopReason === 'cancelled' && !this.cancelled; i++) {
          this.endKillTimer();
          await this.applyMode();
          if (this.cancelled) break;
          if (!this.rpc || !this.sessionId) throw new Error(`${this.profile.name}이(가) 답하는 중에 꺼졌어요`);
          if (this.modeProblem()) {
            ev.onText('\n\n(자문용 모드로 바꾸지 못해서 여기서 멈췄어요.)');
            break;
          }
          this.endKillTimer();
          const text = !this.demoted ? GO_ON : this.role === 'advisor' ? NOW_ADVISOR : NOW_LEADER;
          this.refused = this.demoted = false;
          r = await this.rpc.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] });
        }
        return { stopReason: r?.stopReason ?? 'end_turn' };
      } catch (e: any) {
        // Killed after ignoring the cancel, or an agent that answers one with an error: that is a stop, not an error.
        // One that went away by itself while it was made an advisor is.
        if (this.cancelled || (this.demoted && (this.cutOff || this.child))) return { stopReason: 'cancelled' };
        // -32000 is ACP's "authentication required", but agents use it for other failures too (a quota, a tool):
        // call it a login problem only when the error says so or the agent reports no login. The process goes, so the
        // next turn starts one that reads the login made in between (an agent may read its credentials only once).
        if (e?.code === -32000 && (saysAuth(e) || (await this.loggedOut()))) {
          this.restart();
          throw loginNeeded(this.profile.name, e);
        }
        throw e;
      }
    } finally {
      this.prompting = false;
      this.busy = false;
      this.events = undefined;
      this.endKillTimer();
    }
  }

  private endKillTimer(): void {
    if (this.killTimer) clearTimeout(this.killTimer);
    this.killTimer = undefined;
  }

  async cancel(): Promise<void> {
    if (!this.prompting) return;
    this.cancelled = true;
    this.interrupt();
  }

  /** Asks the agent to end its prompt. */
  private interrupt(): void {
    if (this.rpc && this.sessionId && this.busy) {
      try {
        this.rpc.notify('session/cancel', { sessionId: this.sessionId });
      } catch {
        /* ignore */
      }
    }
    // An agent that ignores the cancel would hold the room forever: end its process. The next turn starts a new session.
    // Only once the prompt is out: a slow start is not ignoring anything, and the prompt won't be sent after it.
    if (this.busy && !this.killTimer) {
      this.killTimer = setTimeout(() => {
        this.killTimer = undefined;
        if (!this.prompting || !this.child) return;
        this.log(`중단 요청에 ${CANCEL_GRACE_MS / 1000}초 동안 응답하지 않아서 프로세스를 끝냈어요`);
        this.cutOff = true;
        void this.kill();
      }, CANCEL_GRACE_MS);
      this.killTimer.unref?.();
    }
  }

  /** Forgets the session now and ends the process: the next start spawns a new one, even before this one has exited. */
  private restart(): void {
    this.sessionId = undefined;
    this.starting = undefined;
    this.appliedMode = undefined;
    void this.kill();
  }

  private async kill(): Promise<void> {
    const pid = this.child?.pid;
    this.child = undefined;
    // The next start spawns anew instead of reusing a process that is being killed.
    this.connected = undefined;
    await killTree(pid);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.cancel();
    this.endKillTimer();
    await this.kill();
  }

  private async onRequest(method: string, params: any): Promise<any> {
    if (method === 'session/request_permission') {
      // After a stop nothing more is allowed, by a card or by what was allowed before.
      if (this.cancelled || this.demoted) return { outcome: { outcome: 'cancelled' } };
      const ev = this.events;
      const options = (params?.options ?? []).map((o: any) => ({ optionId: String(o.optionId), name: String(o.name ?? o.optionId), kind: String(o.kind ?? '') }));
      if (!ev) {
        const reject = options.find((o: any) => o.kind.startsWith('reject'));
        return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } };
      }
      const tc = params?.toolCall ?? {};
      // A request may name only the call it is about (Mistral Vibe): the rest was told when the call began.
      const id = tc.toolCallId ? String(tc.toolCallId) : undefined;
      const known = id ? this.tools.get(id) : undefined;
      const began = id ? this.began.get(id) : undefined;
      const paths = [...new Set([...pathsOf(tc), ...(began?.paths ?? [])])];
      const title = String(tc.title ?? tc.name ?? known?.title ?? '도구 실행');
      const kind = tc.kind ?? known?.kind;
      const told = id ? this.details.get(id) : undefined;
      const mcpServer = mcpServerOf(tc) ?? known?.mcpServer;
      const choice = await ev.onPermission({
        title,
        kind,
        detail: askedFor(tc, paths, this.cwd, told),
        ...(mcpServer ? {} : commandOf(tc, kind, title, paths, this.cwd, began?.raw, told)),
        paths,
        raw: rawKey(rawOf(tc), began?.raw),
        options,
        mcpServer,
      });
      // Answered after a stop, or after the prompt it belongs to.
      if (this.cancelled || this.demoted || this.events !== ev) return { outcome: { outcome: 'cancelled' } };
      if (!options.find((o: any) => o.optionId === choice)?.kind.startsWith('allow')) this.refused = true;
      return choice ? { outcome: { outcome: 'selected', optionId: choice } } : { outcome: { outcome: 'cancelled' } };
    }
    const err: any = new Error(`지원하지 않는 요청: ${method}`);
    err.code = -32601;
    throw err;
  }

  private onNotification(method: string, params: any): void {
    if (method !== 'session/update') return;
    const u = params?.update;
    if (!u) return;
    const ev = this.events;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text' && ev) ev.onText(u.content.text);
        break;
      case 'agent_thought_chunk':
        if (u.content?.type === 'text' && ev?.onThought) ev.onThought(u.content.text);
        break;
      case 'tool_call':
      case 'tool_call_update': {
        const id = String(u.toolCallId ?? '');
        const prev = this.tools.get(id);
        const { event, detail } = acpToolUpdate(u, prev, this.details.get(id));
        const was = this.began.get(id);
        const raw = rawOf(u);
        this.began.set(id, {
          paths: [...new Set([...(was?.paths ?? []), ...pathsOf(u)])],
          raw: { tool: raw.tool ?? was?.raw.tool, input: raw.input ?? was?.raw.input, content: raw.content ?? was?.raw.content },
        });
        // Pictures (a browser's screenshot) are kept as files; an update that sends one again doesn't keep it twice.
        const imgs = ev?.onImage ? imagesOf(u) : [];
        if (imgs.length) {
          const seen = this.imagesSeen.get(id) ?? new Set<string>();
          this.imagesSeen.set(id, seen);
          for (const data of imgs) {
            const key = createHash('sha1').update(data).digest('hex');
            if (seen.has(key) || (detail.images?.length ?? 0) >= 8) continue;
            seen.add(key);
            const saved = ev!.onImage!(data);
            if (saved) detail.images = [...(detail.images ?? []), saved];
          }
          if (detail.images?.length) event.hasDetail = true;
        }
        const next: ToolEvent = {
          ...prev,
          ...event,
          id,
          title: String(u.title ?? prev?.title ?? u.name ?? '도구'),
          kind: u.kind ?? prev?.kind,
          status: String(u.status ?? prev?.status ?? 'pending'),
          mcpServer: mcpServerOf(u) ?? prev?.mcpServer,
        };
        this.tools.set(id, next);
        this.details.set(id, detail);
        ev?.onTool(next, next.hasDetail ? detail : undefined);
        break;
      }
      case 'current_mode_update':
        this.appliedMode = u.currentModeId;
        break;
      case 'plan':
        ev?.onPlan?.(planEntries(u.entries));
        break;
      case 'plan_update': {
        const plan = u.plan ?? {};
        ev?.onPlan?.(plan.type === 'markdown' ? planFromMarkdown(String(plan.content ?? '')) : planEntries(plan.entries));
        break;
      }
      case 'plan_removed':
        ev?.onPlan?.([]);
        break;
      case 'usage_update': {
        const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
        const cost = u.cost && num(u.cost.amount) !== undefined ? { amount: Number(u.cost.amount), currency: String(u.cost.currency ?? 'USD') } : undefined;
        ev?.onUsage?.({ used: num(u.used), size: num(u.size), cost });
        break;
      }
      default:
        break;
    }
  }
}

const PLAN_STATUS = new Set(['pending', 'in_progress', 'completed']);

function planEntries(list: unknown): PlanEntry[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((e) => e && typeof e.content === 'string')
    .slice(0, 50)
    .map((e) => ({ content: String(e.content).slice(0, 400), status: PLAN_STATUS.has(e.status) ? e.status : 'pending', priority: typeof e.priority === 'string' ? e.priority : undefined }));
}

/** A markdown plan: its checklist items, or the whole text as one entry. */
function planFromMarkdown(md: string): PlanEntry[] {
  const items: PlanEntry[] = [];
  for (const line of md.split('\n')) {
    const m = /^\s*[-*]\s+\[( |x|X|~|-)\]\s+(.+)$/.exec(line);
    if (m) items.push({ content: m[2].trim().slice(0, 400), status: m[1] === ' ' ? 'pending' : m[1] === '~' || m[1] === '-' ? 'in_progress' : 'completed' });
  }
  if (items.length) return items.slice(0, 50);
  return md.trim() ? [{ content: md.trim().slice(0, 1200), status: 'pending' }] : [];
}

/**
 * The MCP server a tool call belongs to. Claude's adapter puts it in _meta.claudeCode.mcpServer (and names tools
 * mcp__<server>__<tool>); agy calls MCP tools through call_mcp_tool with rawInput.ServerName.
 */
export function mcpServerOf(tc: any): string | undefined {
  const fromMeta = tc?._meta?.claudeCode?.mcpServer?.name;
  if (typeof fromMeta === 'string' && fromMeta) return fromMeta;
  const toolName = tc?._meta?.claudeCode?.toolName ?? tc?.name;
  const m = typeof toolName === 'string' ? /^mcp__([^_].*?)__/.exec(toolName) : null;
  if (m) return m[1];
  // ServerName is just an argument: only agy's MCP call tool means it. Any other tool could carry one to pass as ours.
  if (toolName !== 'call_mcp_tool') return undefined;
  const sn = tc?.rawInput?.ServerName ?? tc?.args?.ServerName;
  return typeof sn === 'string' && sn ? sn : undefined;
}

