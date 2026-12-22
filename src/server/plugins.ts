// Plugins: declarative folders that add instructions, chat commands, agent presets and MCP servers.
// No plugin code runs inside Ai-De. An MCP server is a program the agent starts, so project plugins
// (which arrive with a cloned repo) stay off until the user turns them on.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, type Dirent } from 'node:fs';
import path from 'node:path';
import { leaves } from '../core/paths';
import { expandVars, nodeRuntime, which } from '../core/proc';
import type { AgentProfile, McpServerSpec } from '../core/types';

export const MANIFEST = 'ai-de-plugin.json';
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const CMD_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_COMMANDS = new Set(['task']);
/** MCP server names Ai-De uses itself (ask_agent). */
const RESERVED_SERVERS = new Set(['ai-de']);

export interface PluginCommand {
  name: string;
  description?: string;
  /** Text sent in place of the command. {{args}} is what the user typed after it, {{project}} the project folder. */
  prompt: string;
}

export interface PluginManifest {
  id: string;
  name?: string;
  version?: string;
  description?: string;
  instructions?: string;
  /** File in the plugin folder whose text is added to the instructions. */
  instructionsFile?: string;
  commands?: PluginCommand[];
  /** Agent presets the user can add from the agent editor. */
  agents?: Partial<AgentProfile>[];
  mcpServers?: McpServerSpec[];
}

export type PluginScope = 'global' | 'project';

export interface LoadedPlugin {
  key: string;
  scope: PluginScope;
  dir: string;
  manifest?: PluginManifest;
  instructions: string;
  error?: string;
  enabled: boolean;
  /** A project plugin's files (pluginFingerprint): what turning it on approved. */
  fingerprint?: string;
  /** A project plugin that was on, off now because its files changed since it was turned on. */
  changed?: boolean;
}

/** What the UI gets: no file contents beyond a short preview. */
export interface PluginInfo {
  key: string;
  scope: PluginScope;
  dir: string;
  id: string;
  name: string;
  version?: string;
  description?: string;
  enabled: boolean;
  /** Was on, off now because its files changed since (a pull, a branch switch): it asks to be turned on again. */
  changed?: boolean;
  error?: string;
  commands: { name: string; description?: string }[];
  agents: AgentProfile[];
  mcpServers: { name: string; target: string }[];
  instructions?: string;
}

const isWords = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
const isTable = (v: unknown) => v === undefined || (!!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string'));
const isWord = (v: unknown) => v === undefined || typeof v === 'string';

function isServer(s: any): s is McpServerSpec {
  if (!s || typeof s !== 'object' || typeof s.name !== 'string' || !s.name.trim()) return false;
  return (!!s.command || !!s.url) && isWord(s.command) && isWord(s.url) && isWords(s.args) && isTable(s.env) && isTable(s.headers);
}

function isAgent(a: any): a is Partial<AgentProfile> {
  if (!a || typeof a !== 'object' || typeof a.id !== 'string') return false;
  return ['name', 'color', 'driver', 'command', 'model', 'apiFormat', 'baseUrl', 'apiKeyRef', 'effort', 'note', 'instructions'].every((k) => isWord(a[k])) && isWords(a.args) && isTable(a.env) && isTable(a.modes);
}

function readManifest(dir: string): { manifest?: PluginManifest; instructions: string; error?: string } {
  const file = path.join(dir, MANIFEST);
  let m: PluginManifest;
  try {
    m = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e: any) {
    return { instructions: '', error: `${MANIFEST}을 읽지 못했어요: ${e?.message ?? e}` };
  }
  const problems: string[] = [];
  if (!m || typeof m !== 'object') return { instructions: '', error: '매니페스트가 객체가 아니에요' };
  // The window shows these as they are, and something else than text there would take it down.
  const word = (v: unknown) => (typeof v === 'string' ? v : undefined);
  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) problems.push('id는 영어 소문자, 숫자, -, _ 로 48자 이내여야 해요');
  const commands: PluginCommand[] = [];
  for (const c of Array.isArray(m.commands) ? m.commands : []) {
    if (!c || typeof c.name !== 'string' || !CMD_RE.test(c.name) || typeof c.prompt !== 'string') {
      problems.push(`잘못된 명령: ${JSON.stringify(c)?.slice(0, 80)}`);
      continue;
    }
    if (RESERVED_COMMANDS.has(c.name)) {
      problems.push(`/${c.name}은 Ai-De가 쓰는 명령이라 쓸 수 없어요`);
      continue;
    }
    commands.push({ name: c.name, description: typeof c.description === 'string' ? c.description : undefined, prompt: c.prompt });
  }
  const servers: McpServerSpec[] = [];
  for (const s of Array.isArray(m.mcpServers) ? m.mcpServers : []) {
    if (!isServer(s)) {
      problems.push(`잘못된 MCP 서버: ${JSON.stringify(s)?.slice(0, 80)}`);
      continue;
    }
    if (RESERVED_SERVERS.has(s.name.trim().toLowerCase())) {
      problems.push(`MCP 서버 이름 "${s.name}"은(는) Ai-De가 써서 쓸 수 없어요`);
      continue;
    }
    servers.push(s);
  }
  let instructions = typeof m.instructions === 'string' ? m.instructions : '';
  if (typeof m.instructionsFile === 'string' && m.instructionsFile) {
    const f = path.resolve(dir, m.instructionsFile);
    const rel = path.relative(dir, f);
    if (leaves(rel)) problems.push('instructionsFile은 플러그인 폴더 안에 있어야 해요');
    else {
      try {
        instructions = [instructions, readFileSync(f, 'utf8').replace(/^\uFEFF/, '').slice(0, 50_000)].filter((x) => x.trim()).join('\n\n');
      } catch {
        problems.push(`instructionsFile(${m.instructionsFile})을 읽지 못했어요`);
      }
    }
  }
  const agents: Partial<AgentProfile>[] = [];
  for (const a of Array.isArray(m.agents) ? m.agents : []) {
    if (!isAgent(a)) problems.push(`잘못된 에이전트: ${JSON.stringify(a)?.slice(0, 80)}`);
    else agents.push(a);
  }
  return {
    manifest: { ...m, id: word(m.id)!, name: word(m.name)!, version: word(m.version), description: word(m.description), commands, mcpServers: servers, agents },
    instructions: instructions.trim(),
    error: problems.length ? problems.join(' / ') : undefined,
  };
}

function scan(root: string, scope: PluginScope, keyPrefix: string, isEnabled: (key: string, scope: PluginScope) => boolean): LoadedPlugin[] {
  if (!existsSync(root)) return [];
  const out: LoadedPlugin[] = [];
  for (const name of readdirSync(root)) {
    const dir = path.join(root, name);
    try {
      if (!statSync(dir).isDirectory() || !existsSync(path.join(dir, MANIFEST))) continue;
    } catch {
      continue;
    }
    const r = readManifest(dir);
    const id = r.manifest?.id && ID_RE.test(r.manifest.id) ? r.manifest.id : name.toLowerCase();
    const key = `${keyPrefix}${id}`;
    out.push({ key, scope, dir, manifest: r.manifest, instructions: r.instructions, error: r.error, enabled: !r.manifest ? false : isEnabled(key, scope) });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

export function loadPlugins(opts: {
  globalDir: string;
  projectDir?: string;
  projectHash?: string;
  enabledMap: Record<string, boolean>;
  /** Project plugin key → the fingerprint it had when the user turned it on. */
  approvals?: Record<string, string>;
}): LoadedPlugin[] {
  // Global plugins are ones the user installed: on unless turned off. Project plugins: off unless turned on.
  const isEnabled = (key: string, scope: PluginScope) => opts.enabledMap[key] ?? scope === 'global';
  const list = scan(opts.globalDir, 'global', 'global:', isEnabled);
  if (opts.projectDir && opts.projectHash) {
    for (const p of scan(path.join(opts.projectDir, '.ai-de', 'plugins'), 'project', `project:${opts.projectHash}:`, isEnabled)) {
      // The project's files can change under it (a pull, a branch switch): what was turned on is what runs, or nothing.
      if (p.manifest) p.fingerprint = pluginFingerprint(p.dir);
      if (p.enabled && (!p.fingerprint || opts.approvals?.[p.key] !== p.fingerprint)) {
        p.enabled = false;
        p.changed = true;
      }
      list.push(p);
    }
  }
  return list;
}

// More entries than this and the folder is not checked (nor turned on): a change past a cap would go unseen.
const FINGERPRINT_MAX_ENTRIES = 20000;

/**
 * What a plugin folder holds: every file's path and contents, and for a link where it points and what is there (the
 * program a plugin starts may be a link to a file elsewhere in the project); past 4 MB a file (or past
 * 64 MB in all) by its size and time, which a pull or checkout that rewrites it changes. Packages it installed count
 * too (they are code it runs). Only git's own folder is left out. Turning a project plugin on approves this; any change
 * to it turns it off again. Undefined: too many entries to check.
 */
export function pluginFingerprint(dir: string): string | undefined {
  const h = createHash('sha256');
  let entriesSeen = 0;
  let budget = 64 * 1024 * 1024;
  let tooMany = false;
  // Folders read already, by their real path: a link back to one adds nothing (and could go round forever).
  const done = new Set<string>();
  const hashFile = (full: string): void => {
    try {
      const st = statSync(full);
      if (st.size <= 4 * 1024 * 1024 && st.size <= budget) {
        budget -= st.size;
        h.update(readFileSync(full));
      } else h.update(`size:${st.size}:${st.mtimeMs}`);
    } catch {
      h.update('unreadable');
    }
    h.update('\0');
  };
  const walk = (d: string, rel: string): void => {
    try {
      const real = realpathSync.native(d).toLowerCase();
      if (done.has(real)) return;
      done.add(real);
    } catch {
      /* readdir below says so */
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      h.update(`unreadable:${rel}\0`);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (tooMany || ++entriesSeen > FINGERPRINT_MAX_ENTRIES) {
        tooMany = true;
        return;
      }
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(d, e.name);
      if (e.isSymbolicLink()) {
        let to = '';
        try {
          to = readlinkSync(full);
        } catch {
          /* unreadable link */
        }
        h.update(`link:${r}:${to}\0`);
        let dir: boolean | undefined;
        try {
          dir = statSync(full).isDirectory();
        } catch {
          /* leads nowhere */
        }
        if (dir === false) hashFile(full);
        else if (dir && e.name.toLowerCase() !== '.git') walk(full, r);
      } else if (e.isDirectory()) {
        if (e.name.toLowerCase() !== '.git') walk(full, r);
      } else if (e.isFile()) {
        h.update(`file:${r}\0`);
        hashFile(full);
      }
    }
  };
  walk(dir, '');
  return tooMany ? undefined : h.digest('hex').slice(0, 32);
}

function pluginVars(s: string, p: LoadedPlugin, projectDir?: string): string {
  return expandVars(s.replace(/\$\{pluginDir\}/g, p.dir).replace(/\$\{projectDir\}/g, projectDir ?? ''));
}

/** MCP servers in the form ACP's session/new takes. stdio commands are resolved to absolute paths. */
export function acpMcpServers(plugins: LoadedPlugin[], projectDir: string | undefined, httpOk: boolean): any[] {
  const out: any[] = [];
  const seen = new Set<string>();
  for (const p of plugins) {
    if (!p.enabled || !p.manifest) continue;
    for (const s of p.manifest.mcpServers ?? []) {
      const name = s.name.trim();
      if (seen.has(name)) continue;
      const env = Object.entries(s.env ?? {}).map(([k, v]) => ({ name: k, value: pluginVars(String(v), p, projectDir) }));
      if (s.url) {
        if (!httpOk) continue;
        out.push({ type: 'http', name, url: pluginVars(s.url, p, projectDir), headers: Object.entries(s.headers ?? {}).map(([k, v]) => ({ name: k, value: pluginVars(String(v), p, projectDir) })) });
        seen.add(name);
        continue;
      }
      const args = (s.args ?? []).map((a) => pluginVars(String(a), p, projectDir));
      let command: string;
      let bare: string | undefined;
      if (s.command === '$node') {
        const rt = nodeRuntime();
        command = rt.file;
        for (const [k, v] of Object.entries(rt.env)) env.push({ name: k, value: v });
      } else {
        const raw = pluginVars(s.command!, p, projectDir);
        const local = path.isAbsolute(raw) ? raw : existsSync(path.join(p.dir, raw)) ? path.join(p.dir, raw) : raw;
        command = which(local) ?? local;
        if (local === raw && !/[\\/]/.test(raw)) bare = raw;
      }
      // npx and friends are .cmd files: agents spawn without a shell, so go through cmd.exe. The agent quotes a path with
      // a space ("C:\Program Files\nodejs\npx.cmd") and cmd's /s then takes the quotes off and stops at the space: a bare
      // name (cmd finds it on PATH) or `call` in front keeps the line from starting with a quote.
      if (/\.(cmd|bat)$/i.test(command)) {
        if (bare) args.unshift('/d', '/s', '/c', bare);
        else if (/\s/.test(command)) args.unshift('/d', '/s', '/c', 'call', command);
        else args.unshift('/d', '/s', '/c', command);
        command = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
      }
      out.push({ name, command, args, env });
      seen.add(name);
    }
  }
  return out;
}

export function pluginInfo(p: LoadedPlugin): PluginInfo {
  const m = p.manifest;
  return {
    key: p.key,
    scope: p.scope,
    dir: p.dir,
    id: m?.id ?? path.basename(p.dir),
    name: m?.name || m?.id || path.basename(p.dir),
    version: m?.version,
    description: m?.description,
    enabled: p.enabled,
    changed: p.changed,
    error: p.error,
    commands: (m?.commands ?? []).map((c) => ({ name: c.name, description: c.description })),
    agents: (m?.agents ?? []).filter((a) => a && typeof a.id === 'string').map((a) => pluginAgent(a, m!)),
    mcpServers: (m?.mcpServers ?? []).map((s) => ({ name: s.name, target: s.url ?? [s.command, ...(s.args ?? [])].join(' ') })),
    instructions: p.instructions ? p.instructions.slice(0, 2000) : undefined,
  };
}

function pluginAgent(a: Partial<AgentProfile>, m: PluginManifest): AgentProfile {
  return {
    color: '#c792ea',
    enabled: true,
    driver: 'acp',
    ...a,
    id: String(a.id),
    name: a.name || String(a.id),
    note: a.note ?? `플러그인 ${m.name || m.id}에서 추가`,
  } as AgentProfile;
}

/** "/name rest" → the command's prompt, or null when no enabled plugin defines it. */
export function expandCommand(text: string, plugins: LoadedPlugin[], projectDir: string): { text: string; command: string } | null {
  const m = /^\/([a-z0-9][a-z0-9_-]*)(?:[ \t]+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  const name = m[1].toLowerCase();
  if (RESERVED_COMMANDS.has(name)) return null;
  for (const p of plugins) {
    if (!p.enabled) continue;
    const c = p.manifest?.commands?.find((x) => x.name === name);
    if (!c) continue;
    const args = (m[2] ?? '').trim();
    let out = c.prompt.replace(/\{\{\s*project\s*\}\}/g, projectDir);
    out = /\{\{\s*args\s*\}\}/.test(out) ? out.replace(/\{\{\s*args\s*\}\}/g, args) : args ? `${out}\n\n${args}` : out;
    return { text: out.trim(), command: name };
  }
  return null;
}

/**
 * Browser checks: Playwright's MCP server (microsoft/playwright-mcp) on the Edge every Windows has, so nothing else is
 * downloaded but the npm package; headless, a fresh profile each time, files it writes kept in the plugin's folder.
 */
export const BROWSER_MANIFEST: PluginManifest = {
  id: 'browser-check',
  name: '브라우저 검증 (Playwright)',
  version: '1.0.0',
  description:
    '에이전트가 Microsoft Edge를 화면 없이 띄워 페이지를 열고, 눌러 보고, 스크린샷을 찍어요. Playwright MCP 서버(@playwright/mcp)를 npx로 받아 실행해요. 스크린샷은 도구 상세에 보이고, 파일은 이 플러그인 폴더의 output에 남아요.',
  instructions:
    '웹 화면이나 프론트엔드를 바꿨으면 끝내기 전에 playwright 도구로 직접 확인해: browser_navigate로 개발 서버 주소를 열고, browser_snapshot으로 화면 구조를 보고, 바꾼 부분을 browser_take_screenshot으로 찍어. 개발 서버가 안 떠 있으면 먼저 띄우거나 주소를 물어. 요약에 무엇을 열어 어떻게 확인했는지 적어.',
  commands: [
    {
      name: 'browser-check',
      description: '브라우저로 화면 확인하고 스크린샷',
      prompt: '브라우저(playwright 도구)로 다음을 열어 확인하고, 확인한 화면을 browser_take_screenshot으로 찍어 줘. 이상한 점이 있으면 먼저 말해. {{args}}',
    },
  ],
  agents: [],
  mcpServers: [{ name: 'playwright', command: 'npx', args: ['-y', '@playwright/mcp@latest', '--browser', 'msedge', '--headless', '--isolated', '--output-dir', '${pluginDir}/output'] }],
};

export const EXAMPLE_MANIFEST: PluginManifest = {
  id: 'example',
  name: '예제 플러그인',
  version: '1.0.0',
  description: '플러그인 형식을 보여 주는 예제예요. 고쳐 쓰거나 지워도 돼요.',
  instructions: '코드를 고친 뒤에는 무엇을 왜 바꿨는지 한두 줄로 설명해.',
  commands: [
    { name: 'review', description: '변경 사항 리뷰', prompt: '@all 지금 작업 폴더의 변경 사항(git diff)을 리뷰해 줘. 버그와 위험한 부분을 먼저 말해. {{args}}' },
    { name: 'explain', description: '파일이나 개념 설명', prompt: '다음을 초보자도 알 수 있게 설명해 줘: {{args}}' },
  ],
  agents: [],
  mcpServers: [],
};
