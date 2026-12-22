// Regression tests for shared-room routing, session history and permission cancellation. No live agents.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Room } from '../src/core/room';
import type { AgentProfile, ChatMessage, DriverEvents } from '../src/core/types';

const parent = realpathSync(os.tmpdir());
const root = mkdtempSync(path.join(parent, 'agentide-chat-'));
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
const projectDir = path.join(root, 'project');
const profiles: AgentProfile[] = ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase(), enabled: true, driver: 'acp', color: '#000' }));

async function until(ready: () => boolean) {
  const end = Date.now() + 15000;
  while (!ready()) {
    if (Date.now() > end) throw new Error('Timed out waiting for a mock agent');
    await sleep(10);
  }
}

function fixture(reply: (agent: string, ev: DriverEvents) => string | Promise<string>, messages?: ChatMessage[]) {
  const calls: { agent: string; text: string }[] = [];
  const cancelled: string[] = [];
  const room = new Room({
    projectDir,
    profiles,
    messages,
    settings: { mode: 'parallel', leaderId: 'a', taskApproval: true, autoApproveCommands: false },
    worktreeRoot: path.join(root, 'tasks'),
    onEvent: () => undefined,
    createDriver: (profile, cwd, _log, ctx) => ({
      profile,
      cwd,
      async start() {},
      async setRole() {},
      async prompt(text, ev) {
        calls.push({ agent: profile.id, text });
        ev.onText(await reply(profile.id, ev));
        return { stopReason: 'end_turn' };
      },
      async cancel() { cancelled.push(ctx?.taskId ?? profile.id); },
      async dispose() {},
      isBusy: () => false,
    }),
  });
  return { room, calls, cancelled };
}

try {
  mkdirSync(projectDir);
  const git = (...args: string[]) => execFileSync('git', ['-C', projectDir, '-c', 'user.name=Mock', '-c', 'user.email=mock@example.invalid', ...args]);
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'base');

  // A saved conversation is reloaded, then MCP settings reset the drivers again before the first turn.
  {
    const { room, calls } = fixture(() => 'ok', [
      { id: '1', author: 'user', ts: 1, kind: 'text', text: 'old request' },
      { id: '2', author: 'a', ts: 2, kind: 'text', text: 'already done' },
    ]);
    try {
      room.postSharedNote('unread reminder');
      await room.restartAgents();
      await room.restartAgents();
      room.postUser('new request');
      await until(() => !room.isBusy());
      const [history, fresh] = calls[0].text.split('[이전 대화 기록]')[1].split('[대화방 새 메시지]');
      assert.match(history, /old request[\s\S]*already done/);
      assert.doesNotMatch(fresh, /old request|already done/);
      assert.match(fresh, /unread reminder[\s\S]*new request/);
      console.log('PASS repeated restarts keep answered requests in history and unread messages fresh');
    } finally { await room.dispose(); }
  }

  // Preserve inline code in task instructions. Only mentions outside commands and code blocks route chat turns.
  {
    const plan = ['```text', '/task @c ignored', '```', '/task @b Fix `src/a.ts` please', '/task @b `npm test`'].join('\r\n');
    const replies = [plan, '/task @b work\n@c what do you think?'];
    const { room, calls } = fixture((id) => id === 'a' ? replies.shift() ?? 'ok' : 'ok');
    try {
      room.postUser('make a plan');
      await until(() => !room.isBusy());
      const s = room.snapshot();
      assert.deepEqual(calls.map((c) => c.agent), ['a']);
      assert.equal(s.tasks.length, 0);
      assert.deepEqual(s.messages.find((m) => m.author === 'a')?.proposal, {
        state: 'pending',
        items: [{ agentIds: ['b'], description: 'Fix `src/a.ts` please' }, { agentIds: ['b'], description: '`npm test`' }],
      });
      console.log('PASS proposed tasks keep inline code and make no chat calls before approval');
      room.postUser('get feedback on another plan');
      await until(() => !room.isBusy());
      assert.deepEqual(calls.map((c) => c.agent), ['a', 'a', 'c', 'a']);
      console.log('PASS a separate mention in the same reply still routes to the advisor and back');
    } finally { await room.dispose(); }
  }

  // Each permission belongs to one driver, even if the same agent is in the room and a worktree at once.
  for (const cancelWorker of [false, true]) {
    const { room, calls, cancelled } = fixture(async (id, ev) => {
      if (id !== 'a') return 'ok';
      const answer = await ev.onPermission({ kind: 'execute', title: 'mock', options: [{ kind: 'reject_once', name: '거부', optionId: 'deny' }] });
      return answer === null ? '@c late reply' : 'ok';
    });
    try {
      await room.init();
      room.postUser('/task @a Edit `src/a.ts`');
      await until(() => room.snapshot().permissions.length === 1);
      room.postUser('@a @b check');
      await until(() => room.snapshot().permissions.length === 2);
      const { permissions, tasks } = room.snapshot();
      const task = tasks[0];
      assert.equal(task.description, 'Edit `src/a.ts`');
      const target = permissions.find((p) => !!p.taskId === cancelWorker)!;
      const other = permissions.find((p) => p.id !== target.id)!;
      await room.answerPermission(target.id, null);
      assert.deepEqual(room.snapshot().permissions.map((p) => p.id), [other.id]);
      await room.answerPermission(other.id, 'deny');
      await until(() => !room.isBusy());
      assert.deepEqual(cancelled, [cancelWorker ? task.id : 'a']);
      assert.equal(task.status, cancelWorker ? 'cancelled' : 'done');
      assert.deepEqual(calls.map((c) => c.agent), ['a', 'a', 'b']);
      console.log(`PASS cancelling the ${cancelWorker ? 'worker' : 'main turn'} leaves the other card and queued turn intact`);
    } finally { await room.dispose(); }
  }
} finally {
  if (path.dirname(realpathSync(root)) === parent && path.basename(root).startsWith('agentide-chat-')) {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
