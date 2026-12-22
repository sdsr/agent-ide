// Room routing and summaries with fake agents, a temporary git repository and a loopback API.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Room } from '../src/core/room';
import type { AgentProfile, ChatMessage } from '../src/core/types';
import { App } from '../src/server/app';

const parent = realpathSync(os.tmpdir());
const root = mkdtempSync(path.join(parent, 'ai-de-chat-'));
const projectDir = path.join(root, 'project');
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
process.env.AI_DE_DATA_DIR = path.join(root, 'state');
const profiles: AgentProfile[] = ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase(), enabled: true, driver: 'acp', color: '#000' }));

async function until(ready: () => boolean, what: string) {
  const end = Date.now() + 15000;
  while (!ready()) {
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await sleep(10);
  }
}

function fixture(replies: string[], messages?: ChatMessage[]) {
  const calls: { agent: string; text: string }[] = [];
  const room = new Room({
    projectDir, profiles, messages,
    settings: { mode: 'parallel', leaderId: 'a', taskApproval: true },
    worktreeRoot: path.join(root, 'tasks'),
    onEvent: () => {},
    createDriver: (profile, cwd) => ({
      profile, cwd, start: async () => {}, setRole: async () => {}, isBusy: () => false,
      async prompt(text, ev) {
        calls.push({ agent: profile.id, text });
        ev.onText(profile.id === 'a' ? replies.shift() ?? 'ok' : 'ok');
        return { stopReason: 'end_turn' };
      },
      cancel: async () => {}, dispose: async () => {},
    }),
  });
  return { room, calls };
}

async function history() {
  const { room, calls } = fixture([], [
    { id: '1', author: 'user', ts: 1, kind: 'text', text: 'old request' },
    { id: '2', author: 'a', ts: 2, kind: 'text', text: 'already done' },
  ]);
  try {
    room.postSharedNote('unread reminder');
    await room.restartAgents();
    await room.restartAgents();
    room.postUser('new request');
    await until(() => !room.isBusy(), 'answer');
    const [before, fresh] = calls[0].text.split('[이전 대화 기록]')[1].split('[대화방 새 메시지]');
    assert.match(before, /old request[\s\S]*already done/);
    assert.doesNotMatch(fresh, /old request|already done/);
    assert.match(fresh, /unread reminder[\s\S]*new request/);
    console.log('PASS repeated restarts keep answered requests in history and unread messages fresh');
  } finally {
    await room.dispose();
  }
}

async function routing() {
  const plan = ['/reply m1', '```text', '/task @c ignored', '```', '/task @b Fix `src/a.ts` please', '/task @전원 `npm test`'].join('\r\n');
  const { room, calls } = fixture([plan, '/task @모두 work\n@c what do you think?']);
  try {
    room.postUser('make a plan');
    await until(() => !room.isBusy(), 'plan');
    const s = room.snapshot();
    assert.deepEqual(calls.map((c) => c.agent), ['a']);
    assert.equal(s.tasks.length, 0);
    const lead = s.messages.find((m) => m.author === 'a')!;
    assert.equal(lead.reply?.id, s.messages[0].id);
    assert.deepEqual(lead.proposal, {
      state: 'pending',
      items: [{ agentIds: ['b'], description: 'Fix `src/a.ts` please' }, { agentIds: ['a', 'b', 'c'], description: '`npm test`' }],
    });
    console.log('PASS proposed tasks keep inline code, ignore fenced examples and start no chat turns');
    room.postUser('get feedback on another plan');
    await until(() => !room.isBusy(), 'feedback');
    assert.deepEqual(calls.map((c) => c.agent), ['a', 'a', 'c', 'a']);
    assert.deepEqual(room.snapshot().messages.find((m) => m.text.includes('@모두 work'))?.proposal?.items[0].agentIds, ['a', 'b', 'c']);
    console.log('PASS an ordinary mention alongside a task still routes to the advisor and back');
  } finally {
    await room.dispose();
  }
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  return { wait, release };
}

async function summaries() {
  const git = (...args: string[]) => execFileSync('git', ['-C', projectDir, '-c', 'user.name=Mock', '-c', 'user.email=mock@example.invalid', ...args]);
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'base');
  const summary = gate();
  const workers = [gate(), gate()];
  let pauseSummary = false;
  let summaryCalls = 0;
  let workerCalls = 0;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    if (model === 'b') await workers[workerCalls++].wait;
    else {
      summaryCalls++;
      if (pauseSummary) await summary.wait;
    }
    const content = model === 'b' ? 'done' : 'saved continuation ' + summaryCalls;
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  class TestApp extends App { override async lookTools() {} }
  const app = new TestApp(process.env.AI_DE_DATA_DIR!, () => {});
  try {
    app.config.profiles = profiles.slice(0, 2).map((p) => ({ ...p, driver: 'api', apiFormat: 'openai', model: p.id, baseUrl }));
    await app.openProject(projectDir);
    const room = app.requireRoom();
    const old = app.state().sessions!.activeId;
    room.postSharedNote('starting context');
    room.postUser('/task @b Edit `src/a.ts`');
    await until(() => workerCalls === 1, 'first worker');
    assert.equal(room.snapshot().tasks[0].description, 'Edit `src/a.ts`');
    await assert.rejects(app.summarizeToNew('a'), /병렬 작업/);
    assert.equal(summaryCalls, 0);
    console.log('PASS a task already running prevents a summary request from reaching the model');
    workers[0].release();
    await until(() => !app.busy(), 'first worker cleanup');

    pauseSummary = true;
    const writing = app.summarizeToNew('a');
    await until(() => summaryCalls === 1, 'summary request');
    await room.createTask('b', 'starting during summary', 'user');
    await until(() => workerCalls === 2, 'second worker');
    summary.release();
    await writing;
    const { sessions, warnings } = app.state();
    assert.equal(sessions!.activeId, old);
    const saved = sessions!.list.find((s) => s.id !== old)!;
    assert.equal(saved.count, 1);
    assert.ok(warnings.some((w) => w.includes(saved.title)));
    assert.match(app.exportSession(saved.id).markdown, /saved continuation 1/);
    workers[1].release();
    await until(() => !app.busy(), 'second worker cleanup');
    await app.switchSession(saved.id);
    assert.equal(app.requireRoom().snapshot().messages[0].share, true);
    console.log('PASS a task that starts during summarization leaves a saved, selectable conversation');

    await app.summarizeToNew('a');
    const current = app.state().sessions!;
    assert.notEqual(current.activeId, saved.id);
    assert.equal(current.list.find((s) => s.id === current.activeId)?.title, saved.title);
    assert.match(app.requireRoom().snapshot().messages[0].text, /saved continuation 2/);
    console.log('PASS an idle room opens its continuation with a shared summary and one title suffix');
  } finally {
    summary.release();
    workers.forEach((w) => w.release());
    await app.shutdown();
    server.closeAllConnections();
    server.close();
  }
}

try {
  mkdirSync(projectDir);
  await history();
  await routing();
  await summaries();
} finally {
  if (path.dirname(realpathSync(root)) === parent && path.basename(root).startsWith('ai-de-chat-')) {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
