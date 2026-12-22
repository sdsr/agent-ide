// The AIs the app offers to connect, and how each connects. First its maker's own agent program on this PC, logged in with
// the user's account; else a copy of that program of the app's own, an API key, or a server on this computer. The guide
// and the AI 연결 window show this list. It is in the UI bundle too, so it reads no files.
import { AGY_COMMAND, DEFAULT_PROFILES, EXTRA_PRESETS, withoutApiName } from './presets';
import type { AgentProfile } from './types';

/** A maker's agent program. None comes with the app: each is installed when its AI is connected. */
export type ToolId = 'claude' | 'codex' | 'agy' | 'grok' | 'kimi' | 'qwen';

export interface Tool {
  name: string;
  /** Who made its installer, said before it runs. */
  from: string;
  /** The maker's Windows install script. */
  installer: string;
  /** Where that puts the program, and its name for one found on PATH. */
  file: string;
  command: string;
  /** The lowest version that works with the app, and what to know before a lower one is updated. */
  min?: string;
  updateNote?: string;
  /** The app's own copy: an npm package and its command. Google has none for agy. */
  npm?: { pkg: string; bin: string; size: string };
  /** The arguments of its own login command, run in a terminal: for one that lists no login over ACP that opens a browser. */
  login?: string[];
  /** Runs its commands with the bash.exe beside the git on PATH. */
  bash?: boolean;
  /** Settings of the app's own it starts with: the variable that names them, and their file in the app. */
  settings?: { variable: string; file: string };
}

export const TOOLS: Record<ToolId, Tool> = {
  claude: {
    name: 'Claude Code',
    from: 'Anthropic',
    installer: 'https://claude.ai/install.ps1',
    file: '%USERPROFILE%\\.local\\bin\\claude.exe',
    command: 'claude',
    // An older one can't take the app's own tools (asking another agent) from its adapter.
    min: '2.1.327',
    npm: { pkg: '@agentclientprotocol/claude-agent-acp', bin: 'claude-agent-acp', size: '약 310MB' },
  },
  codex: {
    name: 'Codex',
    from: 'OpenAI',
    installer: 'https://chatgpt.com/codex/install.ps1',
    file: '%LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
    command: 'codex',
    // The version its adapter (vendor/codex-acp) is made for; lower ones are not tried.
    min: '0.178.0',
    npm: { pkg: '@agentclientprotocol/codex-acp', bin: 'codex-acp', size: '약 500MB' },
  },
  agy: { name: 'Antigravity CLI', from: 'Google', installer: 'https://antigravity.google/cli/install.ps1', file: AGY_COMMAND, command: 'agy' },
  grok: {
    name: 'Grok Build',
    from: 'xAI',
    // The one xAI's GitHub page gives. Its docs give another (cli/unified) whose program is not tried with the app yet.
    installer: 'https://x.ai/cli/install.ps1',
    file: '%USERPROFILE%\\.grok\\bin\\grok.exe',
    command: 'grok',
    npm: { pkg: '@xai-official/grok', bin: 'grok', size: '약 250MB' },
    login: ['login'],
  },
  kimi: {
    name: 'Kimi Code',
    from: 'Moonshot AI',
    installer: 'https://code.kimi.ai/kimi-code/install.ps1',
    file: '%USERPROFILE%\\.kimi-code\\bin\\kimi.exe',
    command: 'kimi',
    // 1.x is another program of the same name: the old Python Kimi CLI, no longer maintained.
    min: '2.0.0',
    updateNote: '지금 있는 건 지원이 끝난 옛 Kimi CLI예요. 설치 프로그램이 옛 파일의 이름을 kimi-legacy로 바꾸거나 지워요.',
    npm: { pkg: '@moonshot-ai/kimi-code', bin: 'kimi', size: '약 60MB' },
    login: ['login'],
    bash: true,
  },
  qwen: {
    name: 'Qwen Code',
    from: 'Alibaba',
    installer: 'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1',
    file: '%LOCALAPPDATA%\\qwen-code\\bin\\qwen.cmd',
    command: 'qwen',
    // The version its rules below were tried with; lower ones are not tried.
    min: '0.30.9',
    npm: { pkg: '@qwen-code/qwen-code', bin: 'qwen', size: '약 190MB' },
    // An "always allow" in the user's or the project's own Qwen settings wins over its plan mode, and an advisor would
    // write files. A rule to ask wins over that one.
    settings: { variable: 'QWEN_CODE_SYSTEM_DEFAULTS_PATH', file: 'dist/qwen-settings.json' },
  },
};

/** The commands a profile runs an agent program by: the maker's on this PC, or the app's own copy (-app). */
export const TOOL_COMMANDS: Record<string, { id: ToolId; app?: boolean }> = {
  $claude: { id: 'claude' },
  $codex: { id: 'codex' },
  $grok: { id: 'grok' },
  $kimi: { id: 'kimi' },
  $qwen: { id: 'qwen' },
  '$claude-app': { id: 'claude', app: true },
  '$codex-app': { id: 'codex', app: true },
  '$grok-app': { id: 'grok', app: true },
  '$kimi-app': { id: 'kimi', app: true },
  '$qwen-app': { id: 'qwen', app: true },
};

type Connection = Pick<AgentProfile, 'driver'> & Partial<Pick<AgentProfile, 'command' | 'args' | 'modes' | 'model' | 'apiFormat' | 'baseUrl' | 'apiKeyRef' | 'maxTokens' | 'effort' | 'note'>>;

export interface Way {
  /** cli: the maker's program on this PC; app: the app's own copy of it. */
  kind: 'cli' | 'app' | 'api' | 'local';
  /** The button that picks this way. */
  label: string;
  /** What it connects through, told before anything is installed or logged in. */
  about: string;
  tool?: ToolId;
  /** Where to make an API key. */
  keyUrl?: string;
  /** Which of the models the API lists to start with, best first; the newest version of the first that matches. */
  prefer?: RegExp[];
  connection: Connection;
}

export interface Provider {
  id: string;
  name: string;
  color: string;
  /** One line under the name. */
  hint: string;
  /** Agents saved by earlier versions that are this AI too. */
  also?: string[];
  /** Behind 더 보기. */
  more?: boolean;
  ways: Way[];
}

const claude = DEFAULT_PROFILES.find((p) => p.id === 'claude')!;
const gemini = DEFAULT_PROFILES.find((p) => p.id === 'gemini')!;
const codex = EXTRA_PRESETS.find((p) => p.id === 'codex')!;
const connectionOf = (p: AgentProfile): Connection => ({ driver: p.driver, command: p.command, args: p.args, modes: p.modes, model: p.model, note: p.note });

/** The maker's program on this PC, and the same one as a copy of the app's own (where npm has it) to fall back on. */
const program = (o: { label: string; about: string; tool: ToolId; connection: Connection }): Way[] => {
  const { name, npm } = TOOLS[o.tool];
  const cli: Way = { kind: 'cli', ...o };
  if (!npm) return [cli];
  const about = `${name}를 이 앱 안에만 따로 설치해서 써요. PC에 깔린 것과 섞이지 않고, 앱을 지우면 같이 지워져요. 로그인은 똑같이 계정으로 해요.`;
  return [cli, { kind: 'app', label: '앱 전용으로 설치', about, tool: o.tool, connection: { ...o.connection, command: `${o.connection.command}-app`, note: `앱 전용으로 설치한 ${name}로 연결돼 있어요.` } }];
};

const PAID = '쓴 만큼 요금이 나와요.';
const api = (o: { about: string; keyUrl: string; ref: string; prefer: RegExp[]; baseUrl: string } & Partial<Connection>): Way => {
  const { about, keyUrl, ref, prefer, baseUrl, ...rest } = o;
  return { kind: 'api', label: 'API 키로 연결', about: `${about} ${PAID}`, keyUrl, prefer, connection: { driver: 'api', apiFormat: 'openai', baseUrl, apiKeyRef: ref, model: '', ...rest } };
};

export const PROVIDERS: Provider[] = [
  {
    id: 'claude',
    name: 'Claude',
    color: '#d97757',
    hint: 'Anthropic · Claude 계정이나 API 키',
    also: ['claude-api'],
    ways: [
      ...program({
        label: 'Claude 계정으로 연결',
        about: 'Anthropic의 Claude Code로 연결돼요. Claude 유료 플랜이나 Anthropic Console 계정이 필요해요.',
        tool: 'claude',
        connection: connectionOf(claude),
      }),
      api({
        about: 'Anthropic API에 바로 연결돼요.',
        keyUrl: 'https://platform.claude.com/settings/keys',
        ref: 'anthropic',
        prefer: [/^claude-opus-/, /^claude-/],
        baseUrl: 'https://api.anthropic.com',
        apiFormat: 'anthropic',
        maxTokens: 16000,
        effort: 'high',
      }),
    ],
  },
  {
    id: 'gpt',
    name: 'GPT',
    color: '#10a37f',
    hint: 'OpenAI · ChatGPT 계정이나 API 키',
    also: ['codex'],
    ways: [
      ...program({ label: 'ChatGPT 계정으로 연결', about: 'OpenAI의 Codex로 연결돼요. ChatGPT 계정으로 로그인해요.', tool: 'codex', connection: connectionOf(codex) }),
      api({ about: 'OpenAI API에 바로 연결돼요.', keyUrl: 'https://platform.openai.com/api-keys', ref: 'openai', prefer: [/^gpt-\d+(\.\d+)?$/, /^gpt-\d/], baseUrl: 'https://api.openai.com/v1' }),
    ],
  },
  {
    id: 'gemini',
    name: 'Gemini',
    color: '#4285f4',
    hint: 'Google · Google 계정이나 API 키',
    also: ['gemini-api', 'antigravity'],
    ways: [
      ...program({ label: 'Google 계정으로 연결', about: 'Google의 Antigravity CLI(agy)로 연결돼요. Google 계정으로 로그인해요.', tool: 'agy', connection: connectionOf(gemini) }),
      api({
        about: 'Google AI Studio의 API에 바로 연결돼요.',
        keyUrl: 'https://aistudio.google.com/apikey',
        ref: 'gemini',
        prefer: [/^gemini-\d+(\.\d+)?-pro$/, /^gemini-\d+(\.\d+)?-flash$/, /^gemini-\d/],
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      }),
    ],
  },
  {
    id: 'grok',
    name: 'Grok',
    color: '#b8bcc8',
    hint: 'xAI · Grok 계정이나 API 키',
    ways: [
      ...program({
        label: 'Grok 계정으로 연결',
        about: 'xAI의 Grok Build로 연결돼요. Grok 계정으로 로그인해요.',
        tool: 'grok',
        // It offers its modes (plan, default) only when started in plan mode. Set for each role, they also win over a
        // "never ask" in the user's own Grok settings, with which an advisor could edit files.
        connection: { driver: 'acp', command: '$grok', args: ['--permission-mode', 'plan', 'agent', 'stdio'], modes: { advisor: 'plan', leader: 'default', worker: 'default' }, model: '', note: '이 PC의 Grok Build로 연결돼 있어요.' },
      }),
      api({ about: 'xAI API에 바로 연결돼요.', keyUrl: 'https://console.x.ai', ref: 'xai', prefer: [/^grok-\d+(\.\d+)?$/, /^grok-\d/], baseUrl: 'https://api.x.ai/v1' }),
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    color: '#4d6bfe',
    hint: 'DeepSeek · API 키',
    ways: [
      api({
        about: 'DeepSeek API에 바로 연결돼요.',
        keyUrl: 'https://platform.deepseek.com/api_keys',
        ref: 'deepseek',
        prefer: [/^deepseek-flash$/, /^deepseek-v[\d.]+-pro$/, /^deepseek-/],
        baseUrl: 'https://api.deepseek.com',
      }),
    ],
  },
  {
    id: 'kimi',
    name: 'Kimi',
    color: '#8f7bff',
    hint: 'Moonshot AI · Kimi 계정이나 API 키',
    ways: [
      ...program({
        label: 'Kimi 계정으로 연결',
        about: 'Moonshot AI의 Kimi Code로 연결돼요. Kimi 계정으로 로그인해요.',
        tool: 'kimi',
        // Set for each role: without a mode it starts in the one of the user's own Kimi settings, maybe one that never asks.
        connection: { driver: 'acp', command: '$kimi', args: ['acp'], modes: { advisor: 'plan', leader: 'default', worker: 'default' }, model: '', note: '이 PC의 Kimi Code로 연결돼 있어요.' },
      }),
      api({ about: 'Moonshot AI의 API에 바로 연결돼요.', keyUrl: 'https://platform.kimi.ai/console/api-keys', ref: 'moonshot', prefer: [/^kimi-k\d+(\.\d+)?$/, /^kimi-/], baseUrl: 'https://api.moonshot.ai/v1' }),
    ],
  },
  {
    id: 'local',
    name: '로컬 AI',
    color: '#e0a93b',
    hint: '내 컴퓨터의 Ollama나 LM Studio',
    ways: [
      {
        kind: 'local',
        label: '내 컴퓨터의 AI로 연결',
        about: '내 컴퓨터에서 도는 Ollama나 LM Studio의 모델을 써요. 계정도 요금도 없어요.',
        connection: { driver: 'api', apiFormat: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKeyRef: '', model: '' },
      },
    ],
  },
  {
    // Its own program (Mistral Vibe) has no mode that only reads, and its Windows install goes through another maker's.
    id: 'mistral',
    name: 'Mistral',
    color: '#fa520f',
    hint: 'Mistral AI · API 키',
    more: true,
    ways: [api({ about: 'Mistral API에 바로 연결돼요.', keyUrl: 'https://console.mistral.ai/api-keys', ref: 'mistral', prefer: [/^mistral-large-latest$/, /^mistral-medium-latest$/, /-latest$/], baseUrl: 'https://api.mistral.ai/v1' })],
  },
  {
    id: 'qwen',
    name: 'Qwen',
    color: '#7a5cff',
    hint: 'Alibaba · Qwen 계정이나 API 키',
    more: true,
    ways: [
      ...program({
        label: 'Qwen 계정으로 연결',
        about: 'Alibaba의 Qwen Code로 연결돼요. Qwen 유료 구독(Plus, Pro)이나 Alibaba Cloud의 요금제로 로그인해요.',
        tool: 'qwen',
        // Set for each role: without a mode it starts in "auto", where it decides by itself what needs no asking.
        connection: { driver: 'acp', command: '$qwen', args: ['--acp'], modes: { advisor: 'plan', leader: 'default', worker: 'default' }, model: '', note: '이 PC의 Qwen Code로 연결돼 있어요.' },
      }),
      api({
        about: 'Alibaba Cloud Model Studio(해외 리전)의 API에 바로 연결돼요.',
        keyUrl: 'https://modelstudio.console.alibabacloud.com/',
        ref: 'qwen',
        prefer: [/^qwen\d+(\.\d+)?-max$/, /^qwen-max$/, /^qwen.*(plus|coder)/, /^qwen/],
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      }),
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    color: '#94a3b8',
    hint: '키 하나로 여러 회사의 모델',
    more: true,
    ways: [api({ about: 'OpenRouter를 거쳐 여러 회사의 모델을 써요.', keyUrl: 'https://openrouter.ai/settings/keys', ref: 'openrouter', prefer: [/^openrouter\/auto$/], baseUrl: 'https://openrouter.ai/api/v1' })],
  },
];

const trimUrl = (u: string | undefined) => (u ?? '').trim().replace(/\/+$/, '').toLowerCase();
const LOCAL_URL = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

/** Whether an agent is connected this way already (its name, model, instructions and the like may be the user's own). */
export function usesWay(p: AgentProfile, w: Way): boolean {
  if (w.kind === 'local') return p.driver === 'api' && LOCAL_URL.test(p.baseUrl ?? '');
  if (w.kind === 'api') return p.driver === 'api' && trimUrl(p.baseUrl) === trimUrl(w.connection.baseUrl);
  if (p.driver !== 'acp') return false;
  if (p.command === w.connection.command) return true;
  // agy found on PATH, or named another way.
  return w.tool === 'agy' && /(^|[\\/])agy(\.exe)?$/i.test(p.command ?? '');
}

/** Which AI an agent is, by what it connects through; undefined for one of the user's own making. */
export const providerOf = (p: AgentProfile): Provider | undefined => PROVIDERS.find((v) => v.ways.some((w) => usesWay(p, w)));

/** The user's agent for this AI: one that is on, else the one under its name. */
export function agentOf(profiles: AgentProfile[], v: Provider): AgentProfile | undefined {
  const ids = [v.id, ...(v.also ?? [])];
  return ids.map((id) => profiles.find((p) => p.id === id && p.enabled)).find(Boolean) ?? profiles.find((p) => p.id === v.id);
}

/**
 * The profile that connecting makes: the AI's agent as it is when it already connects this way, only switched on; else
 * the same agent (name, colour, instructions) connected the new way; or a new one.
 */
export function connectedProfile(profiles: AgentProfile[], v: Provider, w: Way, pick: { model?: string; baseUrl?: string } = {}): AgentProfile {
  const old = agentOf(profiles, v);
  const same = !!old && usesWay(old, w);
  const c = structuredClone(w.connection);
  const base: AgentProfile = same
    ? { ...old, enabled: true }
    : { id: old?.id ?? v.id, name: old?.name ?? v.name, color: old?.color ?? v.color, enabled: true, ...(old?.instructions ? { instructions: old.instructions } : {}), ...c };
  if (pick.baseUrl) base.baseUrl = pick.baseUrl;
  if (pick.model !== undefined) base.model = pick.model;
  return withoutApiName(base);
}

/** The profiles with this one in its place, or at the end. */
export function withProfile(profiles: AgentProfile[], p: AgentProfile): AgentProfile[] {
  return profiles.some((x) => x.id === p.id) ? profiles.map((x) => (x.id === p.id ? p : x)) : [...profiles, p];
}

/** Models that don't chat: an API lists them with the others. */
const NOT_CHAT = /embed|whisper|tts|speech|image|imagine|dall-e|sora|video|moderation|realtime|audio|transcri|rerank|ocr|guard|aqa|instruct-0/i;
export const chatModels = (ids: string[]): string[] => ids.filter((id) => !NOT_CHAT.test(id));

/** The newest first: by the version numbers in the name (a date is none), then the shorter name (gpt-6 before gpt-6-mini). */
function newestFirst(a: string, b: string): number {
  const nums = (s: string) => (s.replace(/20\d\d-\d\d-\d\d|\d{4,}/g, '').match(/\d+/g) ?? []).map(Number);
  const [x, y] = [nums(a), nums(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? 0) - (x[i] ?? 0);
    if (d) return d;
  }
  return a.length - b.length;
}

/** The model to start with, out of those the API lists; undefined when none is known to fit, and the user picks. */
export function recommendModel(ids: string[], prefer: RegExp[] = []): string | undefined {
  const chat = chatModels(ids);
  for (const re of prefer) {
    const hit = chat.filter((id) => re.test(id)).sort(newestFirst)[0];
    if (hit) return hit;
  }
  return undefined;
}

/** Servers on this computer that speak the OpenAI format, at the address each uses unless told otherwise. */
export const LOCAL_SERVERS = [
  { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', site: 'https://ollama.com/download' },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', site: 'https://lmstudio.ai/download' },
];
