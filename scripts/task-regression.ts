// Task lifetime, incomplete responses and conversation summaries. Only temporary git repositories and loopback HTTP.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Room } from '../src/core/room';
import { runHook } from '../src/core/hooks';
import type { AgentProfile, PromptResult } from '../src/core/types';
import { App } from '../src/server/app';

const parent = realpathSync(os.tmpdir());
const root = mkdtempSync(path.join(parent, 'agentide-tasks-'));
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Tester\n email = tasks@example.invalid\n');
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
function repo(name: string) {
  const dir = path.join(root, name);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '--allow-empty', '-qm', 'initial');
  return dir;
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  return { wait, release };
}

async function until(ready: () => boolean, what: string) {
  const end = Date.now() + 20000;
  while (!ready()) {
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await sleep(15);
  }
}

const profiles: AgentProfile[] = ['a', 'b'].map((id) => ({ id, name: id, enabled: true, color: '#123', driver: 'api', model: 'fixture' }));
const ok = { stopReason: 'end_turn' };
function fixture(name: string, prompt: (cwd: string, id: string) => Promise<PromptResult>) {
  const disposed: string[] = [];
  const room = new Room({
    profiles, projectDir: repo(name), worktreeRoot: path.join(root, name + '-wt'),
    settings: { mode: 'parallel', maxConcurrentTasks: 1, autoReview: false },
    onEvent: () => {},
    createDriver: (profile, cwd) => ({
      profile, cwd, start: async () => {}, setRole: async () => {}, isBusy: () => false,
      prompt: () => prompt(cwd, profile.id),
      cancel: async () => {}, // The first task can return late even after acknowledging cancellation.
      dispose: async () => { disposed.push(profile.id); },
    }),
  });
  return { room, disposed };
}

async function followUp() {
  const first = gate(), second = gate();
  let started = 0;
  const { room, disposed } = fixture('follow', async (cwd) => {
    const n = ++started;
    writeFileSync(path.join(cwd, 'work.txt'), n === 1 ? 'unfinished' : 'finished');
    await (n === 1 ? first : second).wait;
    return ok;
  });
  await room.init();
  try {
    const t = (await room.createTask('a', 'one', 'user'))!;
    await until(() => started === 1, 'first worker');
    await room.cancelTask(t.id);
    const next = room.followUpTask(t.id, 'complete the change');
    await sleep(50);
    assert.equal(started, 1);
    assert.equal(room.isBusy(), true);
    first.release();
    await next;
    await until(() => started === 2, 'second worker');
    assert.equal(disposed.length, 1);
    assert.equal(t.status, 'running');
    assert.equal(git(t.worktree, 'rev-parse', 'HEAD'), t.baseCommit);
    second.release();
    await until(() => !room.isBusy(), 'follow-up cleanup');
    assert.equal(git(t.worktree, 'show', 'HEAD:work.txt'), 'finished');
    assert.equal(git(t.worktree, 'rev-list', '--count', t.baseCommit + '..HEAD'), '1');
    assert.equal(disposed.length, 2);
    console.log('PASS a cancelled run cannot commit, dispose or mark a follow-up done');
  } finally {
    first.release();
    second.release();
    await room.dispose();
  }
}

async function closeDuringCreation() {
  let calls = 0;
  const { room } = fixture('close', async () => { calls++; return ok; });
  await room.init();
  room.postUser('/task @a first');
  const second = room.createTask('b', 'second', 'user');
  assert(room.isBusy());
  await room.dispose();
  assert.equal(await second, undefined);
  await until(() => !room.isBusy(), 'git lookups after closing');
  assert.equal((await room.createTasks(['a'], 'late', 'user')).length, 0);
  assert.equal(room.snapshot().tasks.length, 0);
  assert.equal(calls, 0);
  assert.equal(git(room.projectDir, 'branch', '--format=%(refname:short)'), 'main');
  console.log('PASS task creation blocks switching and cannot start after room disposal');
}

async function queuedAgent(removed: boolean) {
  const first = gate();
  const started: string[] = [];
  const { room } = fixture(removed ? 'delete' : 'disable', async (_, id) => {
    started.push(id);
    if (started.length === 1) await first.wait;
    return ok;
  });
  await room.init();
  try {
    await room.createTask('a', 'first', 'user');
    await until(() => started.length > 0, 'first worker');
    const b = (await room.createTask('b', 'second', 'user'))!;
    const c = (await room.createTask('a', 'third', 'user'))!;
    await room.updateProfiles(removed ? [profiles[0]] : [profiles[0], { ...profiles[1], enabled: false }]);
    first.release();
    await until(() => !room.isBusy(), 'queue to drain');
    assert.deepEqual(started, ['a', 'a']);
    assert.equal(b.status, 'cancelled');
    assert.equal(c.status, 'done');
    console.log('PASS the queue skips a ' + (removed ? 'deleted' : 'disabled') + ' agent');
  } finally {
    first.release();
    await room.dispose();
  }
}

async function truncated() {
  let reason = '';
  const { room } = fixture('limit', async (cwd) => {
    writeFileSync(path.join(cwd, 'work.txt'), reason);
    return { stopReason: reason };
  });
  await room.init();
  try {
    for (reason of ['max_tokens', 'max_steps', 'length', 'refusal', 'cancelled']) {
      const job = (await room.createTask('b', reason, 'user'))!;
      await until(() => !room.isBusy(), reason);
      assert.equal(job.status, 'failed');
      assert(job.error?.includes(reason));
      assert.equal(git(job.worktree, 'rev-parse', 'HEAD'), job.baseCommit);
      assert.equal(readFileSync(path.join(job.worktree, 'work.txt'), 'utf8'), reason);
      console.log('PASS ' + reason + ' leaves partial edits uncommitted and available for follow-up');
    }
    reason = 'stop';
    const job = room.snapshot().tasks.at(-1)!;
    await room.followUpTask(job.id, 'finish it');
    await until(() => !room.isBusy(), 'retry after truncation');
    assert.equal(room.taskInfo(job.id).status, 'done');
    assert.equal(git(job.worktree, 'show', 'HEAD:work.txt'), 'stop');
    console.log('PASS a successful retry commits the completed file');
  } finally {
    await room.dispose();
  }
}

async function cancelCheck() {
  // Stop at launch as well as after the child has opened the output pipe. No child should outlive a cancelled check.
  for (const immediate of [true, false]) {
    const stop = new AbortController();
    let started = false;
    const check = runHook('node -e "console.log(12345); setTimeout(()=>{}, 15000)"', root, {
      signal: stop.signal,
      onLine(line) {
        if (line.trim() === '12345') {
          started = true;
          stop.abort();
        }
      },
    });
    if (immediate) stop.abort();
    const r = await check;
    assert.equal(started, !immediate);
    assert(r.stopped && !r.ok && r.ms < 10000, JSON.stringify(r));
    console.log('PASS a check stops ' + (immediate ? 'before launching its command' : 'with its child process') + ' in ' + r.ms + 'ms');
  }
}

async function summary() {
  const worker = gate(), summaryReply = gate();
  let summaries = 0, workers = 0;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const isSummary = JSON.parse(body).messages.at(-1).content.includes('요약해 줘');
    if (isSummary) {
      summaries++;
      await summaryReply.wait;
    } else {
      workers++;
      await worker.wait;
    }
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: isSummary ? 'fixture summary' : 'done' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const app = new App(path.join(root, 'state'), () => {});
  try {
    await app.saveProfiles(profiles.map((p) => ({ ...p, baseUrl: 'http://127.0.0.1:' + addr.port })));
    await app.openProject(repo('summary'));
    const room = app.requireRoom();
    room.postSharedNote('original discussion');
    const original = app.state().sessions!.activeId;
    const ongoing = app.summarizeToNew('a');
    await until(() => summaries === 1, 'summary request');
    await room.createTask('b', 'long task', 'user');
    await until(() => workers === 1, 'parallel worker');
    summaryReply.release();
    await ongoing;
    const sessions = app.state().sessions!;
    assert.equal(sessions.activeId, original);
    const saved = sessions.list.find((s) => s.id !== original)!;
    assert(app.exportSession(saved.id).markdown.includes('fixture summary'));
    console.log('PASS a task starting during the summary leaves the summary saved as a separate conversation');
    await assert.rejects(app.summarizeToNew('a'), /병렬 작업/);
    assert.equal(summaries, 1);
    console.log('PASS a busy room refuses a summary before any billable call');
    worker.release();
    await until(() => !room.isBusy(), 'parallel worker done');
    await app.summarizeToNew('a');
    assert.notEqual(app.state().sessions!.activeId, original);
    assert.equal(app.requireRoom().snapshot().messages.length, 1);
    assert.match(app.requireRoom().snapshot().messages[0].text, /fixture summary/);
    assert.equal(app.requireRoom().snapshot().messages[0].share, true);
    console.log('PASS an idle room opens a conversation with the shared summary exactly once');
  } finally {
    worker.release();
    summaryReply.release();
    await app.room?.dispose();
    server.closeAllConnections();
    server.close();
  }
}

try {
  await followUp();
  await closeDuringCreation();
  await queuedAgent(true);
  await queuedAgent(false);
  await truncated();
  if (process.platform === 'win32') await cancelCheck();
  await summary();
} finally {
  if (path.dirname(realpathSync(root)) === parent && path.basename(root).startsWith('agentide-tasks-'))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
