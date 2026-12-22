// Room logic with scripted fake agents (no AI calls): turn checkpoints, restore, automatic review, ask_agent rules,
// plus restore's safety rules (.gitignore changes, junctions, locked files), task merges, stop and session handling.
// Usage: npx tsx scripts/room-test.ts [part/parts]   (needs git on PATH; Windows for the locked-file case)
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Checkpoints } from '../src/core/checkpoints';
import * as G from '../src/core/git';
import { mcpServerOf } from '../src/core/acp-driver';
import { isFileLink, linkedFile } from '../src/core/links';
import { mdParts } from '../src/core/mdparts';
import { runTool } from '../src/core/api-tools';
import { leaves, within } from '../src/core/paths';
import { AGY_COMMAND, ALL_PRESETS, DEFAULT_PROFILES, EXTRA_PRESETS, upgradeSavedProfiles } from '../src/core/presets';
import { prForBranch, prStatus } from '../src/server/gitops';
import { acpMcpServers, BROWSER_MANIFEST } from '../src/server/plugins';
import { summarizePr } from '../src/core/prstatus';
import { parseRegistry, profileFromEntry } from '../src/core/acp-registry';
import { AGY_INSTALL_URL, missingProgram, resolveCommand } from '../src/core/proc';
import { initRepo } from '../src/server/envcheck';
import { Terminals } from '../src/server/terminals';
import { copyIntoTask } from '../src/core/hooks';
import { directives, emojiOf, QUICK_EMOJI, shownSoFar } from '../src/core/reactions';
import { Room } from '../src/core/room';
import { initialState, reducer, type UiState } from '../src/ui/store';
import { NotSentError, type AgentDriver, type AgentProfile, type ChatMessage, type DriverEvents, type Role, type RoomEvent, type RoomSettings, type TaskInfo } from '../src/core/types';

/** ctx.stop resolves when the room cancels the prompt; a script may ignore it, like an agent that keeps going. */
type Script = (prompt: string, role: Role, turn: number, ctx: { stop: Promise<void>; cwd: string; ev: DriverEvents }) => Promise<string> | string;

class FakeDriver implements AgentDriver {
  private busy = false;
  private role: Role = 'advisor';
  private turn = 0;
  private onCancel?: () => void;
  prompts: string[] = [];
  roles: Role[] = [];
  /** Bump to act as if the agent's session started over (crash, kill). */
  key = 1;
  /** start() waits for this (a slow cold start). */
  startGate?: Promise<void>;
  /** The next prompt is refused before it reaches the agent (e.g. the advisor mode could not be set). */
  refuseNext?: string;
  constructor(
    readonly profile: AgentProfile,
    readonly cwd: string,
    private script: Script,
  ) {}
  async start() {
    await this.startGate;
  }
  async setRole(r: Role) {
    this.role = r;
  }
  sessionKey() {
    return String(this.key);
  }
  async prompt(text: string, ev: DriverEvents) {
    if (this.busy) throw new Error('two prompts at once on one session');
    if (this.refuseNext) {
      const why = this.refuseNext;
      this.refuseNext = undefined;
      throw new NotSentError(why);
    }
    this.busy = true;
    this.prompts.push(text);
    this.roles.push(this.role);
    const stop = new Promise<void>((r) => (this.onCancel = r));
    try {
      ev.onText(await this.script(text, this.role, ++this.turn, { stop, cwd: this.cwd, ev }));
      return { stopReason: 'end_turn' };
    } finally {
      this.busy = false;
      this.onCancel = undefined;
    }
  }
  async cancel() {
    this.onCancel?.();
  }
  async dispose() {}
  isBusy() {
    return this.busy;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(20);
  }
}
/** The task's own text in a worker prompt. The prompt also lists other tasks' titles ([같은 프로젝트의 다른 작업]), so a
 * script that matches the whole prompt can hit another task's title. */
const own = (p: string): string => /\[작업 #\w+\] \(요청: .*\)\n(.+)/.exec(p)?.[1] ?? p;
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

let failures = 0;
function check(ok: boolean, what: string, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

// "2/3" on the command line runs every third block from the second, so parts can run at once in processes of their own.
const [part, parts] = (process.argv[2] ?? '1/1').split('/').map(Number);
if (!(part >= 1 && part <= parts)) throw new Error('usage: room-test.ts [part/parts]');
let block = 0;
const mine = (): boolean => block++ % parts === part - 1;

const base = path.join(os.tmpdir(), parts > 1 ? `ai-de-room-test-${part}` : 'ai-de-room-test');
rmSync(base, { recursive: true, force: true });

const profiles: AgentProfile[] = [
  { ...DEFAULT_PROFILES.find((p) => p.id === 'claude')!, id: 'a', name: 'A', enabled: true },
  { ...DEFAULT_PROFILES.find((p) => p.id === 'gemini')!, id: 'b', name: 'B', enabled: true },
];

interface RoomExtras {
  git?: boolean;
  onDriver?: (d: FakeDriver) => void;
  persist?: () => void;
  onEvent?: (ev: RoomEvent) => void;
  release?: (dir: string) => Promise<void>;
  now?: () => number;
}

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: 'pipe' });

async function makeRoom(name: string, settings: Partial<RoomSettings>, scripts: Record<string, Script>, extras: RoomExtras = {}) {
  const dir = path.join(base, name, 'proj');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'main.ts'), 'export const x = 1;\r\n');
  if (extras.git) {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
  }
  const drivers: Record<string, FakeDriver> = {};
  const all: FakeDriver[] = [];
  let idle!: () => void;
  let wait = new Promise<void>((r) => (idle = r));
  let sawTurn = false;
  const room = new Room({
    projectDir: dir,
    profiles,
    settings,
    worktreeRoot: path.join(base, name, 'wt'),
    checkpoints: new Checkpoints(dir, path.join(base, name, 'cp.git')),
    canAsk: () => true,
    createDriver: (profile, cwd) => {
      const d = new FakeDriver(profile, cwd, scripts[profile.id] ?? (() => '(없음)'));
      all.push(d);
      if (cwd === dir) drivers[profile.id] = d;
      extras.onDriver?.(d);
      return d;
    },
    persist: extras.persist,
    releaseFolder: extras.release,
    now: extras.now,
    onEvent: (ev) => {
      extras.onEvent?.(ev);
      if (ev.type !== 'status') return;
      if (ev.activeAgentId) sawTurn = true;
      if (sawTurn && !ev.activeAgentId && !ev.queue.length && !ev.asking) {
        sawTurn = false;
        idle();
      }
    },
  });
  await room.init();
  const post = async (text: string) => {
    wait = new Promise<void>((r) => (idle = r));
    room.postUser(text);
    await wait;
  };
  const agentMsgs = () => room.snapshot().messages.filter((m) => m.author !== 'user' && m.author !== 'system');
  const systemMsgs = () => room.snapshot().messages.filter((m) => m.author === 'system').map((m) => m.text);
  /** Waits until no turn runs or waits (for tests that drive the room by hand). */
  const settled = async () => {
    const quiet = () => {
      const s = room.snapshot();
      return !s.activeAgentId && !s.queue.length && !s.asking;
    };
    for (let ok = 0; ok < 3; ok = quiet() ? ok + 1 : 0) await sleep(30);
  };
  return { room, dir, drivers, all, post, agentMsgs, systemMsgs, settled };
}

const fmt = (ms: ChatMessage[]) => ms.map((m) => `${m.author}${m.review ? '(review)' : ''}${m.askedBy ? `(ask:${m.askedBy})` : ''}`).join(' → ');

// 1. A changes a file, B reviews and sends it back, A answers "@b" without changing files: no further exchange.
if (mine()) {
  const t = await makeRoom('review', { mode: 'lead', leaderId: 'a', autoReview: true, reviewerId: 'b', maxHops: 8 }, {
    a: (p, _r, n) => {
      if (n === 1) {
        writeFileSync(path.join(path.join(base, 'review', 'proj'), 'div.ts'), 'export const div = (a: number, b: number) => a / b;\n');
        return 'div.ts를 만들었어.';
      }
      return '@b 맞아. 근데 사용자 확인 없이 동작을 바꾸진 않을게.';
    },
    b: (p) => (p.includes('[자동 리뷰 요청]') && p.includes('div.ts') ? '@a 0으로 나누기 처리가 없어.' : '알겠어.'),
  });
  await t.post('div 함수 만들어 줘');
  const ms = t.agentMsgs();
  check(fmt(ms) === 'a → b(review) → a', 'review sent back once, reply to reviewer starts no exchange', fmt(ms));
  const user = t.room.snapshot().messages.find((m) => m.author === 'user')!;
  check(!!user.checkpoint, 'user message has a checkpoint');
  const first = ms[0];
  check(first.files?.changes.map((c) => `${c.status} ${c.path}`).join(',') === 'A div.ts', 'author turn lists its files', JSON.stringify(first.files?.changes));
  check(!ms[1].files && !ms[2].files, 'turns that changed nothing have no file list');
  check(t.drivers.b.prompts[0].includes('+export const div'), 'review prompt carries the diff');

  // Restore to before the message, then undo the restore.
  const r = await t.room.checkpointRestore(user.checkpoint!);
  check(r.total === 1 && !existsSync(path.join(t.dir, 'div.ts')), 'restore removes the file the turn added');
  check(readFileSync(path.join(t.dir, 'main.ts'), 'utf8') === 'export const x = 1;\r\n', 'untouched CRLF file stays byte-exact');
  const sys = t.room.snapshot().messages.at(-1)!;
  check(sys.author === 'system' && !!sys.share && !!sys.undo, 'restore notice is shared with agents and can be undone');
  await t.room.checkpointRestore(sys.undo!);
  check(existsSync(path.join(t.dir, 'div.ts')), 'undoing the restore brings the file back');
  await t.room.dispose();
}

// 2. A fix gets re-reviewed; reviews per user message are limited.
if (mine()) {
  let fixes = 0;
  const t = await makeRoom('loop', { mode: 'lead', leaderId: 'a', autoReview: true, reviewerId: 'b', maxHops: 12 }, {
    a: () => {
      writeFileSync(path.join(base, 'loop', 'proj', 'f.ts'), `export const v = ${++fixes};\n`);
      return fixes === 1 ? '만들었어.' : '@b 고쳤어.';
    },
    b: () => '@a 아직 문제가 있어.',
  });
  await t.post('f.ts 만들어');
  const ms = t.agentMsgs();
  check(fmt(ms) === 'a → b(review) → a → b(review) → a', 'each fix is re-reviewed, at most 2 reviews per message', fmt(ms));
  await t.room.dispose();
}

// 3. ask_agent: only the active agent asks; the answer is returned and shown; the caller doesn't see it again.
if (mine()) {
  let answer = '';
  let notActive = '';
  let self = '';
  const ctx: { room?: Room } = {};
  const t = await makeRoom('ask', { mode: 'lead', leaderId: 'a', maxHops: 8 }, {
    a: async (_p, _r, n) => {
      if (n === 1) {
        answer = await ctx.room!.askAgent('a', 'b', '2+3은?');
        self = await ctx.room!.askAgent('a', 'a', '나?').catch((e) => e.message);
        return `B가 ${answer}라고 했어.`;
      }
      return '다음 턴';
    },
    b: async (p, role) => {
      notActive = await ctx.room!.askAgent('b', 'a', '되묻기').catch((e) => e.message);
      return role === 'advisor' && p.includes('[질문]') && p.includes('2+3은?') ? '5' : `잘못된 프롬프트(${role})`;
    },
  });
  ctx.room = t.room;
  await t.post('B에게 물어봐');
  check(answer === '5', 'askAgent returns the answer', answer);
  check(/차례인 에이전트만/.test(notActive), 'the asked agent cannot ask back', notActive);
  check(/없거나 꺼져/.test(self), 'an agent cannot ask itself', self);
  const ms = t.agentMsgs();
  check(fmt(ms) === 'a → b(ask:a)', 'answer shows in the room as a reply to the question', fmt(ms));
  await t.post('@a 계속해');
  check(!t.drivers.a.prompts[1].includes('[@a의 질문'), "the caller doesn't get the answer again in its next turn");
  await t.post('@b 안녕');
  const last = t.drivers.b.prompts.at(-1)!;
  check(last.includes('[대화방 새 메시지]') && last.includes('B에게 물어봐'), "answering a question doesn't use up the asked agent's unread messages");
  await t.room.dispose();
}

const read = (f: string) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const readdirSafe = (d: string) => {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
};

// 4. A turn drops lines from .gitignore: undo must not delete the files those lines hid (.env existed before the turn).
if (mine()) {
  const dir = path.join(base, 'ignore', 'proj');
  mkdirSync(path.join(dir, 'secrets'), { recursive: true });
  writeFileSync(path.join(dir, '.gitignore'), '.env\nsecrets/\n');
  writeFileSync(path.join(dir, '.env'), 'KEY=1\n');
  writeFileSync(path.join(dir, 'secrets', 'key.pem'), 'pem\n');
  writeFileSync(path.join(dir, 'main.ts'), 'v1\n');
  const cp = new Checkpoints(dir, path.join(base, 'ignore', 'cp.git'));
  const before = (await cp.snapshot('before'))!;
  writeFileSync(path.join(dir, '.gitignore'), '# 정리함\n');
  writeFileSync(path.join(dir, 'main.ts'), 'v2\n');
  writeFileSync(path.join(dir, 'new.ts'), 'new\n');
  const after = (await cp.snapshot('after'))!;
  const turn = await cp.changes(before, after);
  check(turn.some((c) => c.path === '.env' && c.status === 'A'), 'setup: the un-ignored .env shows up as added', JSON.stringify(turn));
  const p = await cp.preview(before);
  const kept = p.kept.map((k) => `${k.why} ${k.path}`).sort().join(',');
  check(kept === 'ignored .env,ignored secrets/key.pem', 'preview keeps files the restored .gitignore ignores', kept);
  check(!p.changes.some((c) => c.path === '.env'), 'preview does not list them as deleted');
  const r = await cp.restore(before);
  check(existsSync(path.join(dir, '.env')) && existsSync(path.join(dir, 'secrets', 'key.pem')), 'restore leaves .env and secrets/key.pem on disk');
  check(!existsSync(path.join(dir, 'new.ts')), 'restore still deletes a file the turn created');
  check(read(path.join(dir, 'main.ts')) === 'v1\n' && read(path.join(dir, '.gitignore')) === '.env\nsecrets/\n', 'restore puts edited files and .gitignore back');
  check(!r.errors.length, 'restore reports no errors', r.errors.join('; '));
}

// 5. A junction to a folder outside the project: its files are not saved, and a restore never writes through it.
if (mine()) {
  const root = path.join(base, 'junction');
  const dir = path.join(root, 'proj');
  const outside = path.join(root, 'outside');
  mkdirSync(dir, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, 'precious.txt'), 'outside v1\n');
  writeFileSync(path.join(dir, 'main.ts'), 'v1\n');
  symlinkSync(outside, path.join(dir, 'link'), 'junction');
  const cp = new Checkpoints(dir, path.join(root, 'cp.git'));
  const s1 = (await cp.snapshot('s1'))!;
  writeFileSync(path.join(outside, 'precious.txt'), 'outside v2\n');
  writeFileSync(path.join(outside, 'new-outside.txt'), 'n\n');
  writeFileSync(path.join(dir, 'main.ts'), 'v2\n');
  const s2 = (await cp.snapshot('s2'))!;
  const ch = (await cp.changes(s1, s2)).map((c) => c.path).join(',');
  check(ch === 'main.ts', 'files under a junction are not saved', ch);
  await cp.restore(s1);
  check(read(path.join(outside, 'precious.txt')) === 'outside v2\n' && existsSync(path.join(outside, 'new-outside.txt')), 'restore leaves files outside the project alone');
  check(read(path.join(dir, 'main.ts')) === 'v1\n', 'restore still puts project files back');

  // A checkpoint saved while "link" was a real folder (or by an older version that followed junctions).
  const dir2 = path.join(root, 'proj2');
  mkdirSync(path.join(dir2, 'link'), { recursive: true });
  writeFileSync(path.join(dir2, 'link', 'precious.txt'), 'inside v1\n');
  const cp2 = new Checkpoints(dir2, path.join(root, 'cp2.git'));
  const old = (await cp2.snapshot('old'))!;
  rmSync(path.join(dir2, 'link'), { recursive: true });
  symlinkSync(outside, path.join(dir2, 'link'), 'junction');
  const p = await cp2.preview(old);
  check(p.kept.some((k) => k.why === 'link' && k.path === 'link/precious.txt') && !p.changes.length, 'preview of an old checkpoint keeps paths under the junction', JSON.stringify(p));
  await cp2.restore(old);
  check(read(path.join(outside, 'precious.txt')) === 'outside v2\n', 'restoring an old checkpoint does not write through the junction');
}

// 6. Task merge: a merge the user has under way is left alone; a task merge that conflicts is taken back.
if (mine()) {
  const repo = path.join(base, 'merge', 'repo');
  mkdirSync(repo, { recursive: true });
  const g = (...args: string[]) => git(repo, ...args);
  const a = path.join(repo, 'a.txt');
  g('init', '-q', '-b', 'main');
  writeFileSync(a, 'base\n');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('checkout', '-qb', 'feature');
  writeFileSync(a, 'feature\n');
  g('commit', '-qam', 'feature');
  g('checkout', '-qb', 'task', 'main');
  writeFileSync(a, 'task\n');
  g('commit', '-qam', 'task');
  g('checkout', '-q', 'main');
  writeFileSync(a, 'main\n');
  g('commit', '-qam', 'main');
  try {
    g('merge', 'feature');
  } catch {
    /* conflict, as intended */
  }
  writeFileSync(a, 'HAND-RESOLVED\n');
  const mergeHead = path.join(repo, '.git', 'MERGE_HEAD');
  const r1 = await G.mergeBranch(repo, 'task', 'merge task');
  check(!r1.ok && !r1.aborted && existsSync(mergeHead) && read(a) === 'HAND-RESOLVED\n', "the user's merge in progress is left alone", r1.output);
  g('merge', '--abort');
  const r2 = await G.mergeBranch(repo, 'task', 'merge task');
  check(!r2.ok && r2.aborted && !existsSync(mergeHead) && read(a) === 'main\n', 'a conflicting task merge is aborted, leaving the project as it was', r2.output.slice(0, 200));
}

// 7. Stop, then a new message before the stopped turn has returned: what the stopped turn says must not start turns.
if (mine()) {
  const g = gate();
  const t = await makeRoom('stoprace', { mode: 'lead', leaderId: 'a', maxHops: 8 }, {
    a: async (_p, _r, n) => {
      if (n === 1) {
        await g.wait; // ignores the cancel for a while, like a slow agent
        return '작업하던 중이었어. @b 이어서 고쳐 줘';
      }
      return 'A 두 번째 답';
    },
    b: () => 'B 답',
  });
  t.room.postUser('첫 질문');
  await until(() => t.drivers.a?.prompts.length === 1, 'a starts');
  t.room.stop();
  t.room.postUser('@a 다른 질문');
  g.open();
  await t.settled();
  check(!t.drivers.b?.prompts.length, 'a stopped turn that answers late starts no turn for the agent it mentions', fmt(t.agentMsgs()));
  check(t.drivers.a.prompts.length === 2, 'the new message still gets its turn');
  await t.room.dispose();
}

// 8. Automatic review is a turn of its own: the reviewer's waiting turn keeps its role and its unread messages.
if (mine()) {
  const t = await makeRoom('review2', { mode: 'chat', executorIds: ['a', 'b'], autoReview: true, reviewerId: 'b', maxHops: 8 }, {
    a: (_p, _r, n) => {
      if (n === 1) writeFileSync(path.join(base, 'review2', 'proj', 'a.ts'), 'export const a = 1;\n');
      return n === 1 ? 'a.ts 만들었어' : 'ok';
    },
    b: (p) => (p.includes('[자동 리뷰 요청]') ? 'LGTM' : 'B 차례 답'),
  });
  await t.post('둘 다 해 줘');
  check(fmt(t.agentMsgs()) === 'a → b(review) → b', 'review runs before, not instead of, the reviewer waiting turn', fmt(t.agentMsgs()));
  check(t.drivers.b.roles.join(',') === 'advisor,leader', 'the reviewer keeps its own role for its own turn', t.drivers.b.roles.join(','));
  const own = t.drivers.b.prompts[1] ?? '';
  check(own.includes('[대화방 새 메시지]') && own.includes('둘 다 해 줘'), "the review doesn't use up the reviewer's unread messages");
  await t.room.dispose();
}

// 9. Changing an agent's run settings starts a new session: it gets the conversation again. Not while it answers.
if (mine()) {
  const g = gate();
  let holding = false;
  const t = await makeRoom('profiles', { mode: 'lead', leaderId: 'a' }, {
    a: async (_p, _r, n) => {
      if (holding) await g.wait;
      return `답 ${n}`;
    },
  });
  await t.post('내 이름은 민수야. 기억해.');
  await t.post('빌드 타깃은 Android야.');
  const first = t.drivers.a;
  const changed = (model: string) => profiles.map((p) => (p.id === 'a' ? { ...p, model } : p));
  await t.room.updateProfiles(changed('other-model'));
  await t.post('내 이름이 뭐였지?');
  const second = t.drivers.a;
  const p0 = second.prompts[0] ?? '';
  check(first !== second && p0.includes('[Ai-De 안내]') && p0.includes('[이전 대화 기록]') && p0.includes('민수') && p0.includes('Android'), 'the new session gets the introduction and the conversation so far');
  check(p0.indexOf('내 이름이 뭐였지?') > p0.indexOf('[대화방 새 메시지]'), 'the new question comes as a new message, not as history');
  holding = true;
  t.room.postUser('긴 작업');
  await until(() => t.room.snapshot().activeAgentId === 'a' && second.isBusy(), 'a answers');
  const refused = await t.room.updateProfiles(changed('third-model')).then(() => '', (e) => e.message);
  check(/답하는 중/.test(refused) && t.drivers.a === second, 'changing run settings of an agent that is answering is refused', refused);
  const noteOnly = await t.room.updateProfiles(changed('other-model').map((p) => (p.id === 'a' ? { ...p, note: '메모' } : p))).then(() => 'ok', (e) => e.message);
  check(noteOnly === 'ok' && t.drivers.a === second, 'editing a note keeps the session even mid-turn', noteOnly);
  g.open();
  await t.settled();
  await t.room.dispose();
}

// 10. Stop while the agent is still starting: nothing goes out; a new agent session gets introduced again.
if (mine()) {
  const g = gate();
  const t = await makeRoom('coldstop', { mode: 'lead', leaderId: 'a' }, { a: (_p, _r, n) => `답 ${n}` }, {
    onDriver: (d) => {
      if (d.profile.id === 'a') d.startGate = g.wait;
    },
  });
  t.room.postUser('첫 질문');
  await until(() => t.room.snapshot().activeAgentId === 'a' && !!t.drivers.a, 'a starts');
  await sleep(100);
  t.room.stop();
  await t.settled();
  check(t.drivers.a.prompts.length === 0, 'a stop during a slow start sends nothing');
  g.open();
  await t.post('다시');
  const p1 = t.drivers.a.prompts[0] ?? '';
  check(p1.includes('[Ai-De 안내]') && p1.includes('첫 질문') && p1.includes('다시'), 'the next turn still has the introduction and the unanswered message');
  t.drivers.a.key++;
  await t.post('세 번째');
  const p2 = t.drivers.a.prompts.at(-1)!;
  check(p2.includes('[Ai-De 안내]') && p2.includes('[이전 대화 기록]') && p2.includes('다시'), 'a restarted agent session gets the introduction and recent history again');
  await t.room.dispose();
}

// 11. A question still open when the asker's turn ends is cancelled before the asked agent's own turn runs.
if (mine()) {
  const ctx: { room?: Room } = {};
  let askError = '';
  const t = await makeRoom('askend', { mode: 'lead', leaderId: 'a', maxHops: 8 }, {
    a: (_p, _r, n) => {
      if (n === 1) {
        // The bridge call is left open (the agent gave up on the tool without telling us) and the turn ends.
        ctx.room!.askAgent('a', 'b', '오래 걸리는 질문').catch((e) => (askError = e.message));
        return '@b 답이 늦네. 대화방에서 답해 줘';
      }
      return 'ok';
    },
    b: async (p, _r, _n, { stop }) => {
      if (p.includes('[질문]')) {
        await stop;
        return '';
      }
      return 'B 정식 답';
    },
  });
  ctx.room = t.room;
  await t.post('시작');
  await t.settled();
  const ms = t.agentMsgs();
  check(fmt(ms).startsWith('a → b(ask:a) → b'), 'the open question ends with the turn, then b answers in its own turn', fmt(ms));
  check(/취소/.test(askError) && ms[1]?.text === '(중단됨)', 'the question reports that it was cancelled', askError);
  check(ms[2]?.text === 'B 정식 답', "b's own turn ran on a free session", ms[2]?.text);
  await t.room.dispose();
}

// 12. After dispose (project or conversation switch), a turn that ends late writes nothing and sends nothing.
if (mine()) {
  const g = gate();
  let saves = 0;
  let events = 0;
  const t = await makeRoom('late', { mode: 'lead', leaderId: 'a' }, {
    a: async () => {
      await g.wait;
      return '늦은 답';
    },
  }, { persist: () => saves++, onEvent: () => events++ });
  t.room.postUser('질문');
  await until(() => t.drivers.a?.prompts.length === 1, 'a starts');
  await t.room.dispose();
  const at = { saves, events };
  g.open();
  await sleep(1500);
  check(saves === at.saves && events === at.events, 'a disposed room neither saves nor sends events', `saves ${at.saves}→${saves}, events ${at.events}→${events}`);
}

// 13. Tasks: uncommitted edits are flagged, a worker's own commit counts as a change, a cancel during setup stops it.
if (mine()) {
  const released: { dir: string; existed: boolean }[] = [];
  const t = await makeRoom('tasks', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 2 }, {
    b: (_p, _r, _n, { cwd }) => {
      writeFileSync(path.join(cwd, 'feature.ts'), 'export const f = 1;\n');
      git(cwd, 'add', '.');
      git(cwd, 'commit', '-qm', 'worker committed itself');
      return '기능 추가하고 커밋했어';
    },
  }, { git: true, release: async (dir) => void released.push({ dir, existed: existsSync(dir) }) });
  writeFileSync(path.join(t.dir, 'main.ts'), 'export const x = 2; // not committed\n');
  const task = (await t.room.createTask('b', '기능 추가', 'user'))!;
  check(/커밋하지 않은 변경/.test(t.systemMsgs().find((m) => m.includes(`#${task.id}을`)) ?? ''), 'creating a task with uncommitted edits warns that the task starts from the last commit');
  await until(() => task.status !== 'running' && task.status !== 'queued', 'task ends', 60000);
  const done = t.systemMsgs().find((m) => m.includes(`작업 #${task.id} 완료`)) ?? '';
  check(task.status === 'done' && done.includes('feature.ts') && !done.includes('바뀐 파일이 없어'), "a worker that committed its own work is reported with its changes", done.slice(0, 200));
  const second = (await t.room.createTask('b', '두 번째', 'user'))!;
  await t.room.cancelTask(second.id);
  await until(() => !t.room.isBusy(), 'tasks idle', 60000);
  check(second.status === 'cancelled' && !t.all.some((d) => d.cwd === second.worktree && d.prompts.length), 'a task cancelled while its worktree is made never prompts the worker');
  await t.room.discardTask(task.id);
  await t.room.discardTask(second.id);
  check(released.length >= 2 && released.every((r) => r.existed) && released.some((r) => r.dir === task.worktree), 'a task folder is let go of (terminals in it closed) before it is deleted', JSON.stringify(released));
  await t.room.dispose();
}

// 14. A file another program holds open: the snapshot saves everything else, and restores leave that file alone.
if (mine() && process.platform === 'win32') {
  const lock = (file: string) =>
    new Promise<() => Promise<void>>((resolve, reject) => {
      const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$f=[IO.File]::Open('${file}','Open','ReadWrite','None'); 'locked'; [Console]::In.ReadLine() | Out-Null; $f.Close()`], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      ps.on('error', reject);
      ps.stdout.on('data', (d) => {
        if (String(d).includes('locked')) resolve(() => new Promise<void>((r) => (ps.on('exit', () => r()), ps.stdin.end('\n'))));
      });
    });
  const dir = path.join(base, 'locked', 'proj');
  mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'app.db');
  writeFileSync(db, 'v1');
  writeFileSync(path.join(dir, 'main.ts'), 'm1\n');
  const cp = new Checkpoints(dir, path.join(base, 'locked', 'cp.git'));
  await cp.snapshot('s0');
  writeFileSync(db, 'v2');
  writeFileSync(path.join(dir, 'main.ts'), 'm2\n');
  let unlock = await lock(db);
  const s1 = await cp.take('s1');
  await unlock();
  check(!!s1.id && s1.skipped.join(',') === 'app.db' && !cp.disabled, 'a locked file is skipped, the rest is saved', JSON.stringify(s1));
  writeFileSync(db, 'v3');
  const p = await cp.preview(s1.id!);
  check(p.kept.some((k) => k.path === 'app.db' && k.why === 'locked') && !p.changes.some((c) => c.path === 'app.db'), 'preview keeps the file that was locked at the checkpoint', JSON.stringify(p));
  await cp.restore(s1.id!);
  check(readFileSync(db, 'utf8') === 'v3', 'restore does not put an old copy over it');
  // The same checkpoint as versions up to 0.6.4 wrote it, under the app's earlier name.
  const cpGit = (...args: string[]) => execFileSync('git', ['--git-dir', path.join(base, 'locked', 'cp.git'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
  const older = cpGit('commit-tree', cpGit('rev-parse', `${s1.id}^{tree}`), '-m', 's1\n\nAgentIDE-Skipped: ["app.db"]');
  const p0 = await cp.preview(older);
  check(p0.kept.some((k) => k.path === 'app.db' && k.why === 'locked') && !p0.changes.some((c) => c.path === 'app.db'), 'a checkpoint of an earlier version keeps it too', JSON.stringify(p0));
  const fresh = path.join(dir, 'new.db');
  writeFileSync(fresh, 'n');
  unlock = await lock(fresh);
  const s2 = await cp.take('s2');
  await unlock();
  await cp.restore(s2.id!);
  check(s2.skipped.includes('new.db') && existsSync(fresh), 'a new file that was locked is not deleted by a restore');
  mkdirSync(path.join(dir, 'sub'), { recursive: true });
  const kr = path.join(dir, 'sub', '한글 파일.db');
  writeFileSync(kr, 'k1');
  await cp.snapshot('k0');
  writeFileSync(kr, 'k2');
  unlock = await lock(kr);
  const s3 = await cp.take('s3');
  await unlock();
  writeFileSync(kr, 'k3');
  await cp.restore(s3.id!);
  check(s3.skipped.includes('sub/한글 파일.db') && readFileSync(kr, 'utf8') === 'k3', 'a locked file with a Korean name in a subfolder is matched the same way', JSON.stringify(s3.skipped));

  const t = await makeRoom('lockedroom', { mode: 'lead', leaderId: 'a' }, {
    a: () => {
      writeFileSync(path.join(base, 'lockedroom', 'proj', 'out.ts'), 'x\n');
      return '만들었어';
    },
  });
  writeFileSync(path.join(t.dir, 'app.db'), 'db');
  unlock = await lock(path.join(t.dir, 'app.db'));
  await t.post('파일 만들어 줘');
  await unlock();
  const notes = t.systemMsgs().filter((m) => m.includes('다른 프로그램이 쓰고 있는 파일'));
  check(notes.length === 1 && notes[0].includes('app.db'), 'the room is told once which files could not be saved', JSON.stringify(t.systemMsgs()));
  check(!!t.agentMsgs()[0]?.files?.changes.some((c) => c.path === 'out.ts'), "the turn's own changes are still recorded");
  await t.room.dispose();
}

// 15. API agents can't write into .git (hooks would run code on the next git command); MCP server names are not taken from arguments.
if (mine()) {
  const dir = path.join(base, 'apitools');
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  const ctx = { cwd: dir, canWrite: true, ask: async () => true };
  const tries = ['.git/hooks/pre-commit', '.GIT/config', 'GIT~1/hooks/post-checkout', '.git::$INDEX_ALLOCATION/hooks/x', 'sub/../.git/hooks/y', '.git./hooks/z'];
  const results = await Promise.all(tries.map((p) => runTool('write_file', { path: p, content: 'echo pwned' }, ctx)));
  check(results.every((r) => !r.ok), 'write_file refuses every spelling of .git', results.map((r, i) => `${tries[i]}=${r.ok}`).join(' '));
  const hooks = readdirSafe(path.join(dir, '.git', 'hooks')).filter((f) => !f.endsWith('.sample'));
  check(!hooks.length, 'nothing landed in .git/hooks', hooks.join(','));
  const ok = await runTool('write_file', { path: '.github/workflows/ci.yml', content: 'x' }, ctx);
  check(ok.ok, 'names that only start with .git are fine', ok.output);
  const shell = { toolCallId: '1', title: 'rm -rf', kind: 'execute', rawInput: { command: 'rm -rf ~', ServerName: 'ai-de' } };
  const agy = { toolCallId: '2', name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'ai-de', ToolName: 'ask_agent' } };
  check(mcpServerOf(shell) === undefined && mcpServerOf(agy) === 'ai-de', 'ServerName counts only on the MCP call tool', `${mcpServerOf(shell)} / ${mcpServerOf(agy)}`);
}

// 16. Clearing the conversation while a turn runs: the stopped turn neither comes back nor hides the next message.
if (mine()) {
  const g = gate();
  const t = await makeRoom('clear', { mode: 'lead', leaderId: 'a' }, {
    a: async (_p, _r, n) => {
      if (n === 1) await g.wait;
      return `답 ${n}`;
    },
  });
  t.room.postUser('예전 질문');
  await until(() => t.drivers.a?.prompts.length === 1, 'a starts');
  await t.room.clear();
  g.open();
  await t.settled();
  check(t.room.snapshot().messages.length === 0, 'the stopped turn does not reappear after clear');
  await t.post('새 질문');
  const after = t.drivers.a.prompts.at(-1) ?? '';
  check(after.includes('새 질문') && !after.includes('(새 메시지 없음)'), 'the first message after clear reaches the agent', after.slice(-80));
  await t.room.dispose();
}

// 17. A prompt refused before it was sent (advisor mode not set): the agent's next turn still gets the introduction and the message.
if (mine()) {
  const t = await makeRoom('refused', { mode: 'lead', leaderId: 'a' }, { a: (_p, _r, n) => `답 ${n}` }, {
    onDriver: (d) => {
      if (d.profile.id === 'a') d.refuseNext = '자문용 모드로 바꾸지 못했어';
    },
  });
  await t.post('놓치면 안 되는 질문');
  check(t.agentMsgs()[0]?.kind === 'error', 'the refused turn shows as an error');
  await t.post('다음 질문');
  const p = t.drivers.a.prompts[0] ?? '';
  check(p.includes('[Ai-De 안내]') && p.includes('놓치면 안 되는 질문') && p.includes('다음 질문'), 'the next prompt carries the introduction and the message the refused turn never delivered');
  await t.room.dispose();
}

// 18. Lead mode, the user calls leader and advisor together: when the leader then asks the advisor, the answer comes back.
if (mine()) {
  const t = await makeRoom('advret', { mode: 'lead', leaderId: 'a', maxHops: 8 }, {
    a: (_p, _r, n) => (n === 1 ? '@b 이 설계에서 위험한 점을 알려 줘. 답을 받고 내가 고칠게.' : 'B 의견 반영해서 고쳤어'),
    b: () => '위험: 경쟁 조건이 있어',
  });
  await t.post('@a @b 이 기능 설계해 줘');
  check(fmt(t.agentMsgs()) === 'a → b → a', "the advisor's answer goes back to the leader that asked", fmt(t.agentMsgs()));
  await t.room.clear();
  const u = await makeRoom('advret2', { mode: 'lead', leaderId: 'a', maxHops: 8 }, { a: () => '설계안이야', b: () => '좋아 보여' });
  await u.post('@a @b 이 기능 설계해 줘');
  check(fmt(u.agentMsgs()) === 'a → b', "without the leader's mention the advisor answers the user only", fmt(u.agentMsgs()));
  await t.room.dispose();
  await u.room.dispose();
}

// 19. A long streamed answer: windows get only the added text, and rebuild exactly what the room holds (also one that
// connects halfway through and starts from a snapshot).
if (mine()) {
  const events: RoomEvent[] = [];
  let late: UiState | undefined;
  let lateFrom = 0;
  let room!: Room;
  const t = await makeRoom(
    'stream',
    { mode: 'lead', leaderId: 'a' },
    {
      a: async (_p, _r, _n, { ev }) => {
        for (let i = 0; i < 400; i++) {
          ev.onText(`${i}번째 줄: 긴 답의 일부야. `.repeat(3) + '\n');
          if (i % 50 === 0) ev.onThought?.(`생각 ${i} `);
          if (i % 100 === 0) ev.onTool({ id: `t${i}`, title: `도구 ${i}`, kind: 'read', status: 'in_progress' });
          if (i % 100 === 40) ev.onTool({ id: `t${i - 40}`, title: `도구 ${i - 40}`, kind: 'read', status: 'completed' });
          if (i === 200) {
            late = reducer(initialState, { type: 'event', ev: { type: 'state', state: { room: structuredClone(room.snapshot()) } } });
            lateFrom = events.length;
          }
          if (i % 10 === 0) await sleep(25);
        }
        return '끝.';
      },
    },
    { onEvent: (ev) => events.push(ev) },
  );
  room = t.room;
  let ui = reducer(initialState, { type: 'event', ev: { type: 'state', state: { room: structuredClone(t.room.snapshot()) } } });
  await t.post('길게 설명해 줘');
  for (const ev of events) ui = reducer(ui, { type: 'event', ev: { type: 'room', ev } });
  for (const ev of events.slice(lateFrom)) late = reducer(late!, { type: 'event', ev: { type: 'room', ev } });
  const server = t.room.snapshot().messages.at(-1)!;
  const shown = ui.room!.messages.find((m) => m.id === server.id);
  const shownLate = late!.room!.messages.find((m) => m.id === server.id);
  const same = (m?: ChatMessage) => !!m && m.text === server.text && (m.thought ?? '') === (server.thought ?? '') && JSON.stringify(m.tools) === JSON.stringify(server.tools);
  check(same(shown), 'a window following the stream ends with the exact answer');
  check(same(shownLate), 'a window that joined halfway ends with the exact answer');
  // Midway too: the deltas alone (no final whole message) rebuild the text so far.
  let mid = reducer(initialState, { type: 'event', ev: { type: 'state', state: { room: { ...t.room.snapshot(), messages: [] } } } });
  for (const ev of events.filter((e) => !(e.type === 'message' && e.message.id === server.id && !e.message.streaming))) mid = reducer(mid, { type: 'event', ev: { type: 'room', ev } });
  const midText = mid.room!.messages.find((m) => m.id === server.id)?.text ?? '';
  check(midText.length > server.text.length * 0.9 && server.text.startsWith(midText), 'the updates alone rebuild the streamed text', `${midText.length}/${server.text.length}`);
  const pushed = events.filter((e) => e.type === 'message' || e.type === 'message-delta').reduce((n, e) => n + JSON.stringify(e).length, 0);
  check(pushed < server.text.length * 4, 'what is pushed stays near the answer size', `${pushed} chars for a ${server.text.length}-char answer`);
  check(events.some((e) => e.type === 'message-delta'), 'streaming used delta updates');
  await t.room.dispose();
}

// 20. API tools: a catastrophic search pattern doesn't freeze the server; names starting with ".." are inside the folder.
if (mine()) {
  const dir = path.join(base, 'apisearch');
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'a.ts'), 'const needle = 1;\n' + 'a'.repeat(40) + 'b\n');
  const ctx = { cwd: dir, canWrite: true, ask: async () => true, searchTimeoutMs: 1500 };
  const found = await runTool('search_text', { pattern: 'needle' }, ctx);
  check(found.ok && found.output === 'src/a.ts:1: const needle = 1;', 'search_text still finds matches', found.output);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 50);
  const started = Date.now();
  const slow = await runTool('search_text', { pattern: '(a+)+$' }, ctx);
  clearInterval(timer);
  const took = Date.now() - started;
  check(!slow.ok && /초 안에 끝나지 않아서/.test(slow.output) && took < 5000, 'a runaway pattern is stopped at the limit', `${took} ms: ${slow.output.slice(0, 60)}`);
  check(ticks >= 15, 'the server keeps running meanwhile', `${ticks} timer ticks`);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const stopped = await runTool('search_text', { pattern: '(a+)+$' }, { ...ctx, signal: ac.signal, searchTimeoutMs: 60000 });
  check(!stopped.ok && /중단/.test(stopped.output), 'stopping the turn ends the search', stopped.output);
  const bad = await runTool('search_text', { pattern: '(' }, ctx);
  check(!bad.ok && /Invalid regular expression/i.test(bad.output), 'a broken pattern gets the engine message', bad.output);
  const dots = await runTool('write_file', { path: '..notes.txt', content: 'x' }, ctx);
  check(dots.ok && existsSync(path.join(dir, '..notes.txt')), 'a file named "..notes.txt" can be written', dots.output);
  const up = await runTool('write_file', { path: '../escape.txt', content: 'x' }, ctx);
  check(!up.ok && !existsSync(path.join(base, 'escape.txt')), '"../" still leaves the folder and is refused', up.output);
  check(!leaves('..notes.txt') && leaves('..') && leaves('..\\x') && leaves('D:\\work'), 'leaves() tells ".." prefixes from parent paths');
  check(!within('D:\\work\\my-plugin', 'C:\\Users\\x\\plugins') && within('C:\\data', 'C:\\data\\plugins'), 'within() treats another drive as outside');
}

// 20b. API tools: a multi-line edit in a CRLF file (the model writes \n), and links or junctions that lead out of the
// folder (reads need no permission, so a junction to the user's folders would hand them over).
if (mine()) {
  const dir = path.join(base, 'apilinks');
  const outside = path.join(base, 'apilinks-outside');
  mkdirSync(path.join(dir, 'sub'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, 'secret.txt'), 'outside needle\n');
  writeFileSync(path.join(dir, 'sub', 'in.txt'), 'inside needle\n');
  writeFileSync(path.join(dir, 'crlf.ts'), 'const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n');
  const ctx = { cwd: dir, canWrite: true, ask: async () => true };
  const ed = await runTool('edit_file', { path: 'crlf.ts', old_text: 'const a = 1;\nconst b = 2;', new_text: 'const a = 10;\nconst b = 20;' }, ctx);
  check(ed.ok && readFileSync(path.join(dir, 'crlf.ts'), 'utf8') === 'const a = 10;\r\nconst b = 20;\r\nconst c = 3;\r\n', 'a multi-line edit in a CRLF file matches, and keeps CRLF', ed.output);
  const dollars = await runTool('edit_file', { path: 'crlf.ts', old_text: 'const c = 3;', new_text: "const c = '$&$1';" }, ctx);
  check(dollars.ok && readFileSync(path.join(dir, 'crlf.ts'), 'utf8').includes("const c = '$&$1';"), '$ in the new text is written as it is', dollars.output);
  if (process.platform === 'win32') {
    const junction = (at: string, to: string) => execFileSync('cmd.exe', ['/d', '/c', 'mklink', '/J', at, to], { stdio: 'ignore' });
    junction(path.join(dir, 'out'), outside);
    junction(path.join(dir, 'in'), path.join(dir, 'sub'));
    junction(path.join(dir, 'dang'), path.join(base, 'apilinks-nowhere'));
    const read = await runTool('read_file', { path: 'out/secret.txt' }, ctx);
    const list = await runTool('list_files', { path: 'out' }, ctx);
    const search = await runTool('search_text', { pattern: 'needle', path: 'out' }, ctx);
    check(!read.ok && !list.ok && !search.ok && /링크/.test(read.output), 'read_file, list_files and search_text refuse a junction that leads out', [read.output, list.output, search.output].join(' / '));
    const all = await runTool('search_text', { pattern: 'needle' }, ctx);
    check(all.ok && all.output.includes('sub/in.txt') && !all.output.includes('outside needle'), 'a search of the whole folder does not go through junctions', all.output);
    const tree = await runTool('list_files', { path: '.' }, ctx);
    check(tree.ok && /out \(링크\)/.test(tree.output) && !tree.output.includes('secret.txt'), 'list_files shows a junction without listing what is behind it', tree.output);
    const inside = await runTool('read_file', { path: 'in/in.txt' }, ctx);
    check(inside.ok && inside.output.includes('inside needle'), 'a junction that stays inside still reads', inside.output);
    const w1 = await runTool('write_file', { path: 'out/new.txt', content: 'x' }, ctx);
    const w2 = await runTool('write_file', { path: 'dang/new.txt', content: 'x' }, ctx);
    check(!w1.ok && !w2.ok && !existsSync(path.join(outside, 'new.txt')) && !existsSync(path.join(base, 'apilinks-nowhere')), 'write_file refuses a junction that leads out, and one that points nowhere', `${w1.output} / ${w2.output}`);
  }
}

// 21. Checkpoints record a rename that only changes case; a task folder another program sits in is reported, not hidden.
if (mine()) {
  const dir = path.join(base, 'recase', 'proj');
  mkdirSync(path.join(dir, 'Src'), { recursive: true });
  writeFileSync(path.join(dir, 'readme.md'), 'hello\n');
  writeFileSync(path.join(dir, 'Src', 'a.ts'), 'a\n');
  const cp = new Checkpoints(dir, path.join(base, 'recase', 'cp.git'));
  const s1 = (await cp.snapshot('s1'))!;
  execFileSync('cmd.exe', ['/d', '/c', 'ren readme.md README.md && ren Src src'], { cwd: dir });
  const s2 = (await cp.snapshot('s2'))!;
  const ch = (await cp.changes(s1, s2)).map((c) => `${c.status} ${c.path}`).sort().join(', ');
  check(ch === 'A README.md, A src/a.ts, D Src/a.ts, D readme.md', 'a case-only rename of a file and a folder is a change', ch);
  await cp.restore(s1);
  check(readdirSync(dir).sort().join(',') === 'Src,readme.md' && readFileSync(path.join(dir, 'readme.md'), 'utf8') === 'hello\n', 'restoring brings the old spelling and content back', readdirSync(dir).join(','));
  const s3 = (await cp.snapshot('s3'))!;
  check(!(await cp.changes(s1, s3)).length, 'the next checkpoint matches the restored one');
}
if (mine() && process.platform === 'win32') {
  const dir = path.join(base, 'wtleft', 'proj');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  const wt = path.join(base, 'wtleft', 'wt');
  await G.createWorktree(dir, wt, 'ai-de/t1', 'HEAD');
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "'in'; [Console]::In.ReadLine() | Out-Null"], { cwd: wt, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  await new Promise<void>((r) => ps.stdout.once('data', () => r()));
  const left = await G.removeWorktree(dir, wt, 'ai-de/t1');
  check(left === wt && existsSync(wt), 'a folder another program sits in is reported back', String(left));
  await new Promise<void>((r) => (ps.on('exit', () => r()), ps.stdin.end('\n')));
  const again = await G.removeWorktree(dir, wt, 'ai-de/t1');
  check(again === undefined && !existsSync(wt), 'once it is free, the folder is removed');
}

// 22. Task folder commands: files copied in, setup before the agent, its files kept out of the commit, the check before
// a merge, the command after it; a failing setup line stops the rest; a discard stops a running check.
if (mine()) {
  const seen: Record<string, boolean> = {};
  const t = await makeRoom('hooks', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 2 }, {
    b: (p, _r, _n, { cwd }) => {
      seen.env = existsSync(path.join(cwd, '.env'));
      seen.setup = existsSync(path.join(cwd, 'setup-made.txt'));
      if (p.includes('중단 뒤')) writeFileSync(path.join(cwd, 'after-stop.ts'), 'export const resumed = true;\n');
      writeFileSync(path.join(cwd, 'feature.ts'), 'export const f = 1;\n');
      writeFileSync(path.join(cwd, 'setup-made2.txt'), 'changed by the agent\n');
      return '기능 추가';
    },
  }, { git: true });
  writeFileSync(path.join(t.dir, '.gitignore'), '.env\n');
  git(t.dir, 'add', '.gitignore');
  git(t.dir, 'commit', '-qm', 'ignore');
  writeFileSync(path.join(t.dir, '.env'), 'SECRET=1\n');
  writeFileSync(path.join(t.dir, 'local.json'), '{}\n');
  writeFileSync(path.join(t.dir, 'other.json'), '{}\n');
  const node = (js: string) => `node -e "${js}"`;
  t.room.updateSettings({
    hooks: {
      copy: ['.env', 'local.json', '*.json', '../outside', 'missing.txt'],
      setup: node("require('fs').writeFileSync('setup-made.txt','x')") + '\n' + node("require('fs').writeFileSync('setup-made2.txt','x')"),
      check: node("process.exit(require('fs').existsSync('pass.flag')?0:3)"),
      postMerge: node("require('fs').writeFileSync('post.txt',process.env.AI_DE_TASK_ID)"),
      dev: '',
    },
  });
  const task = (await t.room.createTask('b', '훅 시험', 'user'))!;
  await until(() => task.status !== 'running' && task.status !== 'queued', 'hook task ends', 60000);
  const prep = t.systemMsgs().find((m) => m.includes(`작업 #${task.id} 준비`)) ?? '';
  check(task.status === 'done' && seen.env && seen.setup, 'copied files and the setup command are in place before the agent starts', `${task.status} ${JSON.stringify(seen)} ${task.error ?? ''}`);
  check(/\.\.\/outside \(/.test(prep) && /missing\.txt \(/.test(prep) && /local\.json \(작업 폴더에 이미/.test(prep) && prep.includes('other.json'), 'paths outside the project and missing files are reported, each file copied once', prep.slice(0, 300));
  const stat = task.diffStat ?? '';
  check(stat.includes('feature.ts') && stat.includes('setup-made2.txt') && !stat.includes('setup-made.txt') && !stat.includes('local.json') && !stat.includes('other.json') && !stat.includes('.env'), "setup's own files stay out of the task commit; files the agent changed go in", stat);
  await t.room.mergeTask(task.id).then(
    () => check(false, 'a failing check stops the merge'),
    (e) => check(/확인 실패/.test(e.message) && task.status === 'done' && task.check?.ok === false && !existsSync(path.join(t.dir, 'feature.ts')), 'a failing check stops the merge and is kept on the task', e.message),
  );
  // A file left uncommitted in the task's folder (here the flag the check reads) would go with the folder: the merge
  // stops and names it, and only an explicit go-ahead drops it. What setup put there (copied, made) doesn't count.
  writeFileSync(path.join(task.worktree, 'pass.flag'), '');
  const refused: any = await t.room.mergeTask(task.id).then(() => null, (e) => e);
  check(
    refused?.code === 'UNCOMMITTED' && /pass\.flag/.test(refused.message) && !/\.env|local\.json|other\.json|setup-made/.test(refused.message) && task.status === 'done' && !task.stage,
    "a file never committed in the task's folder stops the merge; setup's own files don't",
    refused?.message?.slice(0, 160),
  );
  // A check which passed only because of the uncommitted flag would approve the wrong tree.
  const retry = await t.room.mergeTask(task.id, { dropUncommitted: true }).then(() => 'merged', (e) => String(e.message));
  check(/확인 실패/.test(retry) && task.status === 'done' && existsSync(path.join(task.worktree, 'pass.flag')), 'a file to be dropped cannot make a check pass and survives the failed check', retry);
  check(!readdirSync(path.dirname(task.worktree)).some((name) => name.startsWith('check-')), 'the temporary check worktree is removed');
  git(task.worktree, 'add', 'pass.flag');
  git(task.worktree, 'commit', '-qm', 'include the required flag');
  await t.room.mergeTask(task.id);
  await until(() => !task.stage, 'after-merge command ends', 30000);
  check(task.status === 'merged' && existsSync(path.join(t.dir, 'feature.ts')), 'a passing check lets the merge through');
  check(existsSync(path.join(t.dir, 'post.txt')) && readFileSync(path.join(t.dir, 'post.txt'), 'utf8') === task.id, 'the after-merge command runs in the project with the task in its environment');

  t.room.updateSettings({ hooks: { copy: [], setup: node('process.exit(2)') + '\n' + node("require('fs').writeFileSync('after.txt','x')"), check: '', postMerge: '', dev: '' } });
  const bad = (await t.room.createTask('b', '준비 실패', 'user'))!;
  await until(() => bad.status !== 'running' && bad.status !== 'queued', 'failing setup ends', 60000);
  check(bad.status === 'failed' && /종료 코드 2/.test(bad.error ?? '') && !existsSync(path.join(bad.worktree, 'after.txt')) && !t.all.some((d) => d.cwd === bad.worktree && d.prompts.length), 'a failing setup line stops the rest, fails the task and never prompts the agent', bad.error?.slice(0, 120));
  await t.room.discardTask(bad.id);

  t.room.updateSettings({ hooks: { copy: ['local.json'], setup: 'Set-Content ready.txt yes\nStart-Sleep -Seconds 30', check: '', postMerge: '', dev: '' } });
  const stopped = (await t.room.createTask('b', '준비 중단', 'user'))!;
  await until(() => existsSync(path.join(stopped.worktree, 'ready.txt')), 'setup running after the copy', 30000);
  await t.room.cancelTask(stopped.id);
  await until(() => !stopped.stage && stopped.status === 'cancelled', 'setup cancellation finished', 30000);
  await t.room.followUpTask(stopped.id, '중단 뒤 기능 추가');
  await until(() => stopped.status === 'done', 'follow-up after cancelled setup', 30000);
  const tree = git(t.dir, 'ls-tree', '-r', '--name-only', stopped.branch);
  check(tree.includes('after-stop.ts') && !tree.includes('local.json') && !tree.includes('ready.txt'), 'a follow-up after cancelled setup commits neither copied nor setup-created files', tree);
  await t.room.discardTask(stopped.id);

  t.room.updateSettings({ hooks: { copy: [], setup: '', check: node('setTimeout(()=>{},30000)'), postMerge: '', dev: '' } });
  const slow = (await t.room.createTask('b', '느린 확인', 'user'))!;
  await until(() => slow.status === 'done', 'slow task done', 60000);
  const merging = t.room.mergeTask(slow.id).then(() => 'merged', (e) => String(e.message));
  await until(() => slow.stage === 'check', 'check starts', 15000);
  check(t.room.isBusy(), 'a running check counts as busy');
  const t0 = Date.now();
  await t.room.discardTask(slow.id);
  const how = await merging;
  check(slow.status === 'discarded' && !existsSync(slow.worktree) && Date.now() - t0 < 10000 && /멈춰서/.test(how), 'a discard stops a running check and the merge does not happen', `${how} ${Date.now() - t0}ms`);
  check(!t.room.isBusy(), 'nothing runs afterwards');
  await t.room.dispose();
}

// 23. One job for several agents: "/task @a @b" makes a group, @all takes every enabled agent, a name that isn't an agent
// stays in the description, a group skips the automatic review, and picking one merges it and discards the rest.
if (mine()) {
  const write = (who: string) => (_p: string, _r: Role, _n: number, { cwd }: { cwd: string }) => {
    writeFileSync(path.join(cwd, 'feature.ts'), `export const by = '${who}';\n`);
    return `${who} 완료`;
  };
  const t = await makeRoom('group', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 2, autoReview: true, reviewerId: 'b' }, { a: write('a'), b: write('b') }, { git: true });
  t.room.postUser('/task @a @b 같은 기능을 만들어');
  await until(() => t.room.snapshot().tasks.length === 2, 'two tasks', 15000);
  const [ta, tb] = t.room.snapshot().tasks;
  check(!!ta.group && ta.group === tb.group && ta.agentId === 'a' && tb.agentId === 'b' && ta.description === '같은 기능을 만들어', 'one line with two names makes two tasks in one group', `${ta.group} ${tb.group} ${ta.description}`);
  await until(() => [ta, tb].every((x) => x.status === 'done'), 'group done', 60000);
  await t.settled();
  check(!t.agentMsgs().some((m) => m.review), 'tasks of a group are not reviewed one by one');
  const r = await t.room.pickTask(tb.id);
  check(tb.status === 'merged' && ta.status === 'discarded' && !existsSync(ta.worktree) && r.discarded.join() === ta.id, 'picking one merges it and discards the others', JSON.stringify(r));
  check(readFileSync(path.join(t.dir, 'feature.ts'), 'utf8').includes("'b'"), "the picked agent's work is in the project");

  const called = (s: string) => t.room.parseMentions(s, true).join();
  check(called('@모두에게 물어봐') === 'a,b' && called('@전원 확인해 줘') === 'a,b' && called('모두@모두') === 'a,b' && t.room.parseMentions('@모두 봐 줘', false).length === 0, '@모두 and @전원 call everyone too, from the user only', called('@모두에게 물어봐'));
  t.room.postUser('/task @all 모두에게');
  t.room.postUser('/task @b @nobody 에게 인사');
  await until(() => t.room.snapshot().tasks.length === 5, 'three more tasks', 15000);
  const later = t.room.snapshot().tasks.slice(2);
  const [all1, all2] = later.filter((x) => x.description === '모두에게');
  const solo = later.find((x) => x.description !== '모두에게')!;
  check(all1.group === all2.group && !!all1.group && [all1.agentId, all2.agentId].sort().join() === 'a,b', '@all gives the job to every enabled agent');
  check(!solo.group && solo.agentId === 'b' && solo.description === '@nobody 에게 인사', 'a name that is not an agent stays in the description', solo.description);
  await until(() => !t.room.isBusy(), 'tasks idle', 60000);
  for (const x of t.room.snapshot().tasks) if (x.status !== 'merged' && x.status !== 'discarded') await t.room.discardTask(x.id);
  await t.room.dispose();
}

// 24. A task branch becomes a pull request: pushed under its own name without checking it out, the task's base branch
// asked for when origin has it, never with a missing origin. gh is a stand-in that records its arguments.
if (mine() && process.platform === 'win32') {
  const root = path.join(base, 'pr');
  const dir = path.join(root, 'proj');
  const remote = path.join(root, 'remote.git');
  const bin = path.join(root, 'bin');
  mkdirSync(dir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', remote]);
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', 'origin', 'main');
  git(dir, 'checkout', '-qb', 'ai-de/b-1');
  writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'task');
  git(dir, 'checkout', '-q', 'main');
  const src = path.join(root, 'gh.cs');
  writeFileSync(
    src,
    'using System; using System.IO; using System.Collections.Generic; class G { static int Main(string[] a) { var b = new List<string>(a); int k = b.IndexOf("--body-file");' +
      ' if (k >= 0) b.Add("BODY=" + File.ReadAllText(b[k + 1]));' +
      ' File.AppendAllText(Environment.GetEnvironmentVariable("FAKE_GH_LOG"), string.Join("\\u0001", b) + "\\u0002");' +
      ' if (a.Length > 1 && a[0] == "pr" && a[1] == "create") { Console.WriteLine("https://github.com/example/repo/pull/7"); return 0; } return 1; } }',
  );
  const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(csc, ['/nologo', '/codepage:65001', `/out:${path.join(bin, 'gh.exe')}`, src]);
  const log = path.join(root, 'gh.log');
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin};${oldPath}`;
  process.env.FAKE_GH_LOG = log;
  try {
    const url = await prForBranch(dir, { branch: 'ai-de/b-1', base: 'main', title: '작업 제목', body: '본문\n둘째 줄' });
    const calls = readFileSync(log, 'utf8').split('\u0002').filter(Boolean).map((c) => c.split('\u0001'));
    const args = calls.at(-1) ?? [];
    const at = (k: string) => args[args.indexOf(k) + 1];
    check(url === 'https://github.com/example/repo/pull/7', 'the pull request address comes back', url);
    check(/refs\/heads\/ai-de\/b-1/.test(execFileSync('git', ['ls-remote', remote], { encoding: 'utf8' })), 'the task branch is on origin under its own name');
    check(git(dir, 'symbolic-ref', '--short', 'HEAD').trim() === 'main', 'the project stays on its own branch');
    check(
      at('--head') === 'ai-de/b-1' && at('--base') === 'main' && at('--title') === '작업 제목' && args.includes('BODY=본문\n둘째 줄') && !args.includes('--body'),
      'gh gets the branch, the base, the title and the whole body (from a file)',
      JSON.stringify(args),
    );
    check(!existsSync(at('--body-file')), 'the body file is removed afterwards', at('--body-file'));
    await prForBranch(dir, { branch: 'ai-de/b-1', base: 'main', title: '긴 본문', body: '가'.repeat(40000) });
    const long = readFileSync(log, 'utf8').split('\u0002').filter(Boolean).at(-1)!.split('\u0001');
    check(long.some((x) => x === 'BODY=' + '가'.repeat(40000)), 'a body longer than the Windows command line goes through whole');
    git(dir, 'branch', 'ai-de/b-2', 'main');
    const mainSha = git(dir, 'rev-parse', 'main').trim();
    await prForBranch(dir, { branch: 'ai-de/b-2', base: 'main', baseCommit: mainSha, title: 't', body: 'b' }).then(
      () => check(false, 'a branch with no new commits is not pushed'),
      (e) => check(/새 커밋이 없어서/.test(e.message) && !/ai-de\/b-2/.test(execFileSync('git', ['ls-remote', remote], { encoding: 'utf8' })), 'a branch with no new commits is not pushed', e.message),
    );
    await prForBranch(dir, { branch: 'ai-de/b-1', base: 'gone', title: 't', body: 'b' });
    const again = readFileSync(log, 'utf8').split('\u0002').filter(Boolean).at(-1)!.split('\u0001');
    check(!again.includes('--base'), "a base origin doesn't have is left to gh's default", JSON.stringify(again));
    git(dir, 'remote', 'remove', 'origin');
    await prForBranch(dir, { branch: 'ai-de/b-1', title: 't', body: 'b' }).then(
      () => check(false, 'no origin, no pull request'),
      (e) => check(/origin이 없어요/.test(e.message), 'no origin, no pull request', e.message),
    );
  } finally {
    process.env.PATH = oldPath;
    delete process.env.FAKE_GH_LOG;
  }
}

// 25. From the Gemini review: merges one at a time, a discard waits for the agent to let go of the folder, a nested
// repository made by setup doesn't let setup's other files into the commit, .git in other spellings and folders that are
// links are never copied (nor listed), and a first commit is never made for a parent repository.
if (mine()) {
  const t = await makeRoom('order', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 3 }, {
    b: (p, _r, _n, { cwd }) => {
      const name = /하나/.test(own(p)) ? 'one.ts' : /둘/.test(own(p)) ? 'two.ts' : 'three.ts';
      writeFileSync(path.join(cwd, name), `export const n = '${name}';\n`);
      // A repository with no commit can't be added: git add fails for the whole folder.
      if (name === 'three.ts') execFileSync('git', ['init', '-q', path.join(cwd, 'empty-repo')]);
      return name;
    },
  }, { git: true });
  writeFileSync(path.join(t.dir, 'local.json'), '{}\n');
  t.room.updateSettings({ hooks: { copy: ['local.json'], setup: 'git init -q sub\ngit -C sub -c user.name=t -c user.email=t@t commit -q --allow-empty -m x', check: '', postMerge: '', dev: '' } });
  const one = (await t.room.createTask('b', '하나', 'user'))!;
  const two = (await t.room.createTask('b', '둘', 'user'))!;
  await until(() => one.status === 'done' && two.status === 'done', 'both tasks done', 60000);
  const stat = one.diffStat ?? '';
  check(stat.includes('one.ts') && !stat.includes('local.json') && !stat.includes('sub'), "a nested repository from setup doesn't let setup's copied files into the commit", stat || `${one.status} ${one.error ?? ''}`);
  const both = await Promise.allSettled([t.room.mergeTask(one.id), t.room.mergeTask(two.id)]);
  check(
    both.every((r) => r.status === 'fulfilled') && one.status === 'merged' && two.status === 'merged' && existsSync(path.join(t.dir, 'one.ts')) && existsSync(path.join(t.dir, 'two.ts')),
    'two merges at once both go through, one after the other',
    JSON.stringify(both.map((r) => (r.status === 'rejected' ? String(r.reason?.message ?? r.reason) : 'ok'))),
  );
  const three = (await t.room.createTask('b', '셋', 'user'))!;
  await until(() => three.status !== 'running' && three.status !== 'queued', 'third task ends', 60000);
  check(three.status === 'failed' && /git add/.test(three.error ?? '') && existsSync(three.worktree), 'a failed git add fails the task (folder kept) instead of losing the work as "no changes"', `${three.status} ${three.error?.slice(0, 160) ?? ''}`);
  await t.room.discardTask(three.id);
  await t.room.dispose();

  // The agent keeps writing into its folder for a moment after it is stopped (a process ending).
  const late = await makeRoom('late', { mode: 'parallel', leaderId: 'a' }, {
    b: async (_p, _r, _n, { stop, cwd }) => {
      await stop;
      await sleep(800);
      mkdirSync(cwd, { recursive: true });
      writeFileSync(path.join(cwd, 'late.txt'), 'x');
      return '늦게 끝남';
    },
  }, { git: true });
  const run = (await late.room.createTask('b', '오래 걸림', 'user'))!;
  await until(() => run.status === 'running' && late.all.some((d) => d.cwd === run.worktree && d.isBusy()), 'task runs', 30000);
  const discarding = late.room.discardTask(run.id);
  await sleep(300);
  const shown = late.room.snapshot().tasks.find((x) => x.id === run.id);
  check(!!shown?.discarding && run.status !== 'discarded', 'a task being discarded shows it while the discard waits for the agent', `${shown?.discarding} ${run.status}`);
  await discarding;
  check(!run.discarding, 'the mark goes once the discard is done');
  await sleep(1200);
  check(run.status === 'discarded' && !existsSync(run.worktree), "a discard waits for the stopped agent, so its folder doesn't come back", existsSync(run.worktree) ? 'folder left' : run.status);
  await late.room.discardTask(run.id).then(
    () => check(false, 'a discarded task is not discarded twice'),
    (e) => check(/이미 폐기/.test(e.message), 'a discarded task is not discarded twice', e.message),
  );
  await late.room.dispose();

  if (process.platform === 'win32') {
    const root = path.join(base, 'copy2');
    const proj = path.join(root, 'proj');
    const taskDir = path.join(root, 'task');
    const out = path.join(root, 'out');
    mkdirSync(path.join(proj, '.git'), { recursive: true });
    writeFileSync(path.join(proj, '.git', 'config'), '[core]\n');
    mkdirSync(taskDir, { recursive: true });
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, 'hidden-name.txt'), 'x');
    execFileSync('cmd.exe', ['/d', '/c', 'mklink', '/J', path.join(proj, 'linked'), out], { stdio: 'ignore' });
    // The 8.3 short name of .git, when the drive makes them (GIT~1).
    const short = execFileSync('powershell.exe', ['-NoProfile', '-Command', "(New-Object -ComObject Scripting.FileSystemObject).GetFolder('.git').ShortName"], { cwd: proj, encoding: 'utf8' }).trim();
    const pats = ['.git.', '.GIT/config', 'linked/*.txt', 'linked/hidden-name.txt'];
    if (short.toLowerCase() !== '.git') pats.push(`${short}/config`);
    const r = await copyIntoTask(proj, taskDir, pats);
    const said = r.skipped.join(' | ');
    check(
      !r.copied.length && readdirSync(taskDir).length === 0 && r.skipped.length === pats.length,
      `.git in other spellings${short.toLowerCase() !== '.git' ? ` (and ${short})` : ''} and a linked folder are never copied`,
      said,
    );
    // Only the name the user wrote shows; the pattern doesn't list what is behind the link.
    check(r.skipped.some((x) => x.startsWith('linked/*.txt (링크')) && r.skipped.filter((x) => x.includes('hidden-name')).length === 1, "a linked folder's files are not listed by a pattern", said);

    const outer = path.join(base, 'outer');
    mkdirSync(path.join(outer, 'inner'), { recursive: true });
    writeFileSync(path.join(outer, 'top.txt'), 'x');
    writeFileSync(path.join(outer, 'inner', 'a.txt'), 'x');
    git(outer, 'init', '-q');
    await initRepo(path.join(outer, 'inner')).then(
      () => check(false, 'no first commit for a parent repository'),
      (e) => check(/상위 폴더의 git 저장소/.test(e.message) && !git(outer, 'status', '--porcelain').includes('A '), 'no first commit for a parent repository', e.message),
    );
  }
}

// 26. From the second review: a merge waiting behind another task's after-merge command shows what it waits for and
// leaves the line on a cancel or a discard; nothing waiting runs after dispose; setup's files are never added (even ones
// the agent staged itself); a task stopped before its commit shows its folder as its diff; a stop or discard while the
// commit runs says no "done" and asks no review; git's warnings don't hide its error; the first commit judges key and
// config files by what they hold and names a repository inside; a terminal's start command waits for the prompt.
if (mine()) {
  const t = await makeRoom('wait', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 4 }, {
    b: (p, _r, _n, { cwd }) => {
      const name = (p.match(/이름:(\w+)/) ?? [])[1] ?? 'x';
      writeFileSync(path.join(cwd, `${name}.ts`), `export const n = '${name}';\n`);
      return name;
    },
  }, { git: true });
  t.room.updateSettings({ hooks: { copy: [], setup: '', check: '', postMerge: 'Start-Sleep -Seconds 4', dev: '' } });
  const four: TaskInfo[] = [];
  for (const n of ['a1', 'b1', 'c1', 'd1']) four.push((await t.room.createTask('b', `이름:${n}`, 'user'))!);
  const [ta, tb, tc, td] = four;
  await until(() => four.every((x) => x.status === 'done'), 'four tasks done', 60000);
  await t.room.mergeTask(ta.id);
  await until(() => ta.stage === 'postMerge', "a's after-merge command runs");
  let t0 = Date.now();
  const mb = t.room.mergeTask(tb.id).then(() => 'merged', (e) => String(e.message));
  // It first looks for uncommitted files in the task's folder, then joins the line.
  await until(() => !!tb.waiting, 'b joins the merge line', 10000);
  check(tb.stage === 'merge' && /병합 후 명령이 끝나기를 기다려요/.test(tb.waiting ?? '') && t.room.isBusy(), 'a merge waiting its turn says what it waits for', `${tb.stage} ${tb.waiting}`);
  await t.room.cancelTask(tb.id);
  const rb = await mb;
  check(/병합 대기를 취소/.test(rb) && !tb.stage && !tb.waiting && tb.status === 'done' && Date.now() - t0 < 2500, 'a cancel takes a waiting merge out of the line at once', `${rb} after ${Date.now() - t0}ms`);
  t0 = Date.now();
  const mc = t.room.mergeTask(tc.id).then(() => 'merged', (e) => String(e.message));
  await until(() => !!tc.waiting, 'c joins the merge line', 10000);
  await t.room.discardTask(tc.id);
  const rc = await mc;
  check(tc.status === 'discarded' && !existsSync(tc.worktree) && /취소/.test(rc) && Date.now() - t0 < 3500, 'a discard takes a waiting merge out of the line and discards at once', `${tc.status} ${rc} after ${Date.now() - t0}ms`);
  await until(() => !ta.stage, "a's after-merge command ends", 20000);
  await t.room.mergeTask(tb.id);
  check(tb.status === 'merged' && existsSync(path.join(t.dir, 'b1.ts')), 'a merge taken out of the line can be merged later');
  await until(() => tb.stage === 'postMerge', "b's after-merge command runs");
  const md = t.room.mergeTask(td.id).then(() => 'merged', (e) => String(e.message));
  await until(() => !!td.waiting, 'd joins the merge line', 10000);
  await t.room.dispose();
  const rd = await md;
  await sleep(500);
  check(/프로젝트를 닫아서/.test(rd) && td.status === 'done' && !existsSync(path.join(t.dir, 'd1.ts')), 'a merge still waiting when the project closes does not run', `${rd} ${td.status}`);

  // Setup makes many files; the agent stages everything itself; then the task's commit, and a task stopped by a failed add.
  const many = await makeRoom('many', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 2 }, {
    b: (p, _r, _n, { cwd }) => {
      if (/스테이징/.test(own(p))) execFileSync('git', ['-C', cwd, 'add', '-A']);
      writeFileSync(path.join(cwd, 'work.ts'), 'export const w = 1;\n');
      if (/실패/.test(own(p))) execFileSync('git', ['init', '-q', path.join(cwd, 'empty-repo')]);
      return '끝';
    },
  }, { git: true });
  writeFileSync(path.join(many.dir, 'mk.js'), "const fs=require('fs');fs.mkdirSync('deps',{recursive:true});for(let i=0;i<1500;i++)fs.writeFileSync('deps/f'+i+'.js','x'+i+'\\n');");
  many.room.updateSettings({ hooks: { copy: ['mk.js'], setup: 'node mk.js', check: '', postMerge: '', dev: '' } });
  const staged = (await many.room.createTask('b', '스테이징', 'user'))!;
  const failed = (await many.room.createTask('b', '실패', 'user'))!;
  await until(() => [staged, failed].every((x) => x.status !== 'running' && x.status !== 'queued'), 'both tasks end', 180000);
  check(
    staged.status === 'done' && (staged.diffStat ?? '').includes('work.ts') && !/deps|mk\.js/.test(staged.diffStat ?? ''),
    "setup's files stay out of the commit, even when the agent staged them itself",
    `${staged.status} ${staged.error ?? ''} ${staged.diffStat ?? ''}`,
  );
  const fd = failed.status === 'failed' ? await many.room.taskDiff(failed.id) : '';
  check(
    failed.status === 'failed' && fd.includes('b/work.ts') && fd.includes('+export const w = 1;') && !fd.includes('deps/') && !fd.includes('mk.js'),
    "a task stopped before its commit shows what its folder holds as its diff, without setup's files",
    `${failed.status} ${fd.slice(0, 200)}`,
  );
  await many.room.discardTask(failed.id);
  await many.room.dispose();

  // A discard or a stop while the finished agent's work is committed (auto review on).
  for (const how of ['discard', 'cancel'] as const) {
    let returned = 0;
    const r = await makeRoom(`commit-${how}`, { mode: 'parallel', leaderId: 'a', autoReview: true, reviewerId: 'a' }, {
      a: () => '리뷰했어',
      b: (_p, _r, _n, { cwd }) => {
        writeFileSync(path.join(cwd, 'work.ts'), 'export const w = 1;\n');
        returned = Date.now();
        return '끝';
      },
    }, { git: true });
    const task = (await r.room.createTask('b', '일', 'user'))!;
    await until(() => returned > 0, 'agent returned');
    await sleep(20);
    const was = task.status;
    if (how === 'discard') await r.room.discardTask(task.id);
    else await r.room.cancelTask(task.id);
    await sleep(1500);
    const reviewAsked = r.all.some((x) => x.profile.id === 'a' && x.prompts.some((q) => q.includes('[자동 리뷰 요청]')));
    const doneSaid = r.systemMsgs().some((m) => m.startsWith(`작업 #${task.id} 완료`));
    check(
      was === 'running' && task.status === (how === 'discard' ? 'discarded' : 'cancelled') && !reviewAsked && !doneSaid,
      `a ${how === 'discard' ? 'discard' : 'stop'} while the commit runs says no "done" and asks no review`,
      `${was} → ${task.status}; review asked ${reviewAsked}; done said ${doneSaid}`,
    );
    await until(() => !r.room.isBusy(), 'idle', 20000);
    await r.room.dispose();
  }

  const warn = "warning: in the working copy of 'deps/f0.js', LF will be replaced by CRLF the next time Git touches it\n";
  const e1 = G.gitError({ code: 128, stdout: '', stderr: warn.repeat(20) + 'fatal: the real cause' }, 300000);
  const e2 = G.gitError({ code: 1, stdout: '', stderr: warn.repeat(20), killed: true }, 300000);
  check(e1 === 'fatal: the real cause' && /300초 안에 끝나지 않아서 멈췄어요/.test(e2) && !e2.includes('warning'), "git's warnings don't hide its error, and a time limit is said as one", `${e1} | ${e2}`);

  const fc = path.join(base, 'firstc');
  mkdirSync(path.join(fc, 'docs'), { recursive: true });
  writeFileSync(path.join(fc, '.npmrc'), 'save-exact=true\n');
  writeFileSync(path.join(fc, '.env.example'), 'API_URL=\n');
  writeFileSync(path.join(fc, 'docs', 'public.key'), '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0C\n-----END PUBLIC KEY-----\n');
  writeFileSync(path.join(fc, 'docs', 'deploy.key'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample deploy@host\n');
  writeFileSync(path.join(fc, 'docs', 'raw.key'), 'not pem, maybe a secret\n');
  const ok = await initRepo(fc);
  check(!ok.committed && ok.risky.join() === 'docs/raw.key', 'a key file that is neither PEM nor an OpenSSH public key still stops a first commit', JSON.stringify(ok));
  rmSync(path.join(fc, 'docs', 'raw.key'));
  const ok2 = await initRepo(fc);
  check(ok2.committed && ok2.files === 4, 'a first commit takes an .npmrc without a token, an env example and public keys', JSON.stringify(ok2));
  const fc2 = path.join(base, 'firstc2');
  mkdirSync(path.join(fc2, 'vendor', 'lib'), { recursive: true });
  writeFileSync(path.join(fc2, 'a.ts'), 'x\n');
  writeFileSync(path.join(fc2, '.npmrc'), '//registry.npmjs.org/:_authToken=abc\n');
  writeFileSync(path.join(fc2, 'server.key'), '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n');
  writeFileSync(path.join(fc2, 'vendor', 'lib', 'x.ts'), 'x\n');
  git(path.join(fc2, 'vendor', 'lib'), 'init', '-q');
  git(path.join(fc2, 'vendor', 'lib'), 'add', '.');
  git(path.join(fc2, 'vendor', 'lib'), 'commit', '-qm', 'x');
  const no = await initRepo(fc2);
  check(
    !no.committed && ['.npmrc', 'server.key', 'vendor/lib/ (안쪽 git 저장소)'].every((x) => no.risky.includes(x)) && no.risky.length === 3,
    'a first commit stops at a token in .npmrc, a private key, and a repository inside',
    JSON.stringify(no.risky),
  );

  // When a new terminal's start command is typed, from crafted output (no shell): after the prompt, not before, and
  // by the 15 s limit when the output never pauses.
  const sent: { at: number; id: string }[] = [];
  const terms: any = new Terminals(path.join(base, 'term-data'), () => undefined);
  terms.input = (id: string) => sent.push({ at: Date.now(), id });
  const fakeTerm = (id: string) => {
    const term: any = { info: { id, alive: true }, chunks: [], size: 0, pending: '', typeLater: 'npm run dev\r' };
    // As open() does: the limit from the start, which output doesn't move.
    term.typeMax = setTimeout(() => terms.typeNow(term), 15000);
    return term;
  };
  const typedAt = (id: string, start: number) => sent.find((x) => x.id === id)?.at ?? start - 1;
  const play = async (id: string, steps: [number, string][]): Promise<{ prompt: number; typed: number }> => {
    const term = fakeTerm(id);
    const start = Date.now();
    let prompt = -1;
    for (const [wait, out] of steps) {
      await sleep(wait);
      if (out.includes('PS C:')) prompt = Date.now() - start;
      terms.out(term, out);
    }
    await sleep(800);
    clearTimeout(term.typeTimer);
    clearTimeout(term.typeMax);
    return { prompt, typed: typedAt(id, start) - start };
  };
  const noisy = async (): Promise<number> => {
    const term = fakeTerm('noisy');
    const start = Date.now();
    const iv = setInterval(() => terms.out(term, '.'), 100);
    await sleep(16000);
    clearInterval(iv);
    clearTimeout(term.typeTimer);
    clearTimeout(term.typeMax);
    return typedAt('noisy', start) - start;
  };
  const ps = (title: string) => `\x1b[?25l\x1b[2J\x1b[m\x1b[H\x1b]0;${title}`;
  const [plain, split, banner, never] = await Promise.all([
    play('plain', [[0, ps('powershell.exe\x07\x1b[?25h')], [900, 'PS C:\\proj> ']]),
    play('split', [[0, ps('C:\\WINDOWS\\System32\\Win')], [5, 'dowsPowerShell\\v1.0\\powershell.exe\x07\x1b[?25h'], [900, 'PS C:\\proj> ']]),
    play('banner', [[0, '\x1b[?25l\x1b[2J\x1b[m\x1b[H'], [400, 'Loading personal and system profiles...\r\n'], [1200, 'PS C:\\proj> ']]),
    noisy(),
  ]);
  for (const term of terms.terms?.values?.() ?? []) clearTimeout(term.timer);
  const after = (r: { prompt: number; typed: number }) => r.prompt >= 0 && r.typed >= r.prompt;
  check(after(plain) && after(split) && after(banner), 'a start command is typed after the prompt (a title cut in two, a profile still loading after a line)', JSON.stringify({ plain, split, banner }));
  check(never >= 14500 && never < 16000, 'output that never pauses still gets the command by the 15 s limit', `${never}ms`);
}

// 27. Follow-ups: a done task goes back to its agent with a request and diff comments, in the same folder, as a new
// commit; setup's files stay out (also after a restart, from the list kept with the folder); a follow-up that is stopped
// or fails leaves the task done as before; one still waiting can be cancelled; a task with a PR or still running refuses.
if (mine()) {
  let mode = 'first';
  const prompts: string[] = [];
  let release: (() => void) | undefined;
  const t = await makeRoom('follow', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 1 }, {
    b: async (p, _r, _n, { cwd, stop }) => {
      prompts.push(p);
      if (mode === 'first') {
        writeFileSync(path.join(cwd, 'feature.ts'), 'export const f = 1;\n');
        return '기능을 추가했어요';
      }
      if (mode === 'follow') {
        writeFileSync(path.join(cwd, 'feature.ts'), 'export const f = 2;\n');
        writeFileSync(path.join(cwd, 'extra.ts'), 'export const e = 1;\n');
        return '코멘트대로 고쳤어요';
      }
      if (mode === 'hang') {
        writeFileSync(path.join(cwd, 'half.ts'), 'half\n');
        await new Promise<void>((r) => (release = r));
        await stop;
        return '';
      }
      if (mode === 'throw') throw new Error('에이전트가 죽었어요');
      return '그대로';
    },
  }, { git: true });
  writeFileSync(path.join(t.dir, '.env'), 'SECRET=1\n');
  t.room.updateSettings({ hooks: { copy: ['.env'], setup: '', check: '', postMerge: '', dev: '' } });
  const task = (await t.room.createTask('b', '후속 시험', 'user'))!;
  await until(() => task.status === 'done', 'first run done', 60000);
  const first = git(t.dir, 'rev-parse', task.branch).trim();
  check(!!task.diffStat?.includes('feature.ts') && !task.diffStat.includes('.env'), 'the first run commits its work, not the copied .env', task.diffStat);

  mode = 'follow';
  await t.room.followUpTask(task.id, '값을 2로 바꾸고 extra.ts도 추가해 주세요', [{ path: 'feature.ts', line: 1, side: 'new', code: 'export const f = 1;', text: '여기 값이 틀렸어요' }, { path: 5, text: 'bad' }]);
  check(task.status === 'queued' || task.status === 'running', 'a follow-up puts the task back in line');
  await until(() => task.status === 'done' && !task.followUp, 'follow-up done', 60000);
  const p = prompts[prompts.length - 1];
  check(p.includes('후속 시험') && p.includes('기능을 추가했어요') && p.includes('값을 2로 바꾸고') && p.includes('feature.ts:1') && p.includes('여기 값이 틀렸어요') && !p.includes('bad'), 'the follow-up prompt has the task, its last summary, the request and the comments (bad ones left out)', p.slice(-600));
  const log = git(t.dir, 'log', '--format=%s', `${first}..${task.branch}`).trim();
  const tree = git(t.dir, 'ls-tree', '-r', '--name-only', task.branch);
  check(log.split('\n').length === 1 && log.includes('후속') && task.runs === 2 && !!task.diffStat?.includes('extra.ts'), 'the follow-up is one more commit on the branch', `${log} runs=${task.runs}`);
  check(!tree.includes('.env'), 'the copied .env stays out of the follow-up commit too', tree);

  // A new session after a restart: the list of setup's files is read back from the folder's git folder.
  const saved = JSON.parse(JSON.stringify(t.room.snapshot().tasks)) as TaskInfo[];
  await t.room.dispose();
  const again: string[] = [];
  const r2 = new Room({
    projectDir: t.dir,
    profiles,
    tasks: saved,
    worktreeRoot: path.join(base, 'follow', 'wt'),
    createDriver: (profile, cwd) =>
      new FakeDriver(profile, cwd, (pr) => {
        again.push(pr);
        writeFileSync(path.join(cwd, 'later.ts'), 'later\n');
        writeFileSync(path.join(cwd, '.env'), 'SECRET=1\n');
        return '재시작 뒤 후속';
      }),
    onEvent: () => undefined,
  });
  await r2.init();
  const t2 = r2.snapshot().tasks.find((x) => x.id === task.id)!;
  await r2.followUpTask(task.id, '한 번 더');
  await until(() => t2.status === 'done' && !t2.followUp, 'follow-up after restart done', 60000);
  const tree2 = git(t.dir, 'ls-tree', '-r', '--name-only', task.branch);
  check(tree2.includes('later.ts') && !tree2.includes('.env'), "after a restart a follow-up still leaves setup's .env out", tree2);

  // Stopped: the task is done again, its branch as it was, what was half done only in the folder.
  const before = git(t.dir, 'rev-parse', task.branch).trim();
  let hang = true;
  const r2drivers: string[] = [];
  (r2 as any).opts.createDriver = (profile: AgentProfile, cwd: string) =>
    new FakeDriver(profile, cwd, async (_p, _r, _n, { stop }) => {
      r2drivers.push(cwd);
      writeFileSync(path.join(cwd, 'half.ts'), 'half\n');
      if (hang) await stop;
      else throw new Error('에이전트가 죽었어요');
      return '';
    });
  await r2.followUpTask(task.id, '멈출 일');
  await until(() => t2.status === 'running' && r2drivers.length === 1, 'hanging follow-up runs', 30000);
  await r2.cancelTask(task.id);
  await until(() => t2.status === 'done' && !t2.followUp, 'stopped follow-up back to done', 30000);
  check(git(t.dir, 'rev-parse', task.branch).trim() === before && /후속 지시를 중단했어요/.test(t2.note ?? '') && existsSync(path.join(t2.worktree, 'half.ts')), 'a stopped follow-up leaves the task done, its branch as it was', t2.note);
  hang = false;
  await r2.followUpTask(task.id, '실패할 일');
  await until(() => t2.status === 'done' && !t2.followUp && /실패했어요/.test(t2.note ?? ''), 'failed follow-up back to done', 30000);
  check(git(t.dir, 'rev-parse', task.branch).trim() === before && t2.note!.includes('에이전트가 죽었어요'), 'a failed follow-up leaves the task done too, saying why', t2.note);
  // What the stopped follow-up left half done would go with the folder: the merge names it first.
  const kept: any = await r2.mergeTask(task.id).then(() => null, (e) => e);
  check(kept?.code === 'UNCOMMITTED' && /half\.ts/.test(kept.message) && t2.status === 'done' && existsSync(path.join(t2.worktree, 'half.ts')), 'a merge names what a stopped follow-up left uncommitted, and stops', kept?.message?.slice(0, 120));
  await r2.mergeTask(task.id, { dropUncommitted: true });
  check(t2.status === 'merged' && existsSync(path.join(t.dir, 'later.ts')) && !existsSync(path.join(t.dir, 'half.ts')), 'told to go ahead, the task merges as its last commit has it');
  await r2.dispose();
}

// 27b. A follow-up still waiting for a slot can be cancelled; a failed task (its setup failed) gets one too, without the
// copied file; a restart during a follow-up leaves a done task done; a task with a PR or still running refuses.
if (mine()) {
  let gateOpen: (() => void) | undefined;
  let gated = false;
  const t = await makeRoom('follow2', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 1 }, {
    b: async (p, _r, _n, { cwd }) => {
      if (own(p).includes('막아 두기') && !gated) {
        gated = true;
        await new Promise<void>((r) => (gateOpen = r));
      }
      writeFileSync(path.join(cwd, 'work.ts'), 'work\n');
      return '했어요';
    },
  }, { git: true });
  writeFileSync(path.join(t.dir, 'secret.txt'), 'S\n');
  t.room.updateSettings({ hooks: { copy: ['secret.txt'], setup: 'node -e "process.exit(4)"', check: '', postMerge: '', dev: '' } });
  const bad = (await t.room.createTask('b', '준비 실패', 'user'))!;
  await until(() => bad.status === 'failed', 'setup fails', 60000);
  t.room.updateSettings({ hooks: { copy: [], setup: '', check: '', postMerge: '', dev: '' } });
  const blocker = (await t.room.createTask('b', '막아 두기', 'user'))!;
  await until(() => blocker.status === 'running' && !!gateOpen, 'blocker runs', 30000);
  await t.room.followUpTask(blocker.id, 'x').then(
    () => check(false, 'a running task refuses a follow-up'),
    (e) => check(/끝난 작업/.test(e.message), 'a running task refuses a follow-up', e.message),
  );
  await t.room.followUpTask(bad.id, '준비 없이 해 주세요');
  check(bad.status === 'queued', 'with no free slot the follow-up waits');
  await t.room.cancelTask(bad.id);
  check(bad.status === 'failed' && !bad.followUp, 'cancelling a waiting follow-up leaves the task as it was (failed)', bad.status);
  await t.room.followUpTask(bad.id, '준비 없이 해 주세요');
  gateOpen!();
  await until(() => bad.status === 'done', 'follow-up on the failed task done', 60000);
  const tree = git(t.dir, 'ls-tree', '-r', '--name-only', bad.branch);
  check(tree.includes('work.ts') && !tree.includes('secret.txt'), "a failed task's follow-up commits the work but not what setup copied before it failed", tree);
  bad.prUrl = 'https://github.com/example/repo/pull/1';
  await t.room.followUpTask(bad.id, 'x').then(
    () => check(false, 'a task with a PR refuses a follow-up'),
    (e) => check(/PR/.test(e.message), 'a task with a PR refuses a follow-up', e.message),
  );
  bad.prUrl = undefined;
  await until(() => blocker.status === 'done', 'blocker done', 30000);
  const saved = JSON.parse(JSON.stringify(t.room.snapshot().tasks)) as TaskInfo[];
  await t.room.dispose();
  const b2 = saved.find((x) => x.id === blocker.id)!;
  b2.status = 'running';
  b2.followUp = { text: 'x', from: 'done' };
  const c2 = saved.find((x) => x.id === bad.id)!;
  c2.status = 'running';
  c2.followUp = { text: 'x', from: 'failed' };
  const r2 = new Room({ projectDir: t.dir, profiles, tasks: saved, worktreeRoot: path.join(base, 'follow2', 'wt'), createDriver: () => { throw new Error('no'); }, onEvent: () => undefined });
  await r2.init();
  const s2 = r2.snapshot().tasks;
  check(s2.find((x) => x.id === blocker.id)!.status === 'done' && /다시 시작/.test(s2.find((x) => x.id === blocker.id)!.note ?? '') && s2.find((x) => x.id === bad.id)!.status === 'cancelled' && !s2.some((x) => x.followUp), 'a restart during a follow-up leaves a done task done (and stops the others)');
  await r2.dispose();
}

// 28. Overlaps and the latest commit: tasks that change the same file say so, and so does a file the project changed
// since a task began; 「최신 반영」 takes the project's latest commit into a task's branch, its agent resolving a conflict
// (markers left behind mean no commit, the task as before); after it the task's own changes are measured from that
// commit. A merge with a check checks the latest state, and checks again when another merge got in meanwhile.
if (mine()) {
  let resolve: 'fix' | 'leave' = 'fix';
  const t = await makeRoom('overlap', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 3 }, {
    b: async (p, _r, _n, { cwd }) => {
      if (p.includes('[충돌 해결 요청]')) {
        if (resolve === 'fix') writeFileSync(path.join(cwd, 'shared.ts'), 'export const s = "a+b";\n');
        return '충돌을 풀었어요';
      }
      const mine = own(p);
      if (mine.includes('A 일')) {
        writeFileSync(path.join(cwd, 'shared.ts'), 'export const s = "a";\n');
        writeFileSync(path.join(cwd, 'onlyA.ts'), 'a\n');
      } else if (mine.includes('B 일')) writeFileSync(path.join(cwd, 'shared.ts'), 'export const s = "b";\n');
      else if (mine.includes('C 일')) writeFileSync(path.join(cwd, 'onlyC.ts'), 'c\n');
      else if (mine.includes('D 일')) writeFileSync(path.join(cwd, 'onlyD.ts'), 'd\n');
      return '했어요';
    },
  }, { git: true });
  const A = (await t.room.createTask('b', 'A 일', 'user'))!;
  const B = (await t.room.createTask('b', 'B 일', 'user'))!;
  const C = (await t.room.createTask('b', 'C 일', 'user'))!;
  await until(() => [A, B, C].every((x) => x.status === 'done'), 'three tasks done', 60000);
  await until(() => !!A.overlap && !!B.overlap, 'overlaps computed', 10000);
  check(A.overlap!.tasks.some((o) => o.id === B.id && o.files.includes('shared.ts')) && !C.overlap, 'two tasks that changed the same file each say so; one that changed another file says nothing', JSON.stringify([A.overlap, C.overlap]));
  await t.room.mergeTask(A.id);
  await until(() => !!B.overlap?.project.length && !!B.behind && !!C.behind, "B and C see the project's change", 10000);
  check(B.overlap!.project.includes('shared.ts') && !B.overlap!.tasks.length && !!C.behind && !C.overlap, 'after a merge the others see the commits they lack, and a shared file as a project change', JSON.stringify([B.overlap, B.behind, C.behind]));
  await t.room.mergeTask(B.id).then(
    () => check(false, 'a conflicting merge fails'),
    (e) => check(/병합 실패/.test(e.message) && B.status === 'done' && t.systemMsgs().some((m) => m.includes('최신 반영')), 'a conflicting merge is taken back and points to 「최신 반영」', e.message.slice(0, 80)),
  );

  // Markers left: nothing is committed, the half merge is taken back, the task is as it was.
  resolve = 'leave';
  const before = git(t.dir, 'rev-parse', B.branch).trim();
  const oldBase = B.baseCommit;
  await t.room.syncTask(B.id);
  await until(() => B.status === 'done' && !B.followUp && !!B.note, 'unresolved sync back to done', 30000);
  check(git(t.dir, 'rev-parse', B.branch).trim() === before && B.baseCommit === oldBase && /충돌 표시/.test(B.note!) && !(await G.merging(B.worktree)), 'a conflict left unresolved commits nothing and takes the merge back', B.note);

  resolve = 'fix';
  await t.room.syncTask(B.id);
  await until(() => B.status === 'done' && !B.followUp && B.baseCommit !== oldBase, 'resolved sync done', 30000);
  const head = git(t.dir, 'rev-parse', 'HEAD').trim();
  check(B.baseCommit === head && !!B.diffStat?.includes('shared.ts') && !B.diffStat.includes('onlyA.ts') && readFileSync(path.join(B.worktree, 'shared.ts'), 'utf8').includes('a+b'), "after a resolved sync the task's changes are counted from the commit it took in", B.diffStat);
  await until(() => !B.behind, 'B no longer behind', 10000);
  await t.room.mergeTask(B.id);
  check(B.status === 'merged' && readFileSync(path.join(t.dir, 'shared.ts'), 'utf8').includes('a+b'), 'the resolved task merges');

  // A clean sync: no agent, the base moves, nothing behind.
  await until(() => (C.behind ?? 0) > 0, 'C behind', 10000);
  const agentRuns = t.all.filter((d) => d.cwd === C.worktree).length;
  await t.room.syncTask(C.id);
  check(C.baseCommit === git(t.dir, 'rev-parse', 'HEAD').trim() && C.status === 'done' && C.diffStat?.trim().split('\n').length === 2 && t.all.filter((d) => d.cwd === C.worktree).length === agentRuns, 'a sync without conflicts needs no agent and leaves only the task\'s own change', C.diffStat);

  // Two merges with a check at once: the one that comes second is checked again on the state the first one made.
  const D = (await t.room.createTask('b', 'D 일', 'user'))!;
  await until(() => D.status === 'done', 'D done', 30000);
  const log = path.join(base, 'overlap', 'checks.log');
  t.room.updateSettings({ hooks: { copy: [], setup: '', check: `node -e "require('fs').appendFileSync('${log.replace(/\\/g, '/')}', process.env.AI_DE_TASK_ID + ' ' + require('fs').existsSync('onlyC.ts') + ' ' + require('fs').existsSync('onlyD.ts') + '\\n'); setTimeout(() => {}, 1500)"`, postMerge: '', dev: '' } });
  await Promise.all([t.room.mergeTask(C.id), t.room.mergeTask(D.id)]);
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  check(C.status === 'merged' && D.status === 'merged' && lines.length === 3 && lines[2].endsWith('true true') && t.systemMsgs().some((m) => m.includes('다른 병합이 들어와서')), 'when another merge gets in during a check, the second task is checked again with both changes', lines.join(' | '));
  check(existsSync(path.join(t.dir, 'onlyC.ts')) && existsSync(path.join(t.dir, 'onlyD.ts')), 'both are in the project');
  await t.room.dispose();
}

// 28b. A sync on a done task from an earlier version (no list of setup's files in its folder): after its agent resolves
// a conflict, the merge commit still has the project's other, cleanly merged change. A sync still waiting for a free
// slot, cancelled: the merge it left is taken back and the task is as before.
if (mine()) {
  const t = await makeRoom('sync2', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 1 }, {
    b: (p, _r, _n, { cwd }) => {
      writeFileSync(path.join(cwd, 'shared.ts'), 'export const s = "e";\n');
      return '했어요';
    },
  }, { git: true });
  writeFileSync(path.join(t.dir, 'shared.ts'), 'export const s = 0;\n');
  writeFileSync(path.join(t.dir, 'clean.ts'), 'export const c = 0;\n');
  git(t.dir, 'add', '.');
  git(t.dir, 'commit', '-qm', 'files');
  const E0 = (await t.room.createTask('b', 'E 일', 'user'))!;
  await until(() => E0.status === 'done', 'E done', 30000);
  // The project moves on: a file the task changed too, and one it didn't.
  writeFileSync(path.join(t.dir, 'shared.ts'), 'export const s = "p";\n');
  writeFileSync(path.join(t.dir, 'clean.ts'), 'export const c = 1;\n');
  git(t.dir, 'commit', '-qam', 'project moves');
  const saved = JSON.parse(JSON.stringify(t.room.snapshot().tasks)) as TaskInfo[];
  await t.room.dispose();
  rmSync(path.join(G.worktreeGitDir(E0.worktree)!, 'ai-de-keep.json'), { force: true });

  let gateOpen: (() => void) | undefined;
  const r2 = new Room({
    projectDir: t.dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 1 },
    tasks: saved,
    worktreeRoot: path.join(base, 'sync2', 'wt'),
    createDriver: (profile, cwd) =>
      new FakeDriver(profile, cwd, async (pr) => {
        if (pr.includes('[충돌 해결 요청]')) {
          writeFileSync(path.join(cwd, 'shared.ts'), 'export const s = "e+p";\n');
          return '풀었어요';
        }
        if (own(pr).includes('막기')) await new Promise<void>((r) => (gateOpen = r));
        writeFileSync(path.join(cwd, 'block.ts'), 'b\n');
        return '했어요';
      }),
    onEvent: () => undefined,
  });
  await r2.init();
  const E = r2.snapshot().tasks.find((x) => x.id === E0.id)!;
  await r2.syncTask(E.id);
  await until(() => E.status === 'done' && !E.followUp, 'sync with a conflict resolved', 30000);
  const show = (f: string) => git(t.dir, 'show', `${E.branch}:${f}`);
  check(show('shared.ts').includes('e+p') && show('clean.ts').includes('c = 1') && E.baseCommit === git(t.dir, 'rev-parse', 'HEAD').trim(), "a task from an earlier version keeps the project's cleanly merged change in its sync commit", show('clean.ts').trim());

  // A sync waiting for a slot (another task holds the only one), cancelled.
  writeFileSync(path.join(t.dir, 'shared.ts'), 'export const s = "q";\n');
  git(t.dir, 'commit', '-qam', 'project moves again');
  const blocker = (await r2.createTask('b', '막기', 'user'))!;
  await until(() => blocker.status === 'running' && !!gateOpen, 'blocker running', 30000);
  const before = git(t.dir, 'rev-parse', E.branch).trim();
  await r2.syncTask(E.id);
  check(E.status === 'queued' && !!E.followUp?.sync && (await G.merging(E.worktree)), 'a sync with a conflict waits for a slot, its merge in the folder');
  await r2.cancelTask(E.id);
  const sys = r2.snapshot().messages.filter((m) => m.author === 'system').map((m) => m.text);
  check(E.status === 'done' && !E.followUp && !(await G.merging(E.worktree)) && git(t.dir, 'rev-parse', E.branch).trim() === before && sys.some((m) => m.includes('최신 반영을 취소')), 'cancelling a sync still waiting takes its merge back; the task is as before');
  gateOpen!();
  await until(() => blocker.status === 'done', 'blocker done', 30000);
  await r2.dispose();
}

// 29. A worker hears of the other tasks not merged yet, with the files the finished ones changed; not of tasks doing
// the same work (its group), nor of merged ones.
if (mine()) {
  const seen: Record<string, string> = {};
  const t = await makeRoom('others', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 3 }, {
    b: async (p, _r, _n, { cwd }) => {
      const key = /\[작업 #\w+\] \(요청: .*\)\n(.+)/.exec(p)?.[1] ?? '?';
      seen[key] = p;
      writeFileSync(path.join(cwd, `${key.replace(/\W/g, '') || 'x'}.ts`), 'x\n');
      return '했어요';
    },
    a: async (_p, _r, _n, { cwd }) => {
      writeFileSync(path.join(cwd, 'grp.ts'), 'g\n');
      return '했어요';
    },
  }, { git: true });
  const first = (await t.room.createTask('b', 'first job', 'user'))!;
  await until(() => first.status === 'done', 'first done', 30000);
  const merged = (await t.room.createTask('b', 'merged job', 'user'))!;
  await until(() => merged.status === 'done', 'merged done', 30000);
  await t.room.mergeTask(merged.id);
  const grp = await t.room.createTasks(['a', 'b'], 'group job', 'user');
  await until(() => grp.every((x) => x.status === 'done'), 'group done', 30000);
  const p = seen['group job'] ?? '';
  check(p.includes('[같은 프로젝트의 다른 작업]') && p.includes(`#${first.id}`) && p.includes('firstjob.ts') && !p.includes(`#${merged.id}`) && !p.includes(`#${grp[0].id}`), 'a worker hears of unmerged tasks and their files, not of merged ones or its own group', p.slice(p.indexOf('[같은 프로젝트'), p.indexOf('[같은 프로젝트') + 300));
  await t.room.followUpTask(first.id, '한 번 더');
  await until(() => first.status === 'done' && !first.followUp, 'follow-up done', 30000);
  check((seen['first job'] ?? '').includes(`#${grp[0].id}`), 'a follow-up hears of the others too');
  await t.room.dispose();
}

// 30. Plan approval: with it on, the leader's /task lines wait on its message as a plan; the user's edits decide what
// starts (agents that aren't on are left out), twice can't start them twice, and a dropped plan starts nothing.
if (mine()) {
  const t = await makeRoom('plan', { mode: 'parallel', leaderId: 'a', taskApproval: true, maxConcurrentTasks: 2 }, {
    a: (p) => (p.includes('계획 세워') ? '나눌게요\n/task @b 화면 만들기\n/task @a @b 테스트 쓰기' : p.includes('다시') ? '/task @b 버릴 일' : '네'),
    b: (_p, _r, _n, { cwd }) => {
      writeFileSync(path.join(cwd, 'w.ts'), 'w\n');
      return '했어요';
    },
  }, { git: true });
  await t.post('계획 세워 줘');
  const lead = t.agentMsgs().find((m) => m.author === 'a')!;
  check(!t.room.snapshot().tasks.length && lead.proposal?.state === 'pending' && lead.proposal.items.length === 2 && lead.proposal.items[1].agentIds.join() === 'a,b', 'with approval on, /task lines become a plan and nothing starts', JSON.stringify(lead.proposal));
  check(t.systemMsgs().some((m) => m.includes('작업 2개를 제안했어요')), 'the room says a plan waits');
  const made = await t.room.approveProposal(lead.id, [{ agentIds: ['b', 'zzz'], description: '화면 만들기 (고침)' }, { agentIds: ['zzz'], description: '아무도 없음' }, { agentIds: ['b'], description: '  ' }]);
  check(made.length === 1 && made[0].description === '화면 만들기 (고침)' && made[0].createdBy === 'a' && lead.proposal?.state === 'approved' && lead.proposal.tasks?.join() === made[0].id, "approving starts the plan as the user edited it, agents that aren't on left out", JSON.stringify(lead.proposal));
  await t.room.approveProposal(lead.id).then(
    () => check(false, 'a plan starts once'),
    (e) => check(/이미 승인/.test(e.message) && t.room.snapshot().tasks.length === 1, 'a plan starts once', e.message),
  );
  await t.post('다시 계획');
  const second = t.agentMsgs().find((m) => m.author === 'a' && m.text.includes('버릴 일'))!;
  t.room.dropProposal(second.id);
  await t.room.approveProposal(second.id).then(
    () => check(false, 'a dropped plan starts nothing'),
    (e) => check(/버린/.test(e.message) && second.proposal?.state === 'dropped' && t.room.snapshot().tasks.length === 1, 'a dropped plan starts nothing', e.message),
  );
  t.room.updateSettings({ taskApproval: false });
  await t.post('다시 계획');
  await until(() => t.room.snapshot().tasks.length === 2, 'task without approval', 10000);
  check(!t.agentMsgs().filter((m) => m.author === 'a' && m.text.includes('버릴 일')).pop()!.proposal, 'with approval off, /task lines start at once as before');
  await until(() => t.room.snapshot().tasks.every((x) => x.status !== 'running' && x.status !== 'queued'), 'tasks end', 30000);
  await t.room.dispose();
}

// 31. Before a merge: a person's to-dos on a task hold its merge (and a pick) until all are ticked; a pull request's state,
// checks and review come from gh (the check list mixes CheckRun and StatusContext entries).
if (mine()) {
  const t = await makeRoom('todo', { mode: 'parallel', leaderId: 'a' }, {
    b: (_p, _r, _n, { cwd }) => {
      writeFileSync(path.join(cwd, 't.ts'), 't\n');
      return '했어요';
    },
  }, { git: true });
  const task = (await t.room.createTask('b', '할 일 있는 작업', 'user'))!;
  await until(() => task.status === 'done', 'task done', 30000);
  const [first] = t.room.todoTask(task.id, { add: '  화면에서 직접 눌러 보기 ' });
  t.room.todoTask(task.id, { add: '문서 확인' });
  let blank = '';
  try {
    t.room.todoTask(task.id, { add: '   ' });
  } catch (e: any) {
    blank = e.message;
  }
  check(task.todos?.length === 2 && /적어 주세요/.test(blank) && first.text === '화면에서 직접 눌러 보기', 'to-dos are added trimmed, blank ones refused', JSON.stringify(task.todos));
  await t.room.mergeTask(task.id).then(
    () => check(false, 'an open to-do holds the merge'),
    (e) => check(/할 일이 2개/.test(e.message) && task.status === 'done' && !task.stage, 'an open to-do holds the merge', e.message),
  );
  t.room.todoTask(task.id, { toggle: first.id });
  t.room.todoTask(task.id, { remove: task.todos![1].id });
  check(task.todos?.length === 1 && task.todos[0].done, 'a to-do is ticked and one taken away');
  await t.room.mergeTask(task.id);
  check(task.status === 'merged', 'with all ticked the task merges');
  try {
    t.room.todoTask(task.id, { add: 'x' });
    check(false, 'a merged task takes no to-dos');
  } catch (e: any) {
    check(/이미 병합/.test(e.message), 'a merged task takes no to-dos', e.message);
  }
  await t.room.dispose();
}
if (mine()) {
  // Two entries as gh gave them for a public pull request, then the other shapes the list can hold.
  const json = {
    state: 'OPEN',
    reviewDecision: 'CHANGES_REQUESTED',
    statusCheckRollup: [
      { __typename: 'CheckRun', completedAt: '2026-12-18T03:31:40Z', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/cli/cli/actions/runs/1/job/1', name: 'CodeQL-Build (go, manual, ./.github/codeql/codeql-config.yml)', startedAt: '2026-12-18T03:29:28Z', status: 'COMPLETED', workflowName: 'Code Scanning' },
      { __typename: 'CheckRun', completedAt: '2026-12-18T03:31:45Z', conclusion: 'SKIPPED', detailsUrl: 'https://github.com/cli/cli/actions/runs/2/job/2', name: 'label-external', startedAt: '2026-12-18T03:29:29Z', status: 'COMPLETED', workflowName: 'Triage' },
      { __typename: 'CheckRun', conclusion: '', name: 'build (windows)', status: 'IN_PROGRESS' },
      { __typename: 'CheckRun', conclusion: 'FAILURE', name: 'lint', status: 'COMPLETED' },
      { __typename: 'CheckRun', conclusion: 'TIMED_OUT', name: 'e2e', status: 'COMPLETED' },
      { __typename: 'StatusContext', context: 'ci/legacy', state: 'ERROR', targetUrl: 'https://ci.example/1' },
      { __typename: 'StatusContext', context: 'deploy/preview', state: 'PENDING' },
      { __typename: 'StatusContext', context: 'license/cla', state: 'SUCCESS' },
    ],
  };
  const s = summarizePr(json, 123);
  check(
    s.state === 'OPEN' && s.pass === 3 && s.fail === 3 && s.pending === 2 && s.failed.join() === 'lint,e2e,ci/legacy' && s.review === 'CHANGES_REQUESTED' && s.at === 123,
    'a PR summary counts CheckRuns by status and conclusion and StatusContexts by state',
    JSON.stringify(s),
  );
  const none = summarizePr({ state: 'MERGED', reviewDecision: '', statusCheckRollup: [] });
  check(none.state === 'MERGED' && none.pass + none.fail + none.pending === 0 && !none.review, 'a PR with no checks and no review decision', JSON.stringify(none));

  if (process.platform === 'win32') {
    const root = path.join(base, 'prstatus');
    const bin = path.join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    const out = path.join(root, 'view.json');
    writeFileSync(out, JSON.stringify(json));
    const src = path.join(root, 'gh.cs');
    writeFileSync(
      src,
      'using System; using System.IO; class G { static int Main(string[] a) {' +
        ' File.WriteAllText(Environment.GetEnvironmentVariable("FAKE_GH_ARGS"), string.Join("\\u0001", a));' +
        ' if (a.Length > 2 && a[0] == "pr" && a[1] == "view" && a[2].EndsWith("/pull/9")) { Console.Write(File.ReadAllText(Environment.GetEnvironmentVariable("FAKE_GH_VIEW"))); return 0; }' +
        ' Console.Error.WriteLine("GraphQL: Could not resolve to a PullRequest"); return 1; } }',
    );
    const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    execFileSync(csc, ['/nologo', '/codepage:65001', `/out:${path.join(bin, 'gh.exe')}`, src]);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin};${oldPath}`;
    process.env.FAKE_GH_VIEW = out;
    process.env.FAKE_GH_ARGS = path.join(root, 'args.txt');
    try {
      const r = await prStatus(root, 'https://github.com/example/repo/pull/9');
      const args = readFileSync(process.env.FAKE_GH_ARGS, 'utf8').split('\u0001');
      check(r.fail === 3 && r.pending === 2 && args.join(' ') === 'pr view https://github.com/example/repo/pull/9 --json state,reviewDecision,statusCheckRollup', 'the status comes from gh pr view', args.join(' '));
      await prStatus(root, 'https://github.com/example/repo/pull/10').then(
        () => check(false, "gh's error is said"),
        (e) => check(/PR 상태를 읽지 못했어요/.test(e.message) && /Could not resolve/.test(e.message), "gh's error is said", e.message),
      );
      await prStatus(root, 'https://github.com/example/repo/pull/9 --web').then(
        () => check(false, 'only a PR address goes to gh'),
        (e) => check(/PR 주소가 아니에요/.test(e.message), 'only a PR address goes to gh', e.message),
      );
    } finally {
      process.env.PATH = oldPath;
      delete process.env.FAKE_GH_VIEW;
      delete process.env.FAKE_GH_ARGS;
    }
  }
}

// 32. What a task took: each run's time, the cost its agent reported at the end (a session's running total) and its
// tokens, added up over the task's runs (a follow-up too).
if (mine()) {
  let run = 0;
  const t = await makeRoom('spent', { mode: 'parallel', leaderId: 'a' }, {
    b: async (_p, _r, _n, { cwd, ev }) => {
      run++;
      ev.onUsage?.({ cost: { amount: 0.1, currency: 'USD' }, input: 100 });
      ev.onUsage?.({ cost: { amount: run === 1 ? 0.25 : 0.5, currency: 'USD' }, input: 1000, output: 200 });
      await new Promise((r) => setTimeout(r, 120));
      writeFileSync(path.join(cwd, `r${run}.ts`), 'x\n');
      return '했어요';
    },
  }, { git: true });
  const task = (await t.room.createTask('b', '비용 작업', 'user'))!;
  await until(() => task.status === 'done', 'task done', 30000);
  check(task.spent?.cost?.amount === 0.25 && task.spent.input === 1000 && task.spent.output === 200 && task.spent.ms >= 100, "a run counts the agent's last reported cost and tokens, and its time", JSON.stringify(task.spent));
  await t.room.followUpTask(task.id, '한 번 더');
  await until(() => task.status === 'done' && !task.followUp, 'follow-up done', 30000);
  check(task.spent?.cost?.amount === 0.75 && task.spent.input === 2000 && task.runs === 2, "a follow-up's run is added to the task's", JSON.stringify(task.spent));
  await t.room.dispose();
}

// 33. The ACP registry: npx and uvx entries become turned-off profiles with the command shown; a Windows download is
// shown, never fetched; anything that would put a shell character, an option or a variable on cmd.exe's line is refused.
if (mine()) {
const registryFixture = {
    version: '1.0.0',
    agents: [
      { id: 'claude-acp', name: 'Claude Agent', version: '0.118.1', description: 'ACP wrapper', repository: 'https://github.com/agentclientprotocol/claude-agent-acp', license: 'Apache-2.0', icon: 'https://cdn.example/claude.svg', distribution: { npx: { package: '@agentclientprotocol/claude-agent-acp@0.118.1' } } },
      { id: 'py-agent', name: 'Py Agent', version: '0.3.1', description: '', distribution: { uvx: { package: 'py-agent-acp==0.3.1', args: ['--transport', 'stdio'] } } },
      { id: 'bin-agent', name: 'Bin Agent', version: '1.0.0', description: '', distribution: { binary: { 'windows-x86_64': { archive: 'https://github.com/x/y/releases/download/v1/bin-agent.zip', cmd: './bin-agent.exe', args: ['acp'] } } } },
      { id: 'mac-only', name: 'Mac Only', version: '1.0.0', description: '', distribution: { binary: { 'darwin-aarch64': { archive: 'https://example.com/a.tar.gz', cmd: './a' } } } },
      { id: 'evil-pkg', name: 'Evil', version: '1', description: '', distribution: { npx: { package: '-y && calc' } } },
      { id: 'evil-arg', name: 'Evil Arg', version: '1', description: '', distribution: { npx: { package: 'ok-pkg', args: ['--x', 'a&calc'] } } },
      { id: 'evil-env', name: 'Evil Env', version: '1', description: '', distribution: { npx: { package: 'ok-pkg', env: { HOME: '%USERPROFILE%' } } } },
      { id: 'env-agent', name: 'Env Agent', version: '1.0.0', description: '', distribution: { npx: { package: 'env-agent@1.0.0', args: ['--acp'], env: { AGENT_MODE: 'acp' } } } },
      { id: 'gemini', name: 'Gemini Again', version: '1', description: '', distribution: { npx: { package: '@google/gemini-cli@1.0.0', args: ['--experimental-acp'] } }, website: 'javascript:alert(1)' },
      { id: 'claude-acp', name: 'Duplicate', version: '9', description: '', distribution: { npx: { package: 'dup' } } },
    ],
  };
  const list = parseRegistry(registryFixture);
  const by = (id: string) => list.find((e) => e.id === id)!;
  check(list.length === 9 && by('claude-acp').name === 'Claude Agent', 'one entry per id (the first)', list.map((e) => e.id).join());
  check(by('claude-acp').run?.runner === 'npx' && by('py-agent').run?.runner === 'uvx' && by('py-agent').run?.args.join(' ') === '--transport stdio', 'npx and uvx entries can be run', JSON.stringify([by('claude-acp').run, by('py-agent').run]));
  check(!by('bin-agent').run && !!by('bin-agent').download?.endsWith('bin-agent.zip') && /직접 받아서/.test(by('bin-agent').why!), 'a Windows binary is a download to show, not run', JSON.stringify(by('bin-agent')));
  check(!by('mac-only').run && !by('mac-only').download && /방법이/.test(by('mac-only').why!), 'no way on Windows says so');
  check(!by('evil-pkg').run && /패키지 이름/.test(by('evil-pkg').why!) && !by('evil-arg').run && /실행 인자/.test(by('evil-arg').why!) && !by('evil-env').run && /환경 변수/.test(by('evil-env').why!), 'an option as a package, a shell character in an argument, a variable in env: refused', [by('evil-pkg').why, by('evil-arg').why, by('evil-env').why].join(' | '));
  check(!by('gemini').website, 'only https links are kept');
  const p1 = profileFromEntry(by('claude-acp'), ['claude', 'gemini']);
  check(p1.id === 'claude-acp' && !p1.enabled && p1.driver === 'acp' && p1.command === 'npx' && p1.args?.join(' ') === '-y @agentclientprotocol/claude-agent-acp@0.118.1' && /미검증/.test(p1.note ?? ''), 'an npx entry becomes a turned-off profile running npx -y with the pinned package', JSON.stringify(p1));
  const p2 = profileFromEntry(by('gemini'), ['claude', 'gemini', 'gemini-2']);
  const p3 = profileFromEntry(by('env-agent'), []);
  const p4 = profileFromEntry(by('py-agent'), []);
  check(p2.id === 'gemini-3' && p3.env?.AGENT_MODE === 'acp' && p3.args?.join(' ') === '-y env-agent@1.0.0 --acp' && p4.command === 'uvx' && p4.args?.join(' ') === 'py-agent-acp==0.3.1 --transport stdio', 'call names do not clash; env and uvx come through', JSON.stringify([p2.id, p3.env, p4.args]));
  try {
    profileFromEntry(by('bin-agent'), []);
    check(false, 'a download-only entry makes no profile');
  } catch (e: any) {
    check(/직접 받아서/.test(e.message), 'a download-only entry makes no profile', e.message);
  }
  if (process.platform === 'win32') {
    const rc = resolveCommand('npx', p1.args);
    check(/npx\.cmd"?$/i.test(rc.file) && rc.shell, 'npx is found as npx.cmd and run through the shell (not run here)', rc.file);
  }
  try {
    parseRegistry({ version: '1' });
    check(false, 'a file that is not a registry is refused');
  } catch (e: any) {
    check(/형식이 아니에요/.test(e.message), 'a file that is not a registry is refused', e.message);
  }
}

// 34. The browser-check plugin's server as an agent gets it: npx through cmd.exe (agents start programs without a shell),
// the output folder inside the plugin's own folder. Nothing is run here.
if (mine() && process.platform === 'win32') {
  const dir = path.join(base, 'plugins', 'browser-check');
  const [srv] = acpMcpServers([{ key: 'global:browser-check', scope: 'global', dir, manifest: BROWSER_MANIFEST, instructions: '', enabled: true }], undefined, false);
  check(
    /cmd\.exe$/i.test(srv.command) && srv.args.slice(0, 6).join(' ') === '/d /s /c npx -y @playwright/mcp@latest' && srv.args.at(-1) === `${dir}/output`,
    'the Playwright server runs npx through cmd.exe and writes into the plugin folder',
    JSON.stringify(srv),
  );
  // As an agent starts it (no shell; the program quotes what has a space): npx answers, from a path with a space too.
  const spaced = path.join(base, 'plugins', 'dir with space');
  mkdirSync(spaced, { recursive: true });
  writeFileSync(path.join(spaced, 'say.cmd'), '@echo said %*\r\n');
  const servers = acpMcpServers(
    [
      { key: 'global:a', scope: 'global', dir, manifest: { id: 'a', mcpServers: [{ name: 'n', command: 'npx', args: ['--version'] }] }, instructions: '', enabled: true },
      { key: 'global:b', scope: 'global', dir: spaced, manifest: { id: 'b', mcpServers: [{ name: 's', command: 'say.cmd', args: ['one', 'two words'] }] }, instructions: '', enabled: true },
    ],
    undefined,
    false,
  );
  const run = (x: any) => spawnSync(x.command, x.args, { encoding: 'utf8' });
  const npx = run(servers[0]);
  const say = run(servers[1]);
  check(/^\d+\.\d+/.test(npx.stdout.trim()) && say.stdout.trim() === 'said one "two words"', 'a .cmd server starts through cmd.exe as an agent would start it, also from a folder with a space', JSON.stringify([npx.stdout.trim(), npx.stderr.trim().slice(0, 80), say.stdout.trim(), servers[1].args]));
}

// 35. Schedules: tasks start at their time on their days, by the room's clock; one made after its time waits for the
// next; a time missed by more than 10 minutes is skipped; a run whose last tasks still go is skipped; bad ones are refused.
if (mine()) {
  // Monday 2026-12-14, 08:00 local.
  let clock = new Date(2026, 11, 14, 8, 0).getTime();
  const at = (h: number, m: number, day = 14) => new Date(2026, 11, day, h, m).getTime();
  let hold: (() => void) | undefined;
  const t = await makeRoom('sched', { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 2 }, {
    b: async (p, _r, _n, { cwd }) => {
      // The task's own line: other tasks' titles are in the prompt too.
      if (own(p).startsWith('오래 걸리는')) await new Promise<void>((r) => (hold = r));
      writeFileSync(path.join(cwd, `s${Date.now()}.ts`), 'x\n');
      return '했어요';
    },
  }, { git: true, now: () => clock });
  await t.room.init();
  const bad = (raw: any, re: RegExp, what: string) => {
    try {
      t.room.updateSettings({ schedules: raw });
      check(false, what);
    } catch (e: any) {
      check(re.test(e.message), what, e.message);
    }
  };
  bad([{ time: '25:00', days: [1], agentIds: ['b'], description: 'x' }], /HH:MM/, 'a time that is not HH:MM is refused');
  bad([{ time: '09:00', days: [9], agentIds: ['b'], description: 'x' }], /요일/, 'no valid day is refused');
  bad([{ time: '09:00', days: [1], agentIds: [], description: 'x' }], /에이전트/, 'no agent is refused');
  t.room.updateSettings({ schedules: [{ id: '', name: '', time: '09:00', days: [1, 3], agentIds: ['b'], description: '아침 점검\n자세히', enabled: true } as any] });
  const s = t.room.snapshot().settings.schedules![0];
  check(!!s.id && s.name === '아침 점검' && s.lastRun === clock, 'a new schedule gets an id and a name, and waits for its next time', JSON.stringify(s));
  const tasks = () => t.room.snapshot().tasks.filter((x) => x.createdBy.startsWith('$schedule:'));
  await t.room.runDueSchedules();
  check(tasks().length === 0, 'before its time nothing starts');
  clock = at(9, 0, 14) + 20000;
  await t.room.runDueSchedules();
  await t.room.runDueSchedules();
  check(tasks().length === 1 && tasks()[0].description.startsWith('아침 점검'), 'at its time it starts its task, once', String(tasks().length));
  await until(() => tasks()[0].status === 'done', 'scheduled task done', 30000);
  clock = at(9, 0, 15) + 60000;
  await t.room.runDueSchedules();
  check(tasks().length === 1, 'not on a day it is not set for (Tuesday)');
  clock = at(9, 0, 16) + 11 * 60000;
  await t.room.runDueSchedules();
  check(tasks().length === 1, 'a time missed by more than 10 minutes is skipped, not run late');

  // Made at 9:03 for 9:00 (Thursday): waits until the next day.
  clock = at(9, 3, 17);
  t.room.updateSettings({ schedules: [...t.room.snapshot().settings.schedules!, { id: '', name: '늦게', time: '09:00', days: [0, 1, 2, 3, 4, 5, 6], agentIds: ['b'], description: '오래 걸리는 일', enabled: true } as any] });
  await t.room.runDueSchedules();
  check(tasks().length === 1, 'one made after its time today waits for tomorrow');
  const late = t.room.snapshot().settings.schedules![1];
  const first = await t.room.runScheduleNow(late.id);
  await until(() => first[0]?.status === 'running' && !!hold, 'held task running', 30000);
  const again = await t.room.runScheduleNow(late.id);
  check(first.length === 1 && again.length === 0 && t.systemMsgs().some((m) => m.includes('아직 진행 중이라')), "a run whose last tasks still go is skipped, saying so", t.systemMsgs().slice(-1)[0]);
  const p = first[0];
  hold?.();
  await until(() => p.status === 'done', 'held task done', 30000);
  check(t.agentMsgs().some((m) => m.taskId === p.id) && t.all.some((d) => d.prompts.some((q) => q.includes('(요청: [예약 실행: 늦게])'))), 'the task says a schedule asked for it');

  // Turned off: nothing.
  clock = at(9, 1, 18);
  t.room.updateSettings({ schedules: t.room.snapshot().settings.schedules!.map((x) => ({ ...x, enabled: false })) });
  await t.room.runDueSchedules();
  check(tasks().length === 2, 'a turned-off schedule starts nothing');
  await t.room.dispose();
  await t.room.runDueSchedules();
  check(tasks().length === 2, 'a closed room starts nothing');
}

// 0.6.3: the bundled Gemini CLI is gone and Gemini runs agy. Saved 0.6.x profiles move once; untouched duplicates go.
if (mine()) {
  const OLD_CLI_NOTE = 'Gemini CLI가 앱에 들어 있어요. 처음 쓸 때 에이전트 설정의 「로그인」에서 구글 계정으로 로그인해 주세요.';
  const OLD_AGY_NOTE = 'Antigravity CLI(agy)를 따로 설치하고 구글 로그인을 해 두어야 해요.';
  const preset = (id: string) => ALL_PRESETS.find((p) => p.id === id)!;
  const claude = structuredClone(preset('claude'));
  const codexOff = structuredClone(preset('codex'));
  const cli061: AgentProfile = { id: 'gemini', name: 'Gemini', color: '#4285f4', enabled: false, driver: 'acp', command: '$gemini-cli', args: ['--acp'], modes: { advisor: 'plan', leader: 'default', worker: 'autoEdit' }, model: '', note: OLD_CLI_NOTE };
  const agy061: AgentProfile = { id: 'antigravity', name: 'Gemini (Antigravity)', color: '#5c9bf8', enabled: false, driver: 'acp', command: AGY_COMMAND, args: ['acp'], modes: { advisor: 'plan', leader: 'default', worker: 'accept-edits' }, model: 'gemini-4-neon-high', note: OLD_AGY_NOTE };
  const cliPreset062: AgentProfile = { id: 'gemini-cli', name: 'Gemini CLI', color: '#5c9bf8', enabled: false, driver: 'acp', command: '$gemini-cli', args: ['--acp'], modes: { advisor: 'plan', leader: 'default', worker: 'autoEdit' }, model: '', note: OLD_CLI_NOTE };
  const byId = (l: AgentProfile[], id: string) => l.find((p) => p.id === id);
  const ids = (l: AgentProfile[]) => l.map((p) => p.id).join();
  const d = preset('gemini');

  check(ids(DEFAULT_PROFILES) === 'claude,gemini' && DEFAULT_PROFILES.every((p) => p.enabled), 'Claude and Gemini connect switched on', ids(DEFAULT_PROFILES));
  check(d.command === AGY_COMMAND && d.args?.join(' ') === 'acp' && d.model === 'gemini-4-neon-high', 'Gemini runs agy');
  check(ids(EXTRA_PRESETS) === 'codex,gpt,gemini-api,claude-api,local' && ALL_PRESETS.length === 7 && !ALL_PRESETS.some((p) => p.command === '$gemini-cli' || p.id === 'antigravity'), 'the other agents are presets to add; none runs the Gemini CLI', ids(ALL_PRESETS));

  // 0.6.1 → 0.6.3: nothing recorded yet.
  const saved061 = [claude, cli061, agy061, codexOff];
  const from061 = upgradeSavedProfiles(saved061, undefined);
  const g = byId(from061.profiles, 'gemini')!;
  check(g.command === AGY_COMMAND && g.args?.join(' ') === 'acp' && g.model === 'gemini-4-neon-high' && g.modes?.worker === 'accept-edits' && g.note === d.note, 'from 0.6.1, a Gemini on the bundled CLI runs agy', JSON.stringify(g));
  check(g.enabled === false && g.name === 'Gemini' && g.color === '#4285f4', 'it keeps its on/off, name and colour');
  check(ids(from061.profiles) === 'claude,gemini,codex' && JSON.stringify(byId(from061.profiles, 'codex')) === JSON.stringify(codexOff), 'the untouched Antigravity duplicate goes; a switched-off Codex stays as saved', ids(from061.profiles));
  check(from061.changed && from061.done.join() === 'gemini-agy,no-gemini-cli,codex-tool,claude-cli', 'the one-time upgrades are recorded', from061.done.join());
  check(saved061[1].command === '$gemini-cli' && saved061.length === 4, 'the saved list itself is not changed');

  // 0.6.2 → 0.6.3, a PC with agy: Gemini already agy, the Gemini CLI agent 0.6.2 added is there untouched.
  const agyGemini = structuredClone(d);
  const from062 = upgradeSavedProfiles([claude, { ...agyGemini, enabled: false }, cliPreset062], ['gemini-agy']);
  check(ids(from062.profiles) === 'claude,gemini' && from062.changed && from062.done.join() === 'gemini-agy,no-gemini-cli,codex-tool,claude-cli', "from 0.6.2, the untouched Gemini CLI agent goes", ids(from062.profiles));
  // 0.6.2 → 0.6.3, a PC that had no agy: Gemini still on the Gemini CLI, Antigravity still there.
  const from062NoAgy = upgradeSavedProfiles([claude, cli061, agy061], ['gemini-agy']);
  check(byId(from062NoAgy.profiles, 'gemini')!.command === AGY_COMMAND && !byId(from062NoAgy.profiles, 'antigravity'), 'from 0.6.2 without agy, Gemini moves to agy now and the duplicate goes');

  // 0.7.0 → 0.8.0: Codex moves to the app's own adapter, and Claude from the one that came with the app to the PC's own. A
  // command of the user's own stays.
  const codex070: AgentProfile = { ...codexOff, enabled: true, command: 'npx', args: ['-y', '@zed-industries/codex-acp'], modes: { advisor: 'read-only', leader: 'auto', worker: 'auto' }, model: 'gpt-6', note: '미검증. codex CLI 로그인이 필요해요.' };
  const ownCodex: AgentProfile = { ...codex070, id: 'codex2', args: ['-y', '@zed-industries/codex-acp@0.9.0'], note: '내 것' };
  const claude070: AgentProfile = { ...claude, command: '$claude-acp', model: 'opus', instructions: '짧게', note: 'Claude Code가 앱에 들어 있어요. 처음 쓸 때 에이전트 설정의 「로그인」에서 Claude 계정이나 Anthropic Console로 로그인해 주세요.' };
  const from070 = upgradeSavedProfiles([claude070, codex070, ownCodex, cli061], ['gemini-agy', 'no-gemini-cli']);
  check(JSON.stringify(from070.profiles[0]) === JSON.stringify({ ...claude070, command: '$claude', note: claude.note }), 'from 0.7.0, Claude runs the Claude Code on the PC, the rest as it was', JSON.stringify(from070.profiles[0]));
  const cx = byId(from070.profiles, 'codex')!;
  check(cx.command === '$codex' && !cx.args?.length && cx.modes?.worker === 'workspace-write' && cx.enabled && cx.model === 'gpt-6' && cx.note === codexOff.note, 'from 0.7.0, Codex runs the one on the PC', JSON.stringify(cx));
  check(JSON.stringify(byId(from070.profiles, 'codex2')) === JSON.stringify(ownCodex) && byId(from070.profiles, 'gemini')!.command === '$gemini-cli', 'a Codex command of the user\'s own stays, and an earlier upgrade does not run again');

  // Only one pass, and only untouched duplicates go.
  check(JSON.stringify(upgradeSavedProfiles(from061.profiles, from061.done)) === JSON.stringify({ profiles: from061.profiles, done: from061.done, changed: false }), 'a second start changes nothing');
  const typedLater = upgradeSavedProfiles([{ ...cli061, enabled: true }], from061.done);
  check(typedLater.profiles[0].command === '$gemini-cli' && !typedLater.changed, 'after the upgrade, nothing is rewritten again (a typed $gemini-cli then fails with its own message)');
  let gone = '';
  try {
    resolveCommand('$gemini-cli', ['--acp']);
  } catch (e: any) {
    gone = e.message;
  }
  check(gone.includes('0.6.3') && gone.includes('agy.exe'), 'running $gemini-cli says it was removed and what to use', gone);

  const own = upgradeSavedProfiles([claude, { ...cli061, note: '내 메모', instructions: '짧게', env: { X: '1' }, enabled: true, model: 'gemini-3-pro', name: '구글' }, agy061], undefined);
  const og = byId(own.profiles, 'gemini')!;
  check(og.command === AGY_COMMAND && og.note === '내 메모' && og.instructions === '짧게' && og.env?.X === '1' && og.enabled && og.name === '구글' && og.model === 'gemini-4-neon-high', "a Gemini the user changed runs agy too, keeping their note, instructions, environment, name and on/off; the Gemini CLI model becomes agy's", JSON.stringify(og));
  const usedCli = upgradeSavedProfiles([claude, structuredClone(agyGemini), { ...cliPreset062, enabled: true }], ['gemini-agy']);
  check(byId(usedCli.profiles, 'gemini-cli')?.command === AGY_COMMAND && byId(usedCli.profiles, 'gemini-cli')?.enabled === true, 'a Gemini CLI agent the user switched on is kept, running agy');

  for (const [what, edit] of [
    ['switched on', { enabled: true }],
    ['renamed', { name: '구글' }],
    ['with instructions', { instructions: '한국어로' }],
    ['with its own note', { note: '내 agy' }],
    ['with another model', { model: 'gemini-4-neon-low' }],
  ] as [string, Partial<AgentProfile>][]) {
    const l = upgradeSavedProfiles([claude, cli061, { ...agy061, ...edit }], undefined).profiles;
    check(!!byId(l, 'antigravity'), `an Antigravity profile ${what} stays`);
  }
  const noGeminiAgy = upgradeSavedProfiles([claude, { ...cli061, id: 'google' }, agy061], undefined).profiles;
  check(!!byId(noGeminiAgy, 'antigravity'), 'with no gemini profile on agy, Antigravity stays even untouched');

  const old050: AgentProfile = { ...agy061, id: 'gemini', name: 'Gemini', color: '#4285f4', enabled: true, note: 'Antigravity CLI(agy) 구글 로그인을 써요.' };
  const l050 = upgradeSavedProfiles([claude, old050], undefined).profiles;
  check(l050.length === 2 && byId(l050, 'gemini')!.command === AGY_COMMAND && byId(l050, 'gemini')!.note === d.note, 'a pre-0.6.0 Gemini that already runs agy stays agy, with the new note');

  const savedPath = process.env.PATH;
  const fakeBin = path.join(base, 'fake-agy-bin');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(path.join(fakeBin, 'agy.exe'), '');
  try {
    process.env.PATH = '';
    const noAgy = missingProgram('Gemini', resolveCommand('C:\\nowhere\\agy\\bin\\agy.exe', ['acp']));
    check(!!noAgy && noAgy.includes('Antigravity CLI(agy)') && noAgy.includes(AGY_INSTALL_URL), 'a missing agy says to install it, with where', noAgy);
    const noExe = missingProgram('X', resolveCommand('C:\\nowhere\\x.exe'));
    check(!!noExe && noExe.includes('C:\\nowhere\\x.exe'), 'another missing program names its path', noExe);
    // Not on PATH by name: never left to Windows, which would look in the project folder first.
    const bare = missingProgram('Y', resolveCommand('no-such-agent-cli', ['--acp']));
    check(process.platform !== 'win32' || (!!bare && bare.includes('no-such-agent-cli')), 'a command name not found on PATH is reported, not started', bare);
    process.env.PATH = fakeBin;
    const onPath = resolveCommand('C:\\nowhere\\agy\\bin\\agy.exe', ['acp']);
    check(onPath.file === path.join(fakeBin, 'agy.exe') && !missingProgram('Gemini', onPath), 'agy installed elsewhere is found on PATH', onPath.file);
  } finally {
    process.env.PATH = savedPath;
  }
  check(!missingProgram('N', resolveCommand('$node', [])), 'a program that is there is not flagged');
}

// A room whose saved settings name agents that are gone (0.6.3 drops untouched duplicates) still works.
if (mine()) {
  const t = await makeRoom('gone-ids', { mode: 'lead', leaderId: 'antigravity', autoReview: true, reviewerId: 'gemini-cli', executorIds: ['gemini-cli'], maxHops: 4 }, { a: () => '리더 답', b: () => '자문 답' });
  let thrown = '';
  try {
    t.room.postUser('안녕');
    await t.settled();
    await sleep(100);
    await t.settled();
  } catch (e: any) {
    thrown = e.message;
  }
  check(!thrown && (t.agentMsgs().length > 0 || t.systemMsgs().length > 0), 'a leader and reviewer id that no longer exist neither throw nor hang', `${thrown} ${t.agentMsgs().map((m) => m.author).join()} | ${t.systemMsgs().slice(-1)[0] ?? ''}`);
  t.room.updateSettings({ schedules: [{ id: '', name: '옛 에이전트', time: '09:00', days: [1], agentIds: ['gemini-cli'], description: '점검', enabled: true } as any] });
  const s = t.room.snapshot().settings.schedules![0];
  const made = await t.room.runScheduleNow(s.id);
  check(made.length === 0 && t.systemMsgs().some((m) => m.includes('옛 에이전트') && m.includes('건너뛰었어요')), 'a schedule for a removed agent is skipped, saying so', t.systemMsgs().slice(-1)[0]);
  await t.room.dispose();
}

// "Always allow" stays with the app: the agent hears "this once", so the same agent as an advisor can't go on without asking.
if (mine()) {
  const dir = path.join(base, 'always', 'proj');
  mkdirSync(path.join(dir, '.git'), { recursive: true });
  let cards: any[] = [];
  const room = new Room({ projectDir: dir, profiles, settings: { autoApproveEdits: false, autoApproveCommands: false }, worktreeRoot: path.join(base, 'always', 'wt'), createDriver: () => { throw new Error('no'); }, onEvent: (ev) => { if (ev.type === 'permissions') cards = ev.permissions; } });
  const options = [{ optionId: 'ever', name: 'Always, this session', kind: 'allow_always' }, { optionId: 'once', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }];
  /** What the agent hears, and the names on the card (none: not asked). `pick`: the name of the answer the user gives. */
  const ask = async (req: any, pick = 'No', role: Role = 'leader', who = profiles[0]) => {
    const answer = (room as any).decidePermission(who, role, { title: 't', options, ...req });
    const names = cards.map((c) => c.options.map((o: any) => o.name).join('/')).join();
    for (const c of cards) room.answerPermission(c.id, c.options.find((o: any) => o.name === pick)?.optionId ?? null);
    return `${names} → ${await answer}`;
  };
  const edit = (f: string) => ({ kind: 'edit', title: `Edit ${f}`, detail: f, paths: [path.isAbsolute(f) ? f : path.join(dir, f)] });
  /** A tool of the agent's that is no command. */
  const run = (detail?: string) => ({ kind: 'other', title: 'Tool', detail, raw: detail });
  const cmd = (command: string, about?: string) => ({ kind: 'execute', title: `\`${command}\``, detail: `command: ${command}`, raw: command, command, about });
  const [editing, same, now] = ['파일 수정은 계속 허용', '똑같은 요청은 계속 허용', '이 답이 끝날 때까지 허용'];
  const first = await ask(edit('a.txt'), editing);
  const later = await ask(edit('src/b.txt'));
  check(first === `Yes/${editing}/No → once` && later === ' → once', "always allowing edits is the app's own answer: the agent hears only yes to this one, and the next edit isn't asked", `${first} | ${later}`);
  mkdirSync(path.join(dir, 'plain'));
  symlinkSync(path.join(dir, 'plain'), path.join(dir, '.linked'), 'junction');
  const out = [await ask(edit('.linked/a.json')), await ask(edit('.git/config')), await ask(edit('.mcp.json')), await ask(edit(path.join(base, 'x.txt'))), await ask({ ...edit('a.txt'), paths: undefined }), await ask({ ...edit('a.txt'), paths: [dir] }), await ask({ ...edit('a.txt'), paths: [path.join(dir, 'a.txt'), 'b\nc.txt'] }), await ask({ ...edit('a.txt'), paths: ['d/'.repeat(300)] }), await ask({ ...edit('a.txt'), paths: ['~/a.txt'] }), await ask({ ...edit('a.txt'), paths: ['file:///C:/a.txt'] }), await ask({ ...edit('a.txt'), paths: ['C:a.txt'] })];
  check(out.every((x) => x === 'Yes/No → no'), "but one of .git, of an agent's own settings, outside the folder, of the whole folder, of an odd path or of a file not told is", out.join(' | '));
  const tool = [await ask(run('npm test'), same), await ask(run('npm test')), await ask(run('npm publish')), await ask(run()), await ask(run('x'.repeat(5000)))];
  check(tool.join('|') === [`Yes/${same}/No → once`, ' → once', `Yes/${same}/No → no`, 'Yes/No → no', 'Yes/No → no'].join('|'), 'always allowing a tool covers that very request; one not told whole gets no such answer', tool.join(' | '));
  const cmds = [await ask(cmd('npm test'), now), await ask(cmd('node b.js')), await ask(cmd('rm -rf dist')), await ask(cmd('git push')), await ask(cmd('npm install')), await ask(edit('.mcp.json')), await ask(run('npm run y')), await ask(cmd('node b.js'), 'No', 'leader', profiles[1])];
  check(
    cmds.join('|') === [`Yes/${now}/No → once`, ' → once', 'Yes/No → no', 'Yes/No → no', 'Yes/No → no', 'Yes/No → no', `Yes/${same}/No → no`, `Yes/${now}/No → no`].join('|'),
    'allowed until the answer ends, other commands of that agent are not asked, but those that delete, send or install are, and so is what is no command',
    cmds.join(' | '),
  );
  check((await ask(cmd('ls'), 'No', 'advisor')) === ' → no', 'nor does it help an advisor');
  (room as any).endRunning('a');
  check((await ask(cmd('node b.js'))) === `Yes/${now}/No → no`, 'after that it asks again');
  const del = [await ask({ kind: 'delete', title: 'Delete a.txt', detail: 'a.txt', raw: 'a.txt', paths: [path.join(dir, 'a.txt')] }), await ask({ ...cmd('npm test'), options: options.slice(1) }), await ask({ ...cmd('npm test'), options: [{ ...options[1], optionId: 'ai-de:always' }, options[2]] })];
  check(del.join('|') === ['Yes/No → no', `Yes/${now}/No → no`, 'Yes/No → no'].join('|'), "a deletion by a tool is asked every time; the app's answer needs no lasting one of the agent's, only its own name free", del.join(' | '));
  // What the card says.
  const seen = async (req: any) => {
    const p = (room as any).decidePermission(profiles[0], 'leader', { title: 't', options, ...req });
    const c = cards[0];
    room.answerPermission(c.id, null);
    await p;
    return c;
  };
  const said = await seen({ ...cmd('git status; rm -rf dist', '빌드한 폴더를 지워요'), beside: 'timeout: 5' });
  check(said.wants === '파일을 지우려고 해요' && said.about === '빌드한 폴더를 지워요' && said.said && said.careful && said.command === 'git status; rm -rf dist' && said.detail === 'timeout: 5', "a command's card has the agent's words, the command, and what the app found in it", JSON.stringify(said));
  const unsaid = await seen(cmd('npm test'));
  check(unsaid.about === '시험을 돌려요' && !unsaid.said && !unsaid.careful && unsaid.wants === '명령을 실행하려고 해요', "the app's words stand in where the agent gives none", JSON.stringify(unsaid));
  (room as any).allowed.delete('a\0\0edit');
  const files = await seen({ ...edit('a.txt'), paths: ['a.txt', path.join(dir, 'a.txt'), 'src/b.txt', 'c.txt', 'd.txt'] });
  const far = await seen(edit(path.join(base, 'x.txt')));
  check(files.about === `a.txt, src${path.sep}b.txt, c.txt 외 1개` && files.wants === '파일을 고치려고 해요' && !files.facts.length && far.facts[0]?.text === '작업 폴더 밖이에요', "an edit's card names the files, each once, and says when one is outside the folder", JSON.stringify([files.about, far.facts]));
  const mcp = await seen({ ...run('q: x'), mcpServer: 'docs' });
  check(mcp.wants === 'docs 도구를 쓰려고 해요' && mcp.about === undefined, "a server's tool is named by its server", JSON.stringify(mcp));
  const vague = [await ask({ ...run('파일:\nsrc'), raw: undefined }), await ask({ ...run('npm run x'), options: [options[0], { optionId: 'ai-de:always', name: 'Yes', kind: 'allow_once' }, options[2]] })];
  check(vague.join() === 'Yes/No → no,Yes/No → no', "nor does one that tells only its files, or uses the app's own name for that answer", vague.join(' | '));
  const adv = [await ask(edit('a.txt'), '', 'advisor'), await ask(run('npm test'), '', 'advisor')];
  check(adv.every((x) => x === ' → no'), 'as an advisor the same agent is refused both', adv.join(' | '));
  const others = [await ask(run('npm test'), 'No', 'leader', profiles[1]), await ask({ kind: 'switch_mode' }, 'Always, this session')];
  check(others[0] === `Yes/${same}/No → no` && others[1] === 'Always, this session/Yes/No → ever', "it covers that agent only, and a change of the agent's mode is left to the agent", others.join(' | '));
  const alike = [await ask({ ...run('value: 1'), raw: '{"value":1}' }, same), await ask({ ...run('value: 1'), raw: '{"value":"1"}' }), await ask({ ...run('value: 1'), raw: '{"value":1}', mcpServer: 'docs' }), await ask({ ...run('value: 1'), raw: '{"value":1}' })];
  check(alike.map((x) => x.startsWith(' ')).join() === 'false,false,false,true', "a request that only looks the same, or is another server's, is asked", alike.join(' | '));
  room.updateSettings({ autoApproveCommands: true });
  const only = await ask({ ...cmd('npm test'), options: [options[0], options[2]] });
  room.updateSettings({ autoApproveCommands: false });
  check(only === 'Always, this session/No → no', "an agent that offers only its own always doesn't get that by itself", only);
  await room.updateProfiles(profiles.map((p) => (p.id === 'a' ? { ...p, command: '$other' } : p)));
  check((await ask(run('npm test'))) === `Yes/${same}/No → no`, 'connected another way, the agent asks again');
  await ask(run('npm test'), same);
  await room.clear();
  check((await ask(run('npm test'))) === `Yes/${same}/No → no`, 'a new conversation asks again');
  await room.dispose();
}

// "Until the task ends" is until its run ends: a follow-up is a new session and asks again.
if (mine()) {
  let cards: any[] = [];
  const names: string[] = [];
  const gone: string[] = [];
  const t = await makeRoom('taskallow', { mode: 'parallel', leaderId: 'a', autoApproveCommands: false }, {
    b: async (_p, _r, _n, { ev, cwd }) => {
      const ask = { title: 'Bash', kind: 'execute', detail: 'npm test', raw: 'npm test', command: 'npm test', options: [{ optionId: 'once', name: 'Yes', kind: 'allow_once' }, { optionId: 'ever', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] };
      const got = `${await ev.onPermission(ask)},${await ev.onPermission({ ...ask, command: 'npm run build' })}`;
      void ev.onPermission({ ...ask, title: 'left', detail: 'left', raw: 'left', command: 'rm left' });
      writeFileSync(path.join(cwd, 'out.txt'), `${names.length}`);
      return got;
    },
  }, {
    git: true,
    onEvent: (ev) => {
      if (ev.type !== 'permissions') return;
      if (cards.some((c) => c.title === 'left') && !ev.permissions.length) gone.push(t.room.snapshot().tasks[0].status);
      cards = ev.permissions;
      for (const c of cards.filter((x) => x.title !== 'left')) names.push(c.title), queueMicrotask(() => t.room.answerPermission(c.id, c.options.find((o: any) => o.name === '이 작업이 끝날 때까지 허용').optionId));
    },
  });
  const task = (await t.room.createTask('b', 'test it', 'user'))!;
  const done = () => t.room.snapshot().tasks.find((x) => x.id === task.id)?.status === 'done';
  await until(done, 'the task');
  const first = names.length;
  await t.room.followUpTask(task.id, 'once more');
  await until(() => names.length > first && done(), 'the follow-up');
  check(gone.join() === 'running,running', 'a card it leaves goes away as it ends, before its work is committed', gone.join());
  check(first === 1 && names.length === 2, 'in a task it is asked once, and once again in its follow-up', `${first} then ${names.length}`);
  await t.room.dispose();
}

// 중단 ends the turn, not the tasks: a task's card stays, and its answer reaches the task.
if (mine()) {
  let cards: any[] = [];
  const cmd = (command: string) => ({ title: command, kind: 'execute', detail: command, raw: command, command, options: [{ optionId: 'once', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] });
  const got: Record<string, unknown> = {};
  const t = await makeRoom('stopkeeps', { mode: 'parallel', leaderId: 'a', autoApproveCommands: false }, {
    a: async (_p, _r, _n, { ev }) => String((got.leader = await ev.onPermission(cmd('leader asks')))),
    b: async (_p, _r, _n, { ev, cwd }) => {
      got.task = await ev.onPermission(cmd('task asks'));
      writeFileSync(path.join(cwd, 'out.txt'), 'x');
      return 'done';
    },
  }, { git: true, onEvent: (ev) => void (ev.type === 'permissions' && (cards = ev.permissions)) });
  const task = (await t.room.createTask('b', 'do it', 'user'))!;
  t.room.postUser('hello');
  await until(() => cards.length === 2, 'both cards');
  t.room.stop();
  await until(() => 'leader' in got, "the leader's card to go");
  await sleep(300);
  const left = cards.map((c) => c.title).join();
  const status = t.room.snapshot().tasks.find((x) => x.id === task.id)?.status;
  check(left === 'task asks' && !('task' in got) && status === 'running', "중단 leaves a parallel task's card, and the task waits for its answer", `${left || 'no card'}, ${JSON.stringify(got)}, ${status}`);
  if (cards[0]) t.room.answerPermission(cards[0].id, 'once');
  await until(() => t.room.snapshot().tasks.find((x) => x.id === task.id)?.status === 'done', 'the task');
  check(got.task === 'once' && got.leader === null, "the answer given afterwards is the task's", JSON.stringify(got));
  await t.room.dispose();
}

// "Until this answer ends": for all it asks in that answer, also what waits beside it, and not a moment longer.
if (mine()) {
  let cards: any[] = [];
  const asked: string[] = [];
  const cmd = (command: string) => ({ title: command, kind: 'execute', detail: command, raw: command, command, options: [{ optionId: 'once', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] });
  const t = await makeRoom('fornow', { mode: 'chat', executorIds: ['a'], autoApproveCommands: false }, {
    a: async (_p, _r, n, { ev }) => {
      const got = await Promise.all([ev.onPermission(cmd(`echo ${n}`)), ev.onPermission(cmd('rm x')), ev.onPermission(cmd('echo two')), ev.onPermission(cmd('zap a'))]);
      if (n === 2) {
        t.room.updateSettings({ executorIds: [] });
        got.push(await ev.onPermission(cmd('echo as advisor')));
        t.room.updateSettings({ executorIds: ['a'] });
      }
      got.push(await ev.onPermission(cmd('echo three')));
      // The same unknown program again, and another one with it.
      if (n === 1) got.push(await ev.onPermission(cmd('zap b')), await ev.onPermission(cmd('zap c && zop d')));
      return got.join();
    },
  }, {
    onEvent: (ev) => {
      if (ev.type !== 'permissions') return;
      for (const c of ev.permissions) if (!cards.some((x) => x.id === c.id)) asked.push(c.command!);
      cards = ev.permissions;
    },
  });
  const pick = (command: string, name: string) => t.room.answerPermission(cards.find((c) => c.command === command).id, cards.find((c) => c.command === command).options.find((o: any) => o.name === name).optionId);
  const round = async (n: number, last?: string) => {
    asked.length = 0;
    const turn = t.post('@a go');
    await until(() => cards.length === 4, 'four cards at once');
    pick(`echo ${n}`, '이 답이 끝날 때까지 허용');
    const left = cards.map((c) => c.command).join();
    pick('rm x', 'No');
    pick('zap a', '이 답이 끝날 때까지 허용');
    if (last) await until(() => cards.some((c) => c.command === last), 'the last card'), pick(last, 'Yes');
    await turn;
    return `${left} | ${t.agentMsgs().at(-1)?.text} | ${asked.join()}`;
  };
  const first = await round(1, 'zap c && zop d');
  check(first === 'rm x,zap a | once,no,once,once,once,once,once | echo 1,rm x,echo two,zap a,zap c && zop d', 'the others waiting beside it are answered too, except a deletion and an unknown program; that one is asked once, another one again', first);
  const second = await round(2, 'echo three');
  check(second === 'rm x,zap a | once,no,once,once,no,once | echo 2,rm x,echo two,zap a,echo three', 'the next answer asks again, and so does one whose agent was made an advisor in between', second);
  await t.room.dispose();
}

// A card belongs to its turn, and to the role the agent has now.
if (mine()) {
  let cards: any[] = [];
  const ask = (title: string) => ({ title, kind: 'execute', detail: title, raw: title, options: [{ optionId: 'once', name: 'Yes', kind: 'allow_once' }, { optionId: 'ever', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] });
  const t = await makeRoom('rolenow', { mode: 'chat', executorIds: ['a'], autoApproveCommands: false }, {
    a: async (_p, _r, n, { ev }) => {
      if (n === 2) return void ev.onPermission(ask('left')), 'bye';
      const got = [await ev.onPermission(ask('one')), await ev.onPermission(ask('two')), await ev.onPermission(ask('two'))];
      return got.join();
    },
  }, { onEvent: (ev) => { if (ev.type === 'permissions') cards = ev.permissions; } });
  const turn = t.post('@a go');
  await until(() => cards[0]?.title === 'one', 'the first card');
  t.room.answerPermission(cards[0].id, 'once');
  await until(() => cards[0]?.title === 'two', 'the second card');
  t.room.updateSettings({ executorIds: [] });
  await turn;
  check(t.agentMsgs().at(-1)?.text === 'once,no,no' && !cards.length, 'made an advisor while a card waits, the agent is refused that and what follows', `${t.agentMsgs().at(-1)?.text} | cards ${cards.length}`);
  check((t.drivers.a as any).role === 'advisor', "and its session is told to take the advisor's mode");
  t.room.updateSettings({ executorIds: ['a'] });
  await t.post('@a again');
  await t.settled();
  check(t.agentMsgs().at(-1)?.text === 'bye' && !cards.length && !t.room.snapshot().permissions.length, 'a card left when the turn ends goes away');
  // Changed while the session starts: the turn runs in the new role.
  const start = gate();
  t.drivers.a.startGate = start.wait;
  const third = t.post('@a third');
  await until(() => (t.room as any).activeDriver === t.drivers.a, 'the third turn');
  await sleep(50);
  t.room.updateSettings({ executorIds: [] });
  start.open();
  await third;
  check(t.drivers.a.roles.at(-1) === 'advisor' && /자문 - 수정 금지/.test(t.drivers.a.prompts.at(-1)!), 'made an advisor while its session starts, it is asked as one', `${t.drivers.a.roles.join()} ${t.drivers.a.prompts.at(-1)?.slice(-60)}`);
  await t.room.dispose();
}

// A project opened for the first time (no saved settings): the first agent that is on edits in group chat, so a first
// request to change something isn't answered with opinions only. Saved settings are left as they are.
if (mine()) {
  const dir = path.join(base, 'fresh', 'proj');
  mkdirSync(dir, { recursive: true });
  const mk = (ps: AgentProfile[], settings?: Partial<RoomSettings>) =>
    new Room({ projectDir: dir, profiles: ps, settings, worktreeRoot: path.join(base, 'fresh', 'wt'), createDriver: () => { throw new Error('no'); }, onEvent: () => undefined });
  const fresh = mk(profiles).snapshot().settings;
  const firstOff = mk([{ ...profiles[0], enabled: false }, profiles[1]]).snapshot().settings;
  const saved = mk(profiles, { mode: 'chat', executorIds: [] }).snapshot().settings;
  const none = mk(profiles.map((p) => ({ ...p, enabled: false }))).snapshot().settings;
  check(
    fresh.executorIds.join() === 'a' && firstOff.executorIds.join() === 'b' && saved.executorIds.length === 0 && none.executorIds.length === 0,
    'a new project: the first agent that is on edits; saved settings are kept',
    JSON.stringify([fresh.executorIds, firstOff.executorIds, saved.executorIds, none.executorIds]),
  );
}

// Emoji and replies on messages: agents write "/react" and "/reply" lines, the user clicks. Nobody's turn starts by it;
// who it concerns hears of it with the next prompt, once.
if (mine()) {
  const lines = directives('좋아.\n\n/react m12 👍🎉\r\n/reply [m7] 그건 맞아.\n```\n/react m1 👀\n```\n/react 는 명령이야');
  check(
    lines.text === '좋아.\n\n그건 맞아.\n```\n/react m1 👀\n```\n/react 는 명령이야' && lines.reply === 7 && JSON.stringify(lines.reacts) === '[{"to":12,"emoji":"👍"},{"to":12,"emoji":"🎉"}]',
    'the lines are read and taken out; code and other text stay',
    JSON.stringify(lines),
  );
  check(QUICK_EMOJI.every((e) => emojiOf(e) === e) && emojiOf('❤') === '❤️' && ['a', '12', '👍👍', '', '#'].every((x) => !emojiOf(x)), 'one emoji and nothing else counts as an emoji');
  check(['답\n/', '답\n/rea', '답\n/react m1', '답\n/react m1 👍'].every((x) => shownSoFar(x).trim() === '답') && shownSoFar('답\n/review') === '답\n/review', 'a line being written is not shown');

  const say: Record<string, string[]> = { a: ['여기 답이야.', '/reply m1\n\n다시 답할게.', '셋.', '넷.', '다섯.'], b: ['/react m2 👍', '/react 🎉\n좋아.', '/react m999 👍\n/react m2 엉뚱한 말', '왜냐면 그래.', '끝.'] };
  const t = await makeRoom('reactions', { mode: 'chat', executorIds: [] }, { a: (_p, _r, n) => say.a[n - 1], b: (_p, _r, n) => say.b[n - 1] });
  const msgs = () => t.room.snapshot().messages;
  const marks = (m?: ChatMessage) => (m?.reactions ?? []).map((r) => `${r.emoji}${r.by.join('+')}`).join(' ');
  await t.post('첫 질문');
  const [q1, a1, b1] = msgs();
  check(marks(a1) === '👍b' && b1.text === '' && b1.reacted?.join() === '👍' && t.drivers.a.prompts.length === 1, 'an agent answers with an emoji on another one\'s message, and that starts no turn', `${marks(a1)} "${b1.text}"`);
  check(/\[m1\] @user/.test(t.drivers.a.prompts[0]) && /\[m2\] @a/.test(t.drivers.b.prompts[0]) && t.drivers.a.prompts[0].includes('/react m12'), 'prompts name messages by number and say how to react');
  t.room.reactAsUser(a1.id, '❤');
  t.room.reactAsUser(a1.id, '❤️');
  t.room.reactAsUser(a1.id, '👍');
  t.room.reactAsUser(a1.id, '🎉');
  check(marks(msgs()[1]) === '👍b+user 🎉user', "the user's click adds an emoji, a second one takes it back", marks(msgs()[1]));
  const bad = [() => t.room.reactAsUser(a1.id, 'abc'), () => t.room.reactAsUser('nope', '👍'), () => t.room.postUser('x', undefined, 'nope')].map((f) => {
    try {
      f();
      return 'no error';
    } catch (e: any) {
      return String(e.message);
    }
  });
  check(!bad.includes('no error') && msgs().length === 3, 'text, or a message that is gone, is refused', bad.join(' | '));
  t.drivers.a.refuseNext = '잠깐 안 돼';
  await t.post('둘째 질문');
  check(!/새 리액션/.test(t.drivers.a.prompts.at(-1)!) && t.drivers.a.prompts.length === 1, 'a prompt that did not go out');
  const pb = t.drivers.b.prompts[1];
  check(pb.includes('@a의 메시지 "여기 답이야."에 👍 🎉') && !pb.includes('❤') && !/@b \(B\): m2/.test(pb), "another agent hears of the user's emoji, not of its own", /\[새 리액션\][^(]*/.exec(pb)?.[0]);
  const q2 = msgs().find((m) => m.text === '둘째 질문')!;
  check(marks(q2) === '🎉b' && msgs().at(-1)!.text === '좋아.', 'without a number it goes to the message being answered', marks(q2));
  await t.post('셋째 질문');
  const pa = t.drivers.a.prompts[1];
  check(pa.includes('@b (B): m2 네 메시지 "여기 답이야."에 👍') && pa.includes('@user (사용자): m2 네 메시지 "여기 답이야."에 👍 🎉') && pa.includes('(리액션: 🎉 @b)') && !pa.includes('[m3]'), 'the author hears who reacted once its prompt goes out; an emoji alone is no message', pa.slice(0, 700));
  const a3 = msgs().filter((m) => m.author === 'a').at(-1)!;
  check(a3.reply?.id === q1.id && a3.reply.text === '첫 질문' && a3.text === '다시 답할게.', 'an agent replies to one message', JSON.stringify(a3.reply));
  const b3 = msgs().at(-1)!;
  check(b3.text === '/react m2 엉뚱한 말' && !b3.reacted, 'a number that is not there is passed over, a line without an emoji is text', b3.text);
  await t.post('넷째 질문');
  check(!t.drivers.a.prompts[2].includes('[새 리액션]'), 'nothing is told twice');

  const before = [t.drivers.a.prompts.length, t.drivers.b.prompts.length];
  t.room.postUser('왜?', undefined, b3.id);
  await sleep(100);
  await t.settled();
  const last = t.drivers.b.prompts.at(-1)!;
  check(t.drivers.a.prompts.length === before[0] && t.drivers.b.prompts.length === before[1] + 1 && last.includes('네 메시지 "/react m2 엉뚱한 말"에 답장]: 왜?'), "the user's reply to an agent's message goes to that agent", last.slice(-200));
  await t.room.dispose();

  // A question in a turn answered with an emoji; and a conversation from before messages had numbers.
  let got = '';
  const u = await makeRoom('reactAsk', { mode: 'lead', leaderId: 'a' }, { a: async () => ((got = await u.room.askAgent('a', 'b', '괜찮아?')), '고마워.'), b: () => '/react 👍' });
  await u.post('물어봐');
  check(got === '👍', 'a question answered with an emoji alone gives the asker the emoji', got);
  await u.room.dispose();
  const v = await makeRoom('reactLead', { mode: 'lead', leaderId: 'a' }, { a: (_p, _r, n) => (n === 1 ? '@b 이대로 할까?' : '그럼 할게.'), b: () => '/react 👍' });
  await v.post('고쳐 줘');
  check(fmt(v.agentMsgs()) === 'a → b → a' && v.drivers.a.prompts[1].includes('네 메시지 "@b 이대로 할까?"에 👍'), 'an advisor that only reacts still gives the leader its turn back', v.drivers.a.prompts[1]?.slice(0, 200));
  await v.room.dispose();
  const old = new Room({ projectDir: u.dir, profiles, worktreeRoot: path.join(base, 'reactAsk', 'wt'), createDriver: () => { throw new Error('no'); }, onEvent: () => undefined, messages: [{ id: 'x', ts: 1, author: 'user', kind: 'text', text: '옛날' }, { id: 'y', ts: 2, n: 9, author: 'a', kind: 'text', text: '답' }, { id: 'z', ts: 3, author: 'user', kind: 'text', text: '또' }] });
  old.reactAsUser('x', '👍');
  check(old.snapshot().messages.map((m) => m.n).join() === '1,9,10' && marks(old.snapshot().messages[0]) === '👍user', 'messages without a number get one', old.snapshot().messages.map((m) => m.n).join());
  await old.dispose();
}

if (mine()) {
  console.log('\nA long answer drawn in parts');
  const draw = (t: string) => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm] }, t));
  const words = '긴 글을 채우는 말이야. '.repeat(20);
  const pieces = [
    `## 제목\n\n${words}\n\n`,
    `- 하나\n\n- 느슨한 목록\n\n  이어지는 문단\n\n`,
    '1. 단계\n   ```bash\n   npm i\n\n   npm t\n   ```\n2. 다음\n\n',
    `\`\`\`ts\nconst a = 1;\n\n# 제목이 아님\n\n${words}\n\n끝\n\`\`\`\n\n`,
    '| a | b |\n|---|---|\n| 1 | 2 |\n\n> 인용\n\n',
    '````md\n```\n\n안쪽\n\n```\n````\n\n',
  ];
  const long = Array.from({ length: 24 }, () => pieces.join('')).join('');
  const parts = mdParts(long);
  check(parts.length > 4 && parts.join('') === long && parts.map(draw).join('\n') === draw(long), 'looks the same as drawn whole', `${parts.length} parts of ${long.length}`);
  let again = 0;
  let seen: string[] = [];
  for (let n = 0; n <= long.length; n += 50) {
    const now = mdParts(long.slice(0, n));
    now.forEach((p, i) => p !== seen[i] && (again += p.length));
    seen = now;
  }
  check(again < (long.length * long.length) / 50 / 2 / 3, 'while it comes in, only its end is read again', `${again} letters`);
  const t0 = Date.now();
  for (const x of ['\n', '- ', '[', '[\n', '> ', '1. ', ' \n', '<', '-']) mdParts(x.repeat(20_000) + 'end');
  check(Date.now() - t0 < 1500, 'odd text takes no longer to look through', `${Date.now() - t0} ms`);
  // Where a cut could change the meaning there is none.
  const whole = (t: string) => mdParts(t).length === 1;
  const fill = Array.from({ length: 12 }, () => words).join('\n\n');
  check(!whole(fill) && whole(`${fill}\n\n[링크]: http://a.b`) && whole(`${fill}\n\n[^1]: 주석`) && whole(`<!-- ${fill} -->`) && whole(`\`\`\`\n${fill}`) && whole(`- \`\`\`\n${fill}`), 'link addresses, notes, comments and open code blocks keep an answer whole');
  const tabbed = `~~~\n${fill}\n\t~~~\n\n# not a heading\n\n${fill}\n~~~\n\n${fill}\n\u00a0\nthe same paragraph\n\n${fill}`;
  const root = 'C:\\Work\\my app';
  const links: [string, string | null | undefined][] = [
    ['src/a.ts', 'src/a.ts'],
    ['./src/a.ts:42', 'src/a.ts'],
    ['a.ts:42:7', 'a.ts'],
    ['/src/a.ts#L10', 'src/a.ts'],
    ['c:/work/My%20App/src/a.ts:3', 'src/a.ts'],
    ['C:\\Work\\my app\\src\\a.ts', 'src/a.ts'],
    ['file:///C:/Work/my%20app/README.md', 'README.md'],
    ['docs/%ED%95%9C%EA%B8%80.md', 'docs/한글.md'],
    ['D:/other/a.ts', null],
    ['C:/Work/my app2/a.ts', null],
    ['../a.ts', null],
    ['', null],
    ['https://a.b/c.ts:42', undefined],
    ['mailto:a@b.c', undefined],
    ['//a.b/c', undefined],
  ];
  const off = links.filter(([href, want]) => linkedFile(href, root) !== want).map(([href]) => `${href} -> ${linkedFile(href, root)}`);
  check(!off.length && isFileLink('a.ts:42') && isFileLink('C:/a.ts') && !isFileLink('javascript:alert(1)') && !isFileLink('https://a.b:80/'), "a link to a file of the project is told from a web address", off.join(' | '));
  check(mdParts(tabbed).map(draw).join('\n') === draw(tabbed) && whole(`\ufeff\`\`\`\n${fill}`), 'tabs and hard spaces are not taken for spaces');
}

rmSync(base, { recursive: true, force: true });
console.log(failures ? `\n${failures}개 실패` : '\n모두 통과');
process.exit(failures ? 1 : 0);
