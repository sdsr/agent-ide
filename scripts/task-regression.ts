// Task lifetime, incomplete responses and checkpoint ignore rules. Temporary repositories and fake agents only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { Checkpoints } from '../src/core/checkpoints';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Room } from '../src/core/room';
import { runHook } from '../src/core/hooks';
import type { AgentProfile, PromptResult } from '../src/core/types';
import { App } from '../src/server/app';

const parent = realpathSync(os.tmpdir());
const root = mkdtempSync(path.join(parent, 'ai-de-tasks-'));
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
    assert.equal(b.status, removed ? 'failed' : 'cancelled');
    if (!removed) {
      assert.match(b.note ?? '', /꺼져/);
      await room.updateProfiles(profiles);
    }
    first.release();
    await until(() => !room.isBusy(), 'queue to drain');
    assert.deepEqual(started, ['a', 'a']);
    assert.equal(b.status, removed ? 'failed' : 'cancelled');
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
      assert(job.error?.length);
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

async function switchWhileCreating() {
  const app = new App(path.join(root, 'data'), () => {});
  const running = gate();
  const { room } = fixture('open', async () => { await running.wait; return ok; });
  await room.init();
  await app.openProject(room.projectDir);
  // Exercise the real project/session guards with the same fake worker as the queue tests.
  await app.requireRoom().dispose();
  app.room = room;
  try {
    app.post('/task @b start');
    assert.equal(room.isBusy(), true);
    await assert.rejects(app.newSession(), /병렬 작업/);
    await assert.rejects(app.openProject(repo('other-project')), /병렬 작업/);
    assert.equal(app.requireRoom(), room);
    running.release();
    await until(() => !room.isBusy(), 'task finished before switching');
    assert.equal(room.snapshot().tasks[0].status, 'done');
    await app.newSession();
    assert.notEqual(app.requireRoom(), room);
    console.log('PASS a pending task stays in its original session and project until it finishes');
  } finally {
    running.release();
    await app.room?.dispose();
  }
}

async function stagedDuringConfirmation() {
  const { room } = fixture('staged', async (cwd) => {
    writeFileSync(path.join(cwd, 'feature.txt'), 'feature');
    return ok;
  });
  await room.init();
  try {
    const task = (await room.createTask('a', 'confirm', 'user'))!;
    await until(() => !room.isBusy(), 'worker finished');
    const file = path.join(task.worktree, 'feature.txt');
    const stage = (content: string) => {
      writeFileSync(file, content);
      git(task.worktree, 'add', 'feature.txt');
      writeFileSync(file, 'same working copy');
    };
    stage('staged version 1');
    await assert.rejects(room.mergeTask(task.id), { code: 'UNCOMMITTED' });
    stage('staged version 2');
    await assert.rejects(room.mergeTask(task.id, { dropUncommitted: true }), { code: 'UNCOMMITTED' });
    assert.equal(git(task.worktree, 'show', ':feature.txt'), 'staged version 2');
    assert.equal(git(room.projectDir, 'rev-parse', 'HEAD'), task.baseCommit);
    console.log('PASS a new staged edit invalidates discard confirmation even if the working file is unchanged');
  } finally {
    await room.dispose();
  }
}

async function ignoredAfterCapture() {
  const dir = repo('ignore');
  const nested = path.join(dir, 'nested');
  mkdirSync(nested);
  const file = path.join(nested, 'local.txt');
  const rules = path.join(nested, '.gitignore');
  const store = path.join(root, 'checkpoints.git');
  const cp = new Checkpoints(dir, store);
  writeFileSync(file, 'initial');
  const original = await cp.snapshot('original');
  assert(original);
  writeFileSync(rules, 'local.txt\n');
  writeFileSync(file, 'should be ignored');
  const before = await cp.snapshot('ignored');
  assert(before);
  const stored = (...args: string[]) => git(dir, '--git-dir=' + store, '--work-tree=' + dir, ...args);
  assert(!stored('ls-tree', '-r', '--name-only', before).includes('local.txt'));
  writeFileSync(file, 'new user edit');
  assert.equal(await cp.snapshot('still ignored'), before);
  const fresh = new Checkpoints(dir, store);
  const after = await fresh.snapshot('after reopening');
  assert.equal(after, before);
  await fresh.restore(before);
  assert.equal(readFileSync(file, 'utf8'), 'new user edit');
  console.log('PASS nested .gitignore changes stop tracking a previously saved file across restarts');

  const preview = await fresh.preview(original);
  assert(preview.kept.some((k) => k.path === 'nested/local.txt'));
  await fresh.restore(original);
  assert.equal(readFileSync(file, 'utf8'), 'new user edit');
  console.log('PASS an older checkpoint cannot overwrite a file ignored at restore time');

  // Model an old-format snapshot that still contains local.txt even though its own rule ignores it.
  writeFileSync(rules, 'local.txt\n');
  writeFileSync(file, 'legacy value');
  stored('add', '-f', '--', 'nested/.gitignore', 'nested/local.txt');
  const legacy = stored('commit-tree', stored('write-tree'), '-m', 'previously tracked');
  rmSync(rules);
  writeFileSync(file, 'current value');
  const changed = await fresh.snapshot('allowed again');
  assert(changed && stored('ls-tree', '-r', '--name-only', changed).includes('nested/local.txt'));
  const restored = await fresh.restore(legacy);
  assert(restored.kept.some((k) => k.path === 'nested/local.txt' && k.why === 'ignored'));
  assert.equal(readFileSync(file, 'utf8'), 'current value');
  console.log('PASS the target ignore rules also protect writes from legacy snapshots');
}

try {
  await ignoredAfterCapture();
  await stagedDuringConfirmation();
  await closeDuringCreation();
  await switchWhileCreating();
  await queuedAgent(true);
  await queuedAgent(false);
  await followUp();
  await truncated();
  if (process.platform === 'win32') await cancelCheck();
} finally {
  if (path.dirname(realpathSync(root)) === parent && path.basename(root).startsWith('ai-de-tasks-'))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
