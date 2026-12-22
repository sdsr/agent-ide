import type { AgentProfile, ChatMessage, PermissionRequestInfo, RoomSettings, RoomSnapshot, TaskInfo } from '../core/types';
import type { GitHubLogin } from '../server/github';
import type { InstallInfo, ToolState } from '../server/tools';
import type { PluginInfo } from '../server/plugins';
import type { UpdateInfo } from '../server/updater';

export interface AppConfig {
  profiles: AgentProfile[];
  lastProject?: string;
  recentProjects: string[];
  guideSeen?: boolean;
  instructions?: string;
  modelLists?: Record<string, { id: string; name: string }[]>;
}

export interface SessionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  count: number;
}

export interface SessionsState {
  activeId?: string;
  list: SessionMeta[];
}

export interface TermRun {
  id: string;
  command: string;
  output: string;
  done: boolean;
  code?: number | null;
}

export interface UiState {
  connected: boolean;
  config?: AppConfig;
  secretNames: string[];
  room?: RoomSnapshot;
  sessions?: SessionsState;
  plugins: PluginInfo[];
  pluginDir?: string;
  terms: TermRun[];
  logs: Record<string, string[]>;
  update?: UpdateInfo;
  buildId?: string;
  /** Problems the server wants the user to see (a broken settings file was set aside). */
  warnings: string[];
  /** The last run of the app didn't end as it should. */
  lastCrash?: { at: number; why?: string; seen?: boolean };
  /** Agent programs the app can install: which are here, and the installs of this run. */
  tools?: ToolState;
  installs: InstallInfo[];
  /** A GitHub login going on, or how the last one ended. */
  github?: GitHubLogin;
}

export const initialState: UiState = { connected: false, secretNames: [], plugins: [], terms: [], logs: {}, warnings: [], installs: [] };

export type Action = { type: 'connected'; value: boolean } | { type: 'event'; ev: any } | { type: 'term-start'; id: string; command: string };

function upsertMessage(list: ChatMessage[], m: ChatMessage): ChatMessage[] {
  for (let i = list.length - 1; i >= 0 && i >= list.length - 60; i--) {
    if (list[i].id === m.id) {
      const next = list.slice();
      next[i] = m;
      return next;
    }
  }
  if (list.some((x) => x.id === m.id)) return list.map((x) => (x.id === m.id ? m : x));
  return [...list, m];
}

/** Adds a streaming update to the message the window has; it needs everything before the update's offset. */
function applyDelta(list: ChatMessage[], ev: { id: string; at: number; text: string; thoughtAt?: number; thought?: string; tools?: ChatMessage['tools'] }): ChatMessage[] {
  let i = list.length - 1;
  while (i >= 0 && list[i].id !== ev.id) i--;
  if (i < 0) return list;
  const m = list[i];
  // A missed update leaves a hole; the whole message arrives when the answer ends.
  if (ev.at > m.text.length) return list;
  const next: ChatMessage = { ...m, text: m.text.slice(0, ev.at) + ev.text };
  if (ev.thought !== undefined && ev.thoughtAt !== undefined) {
    const t = m.thought ?? '';
    if (ev.thoughtAt <= t.length) next.thought = t.slice(0, ev.thoughtAt) + ev.thought;
  }
  if (ev.tools) next.tools = ev.tools;
  const out = list.slice();
  out[i] = next;
  return out;
}

function roomEvent(room: RoomSnapshot, ev: any): RoomSnapshot {
  switch (ev.type) {
    case 'message':
      return { ...room, messages: upsertMessage(room.messages, ev.message as ChatMessage) };
    case 'message-delta':
      return { ...room, messages: applyDelta(room.messages, ev) };
    case 'messages-reset':
      return { ...room, messages: ev.messages };
    case 'tasks':
      return { ...room, tasks: ev.tasks as TaskInfo[] };
    case 'permissions':
      return { ...room, permissions: ev.permissions as PermissionRequestInfo[] };
    case 'status':
      return { ...room, activeAgentId: ev.activeAgentId, queue: ev.queue, asking: ev.asking };
    case 'settings':
      return { ...room, settings: ev.settings as RoomSettings };
    default:
      return room;
  }
}

export function reducer(state: UiState, action: Action): UiState {
  switch (action.type) {
    case 'connected':
      return { ...state, connected: action.value };
    case 'term-start':
      if (state.terms.some((t) => t.id === action.id)) return state;
      return { ...state, terms: [...state.terms.slice(-19), { id: action.id, command: action.command, output: '', done: false }] };
    case 'event': {
      const ev = action.ev;
      if (ev.type === 'state') {
        return {
          ...state,
          config: ev.state.config,
          secretNames: ev.state.secretNames ?? [],
          room: ev.state.room,
          sessions: ev.state.sessions,
          plugins: ev.state.plugins ?? [],
          pluginDir: ev.state.pluginDir,
          update: ev.state.update ?? state.update,
          buildId: ev.state.buildId ?? state.buildId,
          warnings: ev.state.warnings ?? [],
          lastCrash: ev.state.lastCrash,
          tools: ev.state.tools,
          installs: ev.state.installs ?? [],
          github: ev.state.github,
        };
      }
      if (ev.type === 'tools') return { ...state, tools: ev.tools };
      if (ev.type === 'install') return { ...state, tools: ev.tools, installs: [...state.installs.filter((x) => x.tool !== ev.info.tool), ev.info] };
      if (ev.type === 'github') return { ...state, github: ev.login ?? undefined };
      if (ev.type === 'update') return { ...state, update: ev.update };
      if (ev.type === 'sessions') return { ...state, sessions: ev.sessions };
      if (ev.type === 'room') {
        const inner = ev.ev;
        if (inner.type === 'agent-log') {
          const arr = [...(state.logs[inner.agentId] ?? []), `${new Date().toLocaleTimeString()} ${inner.line}`].slice(-300);
          return { ...state, logs: { ...state.logs, [inner.agentId]: arr } };
        }
        if (!state.room) return state;
        return { ...state, room: roomEvent(state.room, inner) };
      }
      if (ev.type === 'term') {
        let terms = state.terms;
        if (!terms.some((t) => t.id === ev.id)) terms = [...terms.slice(-19), { id: ev.id, command: ev.command ?? '', output: '', done: false }];
        terms = terms.map((t) =>
          t.id === ev.id
            ? { ...t, command: ev.command ?? t.command, output: (t.output + (ev.data ?? '')).slice(-200_000), done: !!ev.done || t.done, code: ev.done ? ev.code : t.code }
            : t,
        );
        return { ...state, terms };
      }
      return state;
    }
  }
}
