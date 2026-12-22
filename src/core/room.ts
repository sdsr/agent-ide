// The Room: shared transcript, routing between agents, roles, permissions and worktree tasks.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, promises as fsp, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Checkpoints } from './checkpoints';
import { readCommand, type CommandReading } from './command';
import * as G from './git';
import { cleanHooks, copyIntoTask, failText, runHook, type HookResult } from './hooks';
import { realInside, within } from './paths';
import { directives, emojiOf, MAX_GIVEN, MAX_REACTIONS } from './reactions';
import { MAX_INPUT } from './tooldetail';
import {
  DEFAULT_SETTINGS,
  type AgentDriver,
  type AgentProfile,
  type Attachment,
  type ChatMessage,
  type DiffComment,
  type DriverEvents,
  type FileChange,
  type KeptFile,
  type PermissionAsk,
  type PermissionFact,
  type PermissionOption,
  type PermissionRequestInfo,
  type PromptImage,
  type ReplyTo,
  type Role,
  type RoomEvent,
  type RoomSettings,
  type RoomSnapshot,
  type TaskCheck,
  type TaskFollowUp,
  type PrStatus,
  type TaskInfo,
  type TaskProposal,
  type TaskSchedule,
  type TaskTodo,
  type TaskStage,
  type ToolDetail,
  type ToolEvent,
} from './types';

/** Name of Ai-De's own MCP server (ask_agent, list_agents) given to ACP agents. */
export const BRIDGE_SERVER = 'ai-de';

/** The app's own lasting yes (standing) among an agent's answers to a permission request. */
export const ALWAYS = 'ai-de:always';

/** Commands allowed until the agent's answer, or its task, ends; with a program's name after it, one the app doesn't know. */
const runKey = (agentId: string, taskId = ''): string => `${agentId}\0${taskId}\0run`;

/** The temporary folder, also by its long name (TEMP often has the short one, C:\Users\HONGGI~1). */
let temps: string[] | undefined;
function tempDirs(): string[] {
  if (temps) return temps;
  temps = [os.tmpdir()];
  try {
    temps.push(realpathSync.native(os.tmpdir()));
  } catch {
    /* the one name will do */
  }
  return temps;
}

/** What a request wants, after the agent's name. Commands say it more closely (readCommand). */
const WANTS: Record<string, string> = {
  edit: '파일을 고치려고 해요',
  delete: '파일을 지우려고 해요',
  move: '파일을 옮기려고 해요',
  read: '파일을 읽으려고 해요',
  search: '파일을 찾으려고 해요',
  fetch: '인터넷에 연결하려고 해요',
  switch_mode: '일하는 방식을 바꾸려고 해요',
};

/** A file in the folder, with no link leading out of it, and nothing on its way named with a dot (.git, .mcp.json …). */
function plainFile(root: string, file: string): boolean {
  // Also what a program may take for another place: ~/x, file:///x, C:x.
  if (file.length > 500 || /[\0-\x1f]|^~|^\w[\w+.-]+:|^\w:(?![\\/])/.test(file)) return false;
  const abs = path.resolve(root, file);
  try {
    // Neither the name asked for nor the file a link leads to.
    const rel = path.relative(realInside(root, root), realInside(root, abs));
    const asked = path.relative(root, abs);
    return within(root, abs) && !!rel && ![rel, asked.startsWith('..') ? '' : asked].some((r) => r.split(/[\\/]/).some((s) => s.startsWith('.')));
  } catch {
    return false;
  }
}

export interface RoomOptions {
  projectDir: string;
  profiles: AgentProfile[];
  settings?: Partial<RoomSettings>;
  messages?: ChatMessage[];
  tasks?: TaskInfo[];
  worktreeRoot: string;
  createDriver(profile: AgentProfile, cwd: string, log: (line: string) => void, ctx?: { taskId?: string }): AgentDriver;
  onEvent(ev: RoomEvent): void;
  /** For the app's log: that something happened and how it went, never what was said. */
  note?(kind: string, text: string): void;
  persist?(data: { settings: RoomSettings; messages: ChatMessage[]; tasks: TaskInfo[] }): void;
  /** Lets go of a task folder about to be deleted (terminals the user opened in it). */
  releaseFolder?(dir: string): Promise<void>;
  /** The user's instructions for this agent (global, project, plugins, per-agent), already formatted. Empty when none. */
  instructions?(profile: AgentProfile): string;
  /** Snapshots of the project's files around each turn, for undo. */
  checkpoints?: Checkpoints;
  /** Whether this agent's sessions get the ask_agent tool. */
  canAsk?(profile: AgentProfile): boolean;
  /** Keeps the tool details of a finished message (they stay out of the message itself). */
  saveToolDetails?(msgId: string, details: Record<string, ToolDetail>): void;
  /** Keeps an image from a tool's result (base64) as a file; undefined when it isn't one to keep. */
  saveImage?(data: string): { id: string; mime: string } | undefined;
  /** Reads back details saved by saveToolDetails. */
  loadToolDetail?(msgId: string, toolId: string): ToolDetail | undefined;
  /** A driver's session is up (each turn): what it offers can be remembered. */
  onDriverStarted?(agentId: string, driver: AgentDriver): void;
  /** Where an attached image's file is. */
  attachmentPath?(id: string): string | undefined;
  /** The clock schedules go by (tests set it). */
  now?(): number;
}

/** Who asks for a task a schedule started: not a name an agent can have. */
const SCHEDULE_AUTHOR = '$schedule:';
/** A schedule whose time passed while the app was closed (or busy longer than this) waits for its next time. */
const SCHEDULE_GRACE_MS = 10 * 60000;

/** Today's start time of a schedule, when today is one of its days. */
function slotOf(s: TaskSchedule, now: number): number | undefined {
  const d = new Date(now);
  if (!s.days.includes(d.getDay())) return undefined;
  const [h, m] = s.time.split(':').map(Number);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
}

/**
 * Schedules as the window sent them, checked. One that is new, or whose time or days changed, waits for its next time
 * (made at 9:03 for 9:00, it doesn't start at once).
 */
function cleanSchedules(raw: unknown, old: TaskSchedule[], now: number): TaskSchedule[] {
  if (!Array.isArray(raw)) throw new Error('예약 목록이 아니에요');
  if (raw.length > 20) throw new Error('예약은 20개까지 만들 수 있어요');
  const out: TaskSchedule[] = [];
  for (const r of raw as any[]) {
    const description = typeof r?.description === 'string' ? r.description.trim().slice(0, 20000) : '';
    if (!description) throw new Error('예약할 작업 내용을 적어 주세요');
    const time = String(r?.time ?? '');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error(`시각을 HH:MM으로 적어 주세요: ${time}`);
    const days = [...new Set((Array.isArray(r?.days) ? r.days : []).map(Number).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() as number[];
    if (!days.length) throw new Error('예약할 요일을 하나 이상 골라 주세요');
    const agentIds = [...new Set((Array.isArray(r?.agentIds) ? r.agentIds : []).map(String).filter(Boolean))].slice(0, 10) as string[];
    if (!agentIds.length) throw new Error('예약할 에이전트를 골라 주세요');
    const id = typeof r?.id === 'string' && /^[a-z0-9]{1,16}$/.test(r.id) && !out.some((x) => x.id === r.id) ? r.id : shortId();
    const before = old.find((x) => x.id === id);
    const same = before && before.time === time && before.days.join() === days.join();
    out.push({
      id,
      name: (typeof r?.name === 'string' ? r.name.trim() : '').slice(0, 60) || description.split(/\r?\n/)[0].slice(0, 60),
      time,
      days,
      agentIds,
      description,
      enabled: r?.enabled !== false,
      lastRun: same ? before.lastRun : now,
    });
  }
  return out;
}

interface ReviewRequest {
  authorId: string;
  /** Main-room turn: checkpoints around the author's turn. */
  before?: string;
  after?: string;
  /** Finished parallel task: its branch diff. */
  taskId?: string;
}

interface QueueItem {
  agentId: string;
  /** "user", an agent id, or "review" for automatic reviews (no advisor-return routing). */
  askedBy?: string;
  review?: ReviewRequest;
  /** The author's turn after a review sent it back: its @reviewer replies don't start a new exchange. */
  reviewedBy?: string;
}

const RECENT_CONTEXT = 20;
/** Images one prompt carries at most (the newest), and their total size. */
const MAX_PROMPT_IMAGES = 8;
const MAX_PROMPT_IMAGE_BYTES = 20_000_000;
/** Tool details held in memory (the rest are on disk through saveToolDetails). */
const MAX_DETAILS = 3000;
const MAX_KEEP = 1000;
/** Characters of a message that a reply to it carries along. */
const MAX_QUOTE = 300;
/** Reactions kept for an agent until its next prompt. */
const MAX_REACT_NEWS = 20;
/** Files listed on a message; the count stays exact. */
const MAX_LISTED = 200;
/** Automatic reviews per user message (each fix gets re-reviewed, up to this many). */
const MAX_REVIEWS = 2;
/** Names that call every agent. */
const EVERYONE = new Set(['all', '모두', '전원']);
const REVIEW_DIFF_MAX = 40_000;

/** The files a restore left alone, for the restore notice. */
function keptNote(kept: KeptFile[]): string {
  if (!kept.length) return '';
  const show = (why: KeptFile['why']) => {
    const list = kept.filter((k) => k.why === why).map((k) => k.path);
    return list.length ? list.slice(0, 6).join(', ') + (list.length > 6 ? ` 외 ${list.length - 6}개` : '') : '';
  };
  const ignored = show('ignored');
  const link = show('link');
  const locked = show('locked');
  const unsaved = show('unsaved');
  const unknown = show('unknown');
  return (
    `\n그대로 둔 파일 ${kept.length}개:` +
    (ignored ? ` ${ignored} (되돌린 .gitignore에 있어서)` : '') +
    (link ? ` ${link} (프로젝트 밖으로 이어진 링크 폴더라서)` : '') +
    (locked ? ` ${locked} (다른 프로그램이 쓰고 있어서 저장해 두지 못한 파일이라)` : '') +
    (unsaved ? ` ${unsaved} (20MB가 넘거나 .gitignore에 있어서 저장해 두지 못한 새 파일이라)` : '') +
    (unknown ? ` ${unknown} (한동안 저장하지 않은 파일이라 그때 있었는지 알 수 없어서)` : '')
  );
}

/** One main-room turn. stop() marks it and wakes whatever the turn is waiting on. */
interface Turn {
  stopped: boolean;
  /** It began as the leader's: made an advisor meanwhile, the agent is one from then on. */
  leads?: boolean;
  /** Resolves when the turn is stopped; race slow steps against it. */
  wake: Promise<void>;
  stop(): void;
}

/** An error's first part in one line: what follows may be a program's own output. */
const logLine = (e: any): string => String(e?.message ?? e).split(/\n\s*\n/)[0].replace(/\s+/g, ' ');

function newTurn(): Turn {
  let fire!: () => void;
  const wake = new Promise<void>((r) => (fire = r));
  const t: Turn = {
    stopped: false,
    wake,
    stop: () => {
      t.stopped = true;
      fire();
    },
  };
  return t;
}

/** Waits for p, or less if the signal aborts first (p keeps running). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.resolve(undefined);
  }
  return Promise.race([p, new Promise<undefined>((r) => signal.addEventListener('abort', () => r(undefined), { once: true }))]);
}

/** Fields that change how an agent's process runs; editing others (note, color, instructions) keeps its session. */
function processKey(p: AgentProfile): string {
  return JSON.stringify({ ...p, note: undefined, color: undefined, instructions: undefined });
}

const STAGE_LABEL: Record<TaskStage, string> = { setup: '작업 준비', check: '병합 전 확인', merge: '병합', postMerge: '병합 후 명령', pr: 'PR 만들기', sync: '최신 반영' };

const uncommittedText = (t: TaskInfo, paths: string[]) =>
  `작업 #${t.id}의 작업 폴더에 커밋하지 않은 수정이 ${paths.length}개 있어요: ${paths.slice(0, 8).join(', ')}${paths.length > 8 ? ' …' : ''}\n` +
  '병합은 커밋된 내용만 가져가고 작업 폴더를 지우므로, 이 수정은 사라져요. 남기려면 후속 지시로 마무리하게 하거나 작업 폴더에서 직접 커밋해 주세요.';

/** Where a task's agent, commands and terminals work: the project's own folder in the task's copy of the repository. */
export const taskDir = (t: TaskInfo): string => (t.sub ? path.join(t.worktree, t.sub) : t.worktree);

/** Why an agent's run ended before its work did, or undefined when it ended by itself. */
function cutShort(reason: string): string | undefined {
  switch (reason) {
    case 'max_tokens':
    case 'length':
      return '답이 출력 한도에 닿아 잘려서 작업을 끝내지 못했어요.';
    case 'max_steps':
    case 'max_turn_requests':
      return '한 번에 할 수 있는 단계를 다 써서 작업을 끝내지 못했어요.';
    case 'refusal':
    case 'content_filter':
      return '모델이 요청을 거절해서 작업을 끝내지 못했어요.';
    case 'cancelled':
      return '에이전트가 중간에 멈춰서 작업을 끝내지 못했어요.';
  }
  return undefined;
}

/** The window asks the user about this one, and merges again with dropUncommitted when they agree. */
function uncommittedError(text: string): Error {
  return Object.assign(new Error(text), { code: 'UNCOMMITTED' });
}

/** In a task folder's private git folder: the files its setup made, as setup left them (see Room.keepOf). */
const KEEP_FILE = 'ai-de-keep.json';

/** Comments on a diff as the window sent them, checked and cut to size. */
function cleanComments(raw: unknown): DiffComment[] {
  if (!Array.isArray(raw)) return [];
  const out: DiffComment[] = [];
  for (const c of raw.slice(0, 50)) {
    if (!c || typeof c !== 'object' || typeof c.path !== 'string' || typeof c.text !== 'string' || !c.text.trim()) continue;
    out.push({
      path: c.path.slice(0, 500),
      line: Number.isInteger(c.line) && c.line > 0 ? c.line : undefined,
      side: c.side === 'old' ? 'old' : 'new',
      code: typeof c.code === 'string' ? c.code.slice(0, 300) : undefined,
      text: c.text.trim().slice(0, 2000),
    });
  }
  return out;
}

/**
 * Adds a run to what a task took. Each run is a session of its own, so the cost an agent reports at its end (a session's
 * running total) is that run's; tokens are the turn's.
 */
function addSpent(t: TaskInfo, msg: ChatMessage): void {
  const s = (t.spent ??= { ms: 0 });
  s.ms += Math.max(0, (msg.doneTs ?? Date.now()) - msg.ts);
  const u = msg.usage;
  if (u?.cost && Number.isFinite(u.cost.amount)) {
    if (!s.cost || s.cost.currency === u.cost.currency) s.cost = { amount: (s.cost?.amount ?? 0) + u.cost.amount, currency: u.cost.currency };
    else s.otherCost = (s.otherCost ?? 0) + 1;
  }
  if (u?.input) s.input = (s.input ?? 0) + u.input;
  if (u?.output) s.output = (s.output ?? 0) + u.output;
}

/** The file names in `git diff --stat` output. */
function statFiles(stat?: string): string[] {
  return (stat ?? '')
    .split(/\r?\n/)
    .filter((l) => l.includes('|'))
    .map((l) => l.split('|')[0].trim())
    .filter(Boolean);
}

function firstLine(text: string, max = 80): string {
  return (text.split(/\r?\n/).find((l) => l.trim()) ?? '').trim().slice(0, max);
}

function secs(ms: number): string {
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}초` : `${Math.round(ms / 60_000)}분`;
}

function taskEnded(t: TaskInfo): boolean {
  return t.status === 'cancelled' || t.status === 'discarded';
}

function shortId(): string {
  return randomUUID().slice(0, 8);
}

function stripCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

export class Room {
  readonly projectDir: string;
  private profiles: AgentProfile[];
  private settings: RoomSettings;
  private messages: ChatMessage[];
  /** The number of the newest message. */
  private lastN = 0;
  /** Reactions each agent hasn't heard of yet: the ones to its own messages, and the user's to anybody's. */
  private reactNews = new Map<string, { m: ChatMessage; by: string; emoji: string }[]>();
  private tasks: TaskInfo[];
  private drivers = new Map<string, AgentDriver>();
  private taskDrivers = new Map<string, AgentDriver>();
  /** A task's own command running now (setup, check, after-merge), to stop it. */
  private taskHooks = new Map<string, { abort: AbortController; done: Promise<HookResult> }>();
  /** Per task: files its setup made or copied, as setup left them; they stay out of the task's commit. */
  private setupKeep = new Map<string, Map<string, string>>();
  /** Each running task's run, so a discard can wait until its agent has let go of the folder. */
  private taskRuns = new Map<string, Promise<void>>();
  /** From accepting a task until the git queries finish and it becomes visible in the queue. */
  private pendingCreations = 0;
  /** The uncommitted changes of a task the user was last asked about before a merge; 'unread' when git couldn't list them. */
  private toldLost = new Map<string, G.Uncommitted[] | 'unread'>();
  /** Tasks being discarded: merge, PR and check refuse them meanwhile. */
  private discarding = new Set<string>();
  /** Merges (and the commands after them) one at a time: two `git merge` in one project would trip over each other. */
  private mergeChain: Promise<unknown> = Promise.resolve();
  /** Steps in the chain not finished yet, and what runs now (shown on a merge that waits). */
  private mergeDepth = 0;
  private mergeNow?: string;
  /** Merges waiting their turn, each with how to take it out of the line (a cancel or a discard). */
  private mergeWaits = new Map<string, () => void>();
  /** Each task's merge under way, so a discard can wait until it has let go of the task. */
  private merging = new Map<string, Promise<void>>();
  private cursor = new Map<string, number>();
  private introduced = new Set<string>();
  /** Instructions each agent's session last received, to re-send them after an edit. */
  private insSeen = new Map<string, string>();
  /** Per agent: messages before this index were already answered before its current session started. */
  private historyEnd = new Map<string, number>();
  /** Per agent: the driver and session its introduction went to; a different one means the agent starts over. */
  private sessionMark = new Map<string, { driver: AgentDriver; key: string }>();
  private queue: QueueItem[] = [];
  private hopsLeft = 0;
  private pumping = false;
  /** The main-room turn under way; stop() marks it, so a later message can't revive what it would do next. */
  private turn?: Turn;
  private active?: string;
  private activeDriver?: AgentDriver;
  private permissions = new Map<string, { info: PermissionRequestInfo; resolve: (v: string | null) => void; keys?: string[] }>();
  private emitTimers = new Map<string, NodeJS.Timeout>();
  /** What windows already have of each streaming message, so the next update sends only what was added. */
  private sent = new Map<string, { text: number; thought: number; tools: string }>();
  private persistTimer?: NodeJS.Timeout;
  private gitRepo = false;
  private warned = new Set<string>();
  /** What the user allowed for the rest of the conversation, task or answer (standing). */
  private allowed = new Set<string>();
  /** The user message that started the current round; gets the checkpoint taken before the first turn. */
  private roundUser?: ChatMessage;
  private reviewsLeft = 0;
  private asking?: { from: string; to: string };
  private askDriver?: AgentDriver;
  private askAbort?: AbortController;
  private askSettled?: Promise<void>;
  /** Tool input/output by message id, then tool id; pending ones are saved when the message ends. */
  private details = new Map<string, Map<string, ToolDetail>>();
  private unsavedDetails = new Set<string>();
  private cpNoted = false;
  private snapFailed = false;
  private lockedNoted = '';
  private disposed = false;
  /** An agent was on at some time since this room opened. */
  private hadAgents: boolean;
  /** Tasks whose follow-up was taking in the project's latest commit when the app stopped: init() takes that merge back. */
  private unfinishedSyncs: string[] = [];
  private scheduleTimer?: NodeJS.Timeout;
  private schedulesRunning = false;
  /** The look at which files open tasks share: waiting to run, running, and whether to run again after it. */
  private overlapTimer?: NodeJS.Timeout;
  private overlapRun?: Promise<void>;
  private overlapAgain = false;
  /** The project commit the last look at overlaps saw: a commit made elsewhere (the 변경 tab, a terminal) means look again. */
  private overlapHead?: string;

  constructor(private opts: RoomOptions) {
    this.projectDir = opts.projectDir;
    this.profiles = opts.profiles;
    this.settings = { ...DEFAULT_SETTINGS, ...(opts.settings ?? {}) };
    // A project opened for the first time: in group chat nobody edits until chosen, so a first request to change
    // something would get opinions only. The first agent that is on edits.
    this.hadAgents = opts.profiles.some((p) => p.enabled);
    if (!opts.settings) {
      const first = opts.profiles.find((p) => p.enabled);
      this.settings.executorIds = first ? [first.id] : [];
    }
    // Conversations from before messages had numbers get them here.
    this.messages = (opts.messages ?? []).map((m) => ({ ...m, streaming: false, n: (this.lastN = Math.max(this.lastN + 1, m.n ?? 0)) }));
    this.tasks = (opts.tasks ?? []).map((t): TaskInfo => {
      const x: TaskInfo = { ...t, stage: undefined, waiting: undefined, discarding: undefined, followUp: undefined };
      if (t.status !== 'running' && t.status !== 'queued') return x;
      // A follow-up on a done task leaves it as it was; one that was taking in the latest commit is taken back in init().
      if (t.followUp?.from === 'done') {
        if (t.followUp.sync) this.unfinishedSyncs.push(t.id);
        return { ...x, status: 'done', note: '앱이 다시 시작돼서 후속 지시가 중단됐어요. 작업은 그 전 그대로예요.' };
      }
      return { ...x, status: 'cancelled', error: '앱이 다시 시작돼서 중단됐어요' };
    });
    // What changes from here on is news for the log; the finished ones aren't.
    for (const t of opts.tasks ?? []) this.taskSeen.set(t.id, t.status);
    // Fresh agent sessions after a restart get the recent context once, marked as already answered.
    for (const p of this.profiles) this.resetSession(p.id, this.messages.length);
  }

  async init(): Promise<void> {
    this.gitRepo = await G.isGitRepo(this.projectDir).catch(() => false);
    if (!this.scheduleTimer && !this.disposed) {
      this.scheduleTimer = setInterval(() => {
        void this.runDueSchedules().catch(() => undefined);
        void this.watchProjectHead().catch(() => undefined);
      }, 30000);
      this.scheduleTimer.unref?.();
    }
    for (const id of this.unfinishedSyncs.splice(0)) {
      const t = this.tasks.find((x) => x.id === id);
      const left = t && (await this.takeBackMerge(t));
      if (left) t.note = `앱이 다시 시작돼서 최신 반영이 중단됐어요.${left}`;
    }
    this.scheduleOverlaps();
  }

  /** Every 30 seconds while tasks are open: a new project commit (made outside the tasks) means overlaps change. */
  private async watchProjectHead(): Promise<void> {
    if (!this.gitRepo || this.disposed || this.overlapTimer || this.overlapRun) return;
    if (!this.tasks.some((t) => t.status === 'running' || t.status === 'done' || t.status === 'failed' || t.status === 'cancelled')) return;
    const head = await G.headCommit(this.projectDir);
    if (head && head !== this.overlapHead) this.scheduleOverlaps(0);
  }

  // ---------------------------------------------------------------- snapshot / events

  snapshot(): RoomSnapshot {
    return {
      projectDir: this.projectDir,
      settings: this.settings,
      messages: this.messages,
      tasks: this.tasks,
      permissions: [...this.permissions.values()].map((p) => p.info),
      activeAgentId: this.active,
      queue: this.queue.map((q) => q.agentId),
      isGitRepo: this.gitRepo,
      asking: this.asking,
      checkpointsOff: this.opts.checkpoints ? this.opts.checkpoints.disabled : '이 방에는 되돌리기 저장소가 없어요',
    };
  }

  private emit(ev: RoomEvent): void {
    // A disposed room's late events (a stopped turn ending) belong to no window and no file any more.
    if (this.disposed) return;
    try {
      this.opts.onEvent(ev);
    } catch {
      /* listeners must not break the room */
    }
  }

  private emitMessage(m: ChatMessage, force = false): void {
    // A turn stopped by "clear" ends after its message is gone: don't bring it back in the window.
    if (!this.messages.includes(m)) return;
    if (force) {
      const t = this.emitTimers.get(m.id);
      if (t) clearTimeout(t);
      this.emitTimers.delete(m.id);
      this.sendMessage(m, true);
      this.schedulePersist();
      if (!m.streaming) this.saveDetails(m.id);
      return;
    }
    if (this.emitTimers.has(m.id)) return;
    this.emitTimers.set(
      m.id,
      setTimeout(() => {
        this.emitTimers.delete(m.id);
        if (this.messages.includes(m)) this.sendMessage(m, false);
      }, 80),
    );
  }

  /**
   * Sends a message to the windows. While it streams, only the added text goes out: resending a long answer whole every
   * 80 ms pushed over a hundred times its size. Starts, ends and anything that isn't an append go out whole.
   */
  private sendMessage(m: ChatMessage, whole: boolean): void {
    const thought = m.thought ?? '';
    const tools = m.tools?.length ? JSON.stringify(m.tools) : '';
    const prev = this.sent.get(m.id);
    if (!whole && prev && m.streaming && m.text.length >= prev.text && thought.length >= prev.thought) {
      const ev: Extract<RoomEvent, { type: 'message-delta' }> = { type: 'message-delta', id: m.id, at: prev.text, text: m.text.slice(prev.text) };
      if (thought.length > prev.thought) {
        ev.thoughtAt = prev.thought;
        ev.thought = thought.slice(prev.thought);
      }
      if (tools !== prev.tools) ev.tools = m.tools ? [...m.tools] : [];
      this.emit(ev);
    } else {
      this.emit({ type: 'message', message: { ...m, tools: m.tools ? [...m.tools] : undefined } });
    }
    if (m.streaming) this.sent.set(m.id, { text: m.text.length, thought: thought.length, tools });
    else this.sent.delete(m.id);
  }

  private emitStatus(): void {
    this.emit({ type: 'status', activeAgentId: this.active, queue: this.queue.map((q) => q.agentId), asking: this.asking });
  }

  /** Each task's state as last written to the log. */
  private taskSeen = new Map<string, string>();

  private noteTasks(): void {
    for (const t of this.tasks) {
      const now = t.status + (t.stage ? `/${t.stage}` : '');
      if (this.taskSeen.get(t.id) === now) continue;
      this.opts.note?.('작업', `#${t.id} @${t.agentId} ${this.taskSeen.get(t.id) ?? '새 작업'} → ${now}${t.status === 'failed' && t.error ? `: ${logLine(t.error)}` : ''}`);
      this.taskSeen.set(t.id, now);
    }
  }

  private emitTasks(): void {
    if (this.opts.note) this.noteTasks();
    this.emit({ type: 'tasks', tasks: this.tasks.map((t) => ({ ...t })) });
    this.schedulePersist();
  }

  private emitPermissions(): void {
    this.emit({ type: 'permissions', permissions: [...this.permissions.values()].map((p) => p.info) });
  }

  private schedulePersist(): void {
    if (!this.opts.persist || this.persistTimer || this.disposed) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.flush();
    }, 1000);
  }

  flush(): void {
    if (!this.opts.persist || this.disposed) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.opts.persist({ settings: this.settings, messages: this.messages.slice(-MAX_KEEP), tasks: this.tasks });
  }

  /** A tool call started or changed: update the message's tool list and keep its detail apart. */
  private trackTool(msg: ChatMessage, t: ToolEvent, d?: ToolDetail): void {
    const tools = (msg.tools ??= []);
    const i = tools.findIndex((x) => x.id === t.id);
    if (i >= 0) tools[i] = t;
    else tools.push(t);
    if (!d) return;
    let byTool = this.details.get(msg.id);
    if (!byTool) {
      byTool = new Map();
      this.details.set(msg.id, byTool);
      // Oldest messages' details leave memory first; finished ones are on disk.
      while (this.details.size > 1 && [...this.details.values()].reduce((n, x) => n + x.size, 0) > MAX_DETAILS) {
        const oldest = this.details.keys().next().value!;
        if (oldest === msg.id) break;
        this.saveDetails(oldest);
        this.details.delete(oldest);
      }
    }
    byTool.set(t.id, d);
    this.unsavedDetails.add(msg.id);
  }

  private saveDetails(msgId: string): void {
    if (!this.unsavedDetails.delete(msgId)) return;
    const byTool = this.details.get(msgId);
    if (!byTool?.size || !this.opts.saveToolDetails) return;
    try {
      this.opts.saveToolDetails(msgId, Object.fromEntries(byTool));
    } catch {
      /* details are a convenience; the turn goes on */
    }
  }

  /** A tool call's input and output, for the window's tool list. */
  toolDetail(msgId: string, toolId: string): ToolDetail | null {
    const d = this.details.get(msgId)?.get(toolId);
    if (d) return d;
    try {
      return this.opts.loadToolDetail?.(msgId, toolId) ?? null;
    } catch {
      return null;
    }
  }

  private addMessage(partial: Omit<ChatMessage, 'id' | 'ts'>): ChatMessage {
    const m: ChatMessage = { id: randomUUID(), ts: Date.now(), n: ++this.lastN, ...partial };
    this.messages.push(m);
    if (this.messages.length > MAX_KEEP + 200) {
      const drop = this.messages.length - MAX_KEEP;
      this.messages.splice(0, drop);
      for (const [k, v] of this.cursor) this.cursor.set(k, Math.max(0, v - drop));
      for (const [k, v] of this.historyEnd) this.historyEnd.set(k, Math.max(0, v - drop));
      this.emit({ type: 'messages-reset', messages: this.messages });
    }
    this.emitMessage(m, true);
    return m;
  }

  private system(text: string, share = false, taskId?: string): ChatMessage {
    return this.addMessage({ author: 'system', kind: 'system', text, share, taskId });
  }

  // ---------------------------------------------------------------- reactions & replies

  /** The user's click on an emoji: puts it on the message, or takes it back. */
  reactAsUser(msgId: string, emoji: string): void {
    const m = this.messages.find((x) => x.id === msgId);
    const e = emojiOf(emoji);
    if (!m || m.kind === 'system') throw new Error('리액션을 남길 메시지를 찾지 못했어요');
    if (!e) throw new Error('이모지 하나만 남길 수 있어요');
    const on = !m.reactions?.some((r) => r.emoji === e && r.by.includes('user'));
    if (!this.setReaction(m, 'user', e, on)) throw new Error('이 메시지에는 이모지를 더 붙일 수 없어요');
  }

  /** Reactions start nobody's turn: agents hear of them with their next prompt. */
  private setReaction(m: ChatMessage, by: string, emoji: string, on: boolean): boolean {
    const list = m.reactions ?? [];
    const old = list.find((r) => r.emoji === emoji);
    if (!!old?.by.includes(by) === on) return false;
    if (on && !old && list.length >= MAX_REACTIONS) return false;
    const next = old ? list.map((r) => (r === old ? { emoji, by: on ? [...r.by, by] : r.by.filter((x) => x !== by) } : r)) : [...list, { emoji, by: [by] }];
    m.reactions = next.some((r) => r.by.length) ? next.filter((r) => r.by.length) : undefined;
    for (const p of this.profiles) {
      if (p.id === by || (by !== 'user' && m.author !== p.id)) continue;
      const news = (this.reactNews.get(p.id) ?? []).filter((x) => !(x.m === m && x.by === by && x.emoji === emoji));
      if (on) news.push({ m, by, emoji });
      this.reactNews.set(p.id, news.slice(-MAX_REACT_NEWS));
    }
    this.emitMessage(m, true);
    return true;
  }

  private replyTo(m: ChatMessage): ReplyTo {
    return { id: m.id, n: m.n, author: m.author, text: m.text.length > MAX_QUOTE ? m.text.slice(0, MAX_QUOTE) + '…' : m.text };
  }

  /**
   * Does what the "/react" and "/reply" lines of a finished answer say, and takes them out of it. `answered` is the
   * message it answers, for a reaction that names none. Numbers of messages that aren't there are passed over.
   */
  private applyDirectives(msg: ChatMessage, answered?: ChatMessage): void {
    const d = directives(msg.text);
    if (!d.reacts.length && d.reply === undefined) return;
    msg.text = d.text;
    const find = (n?: number) => {
      const m = n === undefined ? answered : this.messages.find((x) => x.n === n);
      return m && m !== msg && m.kind !== 'system' ? m : undefined;
    };
    const target = d.reply === undefined ? undefined : find(d.reply);
    if (target) msg.reply = this.replyTo(target);
    const given = d.reacts.slice(0, MAX_GIVEN);
    for (const r of given) {
      const m = find(r.to);
      if (m && m.author !== msg.author) this.setReaction(m, msg.author, r.emoji, true);
    }
    if (!msg.text.trim() && given.length) msg.reacted = [...new Set(given.map((r) => r.emoji))];
  }

  // ---------------------------------------------------------------- profiles & settings

  enabledProfiles(): AgentProfile[] {
    return this.profiles.filter((p) => p.enabled);
  }

  private profile(id: string): AgentProfile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  /**
   * Agents whose running session these profiles would end, and those whose only change is the model (switched on the
   * running session when the driver can).
   */
  private changedAgents(profiles: AgentProfile[]): { restart: string[]; model: string[] } {
    const out = { restart: [] as string[], model: [] as string[] };
    for (const [id, d] of this.drivers) {
      const now = profiles.find((p) => p.id === id);
      const old = this.profile(id);
      if (!now || !now.enabled || !old) out.restart.push(id);
      else if (processKey(now) === processKey(old)) continue;
      else if (d.setModel && processKey({ ...now, model: undefined }) === processKey({ ...old, model: undefined })) out.model.push(id);
      else out.restart.push(id);
    }
    return out;
  }

  /** Throws when saving these profiles would change the session of an agent that is answering right now. */
  checkProfiles(profiles: AgentProfile[]): void {
    const c = this.changedAgents(profiles);
    const busy = [...c.restart, ...c.model].find((id) => this.active === id || this.asking?.to === id || this.asking?.from === id);
    if (busy) throw new Error(`${this.profile(busy)?.name ?? busy}이(가) 답하는 중이라 실행 설정을 바꿀 수 없어요. 끝나거나 중단한 뒤에 저장해 주세요.`);
  }

  async updateProfiles(profiles: AgentProfile[]): Promise<void> {
    this.checkProfiles(profiles);
    const { restart, model } = this.changedAgents(profiles);
    // What was allowed was for the program that asked.
    for (const old of this.profiles) {
      const now = profiles.find((p) => p.id === old.id);
      if (!now?.enabled || processKey({ ...now, model: undefined }) !== processKey({ ...old, model: undefined })) this.forgetAllowed(old.id);
    }
    this.profiles = profiles;
    const changed = [...restart];
    for (const id of model) {
      const d = this.drivers.get(id)!;
      const ok = await d.setModel!(profiles.find((p) => p.id === id)!.model).catch(() => false);
      if (!ok) changed.push(id);
    }
    for (const id of changed) {
      const d = this.drivers.get(id)!;
      this.drivers.delete(id);
      // The new process remembers nothing: its first turn gets the recent conversation again.
      this.resetSession(id);
      await d.dispose();
    }
    for (const p of profiles) if (!this.cursor.has(p.id)) this.resetSession(p.id, this.messages.length);
    // The first AI connected with the project already open edits, as the first one on does in a new project.
    const first = profiles.find((p) => p.enabled);
    if (!this.hadAgents && first && !this.settings.executorIds.length) this.updateSettings({ executorIds: [first.id] });
    this.hadAgents ||= !!first;
    // Tasks still waiting for an agent that is gone now end here.
    this.startQueuedTasks();
  }

  updateSettings(patch: Partial<RoomSettings>): RoomSettings {
    if (patch.hooks !== undefined) patch = { ...patch, hooks: cleanHooks(patch.hooks) };
    if (patch.schedules !== undefined) patch = { ...patch, schedules: cleanSchedules(patch.schedules, this.settings.schedules ?? [], this.now()) };
    const leading = this.turn?.leads && this.active && this.roleOf(this.active);
    this.settings = { ...this.settings, ...patch };
    // Made an advisor while it answers: what it asked is refused now, and it goes on in the mode of its new role.
    if (leading && this.roleOf(this.active!) !== leading) {
      const id = this.active!;
      if (leading === 'leader') this.dropPermissions((p) => p.agentId === id && !p.taskId, true), this.endRunning(id);
      void this.activeDriver?.setRole(this.roleOf(id)).catch(() => undefined);
    }
    this.emit({ type: 'settings', settings: this.settings });
    this.schedulePersist();
    return this.settings;
  }

  leaderId(): string | undefined {
    const enabled = this.enabledProfiles();
    if (this.settings.leaderId && enabled.some((p) => p.id === this.settings.leaderId)) return this.settings.leaderId;
    return enabled[0]?.id;
  }

  roleOf(agentId: string): Role {
    if (this.settings.mode === 'chat') return this.settings.executorIds.includes(agentId) ? 'leader' : 'advisor';
    return agentId === this.leaderId() ? 'leader' : 'advisor';
  }

  // ---------------------------------------------------------------- user input

  parseMentions(text: string, allowAll: boolean): string[] {
    const ids = new Map(this.enabledProfiles().map((p) => [p.id.toLowerCase(), p.id]));
    const out: string[] = [];
    // The Korean ones end by themselves, since what follows is usually a particle ("@모두에게").
    const re = /(^|[^\w@])@(모두|전원|[A-Za-z0-9][A-Za-z0-9_-]*)/g;
    let m: RegExpExecArray | null;
    const clean = stripCode(text);
    while ((m = re.exec(clean))) {
      const key = m[2].toLowerCase();
      if (allowAll && EVERYONE.has(key)) {
        for (const p of this.enabledProfiles()) if (!out.includes(p.id)) out.push(p.id);
        continue;
      }
      const id = ids.get(key);
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  }

  /**
   * Lines like "/task @agent description" create parallel tasks. Several names ("/task @a @b ...", or @all / @모두 / @전원) give
   * the same work to each of them; only leading names of enabled agents count, so a description may start with a mention.
   */
  private parseTasks(text: string): { tasks: TaskProposal['items']; chat: string } {
    const tasks: TaskProposal['items'] = [];
    const enabled = this.enabledProfiles();
    const ids = new Map(enabled.map((p) => [p.id.toLowerCase(), p.id]));
    // Leave fenced examples alone. Read each command from the original line so inline code stays in the
    // description, then remove that whole line from the text used for routing ordinary chat mentions.
    const chat = text.replace(/```[\s\S]*?```|^[ \t]*\/task[ \t]+(@.*)$/gim, (line: string, args?: string) => {
      if (!args) return line;
      let rest = args;
      const agentIds: string[] = [];
      for (let a = /^@([A-Za-z0-9_-]+|모두|전원)\s+/i.exec(rest); a; a = /^@([A-Za-z0-9_-]+|모두|전원)\s+/i.exec(rest)) {
        const key = a[1].toLowerCase();
        const add = EVERYONE.has(key) ? enabled.map((p) => p.id) : ids.has(key) ? [ids.get(key)!] : [];
        if (!add.length) break;
        for (const id of add) if (!agentIds.includes(id)) agentIds.push(id);
        rest = rest.slice(a[0].length);
      }
      if (agentIds.length && rest.trim()) tasks.push({ agentIds, description: rest.trim() });
      return '';
    });
    return { tasks, chat };
  }

  postUser(text: string, attachments?: Attachment[], replyTo?: string): void {
    let trimmed = text.trim();
    if (!trimmed && !attachments?.length) return;
    if (!trimmed) trimmed = '(이미지)';
    const target = replyTo ? this.messages.find((m) => m.id === replyTo && m.kind !== 'system') : undefined;
    if (replyTo && !target) throw new Error('답장할 메시지가 대화에 없어요. 답장을 취소하고 보내 주세요.');
    this.roundUser = this.addMessage({
      author: 'user',
      kind: 'text',
      text: trimmed,
      attachments: attachments?.length ? attachments : undefined,
      reply: target && this.replyTo(target),
    });
    this.reviewsLeft = MAX_REVIEWS;

    const { tasks, chat } = this.parseTasks(trimmed);
    for (const t of tasks) void this.createTasks(t.agentIds, t.description, 'user');
    if (!chat.trim()) return;

    const enabled = this.enabledProfiles();
    if (!enabled.length) {
      this.system('켜진 에이전트가 없어요. 왼쪽 에이전트 목록의 「AI 연결」에서 쓸 AI를 연결해 주세요.');
      return;
    }
    let recipients = this.parseMentions(chat, true);
    // A reply to an agent's message is for that agent, whatever the mode.
    if (!recipients.length && target && enabled.some((p) => p.id === target.author)) recipients = [target.author];
    if (!recipients.length) {
      if (this.settings.mode === 'chat') recipients = enabled.map((p) => p.id);
      else recipients = [this.leaderId()!];
    }
    this.hopsLeft = this.settings.maxHops;
    for (const id of recipients) this.enqueue({ agentId: id, askedBy: 'user' });
    void this.pump();
  }

  /** A turn of this agent is waiting; reviews are separate turns and counted apart. */
  private queued(agentId: string, review = false): boolean {
    return this.queue.some((q) => q.agentId === agentId && !!q.review === review);
  }

  private enqueue(item: QueueItem): boolean {
    if (this.queued(item.agentId, !!item.review)) return false;
    this.queue.push(item);
    this.emitStatus();
    return true;
  }

  stop(): void {
    this.turn?.stop();
    const dropped = this.queue.length;
    this.queue = [];
    void this.activeDriver?.cancel();
    this.askAbort?.abort();
    void this.askDriver?.cancel();
    // A parallel task's card stays: the task goes on, and without an answer it would do its work without that command.
    this.dropPermissions((p) => !p.taskId);
    this.emitStatus();
    if (this.active || dropped) this.system('중단했어요.');
  }

  /**
   * One question to an agent outside the conversation (a commit message draft, a summary): read-only, its answer comes
   * back here instead of the room, and the agent's place in the room's messages doesn't move. Only when the room is idle;
   * messages posted meanwhile wait and go out after it. ■ 중단 stops it.
   */
  async oneOff(agentId: string, text: string): Promise<string> {
    const profile = this.profile(agentId);
    if (!profile || !profile.enabled) throw new Error('켜진 에이전트를 골라 주세요');
    if (this.turnRunning() || this.pumping) throw new Error('에이전트가 답하는 중이에요. 끝나거나 ■ 중단한 뒤에 해 주세요.');
    const driver = this.mainDriver(profile);
    const turn = newTurn();
    this.turn = turn;
    this.pumping = true;
    this.active = profile.id;
    this.activeDriver = driver;
    this.emitStatus();
    let out = '';
    try {
      await Promise.race([driver.start(), turn.wake]);
      if (turn.stopped) throw new Error('중단했어요');
      this.syncSession(profile.id, driver);
      await Promise.race([driver.setRole('advisor'), turn.wake]);
      if (turn.stopped) throw new Error('중단했어요');
      const r = await driver.prompt(
        `[Ai-De의 따로 묻는 요청] 대화방과 상관없는 일회성 요청이야. 파일을 고치거나 명령을 실행하지 말고, 요청한 결과만 답해. 이 답은 대화방에 올라가지 않아.\n\n${text}`,
        {
          onText: (c) => (out += c),
          onTool: () => undefined,
          onPermission: (ask) => this.decidePermission(profile, 'advisor', ask),
        },
      );
      if (turn.stopped || r.stopReason === 'cancelled') throw new Error('중단했어요');
      return directives(out).text.trim();
    } finally {
      this.active = undefined;
      this.activeDriver = undefined;
      this.pumping = false;
      this.emitStatus();
      if (this.queue.length) void this.pump();
    }
  }

  /** The conversation as agents read it (unshared notices left out), its newest part within maxChars. */
  transcript(maxChars: number): string {
    let out = '';
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.streaming || m.reacted || (m.kind === 'system' && !m.share)) continue;
      // Its number means nothing outside this conversation.
      const l = this.line(m).replace(/^\[m\d+\] /, '');
      if (out.length + l.length > maxChars) {
        out = `(앞부분 ${i + 1}개 메시지는 길이 때문에 뺐어)\n\n` + out;
        break;
      }
      out = l + out;
    }
    return out;
  }

  /** A notice every agent reads with its next prompt (a summary of the conversation this one continues). */
  postSharedNote(text: string): void {
    this.system(text, true);
  }

  /** Ends every agent session so the next turn starts a fresh one (e.g. after MCP servers change). Idle only. */
  async restartAgents(): Promise<boolean> {
    if (this.isBusy()) return false;
    for (const [, d] of this.drivers) await d.dispose();
    this.drivers.clear();
    for (const p of this.profiles) this.resetSession(p.id);
    this.allowed.clear();
    return true;
  }

  /** The agent's next session starts over: what it had already seen comes back once as history (the last few messages). */
  private resetSession(id: string, seen = Math.max(this.cursor.get(id) ?? this.messages.length, this.historyEnd.get(id) ?? 0)): void {
    this.introduced.delete(id);
    this.insSeen.delete(id);
    this.sessionMark.delete(id);
    this.historyEnd.set(id, seen);
    // Rewind for context only. A second restart before the next turn must keep the same history boundary.
    this.cursor.set(id, Math.max(0, seen - RECENT_CONTEXT));
  }

  /** Call after the driver started: a new session (crash, kill after a stop, new process) gets introduced again. */
  private syncSession(id: string, driver: AgentDriver): void {
    this.opts.onDriverStarted?.(id, driver);
    const key = driver.sessionKey?.() ?? '';
    const mark = this.sessionMark.get(id);
    if (mark && (mark.driver !== driver || mark.key !== key)) this.resetSession(id);
    this.sessionMark.set(id, { driver, key });
  }

  /** Plan and usage reports of a streaming agent message. */
  private progressEvents(msg: ChatMessage): Pick<DriverEvents, 'onPlan' | 'onUsage' | 'onImage'> {
    return {
      onImage: (data) => {
        try {
          return this.opts.saveImage?.(data);
        } catch {
          return undefined;
        }
      },
      onPlan: (entries) => {
        msg.plan = entries.length ? entries : undefined;
        this.emitMessage(msg);
      },
      onUsage: (u) => {
        msg.usage = { ...msg.usage, ...u };
        this.emitMessage(msg);
      },
    };
  }

  /** True while a turn runs, turns are queued or a task is running. */
  isBusy(): boolean {
    // mergeDepth: an after-merge command still waiting its turn has no stage on its (merged) task yet.
    return (
      this.turnRunning() ||
      this.pendingCreations > 0 ||
      this.taskRuns.size > 0 ||
      this.discarding.size > 0 ||
      this.mergeDepth > 0 ||
      this.tasks.some((t) => t.status === 'running' || t.status === 'queued' || !!t.stage)
    );
  }

  /** A main-room turn runs or waits (parallel tasks work in their own folders and don't count). */
  private turnRunning(): boolean {
    return !!this.active || this.queue.length > 0 || !!this.asking;
  }

  async clear(): Promise<void> {
    this.stop();
    for (const [, d] of this.drivers) await d.dispose();
    this.drivers.clear();
    this.messages = [];
    this.reactNews.clear();
    this.sent.clear();
    this.allowed.clear();
    for (const p of this.profiles) this.resetSession(p.id, 0);
    this.emit({ type: 'messages-reset', messages: [] });
    this.schedulePersist();
  }

  /** Takes back cards nobody has to answer any more: refused, or left without an answer. */
  private dropPermissions(which: (p: PermissionRequestInfo) => boolean, refuse = false): void {
    const gone = [...this.permissions].filter(([, p]) => which(p.info));
    if (!gone.length) return;
    for (const [id, p] of gone) {
      this.permissions.delete(id);
      p.resolve((refuse && p.info.options.find((o) => o.kind === 'reject_once')?.optionId) || null);
    }
    this.emitPermissions();
  }

  /** "Always allow" ends for an agent, or for its one task. */
  private forgetAllowed(agentId: string, taskId?: string): void {
    const who = taskId === undefined ? `${agentId}\0` : `${agentId}\0${taskId}\0`;
    for (const k of this.allowed) if (k.startsWith(who)) this.allowed.delete(k);
  }

  /** "Until this answer ends" ends. */
  private endRunning(agentId: string): void {
    const run = runKey(agentId);
    for (const k of this.allowed) if (k.startsWith(run)) this.allowed.delete(k);
  }

  answerPermission(id: string, optionId: string | null): void {
    const p = this.permissions.get(id);
    if (!p || (optionId !== null && !p.info.options.some((o) => o.optionId === optionId))) return;
    this.permissions.delete(id);
    p.resolve(optionId);
    this.emitPermissions();
  }

  // ---------------------------------------------------------------- turns

  private mainDriver(profile: AgentProfile): AgentDriver {
    let d = this.drivers.get(profile.id);
    if (!d) {
      d = this.opts.createDriver(profile, this.projectDir, (line) => this.emit({ type: 'agent-log', agentId: profile.id, line }));
      this.drivers.set(profile.id, d);
    }
    return d;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length) {
        const item = this.queue.shift()!;
        const from = Date.now();
        this.opts.note?.('차례', `@${item.agentId} 시작${item.review ? ' (자동 리뷰)' : ''}`);
        this.turnEnd = '';
        await this.runTurn(item);
        this.opts.note?.('차례', `@${item.agentId} 끝 ${((Date.now() - from) / 1000).toFixed(1)}초 ${this.turnEnd || (this.turn?.stopped ? '중단됨' : '')}`.trimEnd());
      }
    } finally {
      this.pumping = false;
      this.active = undefined;
      this.activeDriver = undefined;
      this.emitStatus();
    }
  }

  /** What the agent hasn't seen: history (answered before its session started) and fresh messages. */
  private collectDelta(agentId: string): { history: ChatMessage[]; fresh: ChatMessage[] } {
    const from = this.cursor.get(agentId) ?? 0;
    const end = this.historyEnd.get(agentId) ?? 0;
    const history: ChatMessage[] = [];
    const fresh: ChatMessage[] = [];
    for (let i = from; i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m.streaming || m.kind === 'error' || m.reacted) continue;
      if (m.kind === 'system' && !m.share) continue;
      if (m.taskId && m.author !== 'user') continue; // task progress lives in its own worktree session
      if (i < end) history.push(m);
      else if (m.author !== agentId && m.askedBy !== agentId) fresh.push(m); // an answer to its own question came back as the tool result
    }
    return { history, fresh };
  }

  private label(author: string): string {
    if (author === 'user') return '@user (사용자)';
    if (author.startsWith(SCHEDULE_AUTHOR)) {
      const s = this.settings.schedules?.find((x) => x.id === author.slice(SCHEDULE_AUTHOR.length));
      return `[예약 실행${s ? `: ${s.name}` : ''}]`;
    }
    if (author === 'system') return '[Ai-De]';
    const p = this.profile(author);
    return p ? `@${p.id} (${p.name})` : `@${author}`;
  }

  /** One transcript line for a prompt, with its number and what kind of message it is. */
  private line(m: ChatMessage, self?: string): string {
    const who = `[m${m.n}] ${m.author === self ? `@${self} (너)` : this.label(m.author)}`;
    const q = m.question ? (m.question.length > 200 ? m.question.slice(0, 200) + '…' : m.question) : '';
    const tag = m.askedBy
      ? ` [@${m.askedBy}의 질문 "${q}"에 대한 답]`
      : m.review
        ? ` [자동 리뷰. @${m.review.authorId}는 필요하면 고치기만 하고, 리뷰어에게 @로 따로 답하지 않아도 돼]`
        : '';
    const to = m.reply ? ` [${this.quoted(m.reply, self)}에 답장]` : '';
    const emoji = m.reactions?.length ? `\n(리액션: ${m.reactions.map((r) => `${r.emoji} ${r.by.map((x) => '@' + x).join(', ')}`).join(' · ')})` : '';
    const files = (m.attachments ?? []).map((a) => `\n[첨부 이미지 ${a.name}: ${this.opts.attachmentPath?.(a.id) ?? a.id}]`).join('');
    return `${who}${tag}${to}: ${m.text}${files}${emoji}\n\n`;
  }

  /** A message named within another one: its number, whose it is and how it begins. */
  private quoted(m: { n?: number; author: string; text: string }, self?: string, max = MAX_QUOTE): string {
    const t = m.text.replace(/\s+/g, ' ').trim();
    return `m${m.n} ${m.author === self ? '네' : `@${m.author}의`} 메시지 "${t.length > max ? t.slice(0, max) + '…' : t}"`;
  }

  /** Reactions the agent hasn't heard of, to messages that aren't in this prompt (those show them themselves). */
  private reactionNews(agentId: string, shown: ChatMessage[]): string {
    const news = (this.reactNews.get(agentId) ?? []).filter((x) => !shown.includes(x.m) && x.m.reactions?.some((r) => r.emoji === x.emoji && r.by.includes(x.by)));
    if (!news.length) return '';
    const lines = new Map<string, string[]>();
    for (const x of news) {
      const at = `- ${this.label(x.by)}: ${this.quoted(x.m, agentId, 80)}에`;
      lines.set(at, [...(lines.get(at) ?? []), x.emoji]);
    }
    return `[새 리액션] 참고만 해. 여기에 따로 답하지 않아도 돼.\n${[...lines].map(([at, e]) => `${at} ${e.join(' ')}\n`).join('')}`;
  }

  /** The images of the messages a prompt carries as new, newest last, within the limits. */
  private imagesOf(messages: ChatMessage[]): PromptImage[] {
    const out: PromptImage[] = [];
    let bytes = 0;
    const all = messages.flatMap((m) => m.attachments ?? []).slice(-MAX_PROMPT_IMAGES);
    for (const a of all) {
      const file = this.opts.attachmentPath?.(a.id);
      if (!file) continue;
      try {
        const buf = readFileSync(file);
        if (bytes + buf.length > MAX_PROMPT_IMAGE_BYTES) break;
        bytes += buf.length;
        out.push({ name: a.name, mime: a.mime, data: buf.toString('base64'), path: file });
      } catch {
        /* deleted: the text still names it */
      }
    }
    return out;
  }

  private roleText(role: Role, profile: AgentProfile): string {
    const others = this.enabledProfiles().filter((p) => p.id !== profile.id);
    const advisors = others.map((p) => '@' + p.id).join(', ') || '(없음)';
    if (role === 'advisor') {
      return '역할: 자문. 파일을 수정하거나 명령을 실행하지 마. 코드를 읽고 의견, 리뷰, 대안을 내.';
    }
    if (role === 'worker') {
      return '역할: 작업자. 지정된 작업 폴더(별도 git worktree)에서만 파일을 수정하고 명령을 실행해.';
    }
    let t = `역할: 리더(실행 담당). 작업 폴더의 파일을 수정하고 명령을 실행할 수 있어. 다른 에이전트(${advisors})에게 의견이 필요하면 @이름 으로 물어. 그 답은 다음 차례에 전달돼.`;
    if (this.settings.mode === 'parallel' && this.gitRepo) {
      t += ' 나눠서 동시에 할 일이 있으면 줄 맨 앞에 `/task @에이전트 작업 내용` 형식으로 써. 그 에이전트가 별도 브랜치(git worktree)에서 작업하고 결과가 방에 보고돼. 같은 일을 여러 에이전트에게 따로 시켜 비교하려면 `/task @a @b 작업 내용`.';
      if (this.settings.taskApproval) t += ' 이 작업들은 사용자가 계획을 보고 승인한 뒤에 시작돼. 한 번에 필요한 작업을 모두 적어.';
    }
    return t;
  }

  private instructionsFor(profile: AgentProfile): string {
    try {
      return this.opts.instructions?.(profile)?.trim() ?? '';
    } catch {
      return '';
    }
  }

  private preamble(profile: AgentProfile, role: Role, cwd: string, instructions = ''): string {
    const people = ['@user (사용자)', ...this.enabledProfiles().map((p) => `@${p.id} (${p.name}${p.id === profile.id ? ', 너' : ''})`)].join(', ');
    return [
      '[Ai-De 안내]',
      `너는 Ai-De 대화방의 참가자 "${profile.name}"(호출 이름 @${profile.id})야. 이 방에는 사용자와 여러 AI 에이전트가 함께 있어.`,
      `참가자: ${people}`,
      `작업 폴더: ${cwd}`,
      '규칙:',
      '- 대화방의 새 메시지는 [대화방 새 메시지] 블록으로 전달되고, 네 답은 그대로 방에 올라가.',
      '- 특정 에이전트에게 말을 걸거나 의견을 물을 때만 @이름 을 써(예: @gemini). 그냥 언급할 때는 @ 없이 이름만 써. @를 쓰면 그 에이전트 차례가 돼.',
      '- 답은 짧고 핵심만, 사용자가 쓰는 언어로 해.',
      '- 명령을 실행할 때 설명(description)을 적을 수 있으면, 무엇을 하려는 명령인지 사용자가 쓰는 언어로 짧고 쉽게 적어. 사용자는 그 글을 보고 허락할지 정해.',
      ...(cwd === this.projectDir && this.opts.canAsk?.(profile) && this.enabledProfiles().length > 1
        ? ['- 작업하다가 다른 에이전트의 의견이 바로 필요하면 ai-de MCP 서버의 ask_agent 도구로 물어봐. 답이 도구 결과로 바로 와서 턴을 끝내지 않고 이어 갈 수 있어. 짧은 확인용이고, 긴 논의는 @이름 으로 해.']
        : []),
      ...(cwd === this.projectDir
        ? [
            '- 메시지 앞의 [m12] 같은 표시는 메시지 번호야. 답에 `/react m12 👍` 한 줄을 따로 쓰면 그 메시지에 이모지로 반응하고, `/reply m12` 한 줄을 쓰면 네 답이 그 메시지에 대한 답장으로 보여. 이 줄은 방에 글로 나오지 않아.',
            '- 리액션은 공감, 동의, 확인처럼 글로 쓸 것까지는 없을 때 가끔 써. 덧붙일 말이 없으면 리액션만 남겨도 돼. 질문이나 할 일에는 꼭 글로 답해. 리액션은 누구의 차례도 시작하지 않아.',
          ]
        : []),
      this.roleText(role, profile),
      '[안내 끝]',
      ...(instructions ? [instructions] : []),
      '',
    ].join('\n');
  }

  private buildPrompt(
    profile: AgentProfile,
    role: Role,
    { history, fresh: delta }: { history: ChatMessage[]; fresh: ChatMessage[] },
    extra = '',
    reference = false,
  ): string {
    let out = '';
    const ins = this.instructionsFor(profile);
    if (!this.introduced.has(profile.id)) {
      out += this.preamble(profile, role, this.projectDir, ins);
      this.introduced.add(profile.id);
    } else if ((this.insSeen.get(profile.id) ?? '') !== ins) {
      out += ins ? `[지침이 바뀌었어. 이제부터 아래 지침을 따라]\n${ins}\n` : '[사용자가 지침을 모두 지웠어. 이전 지침은 더 이상 따르지 않아도 돼]\n';
    }
    this.insSeen.set(profile.id, ins);
    if (history.length) {
      out += '[이전 대화 기록] 네 세션이 새로 시작돼서 참고로 주는 거야. 이미 답이 끝난 내용이니 여기에 다시 답하지 마.\n';
      for (const m of history) out += this.line(m, profile.id);
      out += '[기록 끝]\n';
    }
    if (reference) {
      if (delta.length) {
        out += '[참고: 대화방 최근 메시지] 맥락용이야. 여기에 답하지 마. 네 차례가 오면 다시 전달될 수 있어.\n';
        for (const m of delta) out += this.line(m, profile.id);
        out += '[참고 끝]\n';
      }
    } else {
      out += '[대화방 새 메시지]\n';
      if (!delta.length) out += '(새 메시지 없음)\n';
      for (const m of delta) out += this.line(m, profile.id);
      out += '[끝]\n';
      out += this.reactionNews(profile.id, [...history, ...delta]);
    }
    if (extra) out += extra;
    out += `(지금 네 역할: ${role === 'leader' ? '리더/실행 담당' : role === 'advisor' ? '자문 - 수정 금지' : '작업자'})`;
    return out;
  }

  /** How the last turn went, for the log. */
  private turnEnd = '';

  private async runTurn(item: QueueItem): Promise<void> {
    const profile = this.profile(item.agentId);
    if (!profile || !profile.enabled) return;
    // A reviewer only reads, whatever its usual role.
    const role: Role = item.review ? 'advisor' : this.roleOf(profile.id);
    const driver = this.mainDriver(profile);
    const turn = newTurn();
    turn.leads = role === 'leader';
    // An advisor's turn stays one; a leader's may become an advisor's (updateSettings).
    const roleNow = (): Role => (turn.leads ? this.roleOf(profile.id) : role);
    this.turn = turn;
    this.active = profile.id;
    this.activeDriver = driver;
    this.emitStatus();
    const before = await this.snap(`@${profile.id} 차례 전`);
    if (before && this.roundUser && !this.roundUser.checkpoint) {
      this.roundUser.checkpoint = before;
      this.emitMessage(this.roundUser, true);
    }
    if (turn.stopped) return;
    // Start the session before writing the prompt: a new one (after a crash, a kill or a settings change) needs the
    // introduction and recent history again. A stop during a slow start ends the turn before anything is sent.
    let startError: unknown;
    try {
      await Promise.race([driver.start(), turn.wake]);
      if (!turn.stopped) {
        this.syncSession(profile.id, driver);
        await Promise.race([driver.setRole(roleNow()), turn.wake]);
      }
    } catch (e) {
      startError = e;
    }
    if (turn.stopped) return;
    const extra = item.review ? await this.reviewBlock(item.review).catch((e) => `[자동 리뷰 요청] 변경 내용을 읽지 못했어 (${e?.message ?? e}). 리뷰는 건너뛰어도 돼.\n`) : '';
    if (turn.stopped) return;
    const delta = this.collectDelta(profile.id);
    const intro = { was: this.introduced.has(profile.id), ins: this.insSeen.get(profile.id) };
    // A review is an extra turn: the room's new messages are context only and stay unread for the reviewer's own turn.
    const prompt = item.review
      ? this.buildPrompt(profile, role, { history: [], fresh: delta.fresh.slice(-8) }, extra, true)
      : this.buildPrompt(profile, roleNow(), delta, extra);
    const told = item.review ? [] : (this.reactNews.get(profile.id) ?? []);
    // Images go with the messages they came in; history and reference-only messages carry just the file path.
    const images = item.review ? [] : this.imagesOf(delta.fresh);
    const msg = this.addMessage({
      author: profile.id,
      kind: 'text',
      text: '',
      streaming: true,
      review: item.review ? { authorId: item.review.authorId, taskId: item.review.taskId } : undefined,
    });
    let failed = false;
    let notSent = !!startError;
    let ended = '';
    try {
      if (startError) throw startError;
      const r = await driver.prompt(prompt, {
        onText: (c) => {
          msg.text += c;
          this.emitMessage(msg);
        },
        onThought: (c) => {
          msg.thought = (msg.thought ?? '') + c;
          this.emitMessage(msg);
        },
        onTool: (t, d) => {
          this.trackTool(msg, t, d);
          this.checkAdvisorTool(profile, roleNow(), t);
          this.emitMessage(msg);
        },
        ...this.progressEvents(msg),
        onPermission: (ask) => this.decidePermission(profile, roleNow(), ask),
      }, images.length ? { images } : undefined);
      notSent = !!r.notSent;
      ended = r.stopReason;
    } catch (e: any) {
      failed = true;
      this.turnEnd = `실패: ${logLine(e)}`;
      // Refused before it went out (mode not set, busy): the agent still has to get these messages.
      if (e?.notSent) notSent = true;
      msg.kind = 'error';
      msg.text = (msg.text ? msg.text + '\n\n' : '') + `오류: ${e?.message ?? e}`;
    } finally {
      msg.streaming = false;
      msg.doneTs = Date.now();
      if (!failed) this.turnEnd = `${turn.stopped ? '중단됨' : ended} · 도구 ${msg.tools?.length ?? 0}개 · 답 ${msg.text.length}자`;
      if (!failed) this.applyDirectives(msg, item.review ? undefined : (delta.fresh.findLast((m) => m.author === item.askedBy) ?? delta.fresh.at(-1)));
      // Cancelled without a stop: some agents end their turn when a request is refused.
      if (!msg.text.trim() && !msg.reacted) msg.text = turn.stopped ? '(중단됨)' : ended === 'cancelled' ? '(요청이 거부돼서 여기서 멈췄어요. 대신 어떻게 할지 알려 주세요.)' : '(빈 응답)';
      this.emitMessage(msg, true);
      if (notSent) {
        // The agent never got this prompt: its next one must still carry the introduction and these messages.
        if (!intro.was) this.introduced.delete(profile.id);
        if (intro.ins === undefined) this.insSeen.delete(profile.id);
        else this.insSeen.set(profile.id, intro.ins);
      } else if (!item.review) {
        // Where the message is now: the transcript may have been trimmed or cleared during the turn.
        const at = this.messages.indexOf(msg);
        if (at >= 0) this.cursor.set(profile.id, at + 1);
        this.reactNews.set(profile.id, (this.reactNews.get(profile.id) ?? []).filter((x) => !told.includes(x)));
      }
    }
    // Nothing it asked outlives the turn: a card would have nobody to answer, a question would hold the other agent's session.
    this.dropPermissions((p) => p.agentId === profile.id && !p.taskId);
    this.endRunning(profile.id);
    await this.endAsk(profile.id);
    // Record what the turn changed on disk, even when it failed or was stopped, so it can be undone.
    const after = before ? await this.snap(`@${profile.id} 차례 뒤`) : null;
    if (before && after && before !== after) {
      try {
        const changes = await this.opts.checkpoints!.changes(before, after);
        if (changes.length) {
          const lines = await this.opts.checkpoints!.lineStat(before, after).catch(() => undefined);
          msg.files = { before, after, changes: changes.slice(0, MAX_LISTED), total: changes.length, ...lines };
          this.emitMessage(msg, true);
        }
      } catch {
        /* the files stay, only the list is missing */
      }
    }
    if (failed || turn.stopped) return;
    if (msg.files && this.settings.autoReview && !item.review) this.enqueueReview({ authorId: profile.id, before: msg.files.before, after: msg.files.after });
    this.route(profile, roleNow(), msg.text, item, msg);
  }

  // ---------------------------------------------------------------- checkpoints

  private async snap(label: string): Promise<string | null> {
    const cp = this.opts.checkpoints;
    if (!cp) return null;
    const r = await cp.take(label);
    if (cp.disabled) {
      if (!this.cpNoted) {
        this.cpNoted = true;
        this.system(`이 프로젝트에서는 턴 되돌리기를 껐어요: ${cp.disabled}`);
      }
      return r.id;
    }
    if (!r.id) {
      // Once per run of failures, so a broken store doesn't flood the room.
      if (!this.snapFailed) this.opts.note?.('주의', `되돌리기 지점을 만들지 못했어요: ${r.error ?? '알 수 없는 오류'}`);
      if (!this.snapFailed) this.system(`되돌리기 지점을 만들지 못해서 이번 차례는 되돌릴 수 없어요: ${r.error ?? '알 수 없는 오류'}`);
      this.snapFailed = true;
      return null;
    }
    this.snapFailed = false;
    const locked = r.skipped.join('\n');
    if (locked && locked !== this.lockedNoted) {
      const names = r.skipped.slice(0, 5).join(', ') + (r.skipped.length > 5 ? ` 외 ${r.skipped.length - 5}개` : '');
      this.system(`다른 프로그램이 쓰고 있는 파일은 되돌리기 지점에 저장하지 못했어요: ${names}. 되돌릴 때 이 파일들은 건드리지 않아요.`);
    }
    this.lockedNoted = locked;
    return r.id;
  }

  private filesTurn: Promise<unknown> = Promise.resolve();
  /** One at a time: a restore, and each change the user makes to the project's files in the app. */
  changeFiles<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.filesTurn.then(fn, fn);
    this.filesTurn = run.catch(() => undefined);
    return run;
  }

  private requireCheckpoints(): Checkpoints {
    const cp = this.opts.checkpoints;
    if (!cp) throw new Error('되돌리기 저장소가 없어요');
    if (cp.disabled) throw new Error(`이 프로젝트에서는 되돌리기가 꺼져 있어요: ${cp.disabled}`);
    return cp;
  }

  /** Files that restoring this checkpoint would change. */
  checkpointPreview(id: string): Promise<{ changes: FileChange[]; kept: KeptFile[] }> {
    return this.requireCheckpoints().preview(id);
  }

  checkpointDiff(from: string, to: string): Promise<{ diff: string; truncated: boolean }> {
    return this.requireCheckpoints().diff(from, to);
  }

  /** Puts the project's files back to a checkpoint and tells the agents which files changed. */
  async checkpointRestore(id: string): Promise<{ total: number; failed: number }> {
    if (this.turnRunning()) throw new Error('에이전트가 답하는 중에는 되돌릴 수 없어요. 끝나거나 중단한 뒤에 해 주세요.');
    if (this.mergeDepth > 0) throw new Error('병합이나 병합 후 명령이 도는 중에는 되돌릴 수 없어요. 끝난 뒤에 해 주세요.');
    const cp = this.requireCheckpoints();
    // Merges wait for it, and so do files saved in the app: a change made between the backup and the restore would be
    // overwritten without being in the backup.
    const r = await this.inMergeOrder('파일 되돌리기 작업', () => this.changeFiles(() => cp.restore(id)));
    const n = r.changes.length;
    const names = r.changes.slice(0, 8).map((c) => c.path).join(', ') + (n > 8 ? ` 외 ${n - 8}개` : '');
    const failed = r.failed ? `\n파일 ${r.failed}개는 되돌리지 못했어요. 파일을 쓰는 프로그램을 닫고 다시 해 주세요: ${r.errors.join('; ').slice(0, 600)}` : '';
    const left = keptNote(r.kept);
    this.addMessage({
      author: 'system',
      kind: 'system',
      share: n > 0,
      text: n
        ? `사용자가 프로젝트 파일 ${n}개를 이전 상태로 되돌렸어요: ${names}. 에이전트들은 이 파일들을 다시 읽고 작업하세요.${failed}${left}`
        : `${r.failed ? '되돌린 파일이 없어요.' : '바꿀 파일이 없었어요. 이미 그 상태예요.'}${failed}${left}`,
      files: n ? { before: r.backup, after: id, changes: r.changes.slice(0, MAX_LISTED), total: n } : undefined,
      undo: n ? r.backup : undefined,
    });
    return { total: n, failed: r.failed };
  }

  // ---------------------------------------------------------------- automatic review

  private pickReviewer(authorId: string): string | undefined {
    const others = this.enabledProfiles().filter((p) => p.id !== authorId);
    const chosen = this.settings.reviewerId ? others.find((p) => p.id === this.settings.reviewerId) : undefined;
    return (chosen ?? others[0])?.id;
  }

  /** Puts a review of the author's changes at the front of the queue. */
  private enqueueReview(review: ReviewRequest): void {
    if (this.reviewsLeft <= 0) return;
    const reviewer = this.pickReviewer(review.authorId);
    if (!reviewer) return;
    // A review is a turn of its own; a turn the reviewer already has waiting keeps its place and its purpose.
    if (this.queued(reviewer, true) || this.hopsLeft <= 0) return;
    this.hopsLeft--;
    this.queue.unshift({ agentId: reviewer, askedBy: 'review', review });
    this.reviewsLeft--;
    this.emitStatus();
  }

  private async reviewBlock(r: ReviewRequest): Promise<string> {
    const who = `@${r.authorId}`;
    let diff = '';
    let truncated = false;
    if (r.taskId) {
      const t = this.tasks.find((x) => x.id === r.taskId);
      if (t) diff = await G.diffRange(this.projectDir, t.baseCommit, t.branch);
    } else if (r.before && r.after && this.opts.checkpoints) {
      const d = await this.opts.checkpoints.diff(r.before, r.after, REVIEW_DIFF_MAX);
      diff = d.diff;
      truncated = d.truncated;
    }
    if (diff.length > REVIEW_DIFF_MAX) {
      diff = diff.slice(0, REVIEW_DIFF_MAX);
      truncated = true;
    }
    const lines = r.taskId
      ? [
          `[자동 리뷰 요청] ${who}의 병렬 작업 #${r.taskId}이 끝났어. 병합하기 전에 아래 변경을 리뷰해.`,
          '- 버그, 빠진 처리, 위험한 부분만 짧게 짚어. 요약이나 칭찬은 빼.',
          '- 문제가 없으면 "LGTM" 한 단어로만 답해.',
          '- 문제가 있으면 무엇을 고쳐야 하는지 적어. @는 쓰지 마. 사용자가 병합하기 전에 볼 거야.',
        ]
      : [
          `[자동 리뷰 요청] ${who}가 방금 파일을 바꿨어. 아래 변경을 리뷰해.`,
          '- 버그, 빠진 처리, 위험한 부분만 짧게 짚어. 요약이나 칭찬은 빼.',
          '- 문제가 없으면 "LGTM" 한 단어로만 답해.',
          `- 고쳐야 할 게 있으면 답 맨 앞에 ${who} 를 붙여. 그러면 ${who}가 고쳐.`,
        ];
    lines.push('- 파일을 고치거나 명령을 실행하지 마. 필요하면 파일을 읽기만 해.');
    if (truncated) lines.push('- 변경이 길어서 앞부분만 보여 줘. 나머지는 파일을 직접 읽어.');
    return `${lines.join('\n')}\n\`\`\`diff\n${diff || '(변경 내용을 읽지 못했어)'}\n\`\`\`\n`;
  }

  // ---------------------------------------------------------------- in-turn questions (ask_agent)

  /** For list_agents: who is in the room and what they do. */
  listAgents(callerId: string): string {
    const role: Record<Role, string> = { leader: '리더/실행 담당', advisor: '자문', worker: '작업자' };
    return this.enabledProfiles()
      .map((p) => `@${p.id} (${p.name})${p.id === callerId ? ' - 너' : ''} · 역할: ${role[this.roleOf(p.id)]}${p.driver === 'api' ? ' · API' : ''}`)
      .join('\n');
  }

  /**
   * The active agent asks another agent mid-turn. The other agent answers read-only on its own session; the answer goes
   * back as the tool result and shows in the room. One question at a time, and the one answering can't ask in turn.
   */
  async askAgent(callerId: string, targetRaw: string, question: string, signal?: AbortSignal): Promise<string> {
    const q = question.trim();
    if (!q) throw new Error('question이 비어 있어');
    if (this.active !== callerId) throw new Error('지금 대화방에서 차례인 에이전트만 물어볼 수 있어. 병렬 작업 중이거나 다른 질문에 답하는 중에는 못 해.');
    if (this.asking) throw new Error('이미 다른 에이전트에게 묻는 중이야. 답을 받은 뒤에 다시 물어봐.');
    const key = targetRaw.trim().replace(/^@/, '').toLowerCase();
    const others = this.enabledProfiles().filter((p) => p.id !== callerId);
    const target = others.find((p) => p.id.toLowerCase() === key || p.name.toLowerCase() === key);
    if (!target) throw new Error(`"${targetRaw}" 에이전트가 없거나 꺼져 있어. 물어볼 수 있는 에이전트: ${others.map((p) => p.id).join(', ') || '(없음)'}`);
    if (this.hopsLeft <= 0) throw new Error(`이번 메시지에서 에이전트끼리 주고받는 횟수 한도(${this.settings.maxHops}회)를 다 썼어.`);
    const driver = this.mainDriver(target);
    if (driver.isBusy()) throw new Error(`${target.name}은(는) 지금 다른 일을 하는 중이야.`);
    this.hopsLeft--;
    const turn = this.turn;
    const ask =
      `[질문] ${this.label(callerId)}가 자기 턴 도중에 너에게 묻고 있어. 네 답은 @${callerId}에게 바로 전달되고 대화방에도 보여.\n` +
      '- 이 질문에만 짧고 정확하게 답해.\n- 파일을 고치거나 명령을 실행하지 마. 필요하면 파일을 읽기만 해.\n- 답에 @이름 을 쓰지 마.\n' +
      `질문: ${q}\n`;
    const msg = this.addMessage({ author: target.id, kind: 'text', text: '', streaming: true, askedBy: callerId, question: q.slice(0, 2000) });
    // Ends the question: the asker gave up (bridge call closed), the user pressed stop, or the asker's turn ended.
    const ac = new AbortController();
    const onCallerAbort = () => ac.abort();
    signal?.addEventListener('abort', onCallerAbort);
    if (signal?.aborted) ac.abort();
    ac.signal.addEventListener('abort', () => void driver.cancel());
    let settle!: () => void;
    this.askSettled = new Promise<void>((r) => (settle = r));
    this.askAbort = ac;
    this.asking = { from: callerId, to: target.id };
    this.askDriver = driver;
    this.emitStatus();
    let error: string | undefined;
    let notSent = false;
    let intro: { was: boolean; ins?: string } | undefined;
    try {
      await raceAbort(driver.start(), ac.signal);
      if (!ac.signal.aborted) {
        this.syncSession(target.id, driver);
        await raceAbort(driver.setRole('advisor'), ac.signal);
      }
      if (!ac.signal.aborted) {
        intro = { was: this.introduced.has(target.id), ins: this.insSeen.get(target.id) };
        // Recent room messages as context only: the target's cursor stays, so its own turn still gets them.
        const prompt = this.buildPrompt(target, 'advisor', { history: [], fresh: this.collectDelta(target.id).fresh.slice(-8) }, ask, true);
        const r = await driver.prompt(prompt, {
          onText: (c) => {
            msg.text += c;
            this.emitMessage(msg);
          },
          onThought: (c) => {
            msg.thought = (msg.thought ?? '') + c;
            this.emitMessage(msg);
          },
          onTool: (t, d) => {
            this.trackTool(msg, t, d);
            this.checkAdvisorTool(target, 'advisor', t);
            this.emitMessage(msg);
          },
          ...this.progressEvents(msg),
          onPermission: (a) => this.decidePermission(target, 'advisor', a),
        });
        notSent = !!r.notSent;
      }
    } catch (e: any) {
      if (e?.notSent) notSent = true;
      error = String(e?.message ?? e);
      msg.kind = 'error';
      msg.text = (msg.text ? msg.text + '\n\n' : '') + `오류: ${error}`;
    } finally {
      if (notSent && intro) {
        if (!intro.was) this.introduced.delete(target.id);
        if (intro.ins === undefined) this.insSeen.delete(target.id);
        else this.insSeen.set(target.id, intro.ins);
      }
      signal?.removeEventListener('abort', onCallerAbort);
      msg.streaming = false;
      msg.doneTs = Date.now();
      const cancelled = ac.signal.aborted || !!turn?.stopped;
      if (!error) this.applyDirectives(msg);
      if (!msg.text.trim() && !msg.reacted) msg.text = cancelled ? '(중단됨)' : '(빈 응답)';
      this.emitMessage(msg, true);
      this.asking = undefined;
      this.askDriver = undefined;
      this.askAbort = undefined;
      settle();
      this.emitStatus();
    }
    if (ac.signal.aborted || turn?.stopped) throw new Error('질문이 취소됐어');
    if (error) throw new Error(`${target.name}이(가) 답하지 못했어: ${error}`);
    return msg.text.trim() || (msg.reacted ?? []).join(' ');
  }

  /** Cancels a question the agent asked and waits until the asked agent has stopped. */
  private async endAsk(askerId: string): Promise<void> {
    if (this.asking?.from !== askerId) return;
    this.askAbort?.abort();
    await this.askSettled;
  }

  private route(profile: AgentProfile, role: Role, text: string, item: QueueItem, msg?: ChatMessage): void {
    let chat = text;
    if (role === 'leader' && this.settings.mode === 'parallel') {
      const parsed = this.parseTasks(text);
      const tasks = parsed.tasks;
      chat = parsed.chat;
      // With approval on, the plan waits on the agent's message for the user to edit and approve.
      if (tasks.length && this.settings.taskApproval && msg) {
        msg.proposal = { items: tasks.map((t) => ({ agentIds: t.agentIds, description: t.description })), state: 'pending' };
        this.emitMessage(msg, true);
        this.system(`@${profile.id}가 작업 ${tasks.length}개를 제안했어요. 대화의 작업 계획 카드에서 고치고 승인하면 시작해요.`);
      } else for (const t of tasks) void this.createTasks(t.agentIds, t.description, profile.id);
    }
    // Replying to a review with "@reviewer thanks" would start a back-and-forth; a fix gets re-reviewed anyway.
    const mentions = this.parseMentions(chat, false).filter((id) => id !== profile.id && id !== item.reviewedBy);
    const targets: QueueItem[] = mentions.map((id) => ({
      agentId: id,
      askedBy: profile.id,
      reviewedBy: item.review && id === item.review.authorId ? profile.id : undefined,
    }));
    if (!targets.length && this.settings.mode !== 'chat' && role === 'advisor' && item.askedBy && item.askedBy !== 'user' && item.askedBy !== 'review') {
      // Advisor answers flow back to whoever asked.
      targets.push({ agentId: item.askedBy, askedBy: profile.id });
    }
    for (const t of targets) {
      const waiting = this.queue.find((q) => q.agentId === t.agentId && !q.review);
      if (waiting) {
        // Already called by the user ("@leader @advisor"): its answer should still come back to the agent asking now.
        if (waiting.askedBy === 'user') waiting.askedBy = t.askedBy;
        continue;
      }
      if (this.hopsLeft <= 0) {
        this.system(`에이전트끼리 주고받는 횟수 한도(${this.settings.maxHops}회)에 닿아서 멈췄어요. 이어가려면 메시지를 보내 주세요.`);
        return;
      }
      this.hopsLeft--;
      this.enqueue(t);
    }
  }

  private checkAdvisorTool(profile: AgentProfile, role: Role, t: ToolEvent): void {
    const { kind, status, title } = t;
    if (role !== 'advisor') return;
    if (t.mcpServer === BRIDGE_SERVER) return; // asking another agent is not an edit
    if (!kind || !['edit', 'delete', 'move', 'execute'].includes(kind)) return;
    if (status === 'failed' || status === 'pending') return;
    const key = `${profile.id}:${t.id}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.system(`⚠ ${profile.name}은(는) 자문 역할인데 ${kind === 'execute' ? '명령 실행' : '파일 수정'} 도구를 썼어요: ${title}`);
  }

  /**
   * What a lasting yes would cover for a request, or undefined when it can't be offered: its commands until the answer
   * (or task) ends, where a program the app doesn't know is asked about once, the edits of files in the working folder
   * (but not .git, an agent's own settings and the like), else the very same request. Commands that delete, send,
   * install and the like are asked every time. The app keeps it, and tells the agent only "this once": an agent that is
   * told "always" keeps that for its whole session, and would go on without asking as an advisor too (Grok Build and
   * Kimi Code ran commands so in their plan mode).
   */
  private standing(profile: AgentProfile, ask: PermissionAsk, read: CommandReading | undefined, taskId?: string): { keys: string[]; option: PermissionOption } | undefined {
    // Two ways to say yes, or a change of the agent's mode: a choice, not a permission.
    if (ask.kind === 'switch_mode' || ask.options.filter((o) => o.kind === 'allow_once').length !== 1) return undefined;
    if (ask.options.some((o) => o.optionId === ALWAYS) || read?.careful.length || ask.kind === 'delete') return undefined;
    if (ask.command !== undefined) {
      const run = runKey(profile.id, taskId);
      const what = taskId ? '작업' : '답';
      const odd = read?.unknown ?? [];
      return {
        keys: [run, ...odd.map((u) => `${run}\0${u}`)],
        option: {
          optionId: ALWAYS,
          name: `이 ${what}이 끝날 때까지 허용`,
          kind: 'allow_always',
          hint:
            `이 ${what}이 끝날 때까지 파일 읽기, 시험, 빌드처럼 앱이 아는 명령은 묻지 않고 실행해요.${odd.length ? ' 이 카드에 적힌 모르는 것도 다시 묻지 않아요.' : ''} ` +
            '앱이 모르는 프로그램은 처음 한 번 묻고, 파일 삭제, 밖으로 보내기, 설치처럼 조심할 명령은 매번 물어요.',
        },
      };
    }
    const who = `${profile.id}\0${taskId ?? ''}\0`;
    const until = `${taskId ? '이 작업이 끝나거나' : '새 대화를 시작하거나'} 앱을 끄면 다시 물어요. 자문일 때는 허용하지 않아요.`;
    const option = (name: string, hint: string): PermissionOption => ({ optionId: ALWAYS, name, kind: 'allow_always', hint: `${hint} ${until}` });
    if (ask.kind === 'edit') {
      const root = this.folderOf(taskId);
      if (!root || !ask.paths?.length || !ask.paths.every((p) => plainFile(root, p))) return undefined;
      return { keys: [`${who}edit`], option: option('파일 수정은 계속 허용', '이 에이전트가 작업 폴더의 파일을 고칠 때 묻지 않아요(이름이 점으로 시작하는 건 빼고요).') };
    }
    // Only where the agent offers it too. Without its details, or with them cut short, another request could look the same.
    if (!ask.options.some((o) => o.kind === 'allow_always') || !ask.raw || !ask.detail || ask.detail.length > MAX_INPUT) return undefined;
    return { keys: [who + JSON.stringify([ask.kind, ask.title, ask.detail, ask.raw, ask.paths, ask.mcpServer])], option: option('똑같은 요청은 계속 허용', '이 에이전트가 이것과 똑같은 요청을 할 때 묻지 않아요.') };
  }

  private folderOf(taskId?: string): string | undefined {
    const task = taskId ? this.tasks.find((t) => t.id === taskId) : undefined;
    return taskId ? task && taskDir(task) : this.projectDir;
  }

  /** What a card says of a request: what the agent wants, what for, and what the app found in it. */
  private cardOf(ask: PermissionAsk, read: CommandReading | undefined, taskId?: string): Omit<PermissionRequestInfo, 'id' | 'agentId' | 'options'> {
    const base = { taskId, title: ask.title, kind: ask.kind };
    const careful = !!read?.careful.length || ask.kind === 'delete';
    if (ask.command !== undefined && read)
      return { ...base, detail: ask.beside, command: ask.command, wants: read.wants, about: ask.about ?? read.summary, said: !!ask.about, facts: read.facts, careful };
    const wants = ask.mcpServer ? `${ask.mcpServer} 도구를 쓰려고 해요` : (read?.wants ?? WANTS[ask.kind ?? ''] ?? '도구를 쓰려고 해요');
    const root = this.folderOf(taskId);
    if (!root || !ask.paths?.length || !['edit', 'delete', 'move'].includes(ask.kind ?? '')) return { ...base, detail: ask.detail, wants, facts: read?.facts, careful };
    const files = [...new Set(ask.paths.map((p) => path.resolve(root, p)))];
    const names = files.map((f) => (within(root, f) && path.relative(root, f)) || f);
    const facts: PermissionFact[] = files.some((f) => !within(root, f)) ? [{ level: 'careful', text: '작업 폴더 밖이에요' }] : [];
    return { ...base, detail: ask.detail, wants, about: names.slice(0, 3).join(', ') + (names.length > 3 ? ` 외 ${names.length - 3}개` : ''), facts, careful };
  }

  private async decidePermission(profile: AgentProfile, role: Role, ask: PermissionAsk, taskId?: string): Promise<string | null> {
    // Never the agent's own "always": how far that goes is the agent's to say, so only the user can choose it.
    const allow = ask.options.find((o) => o.kind === 'allow_once');
    const reject = ask.options.find((o) => o.kind === 'reject_once') ?? ask.options.find((o) => o.kind.startsWith('reject'));
    // Ai-De's own tools (ask_agent, list_agents) only talk to the room; any role may use them.
    if (ask.mcpServer === BRIDGE_SERVER && allow) return allow.optionId;
    if (role === 'advisor') {
      this.system(`${profile.name}의 요청을 자동 거부했어요(자문 역할): ${ask.title}`);
      return reject?.optionId ?? null;
    }
    const kind = ask.kind ?? 'other';
    if (allow && ['read', 'search', 'fetch', 'think'].includes(kind)) return allow.optionId;
    if (allow && kind === 'edit' && this.settings.autoApproveEdits) return allow.optionId;
    if (allow && kind === 'execute' && this.settings.autoApproveCommands) return allow.optionId;
    const whole = ask.command ?? (kind === 'execute' && !ask.mcpServer ? (ask.detail ?? ask.title) : undefined);
    const read = whole === undefined ? undefined : readCommand(whole, this.folderOf(taskId) ?? this.projectDir, tempDirs(), ask.beside);
    const always = this.standing(profile, ask, read, taskId);
    const covered = (keys?: string[]) => !!keys && keys.every((k) => this.allowed.has(k));
    if (allow && covered(always?.keys)) return allow.optionId;
    // The agent's own "always" is left out where there is a "once" to give instead.
    const options = allow && kind !== 'switch_mode' ? ask.options.filter((o) => o.kind !== 'allow_always') : [...ask.options];
    if (always) options.splice(options.indexOf(allow!) + 1, 0, always.option);
    const id = randomUUID();
    const info: PermissionRequestInfo = { id, agentId: profile.id, ...this.cardOf(ask, read, taskId), options };
    return new Promise<string | null>((done) => {
      const resolve = (choice: string | null) => {
        if (choice !== ALWAYS || !always) return done(choice);
        for (const k of always.keys) this.allowed.add(k);
        done(allow!.optionId);
        // Others it asked at the same time that this covers too.
        for (const [other, p] of [...this.permissions]) if (covered(p.keys)) this.answerPermission(other, ALWAYS);
      };
      this.permissions.set(id, { info, resolve, keys: always?.keys });
      this.emitPermissions();
    });
  }

  // ---------------------------------------------------------------- parallel tasks

  /** One task per agent; with several agents they share a group, each on its own branch, and the user keeps one. */
  async createTasks(agentIds: string[], description: string, createdBy: string): Promise<TaskInfo[]> {
    const ids = [...new Set(agentIds)];
    if (ids.length <= 1) {
      const t = await this.createTask(ids[0] ?? '', description, createdBy);
      return t ? [t] : [];
    }
    const group = shortId();
    const out: TaskInfo[] = [];
    for (const id of ids) {
      const t = await this.createTask(id, description, createdBy, group);
      if (t) out.push(t);
    }
    if (out.length > 1)
      this.system(
        `같은 일을 ${out.map((t) => `@${t.agentId}(#${t.id})`).join(', ')}에게 따로 맡겼어요: ${out[0].title}\n모두 끝나면 작업 탭에서 결과를 비교하고, 하나를 골라 「이걸로 병합」을 누르면 나머지는 폐기돼요.`,
        true,
      );
    return out;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** Starts the schedules whose time has come today (checked every 30 s). A time missed by more than 10 minutes is skipped. */
  async runDueSchedules(): Promise<void> {
    if (this.disposed || this.schedulesRunning) return;
    this.schedulesRunning = true;
    try {
      const now = this.now();
      for (const s of this.settings.schedules ?? []) {
        if (!s.enabled) continue;
        const slot = slotOf(s, now);
        if (slot === undefined || now < slot || (s.lastRun ?? 0) >= slot || now - slot > SCHEDULE_GRACE_MS) continue;
        await this.startSchedule(s, now);
      }
    } finally {
      this.schedulesRunning = false;
    }
  }

  /** 「지금 실행」: a schedule's tasks now, whatever its time. */
  async runScheduleNow(id: string): Promise<TaskInfo[]> {
    const s = this.settings.schedules?.find((x) => x.id === id);
    if (!s) throw new Error('예약을 찾을 수 없어요');
    return this.startSchedule(s, this.now(), true);
  }

  private async startSchedule(s: TaskSchedule, now: number, manual = false): Promise<TaskInfo[]> {
    s.lastRun = now;
    this.emit({ type: 'settings', settings: this.settings });
    this.schedulePersist();
    const author = SCHEDULE_AUTHOR + s.id;
    // The last run's tasks still going: a second set would do the same work on top of them.
    const going = this.tasks.filter((t) => t.createdBy === author && (t.status === 'queued' || t.status === 'running'));
    if (going.length) {
      this.system(`예약 「${s.name}」: 지난번 작업(#${going.map((t) => t.id).join(', #')})이 아직 진행 중이라 이번은 건너뛰었어요.`, true);
      return [];
    }
    const on = new Set(this.enabledProfiles().map((p) => p.id));
    const agents = s.agentIds.filter((id) => on.has(id));
    if (!agents.length) {
      this.system(`예약 「${s.name}」: 맡길 에이전트(${s.agentIds.map((a) => `@${a}`).join(', ')})가 꺼져 있어서 건너뛰었어요.`, true);
      return [];
    }
    this.system(manual ? `예약 「${s.name}」을 지금 실행해요.` : `예약 「${s.name}」을 실행해요 (${s.time}).`, true);
    return this.createTasks(agents, s.description, author);
  }

  /** Starts the tasks of an agent's proposal, as the user edited them. */
  async approveProposal(msgId: string, items?: unknown): Promise<TaskInfo[]> {
    const m = this.pendingProposal(msgId);
    const enabled = new Set(this.enabledProfiles().map((p) => p.id));
    const raw = Array.isArray(items) ? items : m.proposal!.items;
    const list: TaskProposal['items'] = [];
    for (const it of raw.slice(0, 20)) {
      const description = typeof it?.description === 'string' ? it.description.trim().slice(0, 20000) : '';
      const agentIds = Array.isArray(it?.agentIds) ? [...new Set(it.agentIds.map(String).filter((id: string) => enabled.has(id)))] as string[] : [];
      if (description && agentIds.length) list.push({ agentIds, description });
    }
    if (!list.length) throw new Error('맡길 작업이 없어요. 켜진 에이전트와 할 일을 적어 주세요.');
    // Approved before the tasks are made: a second click can't make them twice.
    m.proposal = { items: list, state: 'approved', tasks: [] };
    this.emitMessage(m, true);
    const made: TaskInfo[] = [];
    for (const it of list) made.push(...(await this.createTasks(it.agentIds, it.description, m.author)));
    m.proposal.tasks = made.map((t) => t.id);
    this.emitMessage(m, true);
    return made;
  }

  dropProposal(msgId: string): void {
    const m = this.pendingProposal(msgId);
    m.proposal = { ...m.proposal!, state: 'dropped' };
    this.emitMessage(m, true);
  }

  private pendingProposal(msgId: string): ChatMessage {
    const m = this.messages.find((x) => x.id === msgId);
    if (!m?.proposal) throw new Error('작업 계획을 찾을 수 없어요');
    if (m.proposal.state !== 'pending') throw new Error(m.proposal.state === 'approved' ? '이미 승인한 계획이에요' : '버린 계획이에요');
    return m;
  }

  /** Looks again whether the project is a git repository (after the window made it one). */
  async recheckGit(): Promise<void> {
    this.gitRepo = await G.isGitRepo(this.projectDir).catch(() => false);
  }

  async createTask(agentId: string, description: string, createdBy: string, group?: string): Promise<TaskInfo | undefined> {
    if (this.disposed) return;
    this.pendingCreations++;
    try {
      return await this.enqueueTask(agentId, description, createdBy, group);
    } finally {
      this.pendingCreations--;
    }
  }

  private async enqueueTask(agentId: string, description: string, createdBy: string, group?: string): Promise<TaskInfo | undefined> {
    const profile = this.profile(agentId);
    if (!profile || !profile.enabled) {
      this.system(`작업을 만들 수 없어요: @${agentId} 에이전트가 없거나 꺼져 있어요.`);
      return undefined;
    }
    if (!this.gitRepo) this.gitRepo = await G.isGitRepo(this.projectDir).catch(() => false);
    if (this.disposed) return;
    if (!this.gitRepo) {
      this.system('병렬 작업은 git 저장소에서만 쓸 수 있어요. 프로젝트 폴더에서 git init 후 커밋을 하나 만들어 주세요.');
      return undefined;
    }
    const base = await G.headCommit(this.projectDir);
    if (this.disposed) return;
    if (!base) {
      this.system('병렬 작업을 하려면 커밋이 최소 하나 있어야 해요.');
      return undefined;
    }
    // The worktree starts from the last commit: edits not committed yet are not in it.
    const dirty = await G.hasChanges(this.projectDir).catch(() => false);
    const baseBranch = await G.currentBranch(this.projectDir).catch(() => undefined);
    const sub = (await G.prefixOf(this.projectDir)).replace(/\/$/, '') || undefined;
    if (this.disposed) return;
    const id = shortId();
    const task: TaskInfo = {
      id,
      agentId,
      title: description.split(/\r?\n/)[0].slice(0, 80),
      description,
      status: 'queued',
      branch: `ai-de/${agentId}-${id}`,
      worktree: path.join(this.opts.worktreeRoot, id),
      sub,
      baseCommit: base,
      createdAt: Date.now(),
      createdBy,
      group,
      baseBranch,
    };
    this.tasks.push(task);
    this.emitTasks();
    this.system(
      `작업 #${id}을 @${agentId}에게 맡겼어요: ${task.title}` +
        (dirty ? '\n⚠ 프로젝트에 아직 커밋하지 않은 변경이 있어요. 작업은 마지막 커밋에서 시작해서 그 변경은 작업 폴더에 없어요. 필요하면 먼저 커밋해 주세요.' : ''),
      true,
      id,
    );
    this.startQueuedTasks();
    return task;
  }

  private startQueuedTasks(): void {
    if (this.disposed) return;
    const running = this.tasks.filter((t) => t.status === 'running').length;
    let slots = this.settings.maxConcurrentTasks - running;
    for (const t of this.tasks) {
      if (t.status !== 'queued') continue;
      if (!this.profile(t.agentId)?.enabled) {
        void this.endWithoutAgent(t);
        continue;
      }
      if (slots <= 0) continue;
      slots--;
      const run: Promise<void> = this.runTask(t).finally(() => {
        if (this.taskRuns.get(t.id) === run) this.taskRuns.delete(t.id);
      });
      this.taskRuns.set(t.id, run);
    }
  }

  /** A deleted or disabled agent must not start waiting work. A queued follow-up restores the previous result. */
  private async endWithoutAgent(t: TaskInfo): Promise<void> {
    const disabled = !!this.profile(t.agentId);
    const why = disabled
      ? `맡은 에이전트(@${t.agentId})가 꺼져서 대기 중인 요청을 취소했어요.`
      : `맡은 에이전트(@${t.agentId})가 목록에 없어서 시작하지 못했어요.`;
    const f = t.followUp;
    if (f) {
      const left = await this.dropFollowUp(t, f);
      t.note = `${f.sync ? '최신 반영' : '후속 지시'}: ${why} 작업은 그 전 그대로예요.${left}`;
      this.emitTasks();
      this.system(`작업 #${t.id} ${t.note}`, true, t.id);
      return;
    }
    t.status = disabled ? 'cancelled' : 'failed';
    if (disabled) t.note = why;
    else t.error = why;
    this.emitTasks();
    this.system(`작업 #${t.id} ${disabled ? '취소' : '실패'}: ${why}`, true, t.id);
  }

  /** A follow-up that never started: the task is as it was before it. Returns what takeBackMerge says. */
  private async dropFollowUp(t: TaskInfo, f: TaskFollowUp): Promise<string> {
    t.followUp = undefined;
    t.status = f.from;
    if (!f.sync) {
      this.emitTasks();
      return '';
    }
    // A sync waiting for its agent left a merge with conflicts in the folder: take it back, the task locked till then.
    t.stage = 'sync';
    this.emitTasks();
    try {
      return await this.takeBackMerge(t);
    } finally {
      t.stage = undefined;
      this.emitTasks();
      this.scheduleOverlaps();
    }
  }

  /**
   * Takes back a merge the app began in a task's folder. Returns '' when the folder is as it was, else a sentence for the
   * user: the merge is still there, and `mergeLeft` has it tried again before the folder is used.
   */
  private async takeBackMerge(t: TaskInfo): Promise<string> {
    const left = existsSync(t.worktree) ? await G.abortMerge(t.worktree).catch((e: any) => String(e?.message ?? e)) : undefined;
    t.mergeLeft = left ? true : undefined;
    if (!left) return '';
    return ` ⚠ 작업 폴더에서 하던 병합을 취소하지 못해서 아직 남아 있어요 (${firstLine(left, 200)}). 그 폴더의 파일을 쓰는 프로그램을 닫아 주세요. 다음에 후속 지시나 최신 반영을 하면 먼저 다시 취소해 볼게요.`;
  }

  /** Before a task's folder is used again: a merge that could not be taken back earlier has to go first. */
  private async clearMergeLeft(t: TaskInfo): Promise<void> {
    if (!t.mergeLeft) return;
    const left = await this.takeBackMerge(t);
    if (left) throw new Error(left.trim());
  }

  private async runTask(task: TaskInfo): Promise<void> {
    const profile = this.profile(task.agentId);
    if (!profile?.enabled) return this.endWithoutAgent(task);
    // A follow-up works again in the folder the task already has.
    const f = task.followUp;
    task.status = 'running';
    task.runs = (task.runs ?? 0) + 1;
    task.note = undefined;
    this.emitTasks();
    const msg = this.addMessage({ author: profile.id, kind: 'text', text: '', streaming: true, taskId: task.id });
    let failure: string | undefined;
    try {
      if (!f) {
        mkdirSync(this.opts.worktreeRoot, { recursive: true });
        await G.createWorktree(this.projectDir, task.worktree, task.branch, task.baseCommit);
        // Cancelled or discarded while the worktree was being made: don't start the agent (discard's cleanup may have run too early).
        if (this.disposed || taskEnded(task)) {
          if (!this.discarding.has(task.id)) await this.saveKeep(task, new Map());
          if ((task.status as string) === 'discarded') this.noteLeftover(task, await this.removeTaskFolder(task));
          return;
        }
        // A project folder with nothing committed yet is not in the copy.
        if (task.sub) mkdirSync(taskDir(task), { recursive: true });
        if (!(await this.prepareTask(task))) {
          if ((task.status as string) === 'discarded') this.noteLeftover(task, await this.removeTaskFolder(task));
          return;
        }
      } else {
        if (!existsSync(task.worktree)) throw new Error(`작업 폴더가 없어요: ${task.worktree}`);
        await this.clearMergeLeft(task);
        // A done task from an earlier version has no list: what its commit left behind is what setup made.
        if (!this.keepOf(task)) {
          if (f.from !== 'done') throw new Error('준비로 생긴 파일 목록이 없어서 후속 지시를 할 수 없어요');
          const left = await G.changedPaths(task.worktree);
          await this.saveKeep(task, await G.fingerprints(task.worktree, left));
        }
      }
      if (this.disposed || taskEnded(task)) return;
      const cwd = taskDir(task);
      const driver = this.opts.createDriver(profile, cwd, (line) => this.emit({ type: 'agent-log', agentId: profile.id, line: `[#${task.id}] ${line}` }), { taskId: task.id });
      this.taskDrivers.set(task.id, driver);
      await driver.setRole('worker');
      if (this.disposed || taskEnded(task)) return;
      const prompt = f
        ? this.followUpPrompt(profile, task, f)
        : this.preamble(profile, 'worker', cwd, this.instructionsFor(profile)) +
          `[작업 #${task.id}] (요청: ${this.label(task.createdBy)})\n${task.description}\n\n` +
          this.otherTasksNote(task) +
          `이 작업 폴더(${cwd})에서만 작업해. 끝나면 바꾼 내용을 3줄 이내로 요약해. git 커밋은 Ai-De가 대신 하니 하지 않아도 돼.`;
      const r = await driver.prompt(prompt, {
        onText: (c) => {
          msg.text += c;
          this.emitMessage(msg);
        },
        onTool: (t, d) => {
          this.trackTool(msg, t, d);
          this.emitMessage(msg);
          // An edit may make this task share a file with another one.
          if (t.status === 'completed' && (t.kind === 'edit' || t.kind === 'delete' || t.kind === 'move')) this.scheduleOverlaps(3000);
        },
        ...this.progressEvents(msg),
        onPermission: (ask) => this.decidePermission(profile, 'worker', ask, task.id),
        // A card it left has nobody to answer any more, while its work is committed.
      }).finally(() => this.dropPermissions((p) => p.taskId === task.id));
      if (this.disposed || taskEnded(task)) return;
      // Half a piece of work is not a finished task: it is not committed, and a follow-up goes on from it.
      const cut = cutShort(r.stopReason);
      if (cut) {
        task.summary = msg.text.trim().slice(-800);
        throw new Error(`${cut} 여기까지 바꾼 내용은 작업 폴더에 있어요. 후속 지시로 이어서 하게 할 수 있어요.`);
      }
      // A conflict left unresolved would go into the branch as it is, markers and all.
      if (f?.sync) {
        const left = await G.conflictMarkers(task.worktree, f.sync.files);
        if (left.length) throw new Error(`충돌 표시가 남아 있는 파일이 있어서 커밋하지 않았어요: ${left.join(', ')}`);
      }
      const what = f?.sync ? `최신 반영: ${task.title}` : f ? `후속: ${firstLine(f.text) || task.title}` : task.title;
      if (this.disposed || taskEnded(task)) return;
      await G.commitAll(task.worktree, `Ai-De #${task.id} (${profile.name}): ${what}`, profile.name, this.keepOf(task));
      // The merge commit is in: from here the task's own changes are those since the commit it took in.
      if (f?.sync) task.baseCommit = f.sync.head;
      // Judge by the branch, not by this commit: the agent may have committed its work itself.
      task.diffStat = await G.diffStat(this.projectDir, task.baseCommit, task.branch);
      // Stopped or discarded while the commit ran: no "done", no review of a task that is going away.
      if (this.disposed || taskEnded(task) || this.discarding.has(task.id)) return;
      const committed = !!task.diffStat;
      task.summary = msg.text.trim().slice(-800);
      task.status = 'done';
      task.error = undefined;
      task.note = undefined;
      // The check ran on the commit before this one.
      if (f) task.check = undefined;
      const done = f?.sync ? '최신 반영 완료' : f ? '후속 작업 완료' : '완료';
      this.system(
        `작업 #${task.id} ${done} (@${profile.id}): ${task.title}\n` +
          (committed ? `변경:\n${task.diffStat}\n\n작업 탭에서 diff를 보고 병합하거나 폐기해 주세요.` : '바뀐 파일이 없어요.') +
          `\n\n요약: ${task.summary}`,
        true,
        task.id,
      );
      // A group is compared by the user; a review of each would cost one more turn per agent.
      if (committed && this.settings.autoReview && !task.group) this.reviewTask(task);
    } catch (e: any) {
      if (!taskEnded(task) && !this.discarding.has(task.id)) {
        const why = String(e?.message ?? e);
        if (f?.from === 'done') failure = why;
        else {
          task.status = 'failed';
          task.error = why;
          this.system(`작업 #${task.id} 실패: ${task.error}`, true, task.id);
        }
      }
    } finally {
      msg.streaming = false;
      msg.doneTs = Date.now();
      if (!msg.text.trim()) msg.text = '(응답 없음)';
      this.emitMessage(msg, true);
      addSpent(task, msg);
      // The list is on disk; keepOf reads it again when it is needed.
      this.setupKeep.delete(task.id);
      const d = this.taskDrivers.get(task.id);
      this.taskDrivers.delete(task.id);
      // A follow-up is a new session: it asks again.
      this.forgetAllowed(profile.id, task.id);
      await d?.dispose();
      // A follow-up on a done task that didn't finish leaves the task done, as its last commit has it.
      if (f?.from === 'done' && !this.discarding.has(task.id) && (failure !== undefined || (task.status as TaskInfo['status']) === 'cancelled')) await this.backToDone(task, f, failure);
      if (task.followUp === f) task.followUp = undefined;
      this.emitTasks();
      this.startQueuedTasks();
      this.scheduleOverlaps();
    }
  }

  /** What an agent gets for a follow-up: a new session, so the task, what it did so far and the request. */
  private followUpPrompt(profile: AgentProfile, t: TaskInfo, f: TaskFollowUp): string {
    const parts = [
      this.preamble(profile, 'worker', taskDir(t), this.instructionsFor(profile)).trimEnd(),
      `[작업 #${t.id}] (요청: ${this.label(t.createdBy)})\n${t.description}`,
      `[지금까지] 이 작업 폴더(${taskDir(t)})에 이 작업의 이전 결과가 이미 있어` +
        (f.from === 'done' ? ' (커밋돼 있어).' : '. 이전 실행이 끝까지 가지 못해서 커밋되지 않은 채로 남아 있어.') +
        (t.summary ? `\n이전 요약: ${t.summary}` : '') +
        (t.diffStat ? `\n지금까지 바뀐 파일:\n${t.diffStat}` : '') +
        (t.error ? `\n이전 실행의 오류: ${t.error.slice(0, 1500)}` : ''),
    ];
    if (t.check && !t.check.ok) parts.push(`[마지막 병합 전 확인 실패] 명령: ${t.check.command}\n${t.check.output.slice(-3000)}`);
    if (f.sync)
      parts.push(
        `[충돌 해결 요청] 프로젝트의 최신 커밋(${f.sync.head.slice(0, 8)})을 이 브랜치에 합치다가 충돌이 났어. 충돌한 파일: ${f.sync.files.join(', ')}\n` +
          '각 파일의 충돌 표시(<<<<<<<, =======, >>>>>>>)를 모두 없애고, 양쪽 변경이 다 살아 있게 고쳐. git merge --abort나 git commit은 하지 마. 커밋은 Ai-De가 해.',
      );
    if (f.text) parts.push(`[후속 요청] (요청: @user)\n${f.text}`);
    if (f.comments?.length)
      parts.push(
        '[diff에 단 코멘트]\n' +
          f.comments
            .map((c) => `- ${c.path}${c.line ? `:${c.line}` : ''}${c.side === 'old' ? ' (지운 줄)' : ''}${c.code?.trim() ? ` \`${c.code.trim().slice(0, 160)}\`` : ''}: ${c.text}`)
            .join('\n'),
      );
    const others = this.otherTasksNote(t).trim();
    if (others) parts.push(others);
    parts.push('이 작업 폴더에서만 작업해. 끝나면 이번에 바꾼 내용을 3줄 이내로 요약해. git 커밋은 Ai-De가 대신 하니 하지 않아도 돼.');
    return parts.join('\n\n');
  }

  /**
   * For a worker: the other tasks of the project not merged yet, with the files the finished ones changed, so it stays off
   * them (the merges would conflict) or says when it can't. Tasks doing the same work as this one (its group) are left out.
   */
  private otherTasksNote(self: TaskInfo): string {
    const label: Partial<Record<TaskInfo['status'], string>> = { queued: '대기', running: '진행 중', done: '완료, 병합 전' };
    const others = this.tasks.filter((x) => x !== self && !!label[x.status] && (!self.group || x.group !== self.group)).slice(-8);
    if (!others.length) return '';
    const lines = others.map((x) => {
      const files = statFiles(x.diffStat).slice(0, 10);
      return `- #${x.id} @${x.agentId} (${label[x.status]}): ${x.title}${files.length ? ` · 바꾼 파일: ${files.join(', ')}` : ''}`;
    });
    return (
      `[같은 프로젝트의 다른 작업]\n${lines.join('\n')}\n` +
      '이 작업들도 나중에 같은 프로젝트에 병합돼. 네 일에 꼭 필요하지 않으면 그 작업들이 바꾸는 파일은 건드리지 마. 같은 파일을 고쳐야 하면 요약에 그렇다고 적어.\n\n'
    );
  }

  /** A follow-up on a done task that failed or was stopped: the task is done again, its branch as before. */
  private async backToDone(t: TaskInfo, f: TaskFollowUp, failure?: string): Promise<void> {
    // A merge stopped halfway is taken back, so the folder is the branch's last commit again and a new sync can start.
    const left = f.sync ? await this.takeBackMerge(t) : '';
    t.status = 'done';
    t.note = f.sync
      ? `${failure ? `최신 반영이 실패해서 취소했어요: ${failure}` : '최신 반영을 중단했어요.'} 작업은 그 전 그대로예요.${left}`
      : `${failure ? `후속 지시가 실패했어요: ${failure}` : '후속 지시를 중단했어요.'} 마지막 커밋은 그대로이고, 이번에 바꾸다 만 내용은 작업 폴더에만 남아 있어요.`;
    this.system(`작업 #${t.id}: ${t.note}`, true, t.id);
  }

  /**
   * Files the task's setup made or copied, as setup left them: they stay out of its commits unless the agent changes them.
   * Kept in the worktree's private git folder, so a restart keeps it and git removes it with the folder. Undefined for a
   * task from an earlier version, which never wrote one.
   */
  private keepOf(t: TaskInfo): Map<string, string> | undefined {
    const mem = this.setupKeep.get(t.id);
    if (mem) return mem;
    const dir = G.worktreeGitDir(t.worktree);
    if (!dir) return undefined;
    try {
      const m = new Map(Object.entries(JSON.parse(readFileSync(path.join(dir, KEEP_FILE), 'utf8')) as Record<string, string>));
      this.setupKeep.set(t.id, m);
      return m;
    } catch {
      return undefined;
    }
  }

  private async saveKeep(t: TaskInfo, m: Map<string, string>): Promise<void> {
    const dir = G.worktreeGitDir(t.worktree);
    if (!dir) throw new Error('작업 준비 파일 목록을 저장할 git 폴더가 없어요');
    await fsp.writeFile(path.join(dir, KEEP_FILE), JSON.stringify(Object.fromEntries(m)));
    this.setupKeep.set(t.id, m);
  }

  /** Sends a finished task back to its agent with a request (and comments on its diff); it works in the same folder. */
  async followUpTask(id: string, text: string, comments?: unknown): Promise<void> {
    const t = this.findTask(id);
    const ready = () => {
      this.notDiscarding(t);
      if (t.stage) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
      if (t.status !== 'done' && t.status !== 'failed' && t.status !== 'cancelled') throw new Error('끝난 작업에만 후속 지시를 할 수 있어요');
    };
    ready();
    if (this.taskRuns.has(t.id)) {
      await this.runEnded(t);
      ready();
    }
    if (t.prUrl) throw new Error('PR을 만든 작업이라 후속 지시를 할 수 없어요. PR에서 이어 가거나 새 작업으로 맡겨 주세요.');
    if (!existsSync(t.worktree)) throw new Error(`작업 폴더가 없어요: ${t.worktree}`);
    const profile = this.profile(t.agentId);
    if (!profile || !profile.enabled) throw new Error(`@${t.agentId} 에이전트가 없거나 꺼져 있어요`);
    const list = cleanComments(comments);
    const body = text.trim().slice(0, 20000);
    if (!body && !list.length) throw new Error('후속 지시를 적어 주세요');
    // Without the list of setup's files a commit could take in a copied .env (a stopped task from an earlier version).
    if (t.status !== 'done' && !this.keepOf(t)) throw new Error('이 작업은 준비로 생긴 파일 목록이 없어서 후속 지시를 할 수 없어요. 폐기하고 새 작업으로 맡겨 주세요.');
    this.queueFollowUp(t, { text: body, comments: list.length ? list : undefined, from: t.status as TaskFollowUp['from'] });
    this.system(`작업 #${t.id}에 후속 지시를 보냈어요 (@${t.agentId}): ${firstLine(body, 120) || `diff 코멘트 ${list.length}개`}`, true, t.id);
  }

  /**
   * A run that was stopped goes on for a moment: its agent is closing, or its commit is under way. Another one in the
   * same folder would be committed and closed by the first.
   */
  private async runEnded(t: TaskInfo): Promise<void> {
    const run = this.taskRuns.get(t.id);
    if (!run) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([run.then(() => true, () => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), 20_000)))]);
    clearTimeout(timer);
    if (!ended) throw new Error(`작업 #${t.id}의 에이전트가 아직 멈추는 중이에요. 잠시 뒤에 다시 해 주세요.`);
  }

  private queueFollowUp(t: TaskInfo, f: TaskFollowUp): void {
    t.followUp = f;
    t.status = 'queued';
    this.emitTasks();
    this.startQueuedTasks();
  }

  /** The variables a task's commands get, for a terminal opened in its folder. */
  taskEnv(id: string): Record<string, string> {
    return this.hookEnv(this.findTask(id));
  }

  private hookEnv(t: TaskInfo): Record<string, string> {
    return {
      AI_DE_PROJECT: this.projectDir,
      AI_DE_TASK_ID: t.id,
      AI_DE_TASK_DIR: taskDir(t),
      AI_DE_TASK_BRANCH: t.branch,
      AI_DE_BASE_COMMIT: t.baseCommit,
      AI_DE_AGENT: t.agentId,
    };
  }

  /** Runs one of the task's commands; its output goes to the agent's log. One at a time per task (stage is the lock). */
  private async runTaskHook(t: TaskInfo, stage: TaskStage, command: string, cwd: string): Promise<HookResult> {
    const abort = new AbortController();
    const label = STAGE_LABEL[stage];
    const log = (line: string) => this.emit({ type: 'agent-log', agentId: t.agentId, line: `[#${t.id} ${label}] ${line}` });
    log(`시작 (${cwd})`);
    const env = this.hookEnv(t);
    if (stage === 'check') env.AI_DE_TASK_DIR = cwd;
    const done = runHook(command, cwd, { env, signal: abort.signal, onLine: log });
    this.taskHooks.set(t.id, { abort, done });
    try {
      const r = await done;
      log(r.ok ? `끝 (${secs(r.ms)})` : `실패: ${failText(r)}`);
      return r;
    } finally {
      if (this.taskHooks.get(t.id)?.done === done) this.taskHooks.delete(t.id);
    }
  }

  /** Stops the task's command, if one runs, and waits until it has ended. */
  private async stopTaskHook(id: string): Promise<void> {
    const h = this.taskHooks.get(id);
    if (!h) return;
    h.abort.abort();
    await h.done.catch(() => undefined);
  }

  /** Copies files and runs the setup command in a new task folder. False when the task ended meanwhile. */
  private async prepareTask(task: TaskInfo): Promise<boolean> {
    const h = this.settings.hooks;
    const stopped = () => this.disposed || taskEnded(task);
    if (!h || (!h.copy.length && !h.setup)) {
      await this.saveKeep(task, new Map());
      return !stopped();
    }
    task.stage = 'setup';
    this.emitTasks();
    const notes: string[] = [];
    try {
      if (h.copy.length) {
        const c = await copyIntoTask(this.projectDir, taskDir(task), h.copy, stopped);
        if (c.copied.length) notes.push(`복사함: ${c.copied.join(', ')}`);
        if (c.skipped.length) notes.push(`복사 안 함: ${c.skipped.join(', ')}`);
      }
      if (stopped()) return false;
      if (h.setup) {
        const r = await this.runTaskHook(task, 'setup', h.setup, taskDir(task));
        if (stopped()) return false;
        if (!r.ok) {
          throw new Error(`작업 준비 명령이 실패했어요 (${failText(r)}). 작업 폴더는 남겨 뒀어요: ${task.worktree}\n${r.output.slice(-1500)}`);
        }
        notes.push(`준비 명령 완료 (${secs(r.ms)})`);
      }
    } finally {
      try {
        // An interrupted copy or command can leave local files behind. Until this succeeds a missing
        // list blocks follow-ups, even after a restart. Only the completed inventory can be empty.
        if (!this.discarding.has(task.id)) {
          const changed = await this.keepSetupFiles(task);
          if (changed) notes.push(`준비로 생긴 파일 ${changed}개는 작업 커밋에 넣지 않아요`);
        }
      } finally {
        task.stage = undefined;
        this.emitTasks();
      }
    }
    if (stopped()) return false;
    if (notes.length) this.system(`작업 #${task.id} 준비: ${notes.join(' · ')}`, true, task.id);
    return true;
  }

  /** What copying and setup changed in git's eyes stays out of the task's commits, unless the agent changes it again. */
  private async keepSetupFiles(task: TaskInfo): Promise<number> {
    const changed = await G.changedPaths(task.worktree);
    await this.saveKeep(task, await G.fingerprints(task.worktree, changed));
    return changed.length;
  }

  /** Runs the check command in the task folder and keeps the result on the task. */
  private async runCheck(t: TaskInfo, command: string, cwd = taskDir(t)): Promise<HookResult> {
    if (this.disposed) throw new Error('프로젝트를 닫아서 확인하지 않았어요');
    if (!existsSync(cwd)) throw new Error(`작업 폴더가 없어요: ${cwd}`);
    const prev = t.stage;
    t.stage = 'check';
    this.emitTasks();
    try {
      const r = await this.runTaskHook(t, 'check', command, cwd);
      if (!r.stopped) t.check = { ok: r.ok, at: Date.now(), command, output: r.output.slice(-8000) };
      return r;
    } finally {
      t.stage = prev;
      this.emitTasks();
    }
  }

  /** A fix the user is dropping must not make the check pass. Leave the original files intact on failure. */
  private async checkCommit(t: TaskInfo, command: string, commit: string): Promise<HookResult> {
    const dir = await fsp.mkdtemp(path.join(this.opts.worktreeRoot, 'check-'));
    try {
      await G.createWorktree(this.projectDir, dir, undefined, commit);
      const cwd = taskDir({ ...t, worktree: dir });
      if (t.sub) await fsp.mkdir(cwd, { recursive: true });
      this.system(`작업 #${t.id}의 커밋만 임시 폴더에서 확인해요. 준비 명령을 다시 실행하지 않아 설치한 의존성이나 로컬 설정이 없을 수 있어요.`, false, t.id);
      return await this.runCheck(t, command, cwd);
    } finally {
      this.noteLeftover(t, await G.removeWorktree(this.projectDir, dir));
    }
  }

  /** The check command on demand, in a finished task's folder. */
  async checkTask(id: string): Promise<TaskCheck | undefined> {
    const t = this.findTask(id);
    const cmd = this.settings.hooks?.check;
    if (!cmd) throw new Error('병합 전 확인 명령이 없어요. 작업 탭의 「작업 준비·병합 설정」에 적어 주세요.');
    this.notDiscarding(t);
    if (t.stage) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
    if (t.status !== 'done' && t.status !== 'failed' && t.status !== 'cancelled') throw new Error('끝난 작업에서만 확인을 돌릴 수 있어요');
    const r = await this.runCheck(t, cmd);
    if (r.stopped) return undefined;
    this.system(r.ok ? `작업 #${t.id} 확인 통과 (${secs(r.ms)})` : `작업 #${t.id} 확인 실패 (${failText(r)})\n${r.output.slice(-1500)}`, true, t.id);
    return t.check;
  }

  private async runPostMerge(t: TaskInfo, command: string): Promise<void> {
    t.stage = 'postMerge';
    this.emitTasks();
    try {
      const r = await this.runTaskHook(t, 'postMerge', command, this.projectDir);
      if (r.ok) this.system(`작업 #${t.id} 병합 후 명령을 마쳤어요 (${secs(r.ms)})`, true, t.id);
      else this.system(`작업 #${t.id} 병합 후 명령이 실패했어요 (${failText(r)}). 병합은 그대로예요.\n${r.output.slice(-1500)}`, true, t.id);
    } catch (e: any) {
      this.system(`작업 #${t.id} 병합 후 명령을 실행하지 못했어요: ${e?.message ?? e}`, true, t.id);
    } finally {
      t.stage = undefined;
      this.emitTasks();
    }
  }

  /** Asks another agent to review a finished task before the user merges it. */
  private reviewTask(task: TaskInfo): void {
    const reviewer = this.pickReviewer(task.agentId);
    if (!reviewer || this.queued(reviewer, true)) return;
    this.queue.push({ agentId: reviewer, askedBy: 'review', review: { authorId: task.agentId, taskId: task.id } });
    this.emitStatus();
    void this.pump();
  }

  /** Deletes a task's folder and branch; what still holds the folder is let go of first. */
  private async removeTaskFolder(t: TaskInfo): Promise<string | undefined> {
    this.setupKeep.delete(t.id);
    await this.opts.releaseFolder?.(t.worktree).catch(() => undefined);
    return G.removeWorktree(this.projectDir, t.worktree, t.branch);
  }

  private notDiscarding(t: TaskInfo): void {
    if (this.discarding.has(t.id)) throw new Error(`작업 #${t.id}을 폐기하는 중이에요`);
  }

  /**
   * Runs after the merges (and after-merge commands) already waiting. A task's merge that has to wait shows what it
   * waits for, and a cancel or discard takes it out of the line at once. Nothing more runs once the room is disposed.
   */
  private inMergeOrder<T>(label: string, fn: () => Promise<T>, t?: TaskInfo): Promise<T> {
    let gaveUp = false;
    let mine: (() => void) | undefined;
    const step = async (): Promise<T> => {
      // A step given up stays out of the way: the task may be waiting again with a new merge by now.
      if (gaveUp) throw new Error('병합 대기를 취소했어요');
      if (t && mine && this.mergeWaits.get(t.id) === mine) {
        this.mergeWaits.delete(t.id);
        t.waiting = undefined;
        this.emitTasks();
      }
      if (this.disposed) throw new Error('프로젝트를 닫아서 하지 않았어요');
      this.mergeNow = label;
      // Merges still waiting now wait for this one.
      for (const id of this.mergeWaits.keys()) {
        const w = this.tasks.find((x) => x.id === id);
        if (w) w.waiting = `${label}이 끝나기를 기다려요`;
      }
      if (this.mergeWaits.size) this.emitTasks();
      try {
        return await fn();
      } finally {
        this.mergeNow = undefined;
      }
    };
    const waits = this.mergeDepth > 0;
    this.mergeDepth++;
    const run = this.mergeChain.then(step, step).finally(() => this.mergeDepth--);
    this.mergeChain = run.catch(() => undefined);
    if (!t || !waits) return run;
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => (cancel = () => reject(new Error('병합 대기를 취소했어요'))));
    t.waiting = `${this.mergeNow ?? '앞의 병합'}이 끝나기를 기다려요`;
    mine = () => {
      gaveUp = true;
      t.waiting = undefined;
      cancel();
    };
    this.mergeWaits.set(t.id, mine);
    this.emitTasks();
    return Promise.race([run, cancelled]);
  }

  /** Takes a waiting merge out of the line; false when the task has none waiting. */
  private cancelMergeWait(id: string): boolean {
    const c = this.mergeWaits.get(id);
    if (!c) return false;
    this.mergeWaits.delete(id);
    c();
    return true;
  }

  taskInfo(id: string): TaskInfo {
    return this.findTask(id);
  }

  private findTask(id: string): TaskInfo {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) throw new Error(`작업 #${id}이 없어요`);
    return t;
  }

  async cancelTask(id: string): Promise<void> {
    const t = this.findTask(id);
    if (this.cancelMergeWait(id)) {
      this.system(`작업 #${id}의 병합 대기를 취소했어요. 작업은 그대로예요.`);
      return;
    }
    if (t.status !== 'running' && t.status !== 'queued') {
      // A finished task's own command (the check, after-merge): stop just that.
      if (t.stage && t.stage !== 'merge') await this.stopTaskHook(id);
      return;
    }
    const f = t.followUp;
    // A follow-up still waiting for a free slot: the task is as it was before it.
    if (t.status === 'queued' && f && !this.taskRuns.has(id)) {
      const left = await this.dropFollowUp(t, f);
      this.system(f.sync ? `작업 #${id}의 최신 반영을 취소했어요. 작업은 그 전 그대로예요.${left}` : `작업 #${id}의 후속 지시를 취소했어요. 작업은 그대로예요.`);
      this.scheduleOverlaps();
      return;
    }
    t.status = 'cancelled';
    this.taskHooks.get(id)?.abort.abort();
    const d = this.taskDrivers.get(id);
    await d?.cancel();
    this.dropPermissions((p) => p.taskId === id);
    this.emitTasks();
    // A follow-up on a done task says so itself when its run has ended (the task is done again).
    if (f?.from !== 'done') this.system(`작업 #${id}을 중단했어요. 작업 탭에서 폐기하면 worktree가 지워져요.`);
  }

  async mergeTask(id: string, opts: { skipCheck?: boolean; dropUncommitted?: boolean } = {}): Promise<void> {
    const t = this.findTask(id);
    const ready = () => {
      if (t.status !== 'done') throw new Error('완료된 작업만 병합할 수 있어요');
      this.notDiscarding(t);
      this.noOpenTodos(t);
      if (t.stage) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
    };
    ready();
    // The merge takes the branch's commits and then removes the folder: changes never committed there (a follow-up that
    // failed halfway, edits made in its terminal) would go with it, so they are asked about first. Looked at before the
    // merge is marked, so a merge marked as running is always one a cancel can take out of the line.
    // Agreeing covers what the question named, as it was then: a change made while it was up is asked about too.
    const told = opts.dropUncommitted ? this.toldLost.get(t.id) : undefined;
    let left: G.Uncommitted[] | undefined;
    try {
      left = await this.uncommitted(t);
    } catch (e: any) {
      if (told !== 'unread') {
        this.toldLost.set(t.id, 'unread');
        throw uncommittedError(`작업 #${t.id}의 작업 폴더에 커밋하지 않은 수정이 있는지 확인하지 못했어요: ${String(e?.message ?? e).slice(0, 400)}\n병합하더라도 확인하지 못한 작업 폴더는 남겨 둬요.`);
      }
    }
    // Another click, a discard or a follow-up may have come in meanwhile.
    ready();
    const had = new Map(Array.isArray(told) ? told.map((x) => [x.path, x.print]) : []);
    const unasked = (left ?? []).filter((x) => had.get(x.path) !== x.print);
    if (unasked.length) {
      this.toldLost.set(t.id, left!);
      throw uncommittedError(uncommittedText(t, unasked.map((x) => x.path)));
    }
    // The stage is the lock: a second merge click or a discard waits for this one.
    t.stage = 'merge';
    this.emitTasks();
    const run = this.mergeNowOrLater(t, opts, left);
    this.merging.set(t.id, run);
    try {
      await run;
    } finally {
      if (this.merging.get(t.id) === run) this.merging.delete(t.id);
    }
  }

  /** The changes in a task's folder that no commit has: a merge would lose them with the folder. Throws when git can't tell. */
  private async uncommitted(t: TaskInfo): Promise<G.Uncommitted[]> {
    return existsSync(t.worktree) ? G.uncommitted(t.worktree, this.keepOf(t)) : [];
  }

  /** A successful merge stays successful even if its folder can't safely be removed. */
  private async cleanupMerged(t: TaskInfo, tip: string, agreed?: Map<string, string>): Promise<void> {
    try {
      // Closing a terminal can flush one last edit. Check both files and commits after that.
      await this.opts.releaseFolder?.(t.worktree);
      if (await G.hasUnmerged(this.projectDir, t.worktree, t.branch)) {
        this.system(`작업 #${t.id}: 병합하는 사이에 작업 브랜치 ${t.branch}에 새 커밋이 생겨서 폴더와 브랜치를 지우지 않고 남겨 뒀어요. 필요하면 그 브랜치를 병합한 뒤 직접 지워 주세요: ${t.worktree}`, false, t.id);
        return;
      }
      if (await G.taskTip(this.projectDir, t.worktree, t.branch) !== tip) throw new Error('작업 브랜치가 바뀌었어요.');
      if (!agreed) throw new Error('병합 전에 작업 폴더의 변경을 확인하지 못했어요.');
      const late = (await this.uncommitted(t)).filter((x) => agreed.get(x.path) !== x.print);
      if (late.length) {
        this.system(`작업 #${t.id}: 확인이나 병합 중 생긴 파일과 수정이 있어서 폴더와 브랜치를 남겨 뒀어요 (${late.slice(0, 8).map((x) => x.path).join(', ')}${late.length > 8 ? ' …' : ''}). 필요한 파일을 옮긴 뒤 직접 지워 주세요: ${t.worktree}`, false, t.id);
        return;
      }
      await G.removeMergedWorktree(this.projectDir, t.worktree, t.branch, !!agreed.size || !!this.keepOf(t)?.size);
    } catch (e: any) {
      const left = existsSync(t.worktree) ? `작업 폴더를 남겨 뒀어요: ${t.worktree}` : `작업 브랜치를 확인해 주세요: ${t.branch}`;
      this.system(`작업 #${t.id}은 병합했지만 정리를 마치지 못했어요. ${left}\n${e?.message ?? e}`, false, t.id);
    } finally {
      this.setupKeep.delete(t.id);
    }
  }

  /**
   * `known`: the uncommitted changes the user has already agreed to lose (usually none); undefined when they could not be
   * read and the user merges anyway. Whatever else turns up before the folder goes is asked about again.
   */
  private async mergeNowOrLater(t: TaskInfo, opts: { skipCheck?: boolean }, known: G.Uncommitted[] | undefined): Promise<void> {
    const hooks = this.settings.hooks;
    // The list may grow during a check. Only these exact versions may go with the folder.
    const agreed = known && new Map(known.map((x) => [x.path, x.print]));
    let after = '';
    const stopFor = (now: G.Uncommitted[], when: string) => {
      const lost = now.filter((x) => agreed?.get(x.path) !== x.print);
      if (!lost.length) return;
      this.toldLost.set(t.id, now);
      const paths = lost.map((x) => x.path);
      this.system(`작업 #${t.id}: ${when} 작업 폴더에서 커밋하지 않은 수정이 생겨서 병합하지 않았어요 (${paths.slice(0, 8).join(', ')}${paths.length > 8 ? ' …' : ''}). 작업은 그대로예요.`, false, t.id);
      throw uncommittedError(uncommittedText(t, paths));
    };
    try {
      let tip = await G.taskTip(this.projectDir, t.worktree, t.branch);
      for (let tries = 1; ; tries++) {
        // The check runs on what the merge will make: the project's latest commit taken into the branch first.
        let checked: string | undefined;
        if (hooks?.check && !opts.skipCheck) {
          checked = await this.latestBeforeCheck(t);
          // Taking the project into the task can itself change HEAD. Pin the merge to the commit checked.
          tip = await G.taskTip(this.projectDir, t.worktree, t.branch);
          const c = known?.length === 0 ? await this.runCheck(t, hooks.check) : await this.checkCommit(t, hooks.check, tip);
          if (c.stopped || (t.status as string) !== 'done' || this.discarding.has(t.id)) throw new Error('병합 전 확인을 멈춰서 병합하지 않았어요');
          if (!c.ok) {
            this.system(
              `작업 #${t.id} 병합 전 확인이 실패해서 병합하지 않았어요 (${failText(c)}). 작업 탭에서 결과를 본 뒤, 「에이전트에게 고치게 하기」나 「확인 없이 병합」을 눌러 주세요.\n${c.output.slice(-1500)}`,
              true,
              t.id,
            );
            throw new Error(`병합 전 확인 실패 (${failText(c)})`);
          }
          // A new file could be a report or someone's work. Let the merge proceed but keep it at cleanup.
          if (known) {
            const had = new Map(known.map((x) => [x.path, x.print]));
            const now = await this.uncommitted(t);
            if (now.some((x) => (!x.isNew || had.has(x.path)) && had.get(x.path) !== x.print)) stopFor(now, '병합 전 확인이 도는 사이에');
            known = now;
          }
        }
        const moved = await this.inMergeOrder(`작업 #${t.id} 병합`, async () => {
          this.notDiscarding(t);
          // The wait may have been long, with the folder open in an editor or a terminal.
          if (known) {
            const had = new Map(known.map((x) => [x.path, x.print]));
            const now = await this.uncommitted(t);
            if (now.some((x) => had.get(x.path) !== x.print)) stopFor(now, '병합을 기다리는 사이에');
          }
          if (await G.taskTip(this.projectDir, t.worktree, t.branch) !== tip) {
            t.check = undefined;
            throw new Error(`작업 #${t.id}의 커밋이 바뀌어서 병합하지 않았어요. 변경을 확인하고 다시 병합해 주세요.`);
          }
          this.noOpenTodos(t);
          // Another task merged while this one's check ran: what was checked is not what would be merged.
          if (checked && (await G.headCommit(this.projectDir)) !== checked) return true;
          const r = await G.mergeBranch(this.projectDir, tip, `Ai-De: 작업 #${t.id} 병합 (${t.agentId}): ${t.title}`);
          if (!r.ok) {
            const what = r.aborted
              ? '충돌이 나서 병합을 취소했고, 프로젝트는 병합 전 그대로예요. 작업 탭의 「최신 반영」을 누르면 에이전트가 충돌을 풀어요.'
              : r.stuck
                ? `⚠ 충돌이 나서 병합을 취소하려 했는데 취소하지 못했어요. 프로젝트가 병합 도중인 채로 남아 있어요. 프로젝트의 파일을 쓰는 프로그램을 닫고, 터미널에서 git merge --abort 를 실행해 주세요. 작업은 그대로 있어요.\n${r.stuck}`
                : r.half
                  ? '⚠ 시간 안에 끝나지 않아서 git을 멈췄어요. 프로젝트의 파일 일부가 이미 바뀌었을 수 있으니, 다시 병합하기 전에 변경 내용을 확인해 주세요.'
                  : '프로젝트는 건드리지 않았어요.';
            this.system(`작업 #${t.id} 병합 실패. ${what}\n${r.output.slice(0, 1500)}`, false, t.id);
            throw new Error('병합 실패: ' + r.output.slice(0, 300));
          }
          t.status = 'merged';
          this.toldLost.delete(t.id);
          this.system(`작업 #${t.id}을 병합했어요 (@${t.agentId}): ${t.title}`, true, t.id);
          await this.cleanupMerged(t, tip, agreed);
          return false;
        }, t);
        if (!moved) break;
        if (tries >= 3) throw new Error('확인하는 사이에 프로젝트가 계속 바뀌어서 병합하지 않았어요. 잠시 뒤에 다시 병합해 주세요.');
        this.system(`작업 #${t.id}: 확인하는 사이에 다른 병합이 들어와서, 최신 상태로 다시 확인해요.`, false, t.id);
      }
      after = hooks?.postMerge ?? '';
    } finally {
      t.stage = undefined;
      this.emitTasks();
      this.scheduleOverlaps();
    }
    // Next merges wait for it: one would change the project under the command (an npm install) as it runs.
    if (after) void this.inMergeOrder(`작업 #${t.id}의 병합 후 명령`, () => this.runPostMerge(t, after)).catch(() => undefined);
  }

  /**
   * Before a merge's check: takes the project's latest commit into the task's branch, so the check sees both. A conflict
   * is taken back (the folder as it was) and stops the merge; 「최신 반영」 has the agent resolve it. Returns the commit.
   */
  private async latestBeforeCheck(t: TaskInfo): Promise<string> {
    const r = await this.takeLatest(t, `Ai-De: 작업 #${t.id}에 프로젝트 최신 커밋 반영 (병합 전 확인)`);
    if (!r.conflicts) return r.head;
    const left = await this.takeBackMerge(t);
    this.system(
      `작업 #${t.id}: 병합 전 확인을 하려고 프로젝트의 최신 커밋을 합쳐 보니 충돌이 났어요 (${r.conflicts.join(', ')}). 병합하지 않았어요. 작업 탭의 「최신 반영」을 누르면 에이전트가 충돌을 풀어요.${left}`,
      false,
      t.id,
    );
    throw new Error(`프로젝트의 최신 커밋과 충돌해요: ${r.conflicts.join(', ')}`);
  }

  /**
   * Merges the project's latest commit into the task's branch, in its folder. Clean: the task's own changes are now those
   * since that commit, and an earlier check no longer applies. Conflicts: the merge is left for someone to resolve.
   */
  private async takeLatest(t: TaskInfo, message: string): Promise<{ head: string; conflicts?: string[] }> {
    const head = await G.headCommit(this.projectDir);
    if (!head) throw new Error('프로젝트에 커밋이 없어요');
    if (!existsSync(t.worktree)) throw new Error(`작업 폴더가 없어요: ${t.worktree}`);
    await this.clearMergeLeft(t);
    if (await G.merging(t.worktree)) throw new Error('작업 폴더에 끝나지 않은 병합이 있어요');
    if (await G.isAncestor(t.worktree, head, 'HEAD')) return { head };
    // A done task from an earlier version has no list of setup's files. Make it now, while what the folder holds beyond
    // the commit is setup's: once the merge has staged the project's changes they would look like setup's files, and the
    // agent's commit after a conflict would leave them out (undoing the project's changes in the merge commit).
    if (!this.keepOf(t)) await this.saveKeep(t, await G.fingerprints(t.worktree, await G.changedPaths(t.worktree)));
    const r = await G.mergeInto(t.worktree, head, message, t.agentId);
    if (r.ok) {
      t.baseCommit = head;
      t.diffStat = await G.diffStat(this.projectDir, head, t.branch);
      t.check = undefined;
      return { head };
    }
    if (r.conflicts.length) return { head, conflicts: r.conflicts };
    throw new Error(`프로젝트의 최신 커밋을 합치지 못했어요: ${r.output.slice(0, 800)}`);
  }

  /** 「최신 반영」: the project's latest commit into a done task's branch; the task's agent resolves conflicts. */
  async syncTask(id: string): Promise<void> {
    const t = this.findTask(id);
    this.notDiscarding(t);
    if (t.stage) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
    if (t.status !== 'done') throw new Error('완료된 작업만 최신 상태를 반영할 수 있어요');
    if (t.prUrl) throw new Error('PR을 만든 작업이라 여기서 브랜치를 바꾸지 않아요. PR에서 이어 가 주세요.');
    if (this.taskRuns.has(t.id)) {
      await this.runEnded(t);
      return this.syncTask(id);
    }
    const profile = this.profile(t.agentId);
    t.stage = 'sync';
    this.emitTasks();
    let conflict: { head: string; files: string[] } | undefined;
    try {
      const r = await this.takeLatest(t, `Ai-De: 작업 #${t.id}에 프로젝트 최신 커밋 반영`);
      if (r.conflicts) {
        if (!profile || !profile.enabled) {
          const left = await this.takeBackMerge(t);
          throw new Error(`충돌이 났는데 @${t.agentId} 에이전트가 꺼져 있어서 반영하지 않았어요 (${r.conflicts.join(', ')}).${left}`);
        }
        conflict = { head: r.head, files: r.conflicts };
      } else this.system(`작업 #${t.id}에 프로젝트의 최신 커밋을 반영했어요.` + (t.diffStat ? '' : ' 이제 이 작업만의 변경은 없어요.'), true, t.id);
    } finally {
      t.stage = undefined;
      this.emitTasks();
    }
    if (conflict) {
      this.system(`작업 #${t.id}: 프로젝트의 최신 커밋을 합치다가 충돌이 났어요 (${conflict.files.join(', ')}). @${t.agentId}에게 충돌을 풀게 했어요.`, true, t.id);
      this.queueFollowUp(t, { text: '', from: 'done', sync: conflict });
    }
    this.scheduleOverlaps();
  }

  /** Looks again, soon, at which files the open tasks share (with each other and with the project since they began). */
  private scheduleOverlaps(ms = 300): void {
    if (this.disposed || this.overlapTimer) return;
    this.overlapTimer = setTimeout(() => {
      this.overlapTimer = undefined;
      if (this.overlapRun) {
        this.overlapAgain = true;
        return;
      }
      this.overlapRun = this.computeOverlaps()
        .catch(() => undefined)
        .finally(() => {
          this.overlapRun = undefined;
          if (this.overlapAgain) {
            this.overlapAgain = false;
            this.scheduleOverlaps();
          }
        });
    }, ms);
  }

  /** The files a task has changed so far (setup's own left out). */
  private async taskFiles(t: TaskInfo): Promise<string[]> {
    if (t.status === 'done') return G.namesBetween(this.projectDir, t.baseCommit, t.branch);
    const keep = this.keepOf(t);
    return (await G.namesInFolder(t.worktree, t.baseCommit)).filter((p) => !keep?.has(p));
  }

  private async computeOverlaps(): Promise<void> {
    if (!this.gitRepo || this.disposed) return;
    const head = await G.headCommit(this.projectDir);
    this.overlapHead = head;
    const open = this.tasks.filter((t) => (t.status === 'running' || t.status === 'done' || t.status === 'failed' || t.status === 'cancelled') && !this.discarding.has(t.id) && existsSync(t.worktree));
    const files = new Map<string, Set<string>>();
    for (let i = 0; i < open.length; i += 3) await Promise.all(open.slice(i, i + 3).map(async (t) => files.set(t.id, new Set(await this.taskFiles(t)))));
    // Tasks mostly start from the same commit: what the project changed since is looked up once for them all.
    const since = new Map<string, Set<string>>();
    let changed = false;
    for (const t of this.tasks) {
      const mine = files.get(t.id);
      let overlap: TaskInfo['overlap'];
      let behind: number | undefined;
      if (mine?.size) {
        const tasks = open
          .filter((o) => o !== t)
          .map((o) => ({ id: o.id, files: [...mine].filter((f) => files.get(o.id)!.has(f)).slice(0, 20) }))
          .filter((o) => o.files.length);
        let project: string[] = [];
        if (head && head !== t.baseCommit) {
          const moved = since.get(t.baseCommit) ?? new Set(await G.namesBetween(this.projectDir, t.baseCommit, head));
          since.set(t.baseCommit, moved);
          project = [...mine].filter((f) => moved.has(f)).slice(0, 20);
        }
        if (tasks.length || project.length) overlap = { tasks, project };
      }
      if (mine && head && head !== t.baseCommit) behind = (await G.countBetween(this.projectDir, t.branch, head)) || undefined;
      if (JSON.stringify([overlap, behind]) !== JSON.stringify([t.overlap, t.behind])) {
        t.overlap = overlap;
        t.behind = behind;
        changed = true;
      }
    }
    if (changed && !this.disposed) this.emitTasks();
  }

  /** Merges one task of a group and discards the others; one that can't be discarded is kept and named. */
  async pickTask(id: string, opts: { skipCheck?: boolean; dropUncommitted?: boolean } = {}): Promise<{ discarded: string[]; kept: string[] }> {
    const t = this.findTask(id);
    if (!t.group) throw new Error(`작업 #${t.id}은 묶음 작업이 아니에요`);
    this.noOpenTodos(t);
    await this.mergeTask(id, opts);
    const discarded: string[] = [];
    const kept: string[] = [];
    for (const s of this.tasks.filter((x) => x.group === t.group && x.id !== t.id && x.status !== 'merged' && x.status !== 'discarded')) {
      // One with a pull request is someone's work in review: keep it.
      if (s.prUrl) {
        kept.push(s.id);
        continue;
      }
      try {
        await this.discardTask(s.id);
        discarded.push(s.id);
      } catch {
        kept.push(s.id);
      }
    }
    if (kept.length) this.system(`작업 #${kept.join(', #')}은 PR이 있거나 폐기하지 못해서 남겨 뒀어요. 작업 탭에서 확인해 주세요.`, true);
    return { discarded, kept };
  }

  private noOpenTodos(t: TaskInfo): void {
    const open = (t.todos ?? []).filter((x) => !x.done);
    if (open.length) throw new Error(`작업 #${t.id}에 끝나지 않은 할 일이 ${open.length}개 있어요: ${open.map((x) => x.text).join(', ').slice(0, 300)}`);
  }

  /** A person's to-do on a task before it's merged: add one, tick it, or take it away. */
  todoTask(id: string, op: { add?: unknown; toggle?: unknown; remove?: unknown }): TaskTodo[] {
    const t = this.findTask(id);
    if (t.status === 'merged' || t.status === 'discarded') throw new Error(`작업 #${t.id}은 이미 ${t.status === 'merged' ? '병합' : '폐기'}했어요`);
    const list = (t.todos ??= []);
    if (typeof op.add === 'string') {
      if (!op.add.trim()) throw new Error('할 일을 적어 주세요');
      if (list.length >= 30) throw new Error('할 일은 30개까지 적을 수 있어요');
      list.push({ id: randomUUID().slice(0, 8), text: op.add.trim().slice(0, 300), done: false });
    } else if (typeof op.toggle === 'string') {
      const x = list.find((x) => x.id === op.toggle);
      if (!x) throw new Error('할 일을 찾을 수 없어요');
      x.done = !x.done;
    } else if (typeof op.remove === 'string') {
      const i = list.findIndex((x) => x.id === op.remove);
      if (i < 0) throw new Error('할 일을 찾을 수 없어요');
      list.splice(i, 1);
    } else throw new Error('무엇을 할지 알 수 없어요');
    if (!list.length) t.todos = undefined;
    this.emitTasks();
    return t.todos ?? [];
  }

  /** What gh last said about the task's pull request. */
  setPrStatus(id: string, pr: PrStatus): void {
    const t = this.findTask(id);
    if (!t.prUrl) return;
    t.pr = pr;
    this.emitTasks();
  }

  /** Locks a finished task while its branch is pushed and a pull request made (the server does the git and gh part). */
  beginPr(id: string): TaskInfo {
    const t = this.findTask(id);
    if (t.status !== 'done') throw new Error('완료된 작업만 PR로 올릴 수 있어요');
    this.notDiscarding(t);
    if (t.stage) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
    t.stage = 'pr';
    this.emitTasks();
    return t;
  }

  endPr(id: string, url?: string): void {
    const t = this.findTask(id);
    if (t.stage === 'pr') t.stage = undefined;
    if (url) {
      t.prUrl = url;
      this.system(`작업 #${t.id}의 브랜치(${t.branch})를 올리고 PR을 만들었어요: ${url}`, true, t.id);
    }
    this.emitTasks();
  }

  /** A task folder that couldn't be deleted: say where it is, so it doesn't pile up unseen in the app's data. */
  private noteLeftover(t: TaskInfo, left: string | undefined): void {
    if (left) this.system(`작업 #${t.id}의 작업 폴더를 지우지 못했어요. 다른 프로그램(편집기, 터미널)이 그 안의 파일을 쓰고 있을 수 있어요. 그 프로그램을 닫고 직접 지워 주세요: ${left}`);
  }

  async discardTask(id: string): Promise<void> {
    const t = this.findTask(id);
    this.notDiscarding(t);
    if (t.status === 'merged' || t.status === 'discarded') throw new Error(`작업 #${t.id}은 이미 ${t.status === 'merged' ? '병합' : '폐기'}했어요`);
    // A merge still waiting its turn leaves the line, and lets go of the task.
    if (this.cancelMergeWait(id)) await this.merging.get(id)?.catch(() => undefined);
    if ((t.stage === 'merge' || t.stage === 'pr' || t.stage === 'sync') && !this.taskHooks.has(id)) throw new Error(`작업 #${t.id}에서 ${STAGE_LABEL[t.stage]}이 진행 중이에요`);
    // From here a merge in its check gives up, and a new merge, PR or check is refused; windows show it.
    this.discarding.add(id);
    t.discarding = true;
    this.emitTasks();
    try {
      if (t.status === 'running' || t.status === 'queued') await this.cancelTask(id);
      await this.stopTaskHook(id);
      // The agent is still ending: its process holds the folder on Windows. Wait for its run, though not forever.
      const run = this.taskRuns.get(id);
      if (run) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([run.catch(() => undefined), new Promise((r) => (timer = setTimeout(r, 20_000)))]);
        clearTimeout(timer);
      }
      const left = await this.removeTaskFolder(t);
      t.status = 'discarded';
      this.emitTasks();
      this.system(`작업 #${t.id}을 폐기했어요.`);
      this.scheduleOverlaps();
      this.noteLeftover(t, left);
    } finally {
      this.discarding.delete(id);
      if (t.discarding) {
        t.discarding = undefined;
        this.emitTasks();
      }
    }
  }

  async taskDiff(id: string): Promise<string> {
    const t = this.findTask(id);
    if (t.status === 'running') return (await G.workingDiff(t.worktree)).diff;
    if (t.status === 'merged' || t.status === 'discarded') return '';
    // Stopped or failed before its commit (a commit that failed, a restart): the work is only in the folder.
    if ((t.status === 'failed' || t.status === 'cancelled') && existsSync(t.worktree)) return G.folderDiff(t.worktree, t.baseCommit, this.keepOf(t));
    return G.diffRange(this.projectDir, t.baseCommit, t.branch);
  }

  // ---------------------------------------------------------------- lifecycle

  async dispose(): Promise<void> {
    this.stop();
    this.flush();
    this.disposed = true;
    clearInterval(this.scheduleTimer);
    this.scheduleTimer = undefined;
    clearTimeout(this.overlapTimer);
    this.overlapTimer = undefined;
    await this.overlapRun;
    for (const t of this.emitTimers.values()) clearTimeout(t);
    this.emitTimers.clear();
    const hooks = [...this.taskHooks.values()];
    for (const h of hooks) h.abort.abort();
    await Promise.all(hooks.map((h) => h.done.catch(() => undefined)));
    const all = [...this.drivers.values(), ...this.taskDrivers.values()];
    this.drivers.clear();
    this.taskDrivers.clear();
    await Promise.all(all.map((d) => d.dispose().catch(() => undefined)));
  }
}
