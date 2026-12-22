// Application state behind the HTTP API: config, current project room, terminals, logs.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, promises as fsp, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpDriver, type LoginMethod } from '../core/acp-driver';
import { ApiDriver, listApiModels } from '../core/api-driver';
import { Checkpoints } from '../core/checkpoints';
import * as G from '../core/git';
import { programsKey, repoPrograms } from '../core/gittrust';
import { decodeCp949 } from '../core/textfile';
import { isGitName, leaves, realInside, within } from '../core/paths';
import { PROFILE_UPGRADES, upgradeSavedProfiles } from '../core/presets';
import { killTree, nodeRuntime, onEnded, programPath, resolveCommand, run, runtimeDir, setToolsDir, startApart, which } from '../core/proc';
import { TOOL_COMMANDS, TOOLS, type ToolId } from '../core/providers';
import { BRIDGE_SERVER, Room, taskDir } from '../core/room';
import { envCheck, gitIdentity, initRepo, setGitIdentity, type EnvItem, type WindowInfo } from './envcheck';
import type { AgentProfile, Attachment, ChatMessage, PrStatus, RoomEvent, RoomSettings, StartSetup, TaskInfo, ToolDetail } from '../core/types';
import { acpMcpServers, BROWSER_MANIFEST, EXAMPLE_MANIFEST, expandCommand, loadPlugins, MANIFEST, pluginFingerprint, pluginInfo, type LoadedPlugin } from './plugins';
import { readJsonFile, writeFileAtomic } from './files';
import { listFolders, warmFolders, type FolderListing } from './folders';
import { parseRegistry, REGISTRY_URL, type RegistryEntry } from '../core/acp-registry';
import { commitContext, commitFiles, createBranch, createPr, gitStatus, prForBranch, prStatus, push } from './gitops';
import { GitHub, githubStatus } from './github';
import type { LastCrash } from './lastrun';
import type { AppLog } from './log';
import { SecretStore } from './secrets';
import { psCall, Terminals } from './terminals';
import { findLocalServers, Tools } from './tools';

/** How long a connection check may take (Claude's first start can be slow). */
const CHECK_LIMIT_MS = 90_000;

/** The promise, or an error when it takes longer than ms. */
function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(msg)), ms)));
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}
const SAVE_FAILED = '대화와 프로젝트 설정을 디스크에 저장하지 못했어요. 지금 앱을 닫으면 그 뒤의 내용이 사라질 수 있으니, 디스크에 남은 공간과 데이터 폴더의 권한을 확인해 주세요. 저장이 다시 되면 이 알림은 사라져요.';
const ATTACHMENT_RE = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;
const MAX_ATTACHMENT = 3_600_000;
const MIME_OF_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** The image type, judged by the file's first bytes. */
function imageKind(b: Buffer): { ext: string; mime: string } | undefined {
  if (b.length > 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return { ext: 'png', mime: 'image/png' };
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (b.length > 6 && b.toString('latin1', 0, 4) === 'GIF8') return { ext: 'gif', mime: 'image/gif' };
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return undefined;
}

export interface AppConfig {
  profiles: AgentProfile[];
  lastProject?: string;
  recentProjects: string[];
  /** The first-run guide was closed once, so it no longer opens by itself (its 안내 button still opens it). */
  guideSeen?: boolean;
  /** Instructions for every agent in every project. */
  instructions?: string;
  /** Plugin on/off by key ("global:id" or "project:<hash>:id"). Missing: global on, project off. */
  plugins?: Record<string, boolean>;
  /** Project plugin key → its files' fingerprint when it was turned on; a plugin whose files changed is off again. */
  pluginApprovals?: Record<string, string>;
  /**
   * Folder (lower case) → the programs its repository's settings start, as the user agreed to them (gittrust's key).
   * "before": opened by a version that never asked, so those programs have run already; taken as they are.
   */
  trustedRepos?: Record<string, string>;
  /** Models each agent offered when it last started or was checked, for the model picker. */
  modelLists?: Record<string, { id: string; name: string }[]>;
  /** One-time profile changes this config has had (PROFILE_UPGRADES), so each runs once. */
  upgrades?: string[];
}

export interface SessionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  count: number;
  /** The user renamed it, so don't auto-title from the first message. */
  titled?: boolean;
}

/** Per-project data: room settings and tasks are shared by all sessions; each session keeps its own transcript. */
interface ProjectData {
  projectDir: string;
  settings?: Partial<RoomSettings>;
  tasks?: TaskInfo[];
  activeSession?: string;
  sessions: SessionMeta[];
  /** Saved ways to start this project; `autoSetup` is applied whenever the project opens. */
  setups?: StartSetup[];
  autoSetup?: string;
}

const SETUP_TABS = ['diff', 'tasks', 'file', 'preview', 'term', 'logs'];
const SETUP_KEYS = ['mode', 'leaderId', 'executorIds', 'autoApproveEdits', 'autoApproveCommands', 'autoReview', 'reviewerId', 'maxConcurrentTasks', 'maxHops'] as const;

/** A preview address the window will open (the same rule as its address bar): http(s) on this computer. */
function previewAddress(raw: string): string {
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    throw new Error('미리보기 주소 형식이 이상해요');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('미리보기 주소는 http:// 나 https:// 여야 해요');
  const h = u.hostname.toLowerCase();
  if (h !== 'localhost' && h !== '127.0.0.1' && !h.endsWith('.localhost')) throw new Error('미리보기는 이 컴퓨터에서 도는 개발 서버(localhost, 127.0.0.1) 주소만 돼요');
  if (u.href.length > 500) throw new Error('미리보기 주소가 너무 길어요');
  return u.href;
}

const PROJECT_INSTRUCTIONS_FILE = 'AI-DE.md';
/** The file viewer reads this much; bigger files are read-only in the app. */
const READ_LIMIT = 200_000;
const NEW_SESSION_TITLE = '새 대화';
const TIDY_MS = 5 * 60 * 1000;

function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export type Broadcast = (ev: Record<string, unknown>) => void;

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

interface OpenProject {
  dir: string;
  hash: string;
  data: ProjectData;
  checkpoints: Checkpoints;
}

export class App {
  readonly dataDir: string;
  private configFile: string;
  config: AppConfig;
  room?: Room;
  private project?: OpenProject;
  /** Where agents' ask_agent calls go: set by the server once it listens. */
  bridge?: { url: string; token: string; script: string };
  private projectInsCache?: { file: string; mtimeMs: number; text: string };
  plugins: LoadedPlugin[] = [];
  readonly pluginDir: string;
  readonly secrets: SecretStore;
  private terms = new Map<string, ChildProcess>();
  private logs = new Map<string, string[]>();
  /** gh calls for a PR's status still running, by project and address: windows asking at once share one. */
  private prAsks = new Map<string, Promise<PrStatus>>();
  /** Problems the user should know about (a broken settings file was set aside), shown until dismissed. */
  private warnings: string[] = [];
  /** Project and conversation files whose last save failed. */
  private unsaved = new Set<string>();
  private tidying?: NodeJS.Timeout;

  /** How the last run ended, when it didn't end as it should; set by the server's start-up. */
  lastCrash?: LastCrash;

  constructor(
    dataDir: string,
    private broadcast: Broadcast,
    private log?: AppLog,
  ) {
    this.dataDir = dataDir;
    mkdirSync(path.join(dataDir, 'rooms'), { recursive: true });
    this.configFile = path.join(dataDir, 'config.json');
    this.secrets = new SecretStore(path.join(dataDir, 'secrets.json'), (moved) =>
      this.warn(`저장된 API 키 파일을 읽지 못해서 ${path.basename(moved)}(으)로 옮겨 뒀어요. API 키를 다시 입력해 주세요.`),
    );
    this.config = this.loadConfig();
    this.pluginDir = path.join(dataDir, 'plugins');
    mkdirSync(this.pluginDir, { recursive: true });
    this.reloadPlugins();
    this.ptys = new Terminals(dataDir, broadcast);
    // Next to the installed app, so uninstalling it removes them too; with the data in a run from source.
    const rt = process.env.AI_DE_DATA_DIR ? undefined : runtimeDir();
    const toolsDir = rt ? path.join(path.dirname(rt), 'tools') : path.join(dataDir, 'tools');
    setToolsDir(toolsDir);
    this.tools = new Tools(toolsDir, (info) => broadcast({ type: 'install', info, tools: this.tools.list() }));
    void this.tools.sweep();
    void this.lookTools();
    this.github = new GitHub((login) => broadcast({ type: 'github', login: login ?? null }));
    setTimeout(warmFolders, 3000).unref();
  }

  readonly ptys: Terminals;
  readonly tools: Tools;
  readonly github: GitHub;

  /** A terminal in the project folder. */
  /** A terminal in the project, or in a task's folder; `dev` types the project's dev server command there. */
  async openTerminal(shell: string, cols: number, rows: number, taskId?: string, dev = false) {
    const room = this.requireRoom();
    if (!taskId) return this.ptys.open(room.projectDir, shell, cols, rows);
    const t = this.taskFolder(taskId);
    const command = dev ? room.snapshot().settings.hooks?.dev : undefined;
    if (dev && !command) throw new Error('개발 서버 명령이 없어요. 작업 탭의 「작업 준비·병합 설정」에 적어 주세요.');
    // Every task terminal knows its task, as the task's commands do. The dev command is written for PowerShell, like them.
    return this.ptys.open(taskDir(t), dev ? 'powershell' : shell, cols, rows, { label: `작업 #${t.id}${dev ? ' 개발 서버' : ''}`, command, taskId: t.id, env: room.taskEnv(t.id) });
  }

  /** How this run's window was opened; set by the server's start-up. */
  windowInfo: () => WindowInfo = () => ({ host: false });

  // ---------------------------------------------------------------- environment check

  envCheck(inAppWindow: boolean): Promise<EnvItem[]> {
    return envCheck({
      dataDir: this.dataDir,
      projectDir: this.room?.projectDir,
      terminalHost: () => this.ptys.hostExe(),
      shells: this.ptys.shells().map((x) => x.name),
      window: this.windowInfo(),
      inAppWindow,
    });
  }

  envGitIdentity(name: string, email: string): Promise<void> {
    return setGitIdentity(name, email);
  }

  /** git's global user.name and user.email, the ones the guide sets (a project may set its own); null without git. */
  envGitUser(): Promise<{ name: string; email: string } | null> {
    return gitIdentity(this.room?.projectDir ?? os.homedir());
  }

  guideSeen(): void {
    if (this.config.guideSeen) return;
    this.config.guideSeen = true;
    this.saveConfig();
    this.broadcast({ type: 'state', state: this.state() });
  }

  async envGitInit(): Promise<{ initialized: boolean; committed: boolean; files: number; risky: string[] }> {
    const room = this.requireRoom();
    if (room.isBusy()) throw new Error('에이전트가 응답 중이거나 작업이 돌고 있어요. 끝난 뒤에 해 주세요.');
    const r = await initRepo(room.projectDir);
    await room.recheckGit();
    this.broadcast({ type: 'state', state: this.state() });
    return r;
  }

  githubStatus = githubStatus;
  findLocalServers = () => findLocalServers();

  async terminalInfo() {
    return { available: !!(await this.ptys.hostExe()), shells: this.ptys.shells(), terms: this.ptys.list() };
  }

  private loadConfig(): AppConfig {
    const r = readJsonFile<AppConfig>(this.configFile, (c) => !!c && typeof c === 'object' && Array.isArray(c.profiles));
    if (r.moved) {
      this.warn(
        `설정 파일을 읽지 못해서 ${path.basename(r.moved)}(으)로 옮겨 두고 기본 설정으로 시작했어요. 에이전트 설정과 전체 지침을 확인해 주세요. 옛 파일은 ${path.dirname(r.moved)}에 있어요.`,
      );
    }
    const c = r.value;
    if (c) {
      const up = upgradeSavedProfiles(c.profiles, c.upgrades);
      const next: AppConfig = { ...c, profiles: up.profiles, upgrades: up.done, recentProjects: c.recentProjects ?? [] };
      next.trustedRepos ??= Object.fromEntries(next.recentProjects.map((p) => [p.toLowerCase(), 'before']));
      // Written now so a one-time change is not run again on a later start that saves nothing.
      if (up.changed) writeFileAtomic(this.configFile, JSON.stringify(next, null, 2));
      return next;
    }
    // No agents yet: the guide or the AI 연결 window adds each one as it is connected.
    return { profiles: [], recentProjects: [], trustedRepos: {}, upgrades: [...PROFILE_UPGRADES] };
  }

  private saveConfig(): void {
    writeFileAtomic(this.configFile, JSON.stringify(this.config, null, 2));
  }

  /** A notice at the top of every window, until it is dismissed. */
  warn(text: string): void {
    if (this.warnings.includes(text)) return;
    this.log?.add('주의', text);
    this.warnings.push(text);
    // The constructor warns before the server sends anything; state() carries the list to windows that connect later.
    if (this.config) setImmediate(() => this.broadcast({ type: 'state', state: this.state() }));
  }

  dismissWarnings(): void {
    this.warnings = [];
    this.broadcast({ type: 'state', state: this.state() });
  }

  private hash(dir: string): string {
    return createHash('sha1').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 16);
  }

  state() {
    return {
      config: this.config,
      secretNames: this.secrets.names(),
      room: this.room?.snapshot(),
      sessions: this.sessionsState(),
      plugins: this.plugins.map(pluginInfo),
      pluginDir: this.pluginDir,
      dataDir: this.dataDir,
      warnings: this.warnings,
      // Not the log lines it holds: the report window asks for those.
      lastCrash: this.lastCrash && { at: this.lastCrash.at, why: this.lastCrash.why, seen: this.lastCrash.seen },
      tools: this.tools.list(),
      installs: this.tools.installs(),
      github: this.github.current,
    };
  }

  private sessionsState() {
    if (!this.project) return undefined;
    const { data } = this.project;
    return { activeId: data.activeSession, list: [...data.sessions].sort((a, b) => b.updatedAt - a.updatedAt) };
  }

  // ---------------------------------------------------------------- project / room

  private opening: Promise<unknown> = Promise.resolve();
  /** Changes of project or conversation, one at a time: each closes the open room and starts another. */
  private inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opening.then(fn, fn);
    this.opening = run.catch(() => undefined);
    return run;
  }

  /** `trustGit`: the user was shown the programs the folder's git settings start, and opens it all the same. */
  openProject(dir: string, trustGit = false): Promise<void> {
    return this.inTurn(() => this.openProjectNow(dir, trustGit));
  }

  /** What the user was last asked about: folder (lower case) → the programs named there. */
  private askedRepos = new Map<string, string>();

  /** Asks before the first git command in a folder whose own git settings would start a program. */
  private async checkGitPrograms(abs: string, trustGit: boolean): Promise<void> {
    const id = abs.toLowerCase();
    const known = (this.config.trustedRepos ??= {});
    const list = await repoPrograms(abs);
    if (!list.length) {
      // Nothing there now: what turns up later is asked about.
      if (known[id]) {
        delete known[id];
        this.saveConfig();
      }
      return;
    }
    const key = programsKey(list);
    if (known[id] === key) return;
    if (known[id] !== 'before' && !(trustGit && this.askedRepos.get(id) === key)) {
      this.askedRepos.set(id, key);
      const lines = list.slice(0, 6).map((p) => `· ${p.key} = ${p.value.replace(/\s+/g, ' ').slice(0, 160)}`);
      throw Object.assign(
        new Error(
          `이 폴더의 git 설정에는 폴더를 열기만 해도 실행되는 프로그램이 들어 있어요.\n${lines.join('\n')}${list.length > 6 ? `\n· 외 ${list.length - 6}개` : ''}\n\n` +
            '직접 설정했거나 믿는 폴더일 때만 여세요. 모르는 사람에게 받은 폴더라면 열지 마세요.',
        ),
        { code: 'GIT_PROGRAMS' },
      );
    }
    known[id] = key;
    this.saveConfig();
  }

  private async openProjectNow(dir: string, trustGit: boolean): Promise<void> {
    const abs = path.resolve(dir);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`폴더가 없어요: ${abs}`);
    await this.checkGitPrograms(abs, trustGit);
    // A turn still running would finish into the new project's conversation and files.
    if (this.room?.isBusy()) throw new Error('에이전트가 응답 중이거나 병렬 작업이 돌고 있어요. 끝나거나 중단한 뒤에 프로젝트를 바꿀 수 있어요.');
    if (this.room) {
      await this.room.dispose();
      this.room = undefined;
    }
    await this.project?.checkpoints.stopCleaning();
    const h = this.hash(abs);
    this.project = { dir: abs, hash: h, data: this.loadProjectData(abs, h), checkpoints: new Checkpoints(abs, path.join(this.dataDir, 'checkpoints', `${h}.git`)) };
    // Lets go of old checkpoints while nothing runs. Not right away: the user is about to begin.
    clearInterval(this.tidying);
    this.tidying = setInterval(() => {
      if (!this.busy()) void this.project?.checkpoints.clean().catch((e) => console.error('되돌리기 기록을 정리하지 못했어요:', e?.message ?? e));
    }, TIDY_MS).unref();
    this.reloadPlugins();
    const data = this.project.data;
    const sid = data.sessions.some((x) => x.id === data.activeSession) ? data.activeSession! : (data.sessions[0]?.id ?? this.addSession().id);
    await this.startRoom(sid);
    this.config.lastProject = abs;
    this.config.recentProjects = [abs, ...this.config.recentProjects.filter((p) => p.toLowerCase() !== abs.toLowerCase())].slice(0, 10);
    this.saveConfig();
    this.broadcast({ type: 'state', state: this.state() });
    const auto = data.setups?.find((x) => x.id === data.autoSetup);
    if (auto) await this.applySetup(auto.id).catch((e) => this.warn(`시작 구성 「${auto.name}」을 적용하지 못했어요: ${e?.message ?? e}`));
  }

  // ---------------------------------------------------------------- start setups

  setups(): { list: StartSetup[]; autoId?: string } {
    const data = this.requireProject().data;
    return { list: data.setups ?? [], autoId: data.autoSetup };
  }

  private requireProject(): OpenProject {
    if (!this.project) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
    return this.project;
  }

  /** A setup from the window, checked field by field. */
  private cleanSetup(raw: any): StartSetup {
    const name = String(raw?.name ?? '').trim().slice(0, 40);
    if (!name) throw new Error('시작 구성 이름을 적어 주세요');
    const ids = new Set(this.config.profiles.map((p) => p.id));
    const shells = new Set(this.ptys.shells().map((x) => x.id));
    const out: StartSetup = { id: typeof raw?.id === 'string' && /^[a-z0-9]{1,16}$/.test(raw.id) ? raw.id : randomUUID().slice(0, 8), name, terminals: [] };
    // None picked means the agents stay as they are, not all of them off.
    if (Array.isArray(raw?.agents)) {
      const on = raw.agents.map(String).filter((id: string) => ids.has(id));
      if (on.length) out.agents = on;
    }
    if (raw?.settings && typeof raw.settings === 'object') {
      const st: Record<string, unknown> = {};
      for (const k of SETUP_KEYS) if (raw.settings[k] !== undefined) st[k] = raw.settings[k];
      if (st.mode !== undefined && !['chat', 'lead', 'parallel'].includes(String(st.mode))) delete st.mode;
      for (const k of ['autoApproveEdits', 'autoApproveCommands', 'autoReview']) if (st[k] !== undefined) st[k] = !!st[k];
      for (const k of ['maxConcurrentTasks', 'maxHops']) if (st[k] !== undefined) st[k] = Math.max(1, Math.min(k === 'maxHops' ? 50 : 8, Math.round(Number(st[k]) || 1)));
      for (const k of ['leaderId', 'reviewerId']) if (st[k] !== undefined && (typeof st[k] !== 'string' || !ids.has(st[k] as string))) delete st[k];
      if (st.executorIds !== undefined) st.executorIds = Array.isArray(st.executorIds) ? (st.executorIds as unknown[]).map(String).filter((id) => ids.has(id)) : [];
      out.settings = st as StartSetup['settings'];
    }
    if (Array.isArray(raw?.terminals))
      out.terminals = raw.terminals
        .slice(0, 6)
        .map((t: any) => ({ shell: shells.has(String(t?.shell)) ? String(t.shell) : 'powershell', command: String(t?.command ?? '').replace(/\r\n/g, '\n').trim().slice(0, 1000) }));
    const url = String(raw?.previewUrl ?? '').trim();
    if (url) out.previewUrl = previewAddress(url);
    if (SETUP_TABS.includes(raw?.tab)) out.tab = raw.tab;
    return out;
  }

  saveSetup(raw: unknown): StartSetup {
    const proj = this.requireProject();
    const s = this.cleanSetup(raw);
    const list = proj.data.setups ?? [];
    const at = list.findIndex((x) => x.id === s.id);
    if (at < 0 && list.length >= 20) throw new Error('시작 구성은 20개까지 저장할 수 있어요');
    proj.data.setups = at < 0 ? [...list, s] : list.map((x) => (x.id === s.id ? s : x));
    this.saveProjectData();
    return s;
  }

  deleteSetup(id: string): void {
    const proj = this.requireProject();
    proj.data.setups = (proj.data.setups ?? []).filter((x) => x.id !== id);
    if (proj.data.autoSetup === id) proj.data.autoSetup = undefined;
    this.saveProjectData();
  }

  setAutoSetup(id: string | undefined): void {
    const proj = this.requireProject();
    if (id && !proj.data.setups?.some((x) => x.id === id)) throw new Error('없는 시작 구성이에요');
    proj.data.autoSetup = id || undefined;
    this.saveProjectData();
  }

  /** Switches agents, room settings, opens the terminals (one already running the same command is left alone). */
  async applySetup(id: string): Promise<{ opened: number; kept: number; failed: string[] }> {
    if (this.applying) throw new Error('시작 구성을 적용하는 중이에요');
    this.applying = true;
    try {
      return await this.applySetupNow(id);
    } finally {
      this.applying = false;
    }
  }

  private applying = false;

  private async applySetupNow(id: string): Promise<{ opened: number; kept: number; failed: string[] }> {
    const proj = this.requireProject();
    const room = this.requireRoom();
    const s = proj.data.setups?.find((x) => x.id === id);
    if (!s) throw new Error('없는 시작 구성이에요');
    if (room.isBusy()) throw new Error('에이전트가 응답 중이거나 병렬 작업이 돌고 있어요. 끝나거나 중단한 뒤에 적용해 주세요.');
    const failed: string[] = [];
    // Agents removed since the setup was saved are skipped; with none of its agents left, the agents stay as they are
    // (all off would reach every project, as the agent list is shared).
    const known = new Set(this.config.profiles.map((p) => p.id));
    const on = new Set((s.agents ?? []).filter((x) => known.has(x)));
    if (s.agents?.length && !on.size) failed.push('에이전트: 저장된 에이전트가 이제 없어서 에이전트는 그대로 뒀어요');
    else if (on.size) {
      const gone = s.agents!.filter((x) => !known.has(x));
      if (gone.length) failed.push(`에이전트: 이제 없는 ${gone.join(', ')}은 빼고 적용했어요`);
      if (this.config.profiles.some((p) => p.enabled !== on.has(p.id))) await this.saveProfiles(this.config.profiles.map((p) => ({ ...p, enabled: on.has(p.id) })));
    }
    if (s.settings && Object.keys(s.settings).length) room.updateSettings(s.settings);
    let opened = 0;
    let kept = 0;
    // Windows paths: the same folder may come back in another case.
    const here = path.resolve(room.projectDir).toLowerCase();
    const running = this.ptys.list().map((t) => t.info).filter((t) => t.alive && !t.taskId && path.resolve(t.cwd).toLowerCase() === here);
    for (const t of s.terminals) {
      const same = running.findIndex((r) => r.shell === t.shell && (r.command ?? '') === t.command);
      if (same >= 0) {
        running.splice(same, 1);
        kept++;
        continue;
      }
      // One that can't open (eight already) doesn't stop the rest, nor the preview and tab.
      try {
        await this.ptys.open(room.projectDir, t.shell, 80, 24, { command: t.command || undefined });
        opened++;
      } catch (e: any) {
        failed.push(`${t.command.split('\n')[0] || t.shell}: ${e?.message ?? e}`);
      }
    }
    // An address saved before the check below existed is dropped here rather than ignored by the window.
    let previewUrl: string | undefined;
    try {
      previewUrl = s.previewUrl ? previewAddress(s.previewUrl) : undefined;
    } catch (e: any) {
      failed.push(`미리보기: ${e?.message ?? e}`);
    }
    this.broadcast({ type: 'setup-applied', projectDir: room.projectDir, name: s.name, previewUrl, tab: s.tab });
    if (failed.length) this.warn(`시작 구성 「${s.name}」 중 일부를 적용하지 못했어요: ${failed.join(' / ')}`);
    return { opened, kept, failed };
  }

  private projectDataDir(h: string): string {
    return path.join(this.dataDir, 'rooms', h);
  }

  private sessionFile(id: string, hash = this.project!.hash): string {
    return path.join(this.projectDataDir(hash), 'sessions', `${id}.json`);
  }

  /** Images users attached to messages in this project. */
  private attachmentsDir(hash = this.project!.hash): string {
    return path.join(this.projectDataDir(hash), 'attachments');
  }

  /** Saves an image the user is about to send. The server names the file; the type comes from the bytes. */
  addAttachment(name: string, data: string): Attachment {
    const proj = this.project;
    if (!proj) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
    const buf = Buffer.from(data, 'base64');
    if (!buf.length) throw new Error('이미지가 비어 있어요');
    if (buf.length > MAX_ATTACHMENT) throw new Error(`이미지가 너무 커요 (최대 ${Math.round(MAX_ATTACHMENT / 1e6)}MB)`);
    const kind = imageKind(buf);
    if (!kind) throw new Error('PNG, JPEG, GIF, WebP 이미지만 첨부할 수 있어요');
    const dir = this.attachmentsDir(proj.hash);
    mkdirSync(dir, { recursive: true });
    const id = `${randomUUID()}.${kind.ext}`;
    writeFileSync(path.join(dir, id), buf);
    return { id, name: String(name || `image.${kind.ext}`).slice(0, 120), mime: kind.mime, size: buf.length };
  }

  /** An image a tool gave back (a browser's screenshot): kept beside the attachments, named by the server. */
  private saveToolImage(hash: string, data: string): { id: string; mime: string } | undefined {
    if (data.length > MAX_ATTACHMENT * 1.4) return undefined;
    const buf = Buffer.from(data, 'base64');
    const kind = buf.length && buf.length <= MAX_ATTACHMENT ? imageKind(buf) : undefined;
    if (!kind) return undefined;
    const dir = this.attachmentsDir(hash);
    mkdirSync(dir, { recursive: true });
    const id = `${randomUUID()}.${kind.ext}`;
    writeFileSync(path.join(dir, id), buf);
    return { id, mime: kind.mime };
  }

  /** An attachment taken off before sending. */
  removeAttachment(id: string): void {
    if (!this.project || !ATTACHMENT_RE.test(id)) return;
    // Only images no message holds: sent ones belong to the conversation.
    if (this.room?.snapshot().messages.some((m) => m.attachments?.some((a) => a.id === id))) return;
    try {
      unlinkSync(path.join(this.attachmentsDir(), id));
    } catch {
      /* already gone */
    }
  }

  /** The file behind /att/<id>, for the window. */
  attachmentFile(id: string): { file: string; mime: string } | undefined {
    if (!this.project || !ATTACHMENT_RE.test(id)) return undefined;
    const file = path.join(this.attachmentsDir(), id);
    if (!existsSync(file)) return undefined;
    return { file, mime: MIME_OF_EXT[id.slice(id.lastIndexOf('.') + 1)] ?? 'application/octet-stream' };
  }

  /** The images tools gave back in a conversation (they go with it). */
  private toolImages(file: string): { id: string }[] {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    const out: { id: string }[] = [];
    for (const line of text.split('\n')) {
      if (!line.includes('"images"')) continue;
      try {
        for (const d of Object.values(JSON.parse(line).d ?? {}) as ToolDetail[]) for (const i of d.images ?? []) out.push({ id: i.id });
      } catch {
        /* a broken line */
      }
    }
    return out;
  }

  /** Tool inputs and outputs of a conversation, one line per finished message. */
  private toolsFile(id: string, hash = this.project!.hash): string {
    return path.join(this.projectDataDir(hash), 'sessions', `${id}.tools.jsonl`);
  }

  private readToolDetail(file: string, msgId: string, toolId: string): ToolDetail | undefined {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
    const lines = text.split('\n');
    const key = JSON.stringify(msgId);
    // The latest line for a message wins: a message saves again when it ends after an earlier save.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes(key)) continue;
      try {
        const rec = JSON.parse(lines[i]);
        if (rec?.m === msgId && rec.d?.[toolId]) return rec.d[toolId] as ToolDetail;
      } catch {
        /* a torn line */
      }
    }
    return undefined;
  }

  private loadProjectData(abs: string, h: string): ProjectData {
    const dir = this.projectDataDir(h);
    mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    const file = path.join(dir, 'project.json');
    const r = readJsonFile<ProjectData>(file, (d) => !!d && typeof d === 'object' && Array.isArray(d.sessions));
    if (r.value) return r.value;
    const data: ProjectData = { projectDir: abs, sessions: [] };
    if (r.moved) {
      // The conversations themselves are separate files: list them again.
      data.sessions = this.sessionsOnDisk(path.join(dir, 'sessions'));
      data.activeSession = data.sessions.at(-1)?.id;
      this.warn(
        `이 프로젝트의 대화 목록 파일을 읽지 못해서 ${path.basename(r.moved)}(으)로 옮겨 뒀어요. 대화 ${data.sessions.length}개는 대화 파일에서 다시 찾았고, 대화방 설정(모드, 리더 등)과 작업 목록은 기본값으로 돌아갔어요.`,
      );
      writeFileAtomic(file, JSON.stringify(data, null, 2));
      return data;
    }
    // Migrate the old one-room-per-project file into the first session.
    const legacy = path.join(this.dataDir, 'rooms', `${h}.json`);
    if (existsSync(legacy)) {
      try {
        const old = JSON.parse(readFileSync(legacy, 'utf8'));
        const messages: ChatMessage[] = Array.isArray(old.messages) ? old.messages : [];
        const id = randomUUID().slice(0, 8);
        const first = messages.find((m) => m.author === 'user');
        const ts = messages.at(-1)?.ts ?? Date.now();
        data.settings = old.settings;
        data.tasks = old.tasks;
        data.sessions.push({ id, title: first ? this.titleFrom(first.text) : NEW_SESSION_TITLE, createdAt: messages[0]?.ts ?? ts, updatedAt: ts, count: messages.length });
        data.activeSession = id;
        writeFileAtomic(path.join(dir, 'sessions', `${id}.json`), JSON.stringify({ messages }));
        renameSync(legacy, legacy + '.migrated');
      } catch {
        /* unreadable legacy file: start fresh */
      }
    }
    writeFileAtomic(file, JSON.stringify(data, null, 2));
    return data;
  }

  /** The conversations found in a project's session files, oldest first (to rebuild a lost list). */
  private sessionsOnDisk(dir: string): SessionMeta[] {
    const out: SessionMeta[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((n) => /^[\w-]+\.json$/.test(n));
    } catch {
      return out;
    }
    for (const n of names) {
      try {
        const messages: ChatMessage[] = JSON.parse(readFileSync(path.join(dir, n), 'utf8')).messages;
        if (!Array.isArray(messages)) continue;
        const first = messages.find((m) => m.author === 'user');
        const ts = messages.at(-1)?.ts ?? statSync(path.join(dir, n)).mtimeMs;
        out.push({ id: n.slice(0, -5), title: first ? this.titleFrom(first.text) : NEW_SESSION_TITLE, createdAt: messages[0]?.ts ?? ts, updatedAt: ts, count: messages.length });
      } catch {
        /* a broken conversation file is set aside when it is opened */
      }
    }
    return out.sort((a, b) => a.updatedAt - b.updatedAt);
  }

  private saveProjectData(): void {
    if (this.project) this.saveRoomFile(path.join(this.projectDataDir(this.project.hash), 'project.json'), JSON.stringify(this.project.data, null, 2));
  }

  /**
   * Writes a project's or a conversation's file. The app keeps running when it can't (disk full, file locked), but says
   * so: once until saving works again (these files are written all the time), and the notice goes when it does.
   */
  private saveRoomFile(file: string, text: string): void {
    try {
      writeFileAtomic(file, text);
    } catch (e: any) {
      if (!this.unsaved.size) this.warn(SAVE_FAILED + ` (${path.basename(file)}: ${e?.code ?? e?.message ?? e})`);
      this.unsaved.add(file);
      return;
    }
    if (!this.unsaved.delete(file) || this.unsaved.size) return;
    const left = this.warnings.filter((w) => !w.startsWith(SAVE_FAILED));
    if (left.length === this.warnings.length) return;
    this.warnings = left;
    this.broadcast({ type: 'state', state: this.state() });
  }

  private titleFrom(text: string): string {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length > 40 ? line.slice(0, 40) + '…' : line || NEW_SESSION_TITLE;
  }

  private addSession(summary?: { title: string; text: string }): SessionMeta {
    const now = Date.now();
    const meta: SessionMeta = { id: randomUUID().slice(0, 8), title: NEW_SESSION_TITLE, createdAt: now, updatedAt: now, count: 0 };
    if (summary) {
      const note: ChatMessage = { id: randomUUID(), author: 'system', kind: 'system', text: summary.text, share: true, ts: now };
      writeFileAtomic(this.sessionFile(meta.id), JSON.stringify({ messages: [note] }));
      meta.title = summary.title;
      meta.titled = true;
      meta.count = 1;
    }
    this.project!.data.sessions.push(meta);
    this.saveProjectData();
    return meta;
  }

  private async startRoom(sessionId: string): Promise<void> {
    const proj = this.project!;
    // Files of the room before this one are not written again.
    this.unsaved.clear();
    const file = this.sessionFile(sessionId);
    const r = readJsonFile<{ messages: ChatMessage[] }>(file, (d) => !!d && typeof d === 'object' && Array.isArray(d.messages));
    const messages = r.value?.messages ?? [];
    if (r.moved) this.warn(`대화 기록 파일을 읽지 못해서 ${path.basename(r.moved)}(으)로 옮겨 두고 빈 대화로 열었어요. 옛 파일은 ${path.dirname(r.moved)}에 있어요.`);
    const room = new Room({
      projectDir: proj.dir,
      profiles: this.config.profiles,
      settings: proj.data.settings,
      messages,
      tasks: proj.data.tasks,
      worktreeRoot: path.join(this.dataDir, 'worktrees', proj.hash),
      onDriverStarted: (id, driver) => {
        const models = driver.describe?.().models;
        if (models?.length) this.rememberModels(id, models);
      },
      createDriver: (profile, cwd, log, ctx) =>
        profile.driver === 'api'
          ? new ApiDriver(profile, cwd, (name) => this.secrets.get(name), log)
          : new AcpDriver(profile, cwd, log, (httpOk) => {
              // Each session starts the plugins' MCP servers from their folders as they are now.
              this.recheckProjectPlugins();
              return [
                ...acpMcpServers(this.plugins, this.project?.dir, httpOk),
                // Parallel tasks run beside the room's turns, so only main-room sessions can ask other agents.
                ...(ctx?.taskId ? [] : this.bridgeServers(profile)),
              ];
            }),
      checkpoints: proj.checkpoints,
      canAsk: (profile) => profile.driver !== 'api' && !!this.bridge,
      onEvent: (ev: RoomEvent) => {
        if (ev.type === 'agent-log') {
          this.log?.agent(ev.agentId, ev.line);
          ev = { ...ev, line: ev.line.slice(0, 500) };
          this.pushLog(ev.agentId, ev.line);
        }
        this.broadcast({ type: 'room', ev });
      },
      note: (kind, text) => this.log?.add(kind, text, 600),
      persist: (d) => this.persistSession(proj, sessionId, d),
      releaseFolder: (dir) => this.ptys.closeWithin(dir),
      instructions: (profile) => this.instructionsFor(profile),
      saveToolDetails: (msgId, details) => {
        if (this.project !== proj) return;
        appendFileSync(this.toolsFile(sessionId, proj.hash), JSON.stringify({ m: msgId, d: details }) + '\n');
      },
      loadToolDetail: (msgId, toolId) => this.readToolDetail(this.toolsFile(sessionId, proj.hash), msgId, toolId),
      attachmentPath: (id) => (ATTACHMENT_RE.test(id) ? path.join(this.attachmentsDir(proj.hash), id) : undefined),
      saveImage: (data) => this.saveToolImage(proj.hash, data),
    });
    await room.init();
    this.room = room;
    proj.data.activeSession = sessionId;
    this.saveProjectData();
  }

  /** Ai-De's own MCP server for one agent's session (ask_agent, list_agents). */
  private bridgeServers(profile: AgentProfile): any[] {
    const b = this.bridge;
    if (!b || !existsSync(b.script)) return [];
    const rt = nodeRuntime();
    const env = [
      ...Object.entries(rt.env).map(([name, value]) => ({ name, value })),
      { name: 'AI_DE_BRIDGE_URL', value: b.url },
      { name: 'AI_DE_BRIDGE_TOKEN', value: b.token },
      { name: 'AI_DE_AGENT', value: profile.id },
    ];
    return [{ name: BRIDGE_SERVER, command: rt.file, args: [b.script], env }];
  }

  /** A call from an agent's Ai-De MCP server. */
  async bridgeCall(tool: string, agentId: string, args: any, signal: AbortSignal): Promise<string> {
    const room = this.room;
    if (!room) throw new Error('열린 대화방이 없어');
    if (tool === 'list_agents') return room.listAgents(agentId);
    if (tool === 'ask_agent') return room.askAgent(agentId, String(args?.agent ?? ''), String(args?.question ?? ''), signal);
    throw new Error(`없는 도구야: ${tool}`);
  }

  /** Saves a room's state into the project it was opened for, never into whichever project is open now. */
  private persistSession(proj: OpenProject, sessionId: string, d: { settings: RoomSettings; messages: ChatMessage[]; tasks: TaskInfo[] }): void {
    if (this.project !== proj) return;
    this.saveRoomFile(this.sessionFile(sessionId, proj.hash), JSON.stringify({ messages: d.messages }));
    proj.data.settings = d.settings;
    proj.data.tasks = d.tasks;
    const meta = proj.data.sessions.find((x) => x.id === sessionId);
    if (meta) {
      const last = d.messages.at(-1)?.ts;
      if (d.messages.length !== meta.count && last) meta.updatedAt = last;
      meta.count = d.messages.length;
      if (!meta.titled && meta.title === NEW_SESSION_TITLE) {
        const first = d.messages.find((m) => m.author === 'user');
        if (first) meta.title = this.titleFrom(first.text);
      }
    }
    this.saveProjectData();
    this.broadcast({ type: 'sessions', sessions: this.sessionsState() });
  }

  // ---------------------------------------------------------------- sessions

  private assertIdle(): void {
    if (this.room?.isBusy()) throw new Error('에이전트가 응답 중이거나 병렬 작업이 돌고 있어요. 끝나거나 중단한 뒤에 대화를 바꿀 수 있어요.');
  }

  private async switchTo(sessionId: string): Promise<void> {
    if (this.room) {
      await this.room.dispose();
      this.room = undefined;
    }
    await this.startRoom(sessionId);
    this.broadcast({ type: 'state', state: this.state() });
  }

  newSession(): Promise<void> {
    return this.inTurn(async () => {
      if (!this.project) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
      this.assertIdle();
      await this.switchTo(this.addSession().id);
    });
  }

  private sessionMessages(id: string): ChatMessage[] {
    const proj = this.project;
    if (!proj) return [];
    if (id === proj.data.activeSession && this.room) return this.room.snapshot().messages;
    return readJsonFile<{ messages: ChatMessage[] }>(this.sessionFile(id), (d) => !!d && Array.isArray(d.messages)).value?.messages ?? [];
  }

  /** A conversation as Markdown, for the user to keep or share. Thought processes are left out. */
  exportSession(id: string): { name: string; markdown: string } {
    const proj = this.project;
    const meta = proj?.data.sessions.find((x) => x.id === id);
    if (!proj || !meta) throw new Error('없는 대화예요');
    const names = new Map(this.config.profiles.map((p) => [p.id, p.name]));
    const who = (a: string) => (a === 'user' ? '나' : a === 'system' ? 'Ai-De' : `${names.get(a) ?? a} (@${a})`);
    const when = (ts: number) => new Date(ts).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
    const messages = this.sessionMessages(id);
    const lines: string[] = [`# ${meta.title}`, '', `- 프로젝트: \`${proj.dir}\``, `- 내보낸 때: ${when(Date.now())}`, `- 메시지: ${messages.length}개`, ''];
    for (const m of messages) {
      if (m.kind === 'system') {
        lines.push(`> **${who('system')}** · ${when(m.ts)}`, ...m.text.split('\n').map((l) => `> ${l}`), '');
        continue;
      }
      const tags = [m.taskId ? `작업 #${m.taskId}` : '', m.review ? `@${m.review.authorId}의 변경 리뷰` : '', m.askedBy ? `@${m.askedBy}의 질문에 답` : '', m.kind === 'error' ? '오류' : ''].filter(Boolean);
      lines.push(`### ${who(m.author)} · ${when(m.ts)}${tags.length ? ` · ${tags.join(' · ')}` : ''}`, '');
      if (m.question) lines.push(`> 질문: ${m.question.replace(/\n/g, ' ')}`, '');
      if (m.reply) lines.push(`> ${who(m.reply.author)}에게 답장: ${m.reply.text.replace(/\s+/g, ' ')}`, '');
      if (m.plan?.length) lines.push(...m.plan.map((e) => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`), '');
      lines.push(m.text || (m.reacted ? `${m.reacted.join(' ')} 로 반응했어요` : ''), '');
      if (m.reactions?.length) lines.push(m.reactions.map((r) => `${r.emoji} ${r.by.map((x) => (x === 'user' ? '나' : (names.get(x) ?? x))).join(', ')}`).join(' · '), '');
      if (m.attachments?.length) lines.push(...m.attachments.map((a) => `*(첨부 이미지: ${a.name})*`), '');
      if (m.tools?.length) lines.push(`<details><summary>도구 ${m.tools.length}개</summary>`, '', ...m.tools.map((t) => `- ${t.title}${t.status === 'failed' ? ' (실패)' : ''}`), '', '</details>', '');
      if (m.files?.changes?.length) lines.push(`*바뀐 파일: ${m.files.changes.map((c) => `\`${c.path}\``).join(', ')}*`, '');
    }
    const safe = meta.title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || '대화';
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    return { name: `${safe} ${stamp}.md`, markdown: lines.join('\n') };
  }

  /**
   * Starts a new conversation from a summary of this one: an agent writes it (one read-only question, which uses that
   * agent's usage), and the new conversation begins with it as a notice every agent reads. The old one stays as is.
   */
  async summarizeToNew(agentId: string): Promise<void> {
    const room = this.requireRoom();
    const proj = this.project!;
    if (this.summarizing) throw new Error('이미 요약하는 중이에요');
    this.assertIdle();
    const oldTitle = proj.data.sessions.find((x) => x.id === proj.data.activeSession)?.title ?? '이전 대화';
    const transcript = room.transcript(120_000);
    if (!transcript.trim()) throw new Error('요약할 대화가 없어요');
    // A message sent meanwhile would start a turn the moment the summary is in, and the new conversation could not open.
    this.summarizing = true;
    try {
      await this.summarizeWith(room, proj, agentId, oldTitle, transcript);
    } finally {
      this.summarizing = false;
    }
  }

  private async summarizeWith(room: Room, proj: OpenProject, agentId: string, oldTitle: string, transcript: string): Promise<void> {
    const summary = await room.oneOff(
      agentId,
      '아래는 지금까지의 대화야. 이 대화를 새 대화에서 이어갈 수 있게 요약해 줘. 다음을 빠짐없이 담아:\n' +
        '1. 목표와 사용자가 정한 방향, 요구 사항\n2. 지금까지 한 일과 바뀐 파일\n3. 내린 결정과 그 이유\n4. 남은 일, 열린 질문, 주의할 점\n' +
        '사실만 쓰고 추측은 추측이라고 밝혀. 마크다운으로, 길어도 60줄 안쪽으로.\n\n[대화]\n' +
        transcript,
    );
    if (!summary.trim()) throw new Error('요약이 비어 있어요');
    // A scheduled or manual task may have started during the model call. Save the continuation before
    // trying to switch, so the answer remains available even when the current room has to stay open.
    if (this.project !== proj || this.room !== room) throw new Error('요약 중 프로젝트나 대화가 바뀌었어요.');
    const meta = this.addSession({
      title: `${oldTitle.replace(/( \(이어서\))+$/, '')} (이어서)`.slice(0, 80),
      text: `[이전 대화 요약: ${oldTitle}]\n\n${summary.trim()}`,
    });
    this.broadcast({ type: 'sessions', sessions: this.sessionsState() });
    await this.inTurn(async () => {
      if (this.room !== room || room.isBusy()) {
        this.warn(`요약을 새 대화 「${meta.title}」에 저장했어요. 나중에 대화 목록에서 열어 주세요.`);
        return;
      }
      await this.switchTo(meta.id);
    });
  }

  /** Messages of this project's conversations that contain the words, newest conversation first. */
  searchSessions(query: string): { sessionId: string; title: string; messageId: string; author: string; ts: number; snippet: string }[] {
    const proj = this.project;
    const q = query.trim().toLowerCase();
    if (!proj || !q) return [];
    const out: { sessionId: string; title: string; messageId: string; author: string; ts: number; snippet: string }[] = [];
    const sessions = [...proj.data.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const meta of sessions) {
      const messages = this.sessionMessages(meta.id);
      if (meta.title.toLowerCase().includes(q) && !messages.some((m) => m.text.toLowerCase().includes(q))) {
        out.push({ sessionId: meta.id, title: meta.title, messageId: '', author: '', ts: meta.updatedAt, snippet: '' });
      }
      for (const m of messages) {
        const at = m.text.toLowerCase().indexOf(q);
        if (at < 0) continue;
        const from = Math.max(0, at - 40);
        const snippet = (from > 0 ? '…' : '') + m.text.slice(from, at + q.length + 80).replace(/\s+/g, ' ') + (at + q.length + 80 < m.text.length ? '…' : '');
        out.push({ sessionId: meta.id, title: meta.title, messageId: m.id, author: m.author, ts: m.ts, snippet });
        if (out.length >= 80) return out;
      }
    }
    return out;
  }

  switchSession(id: string): Promise<void> {
    return this.inTurn(async () => {
      const proj = this.project;
      if (!proj) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
      if (!proj.data.sessions.some((x) => x.id === id)) throw new Error('없는 대화예요');
      if (proj.data.activeSession === id) return;
      this.assertIdle();
      await this.switchTo(id);
    });
  }

  renameSession(id: string, title: string): void {
    const meta = this.project?.data.sessions.find((x) => x.id === id);
    if (!meta) throw new Error('없는 대화예요');
    const t = title.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!t) throw new Error('이름이 비어 있어요');
    meta.title = t;
    meta.titled = true;
    this.saveProjectData();
    this.broadcast({ type: 'sessions', sessions: this.sessionsState() });
  }

  deleteSession(id: string): Promise<void> {
    return this.inTurn(() => this.deleteSessionNow(id));
  }

  private async deleteSessionNow(id: string): Promise<void> {
    const proj = this.project;
    if (!proj) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
    const idx = proj.data.sessions.findIndex((x) => x.id === id);
    if (idx < 0) throw new Error('없는 대화예요');
    const active = proj.data.activeSession === id;
    if (active) this.assertIdle();
    if (active && this.room) {
      await this.room.dispose();
      this.room = undefined;
    }
    proj.data.sessions.splice(idx, 1);
    const atts: { id: string }[] = readJsonFile<{ messages: ChatMessage[] }>(this.sessionFile(id), (d) => !!d && Array.isArray(d.messages)).value?.messages.flatMap((m) => m.attachments ?? []) ?? [];
    atts.push(...this.toolImages(this.toolsFile(id)));
    for (const a of atts) {
      if (!ATTACHMENT_RE.test(a.id)) continue;
      try {
        unlinkSync(path.join(this.attachmentsDir(), a.id));
      } catch {
        /* gone */
      }
    }
    for (const f of [this.sessionFile(id), this.toolsFile(id)]) {
      try {
        unlinkSync(f);
      } catch {
        /* never saved */
      }
    }
    this.saveProjectData();
    if (active) {
      const next = [...proj.data.sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? this.addSession();
      await this.startRoom(next.id);
    }
    this.broadcast({ type: 'state', state: this.state() });
  }

  // ---------------------------------------------------------------- instructions

  private projectInstructionsFile(): string | undefined {
    return this.project ? path.join(this.project.dir, PROJECT_INSTRUCTIONS_FILE) : undefined;
  }

  private projectInstructions(): string {
    const file = this.projectInstructionsFile();
    if (!file) return '';
    try {
      const st = statSync(file);
      if (this.projectInsCache?.file === file && this.projectInsCache.mtimeMs === st.mtimeMs) return this.projectInsCache.text;
      const text = st.size > 100_000 ? readFileSync(file, 'utf8').slice(0, 100_000) : readFileSync(file, 'utf8');
      this.projectInsCache = { file, mtimeMs: st.mtimeMs, text: text.replace(/^\uFEFF/, '') };
      return this.projectInsCache.text;
    } catch {
      return '';
    }
  }

  /** Everything the user wants this agent to follow, as one block. Re-read each turn so edits reach running sessions. */
  instructionsFor(profile: AgentProfile): string {
    const parts: string[] = [];
    const g = this.config.instructions?.trim();
    if (g) parts.push(`## 전체 지침\n${g}`);
    const pj = this.projectInstructions().trim();
    if (pj) parts.push(`## 프로젝트 지침 (${PROJECT_INSTRUCTIONS_FILE})\n${pj}`);
    for (const extra of this.extraInstructions()) parts.push(extra);
    const own = profile.instructions?.trim();
    if (own) parts.push(`## 너(@${profile.id})에게만 주는 지침\n${own}`);
    if (!parts.length) return '';
    return `[사용자 지침] 아래 규칙을 따라. 단 역할 제한(자문은 수정 금지 등)이 먼저야.\n${parts.join('\n\n')}\n[지침 끝]`;
  }

  private extraInstructions(): string[] {
    return this.plugins.filter((p) => p.enabled && p.instructions).map((p) => `## 플러그인 지침 (${p.manifest?.name || p.manifest?.id})\n${p.instructions}`);
  }

  getInstructions() {
    const file = this.projectInstructionsFile();
    return {
      global: this.config.instructions ?? '',
      project: this.projectInstructions(),
      projectFile: file,
      projectExists: !!file && existsSync(file),
      plugins: this.plugins.filter((p) => p.enabled && p.instructions).map((p) => ({ plugin: p.manifest?.name || p.key, text: p.instructions })),
    };
  }

  // ---------------------------------------------------------------- plugins

  reloadPlugins(): void {
    try {
      this.plugins = loadPlugins({ globalDir: this.pluginDir, projectDir: this.project?.dir, projectHash: this.project?.hash, enabledMap: this.config.plugins ?? {}, approvals: this.config.pluginApprovals });
    } catch {
      this.plugins = [];
    }
  }

  refreshPlugins(): void {
    this.reloadPlugins();
    this.broadcast({ type: 'state', state: this.state() });
  }

  /**
   * A project plugin's files can change while the project is open (a pull, a branch switch): looked at again before an
   * agent session starts its MCP servers, so what runs is what the user turned on. A change turns the plugin off.
   */
  recheckProjectPlugins(): void {
    const approvals = this.config.pluginApprovals ?? {};
    if (this.plugins.some((p) => p.scope === 'project' && p.enabled && pluginFingerprint(p.dir) !== approvals[p.key])) this.refreshPlugins();
  }

  private findPlugin(key: string): LoadedPlugin {
    const p = this.plugins.find((x) => x.key === key);
    if (!p) throw new Error('없는 플러그인이에요');
    return p;
  }

  /** Returns whether agent sessions were restarted to pick up MCP server changes (null: nothing to restart). */
  async togglePlugin(key: string, enabled: boolean): Promise<{ restarted: boolean | null }> {
    const p = this.findPlugin(key);
    if (enabled && !p.manifest) throw new Error(`이 플러그인은 켤 수 없어요: ${p.error}`);
    if (enabled && p.scope === 'project' && !p.fingerprint) throw new Error('플러그인 폴더에 파일이 너무 많아서(2만 개 넘음) 바뀐 곳을 확인할 수 없어요. 그래서 켜지 않아요.');
    this.config.plugins = { ...(this.config.plugins ?? {}), [key]: enabled };
    // A project plugin is on for these files only: ones changed later (a pull, a branch switch) ask again.
    if (p.scope === 'project') {
      const approvals = { ...(this.config.pluginApprovals ?? {}) };
      if (enabled && p.fingerprint) approvals[key] = p.fingerprint;
      else delete approvals[key];
      this.config.pluginApprovals = approvals;
    }
    this.saveConfig();
    this.reloadPlugins();
    let restarted: boolean | null = null;
    if (p.manifest?.mcpServers?.length && this.room) restarted = await this.room.restartAgents();
    this.broadcast({ type: 'state', state: this.state() });
    return { restarted };
  }

  async installPlugin(src: string, overwrite: boolean): Promise<{ id: string }> {
    const from = path.resolve(src);
    let m: any;
    try {
      m = JSON.parse(readFileSync(path.join(from, MANIFEST), 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw new Error(`이 폴더에 ${MANIFEST}이 없거나 읽을 수 없어요`);
    }
    const id = String(m?.id ?? '');
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id)) throw new Error('매니페스트의 id가 잘못됐어요 (영어 소문자, 숫자, -, _)');
    const to = path.join(this.pluginDir, id);
    // Copying a folder that holds the plugin folder would copy into itself (another drive is never such a folder).
    if (path.relative(from, to) === '' || within(from, this.pluginDir)) throw new Error('앱의 플러그인 폴더가 들어 있는 폴더는 설치할 수 없어요');
    if (existsSync(to)) {
      if (!overwrite) {
        const e: any = new Error(`"${id}" 플러그인이 이미 있어요`);
        e.code = 'EXISTS';
        throw e;
      }
      await fsp.rm(to, { recursive: true, force: true });
    }
    await fsp.cp(from, to, { recursive: true, filter: (s) => path.basename(s) !== '.git' && path.basename(s) !== 'node_modules' });
    this.reloadPlugins();
    // A new global plugin is on at once; give running agents its MCP servers.
    if (this.plugins.find((x) => x.key === `global:${id}`)?.manifest?.mcpServers?.length) await this.room?.restartAgents();
    this.broadcast({ type: 'state', state: this.state() });
    return { id };
  }

  async removePlugin(key: string): Promise<void> {
    const p = this.findPlugin(key);
    if (p.scope !== 'global') throw new Error('프로젝트 플러그인은 프로젝트 폴더의 .ai-de/plugins 에서 지워 주세요. 여기서는 끌 수만 있어요.');
    await this.recycle(p.dir);
    if (this.config.plugins) delete this.config.plugins[key];
    if (this.config.pluginApprovals) delete this.config.pluginApprovals[key];
    this.saveConfig();
    this.reloadPlugins();
    if (p.enabled && p.manifest?.mcpServers?.length) await this.room?.restartAgents();
    this.broadcast({ type: 'state', state: this.state() });
  }

  /** The browser-check plugin (Playwright's MCP server), made in the global plugin folder. */
  async createBrowserPlugin(): Promise<{ dir: string; restarted: boolean | null }> {
    const dir = path.join(this.pluginDir, BROWSER_MANIFEST.id);
    if (existsSync(dir)) throw new Error('브라우저 검증 플러그인이 이미 있어요');
    mkdirSync(path.join(dir, 'output'), { recursive: true });
    writeFileSync(path.join(dir, MANIFEST), JSON.stringify(BROWSER_MANIFEST, null, 2), 'utf8');
    this.reloadPlugins();
    // Agents get MCP servers when their session starts: idle ones start again now.
    const restarted = this.room ? await this.room.restartAgents() : null;
    this.broadcast({ type: 'state', state: this.state() });
    return { dir, restarted };
  }

  createExamplePlugin(): { dir: string } {
    const dir = path.join(this.pluginDir, EXAMPLE_MANIFEST.id);
    if (existsSync(dir)) throw new Error('example 플러그인이 이미 있어요');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, MANIFEST), JSON.stringify(EXAMPLE_MANIFEST, null, 2), 'utf8');
    this.refreshPlugins();
    return { dir };
  }

  openPluginDir(scope: 'global' | 'project'): Promise<void> {
    let dir = this.pluginDir;
    if (scope === 'project') {
      if (!this.project) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
      dir = path.join(this.project.dir, '.ai-de', 'plugins');
      mkdirSync(dir, { recursive: true });
    }
    return startApart(programPath('explorer.exe'), [dir]);
  }

  /** Posts a user message, expanding a plugin command like "/review src" first. */
  post(text: string, ids: string[] = [], replyTo?: string): void {
    const room = this.requireRoom();
    if (this.summarizing) throw new Error('대화를 요약하는 중이에요. 끝나거나 ■ 중단한 뒤에 보내 주세요.');
    const atts: Attachment[] = [];
    for (const raw of ids.slice(0, 20)) {
      const a = raw && typeof raw === 'object' ? (raw as any) : { id: raw };
      const id = String(a.id ?? '');
      const f = this.attachmentFile(id);
      if (!f) throw new Error('첨부한 이미지를 찾지 못했어요. 다시 첨부해 주세요.');
      atts.push({ id, name: String(a.name ?? id).slice(0, 120), mime: f.mime, size: statSync(f.file).size });
    }
    const ex = expandCommand(text, this.plugins, room.projectDir);
    room.postUser(ex ? `[/${ex.command}] ${ex.text}` : text, atts, replyTo);
  }

  saveInstructions(patch: { global?: string; project?: string }): void {
    if (typeof patch.global === 'string') {
      this.config.instructions = patch.global;
      this.saveConfig();
    }
    if (typeof patch.project === 'string') {
      const file = this.projectInstructionsFile();
      if (!file) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
      // Don't create an empty file in the user's project.
      if (patch.project.trim() || existsSync(file)) writeFileSync(file, patch.project, 'utf8');
    }
    this.broadcast({ type: 'state', state: this.state() });
  }

  requireRoom(): Room {
    if (!this.room) throw new Error('먼저 프로젝트 폴더를 열어 주세요');
    return this.room;
  }

  /** The in-app folder picker: a folder's subfolders and the places to start from. */
  folders(dir?: string): Promise<FolderListing> {
    return listFolders(dir, this.config.recentProjects);
  }

  // ---------------------------------------------------------------- agents & settings

  /** `key`: an API key typed with them. It is saved first: a new address must never be used with the old key. */
  async saveProfiles(profiles: AgentProfile[], key?: { name: string; value: string }): Promise<void> {
    const ids = new Set<string>();
    for (const p of profiles) {
      if (!ID_RE.test(p.id)) throw new Error(`호출 이름 "${p.id}"은 영어 소문자, 숫자, -, _ 로만 32자 이내여야 해요`);
      if (p.id === 'user' || p.id === 'system' || p.id === 'all') throw new Error(`"${p.id}"는 예약된 이름이에요`);
      if (ids.has(p.id)) throw new Error(`호출 이름 "${p.id}"이 중복이에요`);
      ids.add(p.id);
      if (p.driver === 'acp' && !p.command?.trim()) throw new Error(`${p.name}: 실행 명령이 비어 있어요`);
    }
    this.room?.checkProfiles(profiles);
    if (key) {
      await this.secrets.set(key.name, key.value).catch((e: any) => {
        throw new Error(`API 키를 저장하지 못해서 에이전트 설정도 바꾸지 않았어요: ${e?.message ?? e}`);
      });
      // Saving the key took a moment: a turn may have started.
      this.room?.checkProfiles(profiles);
    }
    this.config.profiles = profiles;
    this.saveConfig();
    await this.room?.updateProfiles(profiles);
    this.broadcast({ type: 'state', state: this.state() });
  }

  private registry?: { at: number; src: string; list: RegistryEntry[] };

  /** The ACP registry's agents (fetched at most every 10 minutes). AI_DE_ACP_REGISTRY may name a local file instead. */
  async acpRegistry(force = false): Promise<RegistryEntry[]> {
    const src = process.env.AI_DE_ACP_REGISTRY || REGISTRY_URL;
    if (!force && this.registry && this.registry.src === src && Date.now() - this.registry.at < 600000) return this.registry.list;
    let body: string;
    if (/^https:\/\//.test(src)) {
      let r: Response;
      try {
        r = await fetch(src, { signal: AbortSignal.timeout(20000) });
      } catch (e: any) {
        throw new Error(`ACP 레지스트리를 받지 못했어요: ${e?.message ?? e}`);
      }
      if (!r.ok) throw new Error(`ACP 레지스트리를 받지 못했어요 (HTTP ${r.status})`);
      body = await r.text();
    } else body = readFileSync(src, 'utf8');
    if (body.length > 5_000_000) throw new Error('ACP 레지스트리가 너무 커요');
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new Error('ACP 레지스트리를 읽지 못했어요 (JSON이 아니에요)');
    }
    const list = parseRegistry(json);
    this.registry = { at: Date.now(), src, list };
    return list;
  }

  /** Picks an agent's model (empty: the agent's default). A running session switches when the agent allows it. */
  async setModel(id: string, model: string): Promise<void> {
    const profiles = this.config.profiles.map((p) => (p.id === id ? { ...p, model: model.trim() || undefined } : p));
    const p = profiles.find((x) => x.id === id);
    if (!p) throw new Error('없는 에이전트예요');
    if (p.driver === 'api' && !p.model) throw new Error('API 에이전트는 모델을 골라야 해요');
    await this.saveProfiles(profiles);
  }

  private checks = new Map<string, (e: Error) => void>();
  /** A summary is being written for a new conversation (see summarizeToNew). */
  private summarizing = false;

  /** Looks again at which agent programs are on this PC: the user may have installed or updated one outside the app. */
  async lookTools(): Promise<void> {
    this.broadcast({ type: 'tools', tools: await this.tools.look() });
  }

  /** The login command of an agent program that has one of its own (Grok Build, Kimi Code). */
  private ownLogin(profile: AgentProfile): { name: string; args: string[] } | undefined {
    const t = Object.hasOwn(TOOL_COMMANDS, profile.command ?? '') ? TOOLS[TOOL_COMMANDS[profile.command!].id] : undefined;
    return t?.login && { name: t.name, args: t.login };
  }

  /** How an ACP agent can log in, as it lists it at initialize; no session, no prompt. */
  async agentLoginInfo(raw: any): Promise<{ agent: string; methods: LoginMethod[]; status?: 'authenticated' | 'unauthenticated'; account?: string }> {
    const profile = this.acpProfile(raw);
    const own = this.ownLogin(profile);
    if (own) {
      resolveCommand(profile.command!); // says so when it isn't installed
      return { agent: own.name, methods: [{ id: 'own-login', name: `${own.name} 로그인`, description: '', kind: 'terminal' }] };
    }
    const driver = new AcpDriver(profile, this.checkDir(), () => undefined);
    try {
      return await withTimeout(driver.loginInfo(), CHECK_LIMIT_MS, `${CHECK_LIMIT_MS / 1000}초 안에 시작하지 못했어요`);
    } finally {
      await driver.dispose();
    }
  }

  /**
   * Logs an ACP agent in with one of the methods it listed. A terminal method runs its command in a terminal of this
   * project (the agent's own login asks and answers there); any other is the agent's authenticate, which may open the
   * browser and waits until the login ends. The app never sees a password or token. Only a terminal login needs an
   * open project (its terminal opens there). `loginId` lets cancelCheck stop it.
   */
  async agentLogin(raw: any, methodId: string, loginId = ''): Promise<{ terminal?: string; notYet?: string }> {
    const profile = this.acpProfile(raw);
    const own = methodId === 'own-login' ? this.ownLogin(profile) : undefined;
    if (own) {
      const room = this.requireRoom();
      const c = resolveCommand(profile.command!, own.args);
      const t = await this.ptys.open(room.projectDir, 'powershell', 100, 28, { label: `${profile.name} 로그인`, command: psCall(c.file, c.args), env: profile.env });
      return { terminal: t.id };
    }
    const driver = new AcpDriver(profile, this.checkDir(), () => undefined);
    // Stopped: the agent goes, and what was waiting for it ends.
    if (loginId) this.checks.set(loginId, () => void driver.dispose());
    try {
      const info = await withTimeout(driver.loginInfo(), CHECK_LIMIT_MS, `${CHECK_LIMIT_MS / 1000}초 안에 시작하지 못했어요`);
      const m = info.methods.find((x) => x.id === methodId);
      if (!m) throw new Error(`${profile.name}이(가) 알려 준 로그인 방법에 ${methodId}이(가) 없어요`);
      if (m.kind === 'terminal') {
        const room = this.requireRoom();
        const c = driver.terminalLogin(methodId);
        const t = await this.ptys.open(room.projectDir, 'powershell', 100, 28, { label: `${profile.name} 로그인`, command: psCall(c.file, c.args), env: c.env });
        return { terminal: t.id };
      }
      // A Google login in the browser takes a minute or two; past 4 minutes it is given up (the window says so).
      await driver.authenticate(methodId, 4 * 60000);
      // An agent may only record the choice (Gemini CLI's API key method does, with no key yet): a session says
      // whether the login really works. No prompt goes out.
      try {
        await withTimeout(driver.start(), CHECK_LIMIT_MS, `${CHECK_LIMIT_MS / 1000}초 안에 세션을 열지 못했어요`);
      } catch (e: any) {
        return { notYet: String(e?.message ?? e) };
      }
      return {};
    } finally {
      if (loginId) this.checks.delete(loginId);
      await driver.dispose();
    }
  }

  private acpProfile(raw: any): AgentProfile {
    if (!raw || typeof raw !== 'object' || raw.driver !== 'acp') throw new Error('CLI(ACP) 에이전트만 이렇게 로그인해요');
    return raw as AgentProfile;
  }

  private checkDir(): string {
    const dir = path.join(os.tmpdir(), 'ai-de-check');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Checks that an agent can start, from the editor's (maybe unsaved) settings: an ACP agent is started in a scratch
   * folder up to its session (no prompt, so no usage) and stopped; an API agent's model list is read.
   */
  async checkAgent(raw: any, apiKey: string, checkId: string): Promise<{ agent: string; models: { id: string; name: string }[]; currentModel?: string; modes: string[]; images: boolean; modelFound?: boolean; ms: number }> {
    if (!raw || typeof raw !== 'object' || (raw.driver !== 'acp' && raw.driver !== 'api')) throw new Error('에이전트 설정이 이상해요');
    const profile = raw as AgentProfile;
    const started = Date.now();
    let fail: (e: Error) => void = () => undefined;
    const stopped = new Promise<never>((_, reject) => (fail = reject));
    stopped.catch(() => undefined);
    if (checkId) this.checks.set(checkId, fail);
    const limit = setTimeout(() => fail(new Error(`${CHECK_LIMIT_MS / 1000}초 안에 시작하지 못했어요`)), CHECK_LIMIT_MS);
    const want = profile.model?.trim();
    try {
      if (profile.driver === 'api') {
        const ac = new AbortController();
        stopped.catch(() => ac.abort());
        const ref = profile.apiKeyRef?.trim();
        this.log?.learn(apiKey);
        const key = !ref ? undefined : ref.startsWith('env:') ? process.env[ref.slice(4)] : apiKey || (await this.secrets.get(ref));
        const ids = await Promise.race([listApiModels(profile, key, ac.signal), stopped]);
        const models = ids.map((id) => ({ id, name: id }));
        this.rememberModels(profile.id, models);
        return { agent: profile.apiFormat === 'anthropic' ? 'Anthropic API' : 'OpenAI 호환 API', models, modes: [], images: profile.sendImages ?? profile.apiFormat === 'anthropic', modelFound: want ? ids.includes(want) : undefined, ms: Date.now() - started };
      }
      const dir = path.join(os.tmpdir(), 'ai-de-check');
      mkdirSync(dir, { recursive: true });
      const lines: string[] = [];
      const driver = new AcpDriver(profile, dir, (l) => lines.push(l.slice(0, 500)));
      try {
        await Promise.race([driver.start(), stopped]);
        const info = driver.describe();
        this.rememberModels(profile.id, info.models);
        return { ...info, modelFound: want && info.models.length ? info.models.some((m) => m.id === want) : undefined, ms: Date.now() - started };
      } catch (e: any) {
        const tail = lines.filter((l) => !/^연결됨/.test(l)).slice(-6);
        throw new Error(String(e?.message ?? e) + (tail.length ? `\n\n최근 로그:\n${tail.join('\n')}` : ''));
      } finally {
        await driver.dispose();
      }
    } finally {
      clearTimeout(limit);
      if (checkId) this.checks.delete(checkId);
    }
  }

  cancelCheck(checkId: string): void {
    this.checks.get(checkId)?.(new Error('확인을 멈췄어요'));
  }

  /** Keeps an agent's model list for the picker. */
  rememberModels(id: string, models: { id: string; name: string }[]): void {
    if (!id || !models.length) return;
    const prev = this.config.modelLists?.[id];
    if (prev && JSON.stringify(prev) === JSON.stringify(models)) return;
    this.config.modelLists = { ...(this.config.modelLists ?? {}), [id]: models.slice(0, 300) };
    this.saveConfig();
    this.broadcast({ type: 'state', state: this.state() });
  }

  updateSettings(patch: Partial<RoomSettings>): RoomSettings {
    return this.requireRoom().updateSettings(patch);
  }

  /** What a problem report says about the settings and the open project: kinds and counts, no names or texts. */
  reportFacts() {
    const room = this.room?.snapshot();
    const tasks: Record<string, number> = {};
    for (const t of room?.tasks ?? []) tasks[t.status] = (tasks[t.status] ?? 0) + 1;
    return { profiles: this.config.profiles, settings: room?.settings, tasks, projects: [...new Set([...(this.room ? [this.room.projectDir] : []), ...(this.config.recentProjects ?? [])])] };
  }

  private pushLog(agentId: string, line: string): void {
    const arr = this.logs.get(agentId) ?? [];
    arr.push(`${new Date().toLocaleTimeString()} ${line}`);
    if (arr.length > 300) arr.splice(0, arr.length - 300);
    this.logs.set(agentId, arr);
  }

  agentLogs(agentId: string): string[] {
    return this.logs.get(agentId) ?? [];
  }

  // ---------------------------------------------------------------- files & git

  /** A task whose folder is there to look into. */
  private taskFolder(id: string): TaskInfo {
    const t = this.requireRoom().taskInfo(id);
    if (t.status === 'queued' || t.status === 'merged' || t.status === 'discarded' || !existsSync(t.worktree)) throw new Error(`작업 #${t.id}의 작업 폴더가 없어요`);
    // A terminal opened now would hold the folder the discard is removing.
    if (t.discarding) throw new Error(`작업 #${t.id}을 폐기하는 중이에요`);
    return t;
  }

  /** A path inside a task's folder; a link inside it must not lead out either. */
  private taskPath(id: string, rel: string | undefined): { abs: string; root: string } {
    const root = this.taskFolder(id).worktree;
    const abs = path.resolve(root, rel || '.');
    if (leaves(path.relative(root, abs))) throw new Error('작업 폴더 밖 경로예요');
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      throw new Error(`없어요: ${rel}`);
    }
    if (leaves(path.relative(realpathSync(root), real))) throw new Error('작업 폴더 밖을 가리키는 링크예요');
    return { abs, root };
  }

  async taskList(id: string, rel: string): Promise<{ name: string; rel: string; dir: boolean }[]> {
    const { abs, root } = this.taskPath(id, rel);
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    return entries
      .filter((e) => e.name !== '.git')
      .map((e) => ({ name: e.name, dir: e.isDirectory(), rel: path.relative(root, path.join(abs, e.name)).replace(/\\/g, '/') }))
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  }

  async taskRead(id: string, rel: string) {
    return this.readAt(this.taskPath(id, rel).abs);
  }

  taskReveal(id: string, rel: string): Promise<void> {
    const { abs, root } = this.taskPath(id, rel);
    if (abs === root) return startApart(programPath('explorer.exe'), [abs]);
    return startApart(programPath('explorer.exe'), [`/select,"${abs}"`], { windowsVerbatimArguments: true });
  }

  private projectPath(rel: string | undefined): string {
    const room = this.requireRoom();
    const abs = path.resolve(room.projectDir, rel || '.');
    const r = path.relative(room.projectDir, abs);
    if (leaves(r)) throw new Error('프로젝트 밖 경로예요');
    // On disk too: a link or junction in the project must not open, change or delete files elsewhere.
    realInside(room.projectDir, abs);
    return abs;
  }

  /**
   * The project's files for quick open: git's list (tracked and untracked, ignored ones left out) in a repository,
   * otherwise a walk that skips the usual build and package folders.
   */
  async listFiles(): Promise<{ files: string[]; capped: boolean }> {
    const room = this.requireRoom();
    const LIMIT = 20000;
    const r = await G.git(room.projectDir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 30000);
    if (r.code === 0) {
      const files = [...new Set(r.stdout.split('\0').filter(Boolean))];
      return { files: files.slice(0, LIMIT), capped: files.length > LIMIT };
    }
    const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', 'out', '.next', 'target', '.venv', 'venv', '__pycache__', '.cache', 'Library', 'Temp', 'obj', 'bin']);
    const files: string[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      if (files.length >= LIMIT) return;
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (files.length >= LIMIT) return;
        const r2 = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!SKIP.has(e.name)) await walk(path.join(dir, e.name), r2);
        } else if (e.isFile()) files.push(r2);
      }
    };
    await walk(room.projectDir, '');
    return { files, capped: files.length >= LIMIT };
  }

  async listDir(rel: string): Promise<{ name: string; rel: string; dir: boolean }[]> {
    const abs = this.projectPath(rel);
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    const room = this.requireRoom();
    return entries
      .filter((e) => e.name !== '.git')
      .map((e) => ({ name: e.name, dir: e.isDirectory(), rel: path.relative(room.projectDir, path.join(abs, e.name)).replace(/\\/g, '/') }))
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  }

  async readFile(rel: string) {
    return this.readAt(this.projectPath(rel));
  }

  private async readAt(abs: string): Promise<{
    text: string;
    truncated: boolean;
    binary: boolean;
    /** Not valid UTF-8 (CP949 and the like): shown read-only, decoded as CP949, since saving would replace its bytes. */
    legacy: boolean;
    size: number;
    mtimeMs: number;
    eol: 'crlf' | 'lf';
    bom: boolean;
  }> {
    const st = await fsp.stat(abs);
    const fh = await fsp.open(abs, 'r');
    try {
      const len = Math.min(st.size, READ_LIMIT);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, 0);
      const truncated = st.size > len;
      const binary = buf.subarray(0, 8000).includes(0);
      const bom = len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
      const body = buf.subarray(bom ? 3 : 0);
      // A cut file may end inside a character, so only a whole file is checked (cut files are read-only anyway).
      const legacy = !binary && !truncated && !isUtf8(body);
      const text = binary ? '' : legacy ? decodeCp949(body) : body.toString('utf8');
      // Editors work in LF; remember the file's line ending so saving doesn't rewrite every line.
      const crlf = (text.match(/\r\n/g) ?? []).length;
      const lf = (text.match(/\n/g) ?? []).length - crlf;
      return { text, truncated, binary, legacy, size: st.size, mtimeMs: st.mtimeMs, eol: crlf > lf ? 'crlf' : 'lf', bom };
    } finally {
      await fh.close();
    }
  }

  /** A project path the user may change: not the project root, nothing inside .git. */
  private editablePath(rel: string): string {
    const abs = this.projectPath(rel);
    const root = this.requireRoom().projectDir;
    const r = path.relative(root, abs);
    if (!r) throw new Error('프로젝트 폴더 자체는 바꿀 수 없어요');
    // By its real name too: GIT~1 (the 8.3 name), ".git." and ".git::$INDEX_ALLOCATION" all open .git.
    const realRel = path.relative(realInside(root, root), realInside(root, abs));
    if ([...r.split(/[\\/]/), ...realRel.split(/[\\/]/)].some(isGitName)) throw new Error('.git 폴더 안은 바꿀 수 없어요');
    return abs;
  }

  async writeFile(
    rel: string,
    text: string,
    opts: { baseMtime?: number; eol?: 'crlf' | 'lf'; bom?: boolean },
  ): Promise<{ mtimeMs: number; size: number }> {
    return this.requireRoom().changeFiles(() => this.writeFileNow(rel, text, opts));
  }

  private async writeFileNow(rel: string, text: string, opts: { baseMtime?: number; eol?: 'crlf' | 'lf'; bom?: boolean }): Promise<{ mtimeMs: number; size: number }> {
    const abs = this.editablePath(rel);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) throw new Error('파일이 없어요. 다른 곳에서 지웠거나 이름이 바뀌었을 수 있어요.');
    if (!st.isFile()) throw new Error('파일이 아니에요');
    if (st.size > READ_LIMIT) throw new Error('200KB가 넘는 파일은 앱에서 저장할 수 없어요. VS Code로 열어 주세요.');
    if (typeof opts.baseMtime === 'number' && Math.abs(st.mtimeMs - opts.baseMtime) > 1) {
      const e: any = new Error('열어 둔 뒤에 디스크의 파일이 바뀌었어요 (에이전트가 고쳤을 수 있어요).');
      e.code = 'CONFLICT';
      throw e;
    }
    const old = await fsp.readFile(abs);
    if (old.subarray(0, 8000).includes(0)) throw new Error('바이너리 파일은 저장할 수 없어요');
    const oldBom = old.length >= 3 && old[0] === 0xef && old[1] === 0xbb && old[2] === 0xbf;
    // Saving writes UTF-8: a CP949 file would have every Korean character replaced.
    if (!isUtf8(old.subarray(oldBom ? 3 : 0))) throw new Error('UTF-8이 아닌 파일(CP949 등)이라 앱에서 저장하면 글자가 깨져요. VS Code로 열어 주세요.');
    let out = text.replace(/\r\n/g, '\n');
    if (opts.eol === 'crlf') out = out.replace(/\n/g, '\r\n');
    await fsp.writeFile(abs, (opts.bom ? '\uFEFF' : '') + out, 'utf8');
    const after = await fsp.stat(abs);
    return { mtimeMs: after.mtimeMs, size: after.size };
  }

  async createEntry(rel: string, dir: boolean): Promise<{ rel: string }> {
    const abs = this.editablePath(rel);
    if (existsSync(abs)) throw new Error('같은 이름이 이미 있어요');
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    if (dir) await fsp.mkdir(abs);
    else await fsp.writeFile(abs, '', { flag: 'wx' });
    return { rel: path.relative(this.requireRoom().projectDir, abs).replace(/\\/g, '/') };
  }

  async renameEntry(from: string, to: string): Promise<{ rel: string }> {
    const src = this.editablePath(from);
    const dst = this.editablePath(to);
    if (!existsSync(src)) throw new Error('원래 파일이 없어요');
    // Windows paths are case-insensitive: allow a case-only rename of the same entry.
    if (existsSync(dst) && src.toLowerCase() !== dst.toLowerCase()) throw new Error('같은 이름이 이미 있어요');
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.rename(src, dst);
    return { rel: path.relative(this.requireRoom().projectDir, dst).replace(/\\/g, '/') };
  }

  /** Moves a file or folder to the Recycle Bin, so a mistaken delete can be undone from Windows. */
  async deleteEntry(rel: string): Promise<void> {
    const abs = this.editablePath(rel);
    if (!existsSync(abs)) throw new Error('이미 없어요');
    await this.recycle(abs);
  }

  private async recycle(abs: string): Promise<void> {
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) throw new Error('이미 없어요');
    const fn = st.isDirectory() ? 'DeleteDirectory' : 'DeleteFile';
    const script =
      'Add-Type -AssemblyName Microsoft.VisualBasic; ' +
      '$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AI_DE_DEL)); ' +
      `[Microsoft.VisualBasic.FileIO.FileSystem]::${fn}($p, 'OnlyErrorDialogs', 'SendToRecycleBin')`;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(programPath('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        env: { ...process.env, AI_DE_DEL: Buffer.from(abs, 'utf8').toString('base64') },
      });
      let err = '';
      child.stderr.on('data', (d) => (err += d.toString()));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 && !existsSync(abs) ? resolve() : reject(new Error(`휴지통으로 옮기지 못했어요. ${err.trim().slice(0, 300)}`))));
    });
  }

  reveal(rel: string): Promise<void> {
    const abs = this.projectPath(rel);
    // Explorer reads /select,"path" only with the quotes after the comma: Node would quote the whole argument when the
    // path has a space, and Explorer then opens Documents instead.
    return startApart(programPath('explorer.exe'), [`/select,"${abs}"`], { windowsVerbatimArguments: true });
  }

  async openInCode(rel: string): Promise<boolean> {
    const abs = this.projectPath(rel);
    const code = which('code');
    if (!code) {
      await this.reveal(rel);
      return false;
    }
    // code.cmd needs a shell; quote the path for cmd.exe.
    await startApart(`"${code}"`, ['-g', `"${abs}"`], { shell: true, windowsHide: true });
    return true;
  }

  async gitDiff(): Promise<{ diff: string; status: string; isRepo: boolean }> {
    return G.workingDiff(this.requireRoom().projectDir);
  }

  // ---------------------------------------------------------------- terminal (non-interactive command runner)

  // ---------------------------------------------------------------- git workflow

  /** The header and the changes tab ask at the same moment: one look answers both. Only one that hasn't begun: what it sees is never older than the question. */
  private nextStatus?: { dir: string; run: ReturnType<typeof gitStatus> };
  gitStatus() {
    const dir = this.requireRoom().projectDir;
    if (this.nextStatus?.dir === dir) return this.nextStatus.run;
    const next = {
      dir,
      run: new Promise((r) => setTimeout(r, 20)).then(() => {
        if (this.nextStatus === next) this.nextStatus = undefined;
        return gitStatus(dir);
      }),
    };
    this.nextStatus = next;
    return next.run;
  }

  /** Git changes the files agents work on: not while a turn runs. */
  private gitIdle(): Room {
    const room = this.requireRoom();
    if (room.snapshot().activeAgentId || room.snapshot().queue.length) throw new Error('에이전트가 답하는 중이에요. 끝나거나 ■ 중단한 뒤에 해 주세요.');
    return room;
  }

  async gitCommit(message: string, paths: string[]) {
    const room = this.gitIdle();
    const r = await commitFiles(room.projectDir, message, paths);
    return r;
  }

  async gitBranch(name: string) {
    await createBranch(this.gitIdle().projectDir, name);
  }

  async gitPush() {
    return push(this.gitIdle().projectDir);
  }

  async gitPr(opts: { title?: string; body?: string; draft?: boolean }) {
    return createPr(this.requireRoom().projectDir, opts);
  }

  /** Pushes a finished task's branch to origin and opens a pull request for it; the task and its folder stay. */
  async taskPr(id: string, draft = false): Promise<string> {
    const room = this.requireRoom();
    const t = room.beginPr(id);
    let url: string | undefined;
    try {
      const body =
        `${t.description}\n\n---\n` +
        (t.summary ? `에이전트 요약:\n${t.summary}\n\n` : '') +
        `Ai-De 병렬 작업 #${t.id} (@${t.agentId})에서 만들었어요.`;
      url = await prForBranch(room.projectDir, { branch: t.branch, base: t.baseBranch, baseCommit: t.baseCommit, title: t.title, body, draft });
      return url;
    } finally {
      room.endPr(id, url);
    }
  }

  /** gh asked about a task's pull request; one asked lately (or still being asked) is answered from that. */
  async taskPrStatus(id: string, force = false): Promise<PrStatus | undefined> {
    const room = this.requireRoom();
    const t = room.taskInfo(id);
    if (!t.prUrl) throw new Error('PR이 없는 작업이에요');
    if (t.pr && Date.now() - t.pr.at < (force ? 5000 : 120000)) return t.pr;
    const key = `${room.projectDir}|${t.prUrl}`;
    let run = this.prAsks.get(key);
    if (!run) {
      run = prStatus(room.projectDir, t.prUrl).finally(() => this.prAsks.delete(key));
      this.prAsks.set(key, run);
    }
    const pr = await run;
    room.setPrStatus(id, pr);
    return pr;
  }

  /** An agent's draft of a commit message for the chosen files. */
  async gitDraft(agentId: string, paths: string[]): Promise<string> {
    const room = this.requireRoom();
    const ctx = await commitContext(room.projectDir, paths);
    const text = await room.oneOff(
      agentId,
      '아래 변경에 맞는 git 커밋 메시지를 써 줘. 이 저장소의 최근 커밋 제목과 같은 언어와 형식을 따라. ' +
        '첫 줄은 72자 안쪽의 요약, 필요하면 빈 줄 뒤에 왜 바꿨는지 짧은 본문. 메시지만 출력하고 코드 블록이나 다른 말은 붙이지 마.\n\n' +
        ctx,
    );
    return text.replace(/^```[a-z]*\n?|\n?```$/g, '').trim();
  }

  runCommand(command: string): string {
    const room = this.requireRoom();
    const id = randomUUID().slice(0, 8);
    const child = spawn(programPath('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`], {
      cwd: room.projectDir,
      windowsHide: true,
    });
    this.terms.set(id, child);
    this.broadcast({ type: 'term', id, command, data: '', started: true });
    const send = (d: Buffer) => this.broadcast({ type: 'term', id, data: d.toString('utf8') });
    child.stdout.on('data', send);
    child.stderr.on('data', send);
    onEnded(child, (code, left) => {
      this.terms.delete(id);
      this.broadcast({ type: 'term', id, data: left ? '\n(이 명령이 켠 프로그램은 계속 돌고 있어요. 그 출력은 여기에 더 나오지 않아요)\n' : '', done: true, code });
    });
    child.on('error', (e) => this.broadcast({ type: 'term', id, data: `실행 실패: ${e.message}\n`, done: true, code: -1 }));
    return id;
  }

  killCommand(id: string): void {
    const c = this.terms.get(id);
    if (c) void killTree(c.pid);
  }

  /** A turn, a task, a task's command or a merge is under way. */
  busy(): boolean {
    return !!this.room?.isBusy();
  }

  /** The user's own commands a restart would end: in a terminal, or in the command tab. */
  async userCommands(): Promise<string[]> {
    const names = (await this.ptys.running()).map((t) => t.title);
    return this.terms.size ? [...names, `명령 탭 (${this.terms.size}개)`] : names;
  }

  /** What stops when the app ends, for the question before its last window closes. */
  async work(): Promise<string[]> {
    const commands = await this.userCommands();
    return [...(this.busy() ? ['에이전트의 응답이나 작업'] : []), ...(commands.length ? [`터미널 명령(${commands.join(', ')})`] : [])];
  }

  async shutdown(): Promise<void> {
    await Promise.all([this.ptys.closeAll(), this.tools.closeAll(), this.github.cancel()]);
    for (const [, c] of this.terms) await killTree(c.pid);
    this.terms.clear();
    clearInterval(this.tidying);
    await this.project?.checkpoints.stopCleaning();
    await this.room?.dispose();
  }
}
