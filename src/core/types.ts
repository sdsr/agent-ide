// Shared types for the Ai-De core. No Electron imports here: core must run headless.

export type Role = 'advisor' | 'leader' | 'worker';
export type RoomMode = 'chat' | 'lead' | 'parallel';
export type DriverKind = 'acp' | 'api';
export type ApiFormat = 'openai' | 'anthropic';

export interface AgentProfile {
  /** Mention handle, e.g. "claude". Lowercase letters, digits, - and _. */
  id: string;
  name: string;
  color: string;
  enabled: boolean;
  driver: DriverKind;
  /**
   * ACP: executable. Special values: "$node" (Node runtime), and the agent programs the app knows (TOOL_COMMANDS):
   * "$claude", "$codex", "$grok" and "$kimi" on this PC, or the app's own copy of one ("$claude-app"…). %VAR% is expanded.
   */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** ACP: session mode id to use for each role. */
  modes?: Partial<Record<Role, string>>;
  /** ACP: model id / config value. API: model name. */
  model?: string;
  /** API only. */
  apiFormat?: ApiFormat;
  baseUrl?: string;
  /** Name of the secret holding the API key (stored encrypted by the app). */
  apiKeyRef?: string;
  maxTokens?: number;
  /** Anthropic API only: output_config.effort. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** API only: send attached images to the model (the model must take images). Default: on for Anthropic, off for OpenAI-compatible. */
  sendImages?: boolean;
  /** Free-form note shown in the UI (e.g. "미검증"). Not sent to the agent. */
  note?: string;
  /** Instructions sent to this agent only. */
  instructions?: string;
}

/** An MCP server handed to ACP agents at session start (from plugins). Either command (stdio) or url (http). */
export interface McpServerSpec {
  name: string;
  /** stdio: executable. "$node" runs the app's Node. ${pluginDir} and %VAR% are expanded. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** http transport (only for agents that advertise it). */
  url?: string;
  headers?: Record<string, string>;
}

export interface ToolEvent {
  id: string;
  title: string;
  kind?: string;
  status: string;
  /** MCP server the tool belongs to, when the agent says so. */
  mcpServer?: string;
  /** One short line under the title: the command or the first file it touches. */
  brief?: string;
  /** Lines an edit tool added and removed, per file (at most a few files). */
  edits?: { path: string; added: number; removed: number }[];
  /** The room holds the tool's input and output; the window asks for them (tool.detail) when opened. */
  hasDetail?: boolean;
}

/** What a tool call got and gave back, kept apart from the message so long outputs don't ride on every update. */
export interface ToolDetail {
  input?: string;
  output?: string;
  /** A short diff per edited file (changed lines with a little context). */
  diffs?: { path: string; text: string }[];
  /** Images the tool gave back (a browser's screenshot), saved as the project's attachments. */
  images?: { id: string; mime: string }[];
}

/** A file that differs between two checkpoints. status: A added, M modified, D deleted. */
export interface FileChange {
  path: string;
  status: string;
}

/**
 * A file a restore leaves as it is: one the restored .gitignore ignores (it may predate the turn, like .env), one under a
 * folder that is a link (junction/symlink) and so leads out of the project, one that was locked when it was to be saved, or
 * one that is there now but was never saved (a new file over 20MB, or one ignored now), so putting the old one over it
 * could not be undone; one that was not saved for a while, so the checkpoint can't tell whether it was there.
 */
export interface KeptFile {
  path: string;
  why: 'ignored' | 'link' | 'locked' | 'unsaved' | 'unknown';
}

/** Files an agent turn (or a restore) changed, between two checkpoints of the project. */
export interface TurnFiles {
  before: string;
  after: string;
  /** At most MAX_LISTED entries; total has the real count. */
  changes: FileChange[];
  total: number;
  /** Lines added and removed across all the changed text files. */
  added?: number;
  removed?: number;
}

/** An image the user attached to a message; the file lives in the project's data folder (attachments/<id>). */
export interface Attachment {
  /** File name in the attachments folder: a UUID and the image type's extension. */
  id: string;
  /** The name the user's file had. */
  name: string;
  mime: string;
  size: number;
}

/** An attached image as a driver sends it. */
export interface PromptImage {
  name: string;
  mime: string;
  /** Base64. */
  data: string;
  /** Where the file is on disk, for agents that read files themselves. */
  path: string;
}

export interface PromptExtra {
  /** Images of the user messages this prompt carries as new. */
  images?: PromptImage[];
}

export type MessageKind = 'text' | 'system' | 'error';

/** An emoji on a message, and who put it there ("user" or agent ids). */
export interface Reaction {
  emoji: string;
  by: string[];
}

/** The message another one answers, with the start of its text: the message itself may be gone from the room by then. */
export interface ReplyTo {
  id: string;
  n?: number;
  author: string;
  text: string;
}

export interface ChatMessage {
  id: string;
  ts: number;
  /** Its number in the room: how agents name a message ("m12") to react or reply to it. */
  n?: number;
  /** "user", "system" or an agent id. */
  author: string;
  kind: MessageKind;
  text: string;
  thought?: string;
  tools?: ToolEvent[];
  streaming?: boolean;
  taskId?: string;
  /** System messages are hidden from agents unless shared (e.g. task results). */
  share?: boolean;
  /** User message: images attached to it. */
  attachments?: Attachment[];
  /** User message: checkpoint of the files before the agents acted on it. */
  checkpoint?: string;
  /** Agent message: files the turn changed. System message after a restore: what the restore changed. */
  files?: TurnFiles;
  /** System message after a restore: checkpoint that undoes the restore. */
  undo?: string;
  /** An automatic review of another agent's changes. */
  review?: { authorId: string; taskId?: string };
  /** An answer to another agent's in-turn question (ask_agent). */
  askedBy?: string;
  question?: string;
  /** Agent message: its to-do plan as last reported. */
  plan?: PlanEntry[];
  /** Agent message: context and cost after the turn, as the agent reported them. */
  usage?: UsageInfo;
  /** Agent message: when it finished (ts is when it started). */
  doneTs?: number;
  reactions?: Reaction[];
  reply?: ReplyTo;
  /** Agent message without text: the emoji it reacted with instead of answering. */
  reacted?: string[];
  /** Agent message: the tasks it proposed with /task lines, waiting for the user (RoomSettings.taskApproval). */
  proposal?: TaskProposal;
}

export interface TaskProposal {
  items: { agentIds: string[]; description: string }[];
  state: 'pending' | 'approved' | 'dropped';
  /** The tasks made when it was approved. */
  tasks?: string[];
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
  /** What it covers, shown on hover. */
  hint?: string;
}

/** Something the app found in a request: `careful` is asked every time, a `note` is only good to know. */
export interface PermissionFact {
  level: 'careful' | 'note';
  text: string;
}

export interface PermissionRequestInfo {
  id: string;
  agentId: string;
  taskId?: string;
  title: string;
  kind?: string;
  detail?: string;
  /** What the agent wants to do, after its name: "파일을 지우려고 해요". */
  wants: string;
  /** What it does in a few words, and whether those are the agent's own (`said`) or the app's reading. */
  about?: string;
  said?: boolean;
  /** The command, when it is one: `detail` is then what the agent told next to it. */
  command?: string;
  facts?: PermissionFact[];
  /** Asked every time, whatever was allowed before. */
  careful?: boolean;
  options: PermissionOption[];
}

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'merged' | 'discarded';

export interface TaskInfo {
  id: string;
  agentId: string;
  title: string;
  status: TaskStatus;
  branch: string;
  worktree: string;
  /** The project's own folder in there, when the project is a folder inside its repository ("packages/app"). */
  sub?: string;
  baseCommit: string;
  createdAt: number;
  createdBy: string;
  description: string;
  summary?: string;
  error?: string;
  diffStat?: string;
  /** A command of the task's own running now (its folder's setup, the check before a merge, the merge itself). */
  stage?: TaskStage;
  /** A merge waiting for the one before it (and its after-merge command): what it waits for. */
  waiting?: string;
  /** Being discarded: its folder is about to go. */
  discarding?: boolean;
  /** The last run of the check command in the task folder. */
  check?: TaskCheck;
  /** Tasks made together for the same work by different agents share this; the user keeps one of them. */
  group?: string;
  /** The project's branch when the task was made: a pull request goes there. */
  baseBranch?: string;
  /** The pull request made from the task's branch. */
  prUrl?: string;
  /** A request on the finished task, waiting for or under way in the same folder. */
  followUp?: TaskFollowUp;
  /** Runs of the agent so far (the first one and each follow-up). */
  runs?: number;
  /** A notice about the task that is not a failure (a follow-up that was stopped, say). */
  note?: string;
  /** Files this task changed that other open tasks, or the project since the task began, changed too. */
  overlap?: { tasks: { id: string; files: string[] }[]; project: string[] };
  /** Commits on the project's branch that the task's branch doesn't have yet. */
  behind?: number;
  /** A merge the app began in its folder could not be taken back (a program held a file): tried again before the folder is used. */
  mergeLeft?: boolean;
  /** Things a person has to do before the task is merged (try it, check a screen); a merge waits for all of them. */
  todos?: TaskTodo[];
  /** Its pull request on GitHub, as gh last said. */
  pr?: PrStatus;
  /** What its runs took together: time from start to commit, and what the agent reported spending. */
  spent?: TaskSpent;
}

export interface TaskSpent {
  ms: number;
  /** In one currency; runs reported in another are counted in `otherCost`. */
  cost?: { amount: number; currency: string };
  otherCost?: number;
  input?: number;
  output?: number;
}

export interface TaskTodo {
  id: string;
  text: string;
  done: boolean;
}

export interface PrStatus {
  /** OPEN, MERGED or CLOSED. */
  state: string;
  pass: number;
  fail: number;
  pending: number;
  /** Names of the checks that failed (a few). */
  failed: string[];
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or none. */
  review?: string;
  at: number;
}

/** A line of a task's diff the user commented on, for a follow-up. */
export interface DiffComment {
  path: string;
  /** Line number on the side the comment is on. */
  line?: number;
  /** "old": a removed line. */
  side?: 'new' | 'old';
  /** The line's text, so the agent finds it even after other edits. */
  code?: string;
  text: string;
}

export interface TaskFollowUp {
  text: string;
  comments?: DiffComment[];
  /**
   * What the task was before. A follow-up on a done task that doesn't finish leaves it done, its last commit as it was;
   * one still waiting for a free slot when it is cancelled leaves any task as it was.
   */
  from: 'done' | 'failed' | 'cancelled';
  /** Resolving the conflicts of taking in the project's latest commit: the commit, and the files that conflicted. */
  sync?: { head: string; files: string[] };
}

export type TaskStage = 'setup' | 'check' | 'merge' | 'postMerge' | 'pr' | 'sync';

export interface TaskCheck {
  ok: boolean;
  at: number;
  command: string;
  /** The end of what the command printed. */
  output: string;
}

/** Commands and files for task folders, set per project by the user (kept in the app's data, never read from the repository). */
export interface TaskHooks {
  /** Files and folders copied from the project into each new task folder (.env and the like); `*` and `?` work in the last part. */
  copy: string[];
  /** Run in a new task folder before the agent starts, like npm ci. */
  setup: string;
  /** Run in the task folder before a merge; when it fails the merge doesn't happen. */
  check: string;
  /** Run in the project after a merge, like npm install. */
  postMerge: string;
  /** A dev server for a task folder, started in a terminal there. */
  dev: string;
}

export interface RoomSettings {
  mode: RoomMode;
  leaderId?: string;
  /** Chat mode: agents allowed to edit files. */
  executorIds: string[];
  autoApproveEdits: boolean;
  autoApproveCommands: boolean;
  /** Max agent turns triggered by one user message. */
  maxHops: number;
  maxConcurrentTasks: number;
  /** After an agent changes files, another agent reviews the diff. */
  autoReview: boolean;
  /** Reviewer for autoReview; empty: the first other enabled agent. */
  reviewerId?: string;
  /** Setup and merge commands for parallel tasks. */
  hooks?: TaskHooks;
  /** Parallel mode: tasks an agent splits off with /task lines wait for the user to edit and approve them. */
  taskApproval?: boolean;
  /** Tasks started at a time of day, while the app has this project open. */
  schedules?: TaskSchedule[];
}

export interface TaskSchedule {
  id: string;
  name: string;
  /** Local time, HH:MM. */
  time: string;
  /** Days of the week it runs, 0 Sunday to 6 Saturday. */
  days: number[];
  agentIds: string[];
  description: string;
  enabled: boolean;
  /** When it last started its tasks (or was made or changed: it waits for its next time). */
  lastRun?: number;
}

/** How a project starts: which agents are on, room settings, terminals with their commands, the preview page. */
export interface StartSetup {
  id: string;
  name: string;
  /** Agents switched on; the others go off. Agents are shared by every project. */
  agents?: string[];
  settings?: Partial<Pick<RoomSettings, 'mode' | 'leaderId' | 'executorIds' | 'autoApproveEdits' | 'autoApproveCommands' | 'autoReview' | 'reviewerId' | 'maxConcurrentTasks' | 'maxHops'>>;
  /** Shells opened in the project folder, each typing its command (none: just the shell). */
  terminals: { shell: string; command: string }[];
  previewUrl?: string;
  /** The right panel tab to show afterwards. */
  tab?: 'diff' | 'tasks' | 'file' | 'preview' | 'term' | 'logs';
}

export interface RoomSnapshot {
  projectDir: string;
  settings: RoomSettings;
  messages: ChatMessage[];
  tasks: TaskInfo[];
  permissions: PermissionRequestInfo[];
  activeAgentId?: string;
  queue: string[];
  isGitRepo: boolean;
  /** An in-turn question in progress: the active agent asked another agent. */
  asking?: { from: string; to: string };
  /** Why turn checkpoints are off for this project, if they are. */
  checkpointsOff?: string;
}

export type RoomEvent =
  | { type: 'message'; message: ChatMessage }
  /**
   * A streaming message grew: `text` replaces everything from offset `at` on (the same for `thought`), `tools` replaces
   * the tool list. Answers only grow while they stream, so each update carries just the new part.
   */
  | { type: 'message-delta'; id: string; at: number; text: string; thoughtAt?: number; thought?: string; tools?: ToolEvent[] }
  | { type: 'messages-reset'; messages: ChatMessage[] }
  | { type: 'tasks'; tasks: TaskInfo[] }
  | { type: 'permissions'; permissions: PermissionRequestInfo[] }
  | { type: 'status'; activeAgentId?: string; queue: string[]; asking?: { from: string; to: string } }
  | { type: 'settings'; settings: RoomSettings }
  | { type: 'agent-log'; agentId: string; line: string };

export interface PermissionAsk {
  title: string;
  kind?: string;
  detail?: string;
  /** The files it is about, when the agent says so. */
  paths?: string[];
  /** What the agent sent, whole, to tell apart requests that look alike in `detail`; none when it told no more than a title and files. */
  raw?: string;
  /** The command it would run, whole, what the agent says it is for, and what else it tells (the folder it runs in …). */
  command?: string;
  about?: string;
  beside?: string;
  options: PermissionOption[];
  /** MCP server the tool belongs to, when the agent says so. */
  mcpServer?: string;
}

export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: string;
}

/** How much of its context an agent has used, and what its session cost so far (when the agent says). */
export interface UsageInfo {
  used?: number;
  size?: number;
  cost?: { amount: number; currency: string };
  /** API agents: this turn's tokens. */
  input?: number;
  output?: number;
}

export interface DriverEvents {
  onText(chunk: string): void;
  /** The agent's to-do plan, whole each time (an empty list removes it). */
  onPlan?(entries: PlanEntry[]): void;
  onUsage?(u: UsageInfo): void;
  onThought?(chunk: string): void;
  /** detail: the tool's input/output so far, when the driver has them. */
  onTool(ev: ToolEvent, detail?: ToolDetail): void;
  /** An image in a tool's result (base64): kept as a file, the id goes in the tool's details. */
  onImage?(data: string): { id: string; mime: string } | undefined;
  /** Resolve with the chosen optionId, or null to cancel. */
  onPermission(req: PermissionAsk): Promise<string | null>;
}

/** A prompt refused before it reached the agent (busy, mode not set, no session): the room keeps its messages unsent. */
export class NotSentError extends Error {
  readonly notSent = true;
}

export interface PromptResult {
  stopReason: string;
  /** Cancelled before the prompt reached the agent (e.g. stopped while it was starting). */
  notSent?: boolean;
}

export interface AgentDriver {
  readonly profile: AgentProfile;
  readonly cwd: string;
  start(): Promise<void>;
  setRole(role: Role): Promise<void>;
  /** One at a time: a second call while one runs is rejected. */
  prompt(text: string, ev: DriverEvents, extra?: PromptExtra): Promise<PromptResult>;
  /** Stops the running prompt; a cancel during its start keeps the prompt from going out. */
  cancel(): Promise<void>;
  dispose(): Promise<void>;
  /** True from the moment prompt() is called until it returns. */
  isBusy(): boolean;
  /** Changes when the agent's conversation memory starts over (a new session or process). */
  sessionKey?(): string;
  /**
   * Switches the model, keeping the conversation: on the running session, or for the next one. False when it can't
   * (the agent doesn't offer that model live, or going back to its default), and the driver has to start over.
   */
  setModel?(model: string | undefined): Promise<boolean>;
  /** What the started session offers (ACP agents). */
  describe?(): { agent: string; models: { id: string; name: string }[]; currentModel?: string; modes: string[]; images: boolean };
}

export const DEFAULT_SETTINGS: RoomSettings = {
  mode: 'chat',
  executorIds: [],
  autoApproveEdits: true,
  autoApproveCommands: false,
  maxHops: 8,
  maxConcurrentTasks: 2,
  autoReview: false,
};
