// What the app saves, takes back and sends: restores that would overwrite files never saved, two keys saved at once, a
// save that fails, the queued task of a deleted agent, a merge that can't be taken back or isn't the app's, edits made
// while a merge waits, conversations deleted at once, a plugin's links, pushes, updates of a git copy, merges over files
// git doesn't keep or out of time, tasks cut off halfway, folders whose git settings start programs, broken plugins, and
// terminals with a command running, commands that leave a program running, and Korean file names in git. No AI calls and
// no network.
// Usage: npx tsx scripts/safety-test.ts [section…]   (needs git on PATH; Windows)
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTool } from '../src/core/api-tools';
import { Checkpoints } from '../src/core/checkpoints';
import * as G from '../src/core/git';
import { repoPrograms } from '../src/core/gittrust';
import { runHook } from '../src/core/hooks';
import { DEFAULT_PROFILES } from '../src/core/presets';
import { programPath, run, setAppRoot, startApart } from '../src/core/proc';
import { Room } from '../src/core/room';
import type { AgentDriver, AgentProfile, DriverEvents, TaskInfo } from '../src/core/types';
import { App } from '../src/server/app';
import { commitFiles, gitStatus, push } from '../src/server/gitops';
import { pluginFingerprint } from '../src/server/plugins';
import { SecretStore } from '../src/server/secrets';
import { Terminals } from '../src/server/terminals';
import { Updater } from '../src/server/updater';

let failures = 0;
function check(ok: boolean, what: string, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}
// A folder of its own, so parts can run at once in processes of their own.
const base = mkdtempSync(path.join(os.tmpdir(), 'ai-de-safety-test-'));
// git's global settings go to a scratch file: push.default is set in it below.
const gitGlobal = path.join(base, 'gitconfig');
writeFileSync(gitGlobal, '[user]\n\tname = t\n\temail = t@example.com\n[core]\n\tautocrlf = false\n');
process.env.GIT_CONFIG_GLOBAL = gitGlobal;

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 60000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(20);
  }
}
function repo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(path.join(dir, f), text);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
}

/** One section; an error in it is a failure, and the others still run. */
async function section(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (e: any) {
    check(false, `${name}: ran to the end`, String(e?.stack ?? e));
  }
}

/** Restores next to files the checkpoints never saved (over 20MB, or ignored): those are left alone, and said so. */
async function restores(): Promise<void> {
  const dir = path.join(base, 'restore', 'proj');
  mkdirSync(dir, { recursive: true });
  const at = (f: string) => path.join(dir, f);
  const cp = new Checkpoints(dir, path.join(base, 'restore', 'cp.git'));
  const big = Buffer.alloc(21 * 1024 * 1024, 'b');
  writeFileSync(at('data.bin'), 'small\n');
  writeFileSync(at('out.log'), 'old log\n');
  mkdirSync(at('pack'));
  writeFileSync(at('pack/a.txt'), 'a\n');
  writeFileSync(at('Readme.md'), 'r1\n');
  writeFileSync(at('gone.txt'), 'gone\n');
  const s1 = (await cp.snapshot('s1'))!;
  for (const f of ['data.bin', 'out.log', 'pack', 'gone.txt', 'Readme.md']) rmSync(at(f), { recursive: true });
  await cp.snapshot('s2');
  writeFileSync(at('data.bin'), big);
  writeFileSync(at('.gitignore'), '*.log\n');
  writeFileSync(at('out.log'), 'new log, ignored now\n');
  // A file where the checkpoint has a folder.
  writeFileSync(at('pack'), big);
  // The same file again under another spelling: saved, so it is put back as before.
  writeFileSync(at('README.md'), 'r2\n');
  const p = await cp.preview(s1);
  const why = (f: string) => p.kept.find((k) => k.path === f)?.why;
  check(why('data.bin') === 'unsaved' && why('out.log') === 'unsaved' && why('pack/a.txt') === 'unsaved', 'the preview keeps new files that were never saved', JSON.stringify(p));
  const r = await cp.restore(s1);
  check(readFileSync(at('data.bin')).equals(big), 'a new file over 20MB is not overwritten by a restore');
  check(readFileSync(at('out.log'), 'utf8') === 'new log, ignored now\n', 'nor is a new file the project ignores');
  check(existsSync(at('pack')) && readFileSync(at('pack')).equals(big), 'nor is one standing where the checkpoint has a folder');
  check(!r.errors.length && readFileSync(at('gone.txt'), 'utf8') === 'gone\n', 'the other files are put back', JSON.stringify(r.errors));
  check(readdirSync(dir).includes('Readme.md') && readFileSync(at('Readme.md'), 'utf8') === 'r1\n', 'a file renamed only in case is put back under its old name', readdirSync(dir).join(', '));
}

/** A file another program holds can't be put back: it is counted as failed, not as done. */
async function heldFile(): Promise<void> {
  const dir = path.join(base, 'held', 'proj');
  mkdirSync(dir, { recursive: true });
  const at = (f: string) => path.join(dir, f);
  const cp = new Checkpoints(dir, path.join(base, 'held', 'cp.git'));
  for (const f of ['held.txt', 'free.txt']) writeFileSync(at(f), 'before\n');
  const s1 = (await cp.snapshot('s1'))!;
  for (const f of ['held.txt', 'free.txt']) writeFileSync(at(f), 'after, longer\n');
  // Others may read it, not write or delete it.
  const holder = spawn(programPath('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `$f = [IO.File]::Open('${at('held.txt')}', 'Open', 'Read', 'Read'); 'held'; [Console]::In.ReadLine() | Out-Null; $f.Close()`], { stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise<void>((done) => holder.stdout.once('data', () => done()));
  const r = await cp.restore(s1);
  check(r.failed === 1 && r.changes.map((c) => c.path).join() === 'free.txt' && r.errors.length > 0, 'a file another program holds is not counted as put back', JSON.stringify({ failed: r.failed, changes: r.changes, errors: r.errors }));
  check(readFileSync(at('free.txt'), 'utf8') === 'before\n' && readFileSync(at('held.txt'), 'utf8') === 'after, longer\n', 'the others are');
  holder.stdin.end('\n');
  await new Promise((done) => holder.once('close', done));
  const again = await cp.restore(s1);
  check(again.failed === 0 && readFileSync(at('held.txt'), 'utf8') === 'before\n', 'once it is let go of, the same restore finishes');
}

/** A program that can't start says so to its caller; unheard, it would end the app. */
async function starts(): Promise<void> {
  const dir = path.join(base, 'starts');
  mkdirSync(dir, { recursive: true });
  const broken = path.join(dir, 'setup.exe');
  writeFileSync(broken, 'not a program');
  const how = (f: string) => startApart(f, []).then(() => 'started', (e) => String(e.message));
  const [none, bad] = await Promise.all([how(path.join(dir, 'none.exe')), how(broken)]);
  check(/^none\.exe을\(를\) 열지 못했어요/.test(none) && /^setup\.exe을\(를\) 열지 못했어요/.test(bad), 'a program that is missing or broken is reported', `${none} | ${bad}`);
}

/** Old checkpoints go and the rest stays whole, also when the clean-up is cut off by a turn. */
async function cleanUp(): Promise<void> {
  const dir = path.join(base, 'cleanup', 'proj');
  const store = path.join(base, 'cleanup', 'cp.git');
  mkdirSync(dir, { recursive: true });
  const at = (f: string) => path.join(dir, f);
  const cp = new Checkpoints(dir, store);
  const ids: string[] = [];
  const texts: string[] = [];
  for (let i = 0; i < 7; i++) {
    texts.push(randomBytes(150_000).toString('hex'));
    writeFileSync(at('data.txt'), texts[i]);
    writeFileSync(at(`n${i}.txt`), `${i}\n`);
    ids.push((await cp.snapshot(`s${i}`))!);
  }
  const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)]));
  const size = () => files(path.join(store, 'objects')).reduce((n, f) => n + statSync(f).size, 0);
  const fsck = () => execFileSync('git', [`--git-dir=${store}`, 'fsck', '--full'], { encoding: 'utf8', stdio: 'pipe' });
  const before = size();
  check(await cp.clean({ keep: 3 }), 'a clean-up with nothing old runs to its end');
  check((await cp.changes(ids[0], ids[6])).length === 7 && size() === before, 'and takes nothing away');
  const later = Date.now() + 40 * 24 * 3600 * 1000;
  // A turn that starts meanwhile doesn't wait for it, and gets a whole checkpoint.
  const cut = cp.clean({ now: later, keep: 3 });
  await sleep(150);
  writeFileSync(at('turn.txt'), 'turn\n');
  const turn = await cp.snapshot('turn');
  check((await cut) === false && !!turn, 'a clean-up gives way to a turn', String(await cut));
  fsck();
  const lost = path.join(store, 'objects', 'pack', `pack-${'0'.repeat(40)}.pack`);
  mkdirSync(path.dirname(lost), { recursive: true });
  writeFileSync(lost, 'cut off');
  check(await cp.clean({ now: later, keep: 3 }), 'the next one goes through');
  check(!existsSync(lost) && files(path.join(store, 'objects', 'pack')).some((f) => f.endsWith('.idx')), 'and takes away half a pack an earlier one left');
  const after = size();
  check(after < before * 0.6, 'what only old checkpoints had is off the disk', `${before} -> ${after}`);
  fsck();
  const gone = await cp.preview(ids[4]).then(() => '', (e) => e.message);
  check(/30일이 지난/.test(gone), 'a checkpoint let go of says so', gone);
  const kept = await cp.restore(ids[5]);
  check(kept.errors.length === 0 && readFileSync(at('data.txt'), 'utf8') === texts[5] && !existsSync(at('n6.txt')) && existsSync(at('n0.txt')) && !existsSync(at('turn.txt')), 'one that stays restores everything', JSON.stringify(kept.errors));
  const undo = await cp.restore(kept.backup);
  check(undo.errors.length === 0 && readFileSync(at('data.txt'), 'utf8') === texts[6] && existsSync(at('turn.txt')), 'and that can be undone');
  // The next start reads the same store.
  const again = new Checkpoints(dir, store);
  writeFileSync(at('next.txt'), 'next\n');
  const next = await again.snapshot('next');
  check(!!next && (await again.changes(ids[6], next!)).map((c) => c.path).join() === 'next.txt,turn.txt', 'the store works on after a restart');
  const quick = Date.now();
  check(await again.clean(), 'a second clean-up on the same day');
  check(Date.now() - quick < 100, 'does nothing', `${Date.now() - quick}ms`);
  fsck();
}

/** Files left out of the checkpoints for a while (over 20MB, a link, a repository of their own) and saved again since. */
async function manyNew(): Promise<void> {
  const dir = path.join(base, 'many', 'proj');
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  const at = (f: string) => path.join(dir, f);
  writeFileSync(at('.gitattributes'), '*.txt text=auto\n');
  for (let i = 0; i < 150; i++) writeFileSync(at(`src/f${i}.txt`), `line ${i}\r\nmore\r\n`);
  const store = path.join(base, 'many', 'cp.git');
  const cp = new Checkpoints(dir, store);
  const packs = () => readdirSync(path.join(store, 'objects', 'pack')).filter((f) => !f.endsWith('.idx') && !f.endsWith('.rev'));
  const loose = () => readdirSync(path.join(store, 'objects')).filter((d) => d.length === 2).length;
  const s0 = await cp.take('s0');
  check(!!s0.id && packs().length === 1 && loose() < 10, 'many new files are saved in one pack', `${packs()} ${loose()} folders of single files`);
  mkdirSync(at('more'));
  for (let i = 0; i < 150; i++) writeFileSync(at(`more/g${i}.txt`), `other ${i}\n`);
  for (const f of ['whole.db', 'part.db']) writeFileSync(at(f), 'x'.repeat(5000));
  // One file nobody else may open, one with a part locked, as SQLite does.
  const open = (f: string, share: string) => `[IO.File]::Open('${at(f)}', 'Open', 'ReadWrite', '${share}')`;
  const hold = async () => {
    const holder = spawn(programPath('powershell'), ['-NoProfile', '-Command', `$a = ${open('whole.db', 'None')}; $b = ${open('part.db', 'ReadWrite')}; $b.Lock(100, 2000); 'ready'; Start-Sleep 120`], { windowsHide: true });
    let said = '';
    holder.stdout.on('data', (d) => (said += d));
    await until(() => said.includes('ready'), 'the other program');
    return async () => {
      holder.kill();
      await new Promise((r) => (holder.exitCode !== null || holder.signalCode ? r(0) : holder.on('exit', r)));
    };
  };
  let letGo = await hold();
  const s1 = await cp.take('s1');
  check(!!s1.id && s1.skipped.sort().join() === 'part.db,whole.db', 'files another program holds, whole or in part, are left out of a snapshot, not the snapshot', JSON.stringify(s1));
  check(packs().length === 1 && loose() > 50, 'the others are saved one by one then, and no half pack stays', `${packs()} ${loose()}`);
  await letGo();
  rmSync(at('src/f7.txt'));
  rmSync(at('more/g7.txt'));
  writeFileSync(at('src/f8.txt'), 'changed\n');
  const s2 = await cp.take('s2');
  check(!!s2.id && !s2.skipped.length, 'they are in the next one', JSON.stringify(s2));
  check((await cp.take('again')).id === s2.id, 'nothing changed: the same snapshot');
  // Saved by an editor while the restore works out what to do: the backup must have it before it is written over.
  const late = cp as unknown as { planRestore: (a: string, b: string) => Promise<unknown> };
  const plan = late.planRestore.bind(cp);
  let plans = 0;
  late.planRestore = async (a, b) => {
    const p = await plan(a, b);
    if (++plans === 1) writeFileSync(at('src/f8.txt'), 'just saved\n');
    return p;
  };
  const r = await cp.restore(s1.id!);
  const back = readFileSync(at('src/f8.txt'), 'utf8');
  // And one that something writes all the time stays as it is.
  let n = 0;
  late.planRestore = async (a, b) => {
    const p = await plan(a, b);
    writeFileSync(at('src/f8.txt'), `log ${++n}\n`);
    return p;
  };
  const busy = await cp.restore(r.backup);
  check(n === 3 && readFileSync(at('src/f8.txt'), 'utf8') === 'log 3\n' && busy.kept.some((k) => k.path === 'src/f8.txt' && k.why === 'locked') && existsSync(at('more')), 'a file written all the time is left alone by a restore', JSON.stringify([n, busy.kept]));
  late.planRestore = plan;
  await cp.restore(r.backup);
  check(plans === 2 && back === 'line 8\r\nmore\r\n' && readFileSync(at('src/f8.txt'), 'utf8') === 'just saved\n', 'a file saved during a restore is in its backup', `${plans} ${back}`);
  await cp.restore(s2.id!);
  // Changed and held, then as it was: the files are those of s2 all along, but only the later snapshot is sure of it.
  writeFileSync(at('part.db'), 'y'.repeat(5000));
  letGo = await hold();
  const s3 = await cp.take('s3');
  await letGo();
  writeFileSync(at('part.db'), 'x'.repeat(5000));
  const s4 = await cp.take('s4');
  check(s3.skipped.includes('part.db') && !!s4.id && !s4.skipped.length && s4.id !== s3.id && (await new Checkpoints(dir, store).take('s5')).id === s4.id, 'a snapshot that left files out never stands for one that has them all', JSON.stringify([s2, s3, s4]));
  await cp.restore(s1.id!);
  check(readFileSync(at('src/f7.txt'), 'utf8') === 'line 7\r\nmore\r\n' && readFileSync(at('src/f8.txt'), 'utf8') === 'line 8\r\nmore\r\n' && readFileSync(at('more/g7.txt'), 'utf8') === 'other 7\n' && existsSync(at('part.db')), 'and files come back from the pack as they were');
}

async function leftOut(): Promise<void> {
  const dir = path.join(base, 'leftout', 'proj');
  const outside = path.join(base, 'leftout', 'outside');
  mkdirSync(path.join(dir, 'nested'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  const at = (f: string) => path.join(dir, f);
  const text = (f: string) => (existsSync(at(f)) ? readFileSync(at(f), 'utf8') : undefined);
  const cp = new Checkpoints(dir, path.join(base, 'leftout', 'cp.git'));
  writeFileSync(at('a.txt'), 'a1\n');
  writeFileSync(at('data[1].bin'), Buffer.alloc(21 * 1024 * 1024, 'b'));
  writeFileSync(at('nested/n.txt'), 'n\n');
  git(at('nested'), 'init', '-q', '-b', 'main');
  writeFileSync(path.join(outside, 'o.txt'), 'outside\n');
  symlinkSync(outside, at('linked'), 'junction');
  const s1 = (await cp.snapshot('s1'))!;
  // Each becomes an ordinary file.
  writeFileSync(at('data[1].bin'), 'small 1\n');
  rmSync(at('nested/.git'), { recursive: true, force: true });
  rmSync(at('linked'));
  mkdirSync(at('linked'));
  writeFileSync(at('linked/o.txt'), 'inside\n');
  const s2 = (await cp.snapshot('s2'))!;
  writeFileSync(at('data[1].bin'), 'small 2\n');
  writeFileSync(at('nested/n.txt'), 'n2\n');
  writeFileSync(at('linked/o.txt'), 'inside 2\n');
  const r2 = await cp.restore(s2);
  check(text('data[1].bin') === 'small 1\n' && text('nested/n.txt') === 'n\n' && text('linked/o.txt') === 'inside\n', 'files left out for a while are saved again once they are ordinary ones, and put back', JSON.stringify(r2));
  // The first checkpoint doesn't have them, though they were there: their absence is no reason to delete them.
  const r1 = await cp.restore(s1);
  const unknown = r1.kept.filter((k) => k.why === 'unknown').map((k) => k.path).sort().join();
  check(unknown === 'data[1].bin,linked/o.txt,nested/n.txt' && text('data[1].bin') === 'small 1\n' && text('nested/n.txt') === 'n\n' && text('linked/o.txt') === 'inside\n', 'a restore to a checkpoint from before leaves them where they are', JSON.stringify(r1));
  check(readFileSync(path.join(outside, 'o.txt'), 'utf8') === 'outside\n', 'and what the link led to is untouched');

  // An ignored file stays; a folder of the same name must not be put over it.
  const dir2 = path.join(base, 'leftout', 'proj2');
  mkdirSync(path.join(dir2, 'config'), { recursive: true });
  const at2 = (f: string) => path.join(dir2, f);
  const cp2 = new Checkpoints(dir2, path.join(base, 'leftout', 'cp2.git'));
  writeFileSync(at2('.gitignore'), '/config\n!/config/\n');
  writeFileSync(at2('config/default.json'), '{}\n');
  const t1 = (await cp2.snapshot('t1'))!;
  rmSync(at2('.gitignore'));
  rmSync(at2('config'), { recursive: true });
  writeFileSync(at2('config'), 'the user\'s own\n');
  const r3 = await cp2.restore(t1);
  check(statSync(at2('config')).isFile() && readFileSync(at2('config'), 'utf8') === "the user's own\n" && r3.kept.some((k) => k.path === 'config'), 'a kept file is not replaced by a folder of its name', JSON.stringify(r3));
}

/** Files the user saves in the app while a restore runs: after it, not lost under it. */
async function restoreOrder(): Promise<void> {
  const dir = path.join(base, 'order', 'proj');
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(base, 'order', 'data'), { recursive: true });
  const file = path.join(dir, 'a.txt');
  writeFileSync(file, 'old\n');
  const app = new App(path.join(base, 'order', 'data'), () => undefined);
  await app.openProject(dir);
  const room = app.requireRoom();
  const cp = (room as any).requireCheckpoints();
  const s1 = (await cp.snapshot('s1')) as string;
  writeFileSync(file, 'new\n');
  // The save comes right after the restore made its backup: written then, it would be in neither.
  const real = cp.snapshotInner.bind(cp);
  let saving: Promise<unknown> | undefined;
  cp.snapshotInner = async (label: string) => {
    const r = await real(label);
    saving ??= app.writeFile('a.txt', 'mine\n', { eol: 'lf' });
    await sleep(300);
    return r;
  };
  const restored = await room.checkpointRestore(s1);
  await saving;
  check(!!saving && restored.total === 1 && readFileSync(file, 'utf8') === 'mine\n', 'a file saved while a restore runs is written after it', JSON.stringify([restored, readFileSync(file, 'utf8')]));
  await app.shutdown();
}

/** Two conversations deleted at once, and an agent saved with a key that can't be kept. */
async function atOnce(): Promise<void> {
  const dir = path.join(base, 'once', 'proj');
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(base, 'once', 'data'), { recursive: true });
  const app = new App(path.join(base, 'once', 'data'), () => undefined);
  await app.openProject(dir);
  await app.newSession();
  await app.newSession();
  const ids = () => app.state().sessions!.list.map((s) => s.id);
  const open = app.state().sessions!.activeId!;
  const [other, stays] = ids().filter((id) => id !== open);
  await Promise.all([app.deleteSession(open), app.deleteSession(other)]);
  check(ids().join() === stays && app.state().sessions!.activeId === stays, 'two conversations deleted at once: both go, the third stays', `${ids().join()} should be ${stays}`);
  await Promise.all([app.newSession(), app.newSession()]);
  check(ids().length === 3 && ids().includes(app.state().sessions!.activeId!), 'and two started at once are both there', ids().join());

  const before = JSON.stringify(app.config.profiles);
  const next = [{ ...DEFAULT_PROFILES[0], note: 'changed' }];
  const real = app.secrets.set;
  app.secrets.set = async () => {
    throw new Error('암호화하지 못했어요');
  };
  const e = await app.saveProfiles(next, { name: 'TEST', value: 'made-up' }).then(() => '', (x) => String(x.message));
  check(/API 키를 저장하지 못해서/.test(e) && JSON.stringify(app.config.profiles) === before, 'an agent whose key can not be saved stays as it was', e);
  app.secrets.set = real;
  await app.saveProfiles(next, { name: 'TEST', value: 'made-up' });
  check(app.config.profiles[0].note === 'changed' && app.secrets.names().includes('TEST'), 'and with a key that can, both are saved');
  await app.shutdown();
}

/** What a project plugin's links lead to is part of what turning it on approved. */
async function pluginLinks(): Promise<void> {
  const dir = path.join(base, 'links', 'plugin');
  const lib = path.join(base, 'links', 'lib');
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(lib, 'deep'), { recursive: true });
  writeFileSync(path.join(dir, 'ai-de-plugin.json'), '{"id":"x"}');
  writeFileSync(path.join(lib, 'deep', 'server.js'), 'one');
  symlinkSync(lib, path.join(dir, 'lib'), 'junction');
  const one = pluginFingerprint(dir);
  check(!!one && pluginFingerprint(dir) === one, 'a plugin with a link has a fingerprint, the same each time');
  writeFileSync(path.join(lib, 'deep', 'server.js'), 'two');
  const two = pluginFingerprint(dir);
  check(!!two && two !== one, 'a file changed behind the link changes it');
  // A link back to the plugin itself would go round for ever.
  symlinkSync(dir, path.join(lib, 'back'), 'junction');
  const three = pluginFingerprint(dir);
  check(!!three && three !== two, 'a link that leads back is read once');
}

/** Keys encrypted at the same time all end up in the file. Made-up values. */
async function keys(): Promise<void> {
  const file = path.join(base, 'secrets.json');
  const store = new SecretStore(file);
  await store.set('ONE', 'value-1');
  await Promise.all([store.set('TWO', 'value-2'), store.set('THREE', 'value-3'), store.set('ONE', '')]);
  check(store.names().sort().join() === 'THREE,TWO', 'two keys saved and one deleted at once: all of it is in the file', store.names().join());
  const again = new SecretStore(file);
  check((await again.get('TWO')) === 'value-2' && (await again.get('THREE')) === 'value-3', 'and they read back');
  await Promise.all([store.set('TWO', 'first'), store.set('TWO', 'second')]);
  check((await new SecretStore(file).get('TWO')) === 'second' && (await store.get('TWO')) === 'second', 'the same key saved twice in a row keeps the later one');
}

/** A project file that can't be written: said once, and taken back when saving works again. */
async function saves(): Promise<void> {
  const dir = path.join(base, 'saves', 'proj');
  const data = path.join(base, 'saves', 'data');
  mkdirSync(dir, { recursive: true });
  mkdirSync(data, { recursive: true });
  const app = new App(data, () => undefined);
  await app.openProject(dir);
  const hash = readdirSync(path.join(data, 'rooms'))[0];
  const file = path.join(data, 'rooms', hash, 'project.json');
  const told = () => app.state().warnings.filter((w) => w.includes('저장하지 못')).length;
  check(existsSync(file) && told() === 0, 'a project that saves has no notice');
  chmodSync(file, 0o444);
  await app.updateSettings({ maxHops: 3 });
  await until(() => told() === 1, 'the notice', 10000).catch(() => undefined);
  check(told() === 1, 'a save that fails is shown', JSON.stringify(app.state().warnings));
  app.dismissWarnings();
  await app.updateSettings({ maxHops: 4 });
  await sleep(3000);
  check(told() === 0, 'a dismissed notice does not come back while saving keeps failing');
  chmodSync(file, 0o666);
  await app.updateSettings({ maxHops: 5 });
  await until(() => JSON.parse(readFileSync(file, 'utf8')).settings?.maxHops === 5, 'saved again', 10000);
  chmodSync(file, 0o444);
  await app.updateSettings({ maxHops: 6 });
  await until(() => told() === 1, 'the notice again', 10000).catch(() => undefined);
  check(told() === 1, 'failing again after it worked is shown again');
  chmodSync(file, 0o666);
  await app.updateSettings({ maxHops: 7 });
  await until(() => told() === 0, 'the notice goes', 10000).catch(() => undefined);
  check(told() === 0, 'the notice goes away once saving works', JSON.stringify(app.state().warnings));
  await app.shutdown();
}

const profiles: AgentProfile[] = [
  { ...DEFAULT_PROFILES[0], id: 'a', name: 'A', enabled: true },
  { ...DEFAULT_PROFILES[1], id: 'b', name: 'B', enabled: true },
];
/** A driver whose answer is what `work` does in its folder. */
function driver(profile: AgentProfile, cwd: string, work: (prompt: string, cwd: string) => Promise<string>): AgentDriver {
  return {
    profile,
    cwd,
    start: async () => undefined,
    setRole: async () => undefined,
    sessionKey: () => '1',
    prompt: async (text: string, ev: DriverEvents) => (ev.onText(await work(text, cwd)), { stopReason: 'end_turn' }),
    cancel: async () => undefined,
    dispose: async () => undefined,
    isBusy: () => false,
  } as unknown as AgentDriver;
}

/** Tasks still waiting for a slot when their agent is deleted: they end, and the room is not busy for ever. */
async function deletedAgent(): Promise<void> {
  const dir = path.join(base, 'deleted', 'proj');
  repo(dir, { 'shared.ts': 'base\n' });
  let open: (() => void) | undefined;
  const room = new Room({
    projectDir: dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a', maxConcurrentTasks: 1 },
    worktreeRoot: path.join(base, 'deleted', 'wt'),
    createDriver: (p, cwd) =>
      driver(p, cwd, async () => {
        if (p.id === 'a') await new Promise<void>((r) => (open = r));
        else writeFileSync(path.join(cwd, 'shared.ts'), 'task\n');
        return '했어요';
      }),
    onEvent: () => undefined,
  });
  await room.init();
  const synced = (await room.createTask('b', '반영할 작업', 'user'))!;
  await until(() => synced.status === 'done', 'first task done');
  writeFileSync(path.join(dir, 'shared.ts'), 'project\n');
  git(dir, 'commit', '-qam', 'project moves');
  const blocker = (await room.createTask('a', '막기', 'user'))!;
  await until(() => !!open, 'blocker runs');
  await room.syncTask(synced.id);
  const waiting = (await room.createTask('b', '기다리는 작업', 'user'))!;
  check(synced.status === 'queued' && waiting.status === 'queued' && (await G.merging(synced.worktree)), 'a task and a sync wait for a slot');
  await room.updateProfiles([profiles[0]]);
  await until(() => waiting.status !== 'queued' && synced.status !== 'queued' && !synced.stage, 'they end', 8000).catch(() => undefined);
  const said = room.snapshot().messages.filter((m) => m.author === 'system').map((m) => m.text);
  check(waiting.status === 'failed' && /@b/.test(waiting.error ?? '') && said.some((m) => m.includes(waiting.id) && m.includes('목록에')), 'the waiting task of a deleted agent fails and says why', `${waiting.status}: ${waiting.error}`);
  check(synced.status === 'done' && !synced.followUp && !(await G.merging(synced.worktree)), 'its waiting sync is taken back; the task is done as before', `${synced.status} ${synced.note ?? ''}`);
  check(blocker.status === 'running', "another agent's running task goes on");
  open!();
  await until(() => blocker.status === 'done', 'blocker done');
  await until(() => !room.isBusy(), 'the room is free', 5000).catch(() => undefined);
  check(!room.isBusy(), 'the room is free again once the rest is done');
  await room.dispose();
}

/** A conflicting merge that git can't take back (here: a file changed right after the merge wrote it). */
async function stuckMerge(): Promise<void> {
  const dir = path.join(base, 'stuck', 'proj');
  repo(dir, { 'a.txt': 'base\n', 'b.txt': 'base\n' });
  git(dir, 'switch', '-qc', 'task');
  writeFileSync(path.join(dir, 'a.txt'), 'task\n');
  writeFileSync(path.join(dir, 'b.txt'), 'task\n');
  git(dir, 'commit', '-qam', 'task');
  git(dir, 'switch', '-q', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'main\n');
  git(dir, 'commit', '-qam', 'main');
  const hook = path.join(dir, '.git', 'hooks', 'post-index-change');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nif [ "$(cat b.txt)" = task ]; then echo touched >> b.txt; fi\n');
  const r = await G.mergeBranch(dir, 'task', 'merge task');
  check(!r.ok && !r.aborted && !!r.stuck && (await G.merging(dir)), 'a merge that could not be taken back is not called taken back', JSON.stringify(r).slice(0, 400));
  rmSync(hook);
  git(dir, 'reset', '-q', '--hard');

  // The same through a task's merge: the room says that the project is left mid-merge.
  const room = new Room({
    projectDir: dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a' },
    worktreeRoot: path.join(base, 'stuck', 'wt'),
    createDriver: (p, cwd) =>
      driver(p, cwd, async () => {
        writeFileSync(path.join(cwd, 'a.txt'), 'agent\n');
        writeFileSync(path.join(cwd, 'b.txt'), 'task\n');
        return '했어요';
      }),
    onEvent: () => undefined,
  });
  await room.init();
  const t: TaskInfo = (await room.createTask('b', '충돌 작업', 'user'))!;
  await until(() => t.status === 'done', 'task done');
  writeFileSync(path.join(dir, 'a.txt'), 'main again\n');
  git(dir, 'commit', '-qam', 'main again');
  writeFileSync(hook, '#!/bin/sh\nif [ "$(cat b.txt 2>/dev/null)" = task ]; then echo touched >> b.txt; fi\n');
  const err = await room.mergeTask(t.id).then(() => '', (e) => String(e.message));
  const said = room.snapshot().messages.filter((m) => m.author === 'system').at(-1)!.text;
  check(!!err && said.includes('취소하지 못') && said.includes('git merge --abort') && !said.includes('병합 전 그대로'), 'the room says the project is left in the middle of a merge', said.slice(0, 300));
  check(t.status === 'done' && existsSync(t.worktree), 'the task and its folder are kept');
  await room.dispose();
}

/** A merge the user started in a terminal just before the app's own: git refuses the app's, and the user's is left alone. */
async function foreignMerge(): Promise<void> {
  if (process.platform !== 'win32') return;
  const dir = path.join(base, 'foreign', 'proj');
  const bin = path.join(base, 'foreign', 'bin');
  repo(dir, { 'a.txt': 'base\n' });
  git(dir, 'switch', '-qc', 'task');
  writeFileSync(path.join(dir, 'a.txt'), 'task\n');
  git(dir, 'commit', '-qam', 'task');
  git(dir, 'switch', '-q', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'main\n');
  git(dir, 'commit', '-qam', 'main');
  // The moment between the app's check and its merge, made exact: a git.exe that starts the user's merge right before it
  // passes the app's on to the real one.
  mkdirSync(bin, { recursive: true });
  const real = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  const src = path.join(base, 'foreign', 'git.cs');
  writeFileSync(
    src,
    `using System; using System.Diagnostics; class P {
      static int Run(string args) { var i = new ProcessStartInfo(@"${real}", args); i.UseShellExecute = false; using (var p = Process.Start(i)) { p.WaitForExit(); return p.ExitCode; } }
      static int Main(string[] a) {
        bool merge = Array.IndexOf(a, "merge") >= 0 && string.Equals(Environment.CurrentDirectory, @"${dir}", StringComparison.OrdinalIgnoreCase);
        if (merge) System.IO.File.AppendAllText(@"${path.join(base, 'foreign', 'merges.txt')}", string.Join(" ", a) + "\\n");
        if (merge && Array.IndexOf(a, "--no-ff") >= 0) Run("merge task");
        string line = Environment.CommandLine; int at = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        return Run(at < 0 ? "" : line.Substring(at).TrimStart());
      } }`,
  );
  execFileSync(path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), ['/nologo', `/out:${path.join(bin, 'git.exe')}`, src], { stdio: 'ignore' });
  // Other sections run at once in this process, so PATH is theirs too: anywhere but here it only passes everything on.
  const was = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${was}`;
  let r: Awaited<ReturnType<typeof G.mergeBranch>>;
  try {
    r = await G.mergeBranch(dir, 'task', 'merge task');
  } finally {
    process.env.PATH = was;
  }
  const said = readFileSync(path.join(base, 'foreign', 'merges.txt'), 'utf8');
  check(!r.ok && !r.aborted && !r.stuck && (await G.merging(dir)) && !said.includes('--abort'), "the user's own merge is not taken back with the app's", `${JSON.stringify(r).slice(0, 300)} ${said}`);
  git(dir, 'merge', '--abort');
  const mine = await G.mergeBranch(dir, 'task', 'merge task');
  check(!mine.ok && mine.aborted && !(await G.merging(dir)), "while the app's own is", JSON.stringify(mine).slice(0, 300));
}

/** Edits made in a task's folder after the user agreed to merge it: asked about, never deleted with the folder. */
async function lateEdits(): Promise<void> {
  const dir = path.join(base, 'late', 'proj');
  repo(dir, { 'a.txt': 'base\n' });
  const go = path.join(base, 'late', 'go');
  let editOnRelease: string | undefined;
  const room = new Room({
    projectDir: dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a', hooks: { copy: [], setup: '', check: '', dev: '', postMerge: `while (-not (Test-Path '${go}')) { Start-Sleep -Milliseconds 50 }` } },
    worktreeRoot: path.join(base, 'late', 'wt'),
    releaseFolder: async (folder) => {
      if (folder === editOnRelease) writeFileSync(path.join(folder, 'on-close.txt'), 'saved on close\n');
    },
    createDriver: (p, cwd) => driver(p, cwd, async (_prompt, at) => (writeFileSync(path.join(at, `${path.basename(at)}.txt`), 'task\n'), '했어요')),
    onEvent: () => undefined,
  });
  await room.init();
  const make = async (title: string) => {
    const t = (await room.createTask('b', title, 'user'))!;
    await until(() => t.status === 'done', `${title} done`);
    return t;
  };
  const said = () => room.snapshot().messages.filter((m) => m.author === 'system').map((m) => m.text);
  const first = await make('먼저');
  const second = await make('나중');
  await room.mergeTask(first.id);
  const merge = room.mergeTask(second.id).then(() => undefined, (e) => e);
  await until(() => !!second.waiting, 'the second merge waits');
  const edit = path.join(second.worktree, 'while-waiting.txt');
  writeFileSync(edit, 'mine\n');
  writeFileSync(go, '');
  const e1 = await merge;
  check(e1?.code === 'UNCOMMITTED' && /while-waiting/.test(e1.message) && second.status === 'done' && !second.stage && existsSync(edit), 'an edit made while the merge waited stops it, and the folder stays', String(e1?.message).slice(0, 200));
  await room.mergeTask(second.id, { dropUncommitted: true });
  check((second.status as string) === 'merged' && !existsSync(second.worktree) && existsSync(path.join(dir, `${second.id}.txt`)), 'merged anyway once the user lets it go');

  // Pause the check on a file outside the worktree so edits and commits happen strictly during the command.
  const duringCheck = async (t: TaskInfo, change: () => void) => {
    const ready = path.join(base, 'late', t.id + '-ready');
    const resume = path.join(base, 'late', t.id + '-resume');
    const command = `Set-Content '${ready}' yes\nwhile (-not (Test-Path '${resume}')) { Start-Sleep -Milliseconds 50 }`;
    await room.updateSettings({ hooks: { copy: [], setup: '', dev: '', postMerge: '', check: command } });
    const result = room.mergeTask(t.id).then(() => undefined, (e) => e);
    try {
      await until(() => existsSync(ready), 'the check started');
      change();
    } finally {
      writeFileSync(resume, '');
    }
    return result;
  };

  // A check's report should not stop a merge, but a new file could just as well be a user's edit.
  await room.updateSettings({ hooks: { copy: [], setup: '', dev: '', postMerge: '', check: "Set-Content report.txt 'made by the check'" } });
  const third = await make('확인');
  await room.mergeTask(third.id);
  check(third.status === 'merged' && existsSync(path.join(third.worktree, 'report.txt')), 'a new report does not stop the merge and is kept');
  const writing = await make('확인 중 새 파일');
  const draft = path.join(writing.worktree, 'draft.txt');
  await duringCheck(writing, () => writeFileSync(draft, 'my edit'));
  check(writing.status === 'merged' && readFileSync(draft, 'utf8') === 'my edit' && said().some((m) => m.includes(writing.worktree) && m.includes('draft.txt')), 'a new file saved by the user during the check stays in the worktree and is reported');
  const moving = await make('확인 중 커밋');
  const before = git(dir, 'rev-parse', 'HEAD');
  const changed = await duringCheck(moving, () => {
    writeFileSync(path.join(moving.worktree, 'extra.txt'), 'later\n');
    git(moving.worktree, 'add', 'extra.txt');
    git(moving.worktree, 'commit', '-qm', 'during check');
  });
  check(/커밋이 바뀌/.test(changed?.message) && moving.status === 'done' && !moving.check && git(dir, 'rev-parse', 'HEAD') === before && git(moving.worktree, 'show', 'HEAD:extra.txt') === 'later', 'a later task commit is not merged on the strength of an earlier check');
  const fourth = await make('확인 중 수정');
  await room.updateSettings({ hooks: { copy: [], setup: '', dev: '', postMerge: '', check: `Add-Content '${fourth.id}.txt' 'edited'` } });
  const e4 = await room.mergeTask(fourth.id).then(() => undefined, (e) => e);
  check(e4?.code === 'UNCOMMITTED' && fourth.status === 'done' && /edited/.test(readFileSync(path.join(fourth.worktree, `${fourth.id}.txt`), 'utf8')), "a change to the task's own file while the check ran does", String(e4?.message).slice(0, 200));

  // While git merges: too late to stop, so the folder stays.
  await room.updateSettings({ hooks: { copy: [], setup: '', dev: '', postMerge: '', check: '' } });
  const closing = await make('터미널 종료 중 수정');
  editOnRelease = closing.worktree;
  await room.mergeTask(closing.id);
  check(closing.status === 'merged' && existsSync(path.join(closing.worktree, 'on-close.txt')) && said().some((m) => m.includes(closing.worktree) && m.includes('on-close.txt')), 'a terminal saving one last file on close keeps the folder');
  const fifth = await make('병합 중 수정');
  const hook = path.join(dir, '.git', 'hooks', 'post-merge');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\necho mine > "${fifth.worktree.replace(/\\/g, '/')}/while-merging.txt"\n`);
  await room.mergeTask(fifth.id);
  check((fifth.status as string) === 'merged' && existsSync(path.join(fifth.worktree, 'while-merging.txt')) && said().some((m) => m.includes('while-merging.txt') && m.includes('남겨 뒀어요')), 'an edit made while git merged keeps the folder, and the room says so', said().at(-1)?.slice(0, 200));
  const last = await make('병합 중 커밋');
  const wt = last.worktree.replace(/\\/g, '/');
  writeFileSync(hook, `#!/bin/sh\nunset $(git rev-parse --local-env-vars)\ncd "${wt}" && echo late > late.txt && git add late.txt && git -c user.name=t -c user.email=t@t commit -q -m late\n`);
  await room.mergeTask(last.id);
  const tip = execFileSync('git', ['-C', dir, 'log', '-1', '--format=%s', last.branch], { encoding: 'utf8' }).trim();
  check((last.status as string) === 'merged' && existsSync(path.join(last.worktree, 'late.txt')) && tip === 'late' && said().some((m) => m.includes('새 커밋') && m.includes(last.branch)), 'a commit made while git merged keeps the folder and the branch', `${tip} | ${said().at(-1)?.slice(0, 200)}`);
  rmSync(hook);

  // git can't say what is there: not merged as if there were nothing.
  const sixth = await make('읽을 수 없음');
  const link = path.join(sixth.worktree, '.git');
  const aside = path.join(base, 'late', 'git-link');
  renameSync(link, aside);
  writeFileSync(link, 'gitdir: nowhere\n');
  const e6 = await room.mergeTask(sixth.id).then(() => undefined, (e) => e);
  check(e6?.code === 'UNCOMMITTED' && /확인하지 못했어요/.test(e6.message) && sixth.status === 'done', 'when the folder can not be read the merge asks first', String(e6?.message).slice(0, 200));
  rmSync(link);
  renameSync(aside, link);
  await room.dispose();
}

/** The same in a task's folder: the task says so, and the merge is taken back before the folder is used again. */
async function leftMerge(): Promise<void> {
  const dir = path.join(base, 'left', 'proj');
  repo(dir, { 'a.txt': 'base\n', 'b.txt': 'base\n' });
  const room = new Room({
    projectDir: dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a' },
    worktreeRoot: path.join(base, 'left', 'wt'),
    createDriver: (p, cwd) =>
      driver(p, cwd, async () => {
        writeFileSync(path.join(cwd, 'a.txt'), 'agent\n');
        return '했어요';
      }),
    onEvent: () => undefined,
  });
  await room.init();
  const t = (await room.createTask('b', '충돌 작업', 'user'))!;
  await until(() => t.status === 'done' && !room.isBusy(), 'task done');
  writeFileSync(path.join(dir, 'a.txt'), 'project\n');
  writeFileSync(path.join(dir, 'b.txt'), 'project\n');
  git(dir, 'commit', '-qam', 'project moves');
  await room.updateProfiles([profiles[0], { ...profiles[1], enabled: false }]);
  const hook = path.join(dir, '.git', 'hooks', 'post-index-change');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nif [ "$(cat b.txt)" = project ]; then echo touched >> b.txt; fi\n');
  const e1 = await room.syncTask(t.id).then(() => '', (e) => String(e.message));
  check(/취소하지 못/.test(e1) && t.mergeLeft === true && (await G.merging(t.worktree)), 'a merge left in a task folder is said and remembered', e1.slice(0, 300));
  const e2 = await room.syncTask(t.id).then(() => '', (e) => String(e.message));
  check(/아직 남아/.test(e2) && t.mergeLeft === true && t.status === 'done' && !t.stage, 'while it can not go, the folder is not used', e2.slice(0, 200));
  rmSync(hook);
  writeFileSync(path.join(t.worktree, 'b.txt'), 'project\n');
  const e3 = await room.syncTask(t.id).then(() => '', (e) => String(e.message));
  check(/꺼져 있어서 반영하지 않았어요/.test(e3) && !/취소하지 못/.test(e3) && !t.mergeLeft && !(await G.merging(t.worktree)), 'once the file is free it is taken back and the sync runs', e3.slice(0, 200));
  await room.dispose();
}

/** A push sends the branch that is open, whatever push.default says about the others. */
async function pushes(): Promise<void> {
  const dir = path.join(base, 'push', 'proj');
  const remote = path.join(base, 'push', 'remote.git');
  mkdirSync(remote, { recursive: true });
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  repo(dir, { 'a.txt': '1\n' });
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'switch', '-qc', 'other');
  git(dir, 'push', '-q', '-u', 'origin', 'other');
  const commit = (text: string) => (writeFileSync(path.join(dir, 'a.txt'), text), git(dir, 'commit', '-qam', text), git(dir, 'rev-parse', 'HEAD'));
  const at = (b: string) => git(remote, 'rev-parse', b);
  const otherWas = at('other');
  git(dir, 'switch', '-q', 'main');
  const plain = commit('plain');
  git(dir, 'tag', '-a', 'v-local', '-m', 'not for others yet');
  git(dir, 'config', 'push.followTags', 'true');
  await push(dir);
  check(at('main') === plain, "a push with git's own defaults goes to the upstream");
  check(git(remote, 'tag') === '', 'and only the branch goes, not the tags on it', git(remote, 'tag'));
  git(dir, 'switch', '-q', 'other');
  commit('unfinished work on other');
  git(dir, 'switch', '-q', 'main');
  const mine = commit('ready');
  git(dir, 'config', 'push.default', 'matching');
  await push(dir);
  check(at('main') === mine && at('other') === otherWas, 'with push.default=matching only the open branch is pushed', `other ${at('other') === otherWas ? 'unchanged' : 'PUSHED'}`);
  const mine2 = commit('ready 2');
  git(dir, 'config', 'push.default', 'nothing');
  await push(dir).catch(() => undefined);
  check(at('main') === mine2, 'and with push.default=nothing it is pushed to its upstream');
  git(dir, 'config', '--unset', 'push.default');

  // A fork: taken in from upstream, pushed to origin.
  const upstream = path.join(base, 'push', 'upstream.git');
  git(remote, 'clone', '-q', '--bare', remote, upstream);
  git(dir, 'remote', 'add', 'upstream', upstream);
  git(dir, 'fetch', '-q', 'upstream');
  git(dir, 'branch', '-q', '--set-upstream-to=upstream/main', 'main');
  git(dir, 'config', 'remote.pushDefault', 'origin');
  const upWas = git(upstream, 'rev-parse', 'main');
  const mine3 = commit('for my fork');
  await push(dir);
  check(at('main') === mine3 && git(upstream, 'rev-parse', 'main') === upWas, "the user's own push remote (a fork) is kept");
  git(dir, 'config', '--unset', 'remote.pushDefault');

  // A branch whose upstream has another name: pushing would change that other branch, so it is refused and explained.
  git(dir, 'switch', '-qc', 'feature', '--track', 'origin/main');
  commit('feature work');
  const e = await push(dir).then(() => '', (x) => String(x.message));
  check(/feature/.test(e) && /origin\/main/.test(e) && at('main') === mine3, 'a branch that follows another one is not pushed over it', e.slice(0, 300));
  git(dir, 'config', 'push.default', 'current');
  await push(dir);
  check(at('feature') === git(dir, 'rev-parse', 'HEAD') && at('main') === mine3, 'with push.default=current it is pushed under its own name');
  git(dir, 'config', '--unset', 'push.default');
  git(dir, 'switch', '-qc', 'local', '--track', 'feature');
  await push(dir);
  check(at('local') === git(dir, 'rev-parse', 'HEAD'), 'a branch that follows a local one goes to origin under its own name');
}

/** The update of a git copy, against a local remote: work that began while it pulled and built is not cut off. */
async function gitUpdate(): Promise<void> {
  const remote = path.join(base, 'update', 'remote.git');
  const seed = path.join(base, 'update', 'seed');
  const copy = path.join(base, 'update', 'app');
  mkdirSync(path.join(seed, 'scripts'), { recursive: true });
  repo(seed, { 'version.txt': '1\n', 'package.json': '{"name":"x","version":"1.0.0"}\n', 'scripts/build.mjs': "import { appendFileSync } from 'node:fs';\nappendFileSync('builds.txt', 'built\\n');\n", '.gitignore': 'builds.txt\n' });
  git(seed, 'clone', '-q', '--bare', seed, remote);
  git(seed, 'remote', 'add', 'origin', remote);
  git(seed, 'clone', '-q', remote, copy);
  const release = (v: string) => (writeFileSync(path.join(seed, 'version.txt'), v), git(seed, 'commit', '-qam', `v${v.trim()}`), git(seed, 'push', '-q', 'origin', 'main'));
  const builds = () => (existsSync(path.join(copy, 'builds.txt')) ? readFileSync(path.join(copy, 'builds.txt'), 'utf8').split('\n').filter(Boolean).length : 0);
  const up = new Updater(copy, () => undefined);
  let stopped = 0;
  const stop = async () => void stopped++;
  release('2\n');
  const [r1, twice] = await Promise.all([up.apply(stop, () => undefined), up.apply(stop, () => undefined).then(() => '', (e) => String(e.message))]);
  check(/이미 업데이트 중/.test(twice), 'asked twice at once it is applied once', twice);
  check(r1.kind === 'restart' && builds() === 1 && stopped === 0, 'a git copy is pulled, built and restarted', JSON.stringify(r1));

  release('3\n');
  let calls = 0;
  const busyAfter = (n: number) => () => {
    if (++calls > n) throw new Error('작업이 돌기 시작했어요');
  };
  const e1 = await up.apply(stop, busyAfter(0)).then(() => '', (e) => String(e.message));
  check(/작업이 돌기/.test(e1) && builds() === 1 && up.info.unfinished === true, 'work that began during the pull stops it before the build', `${e1} builds=${builds()}`);
  calls = 0;
  const e2 = await up.apply(stop, busyAfter(1)).then(() => '', (e) => String(e.message));
  check(/작업이 돌기/.test(e2) && builds() === 2 && up.info.unfinished === true && up.info.error === e2, 'work that began during the build holds the restart back', `${e2} builds=${builds()}`);
  await up.check();
  check(up.info.behind === 0 && up.info.unfinished === true, 'the panel still offers to finish it');
  const r2 = await up.apply(stop, () => undefined);
  check(r2.kind === 'restart' && !up.info.unfinished && readFileSync(path.join(copy, 'version.txt'), 'utf8').trim() === '3', 'applying again finishes and restarts', JSON.stringify(r2));
  check((await up.apply(stop, () => undefined)).kind === 'none', 'and then there is nothing left to do');
}

/** A merge that would write over files git doesn't keep, and changes the user was not asked about yet. */
async function overwrites(): Promise<void> {
  const dir = path.join(base, 'over', 'proj');
  repo(dir, { 'a.txt': 'base\n', '.gitignore': 'local.env\nsame.txt\n' });
  const room = new Room({
    projectDir: dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a' },
    worktreeRoot: path.join(base, 'over', 'wt'),
    createDriver: (p, cwd) =>
      driver(p, cwd, async (_prompt, at) => {
        writeFileSync(path.join(at, 'local.env'), 'TASK=1\n');
        writeFileSync(path.join(at, 'same.txt'), 'same\n');
        git(at, 'add', '-f', 'local.env', 'same.txt');
        return '했어요';
      }),
    onEvent: () => undefined,
  });
  await room.init();
  const t = (await room.createTask('b', '설정 추가', 'user'))!;
  await until(() => t.status === 'done', 'task done');
  writeFileSync(path.join(dir, 'local.env'), 'MINE=1\n');
  writeFileSync(path.join(dir, 'same.txt'), 'same\n');
  const at = git(dir, 'rev-parse', 'HEAD');
  const e1 = await room.mergeTask(t.id).then(() => undefined, (e) => e);
  check(/local\.env/.test(e1?.message ?? '') && !/same\.txt/.test(e1.message) && readFileSync(path.join(dir, 'local.env'), 'utf8') === 'MINE=1\n' && git(dir, 'rev-parse', 'HEAD') === at && t.status === 'done', "a merge that would write over an ignored file stops and names it", String(e1?.message).slice(0, 160));
  renameSync(path.join(dir, 'local.env'), path.join(dir, 'mine.env'));

  // Agreed to lose one file; a second change came while the question was up.
  const edit = (f: string, text: string) => writeFileSync(path.join(t.worktree, f), text);
  edit('one.txt', '1\n');
  const e2 = await room.mergeTask(t.id).then(() => undefined, (e) => e);
  edit('two.txt', '2\n');
  const e3 = await room.mergeTask(t.id, { dropUncommitted: true }).then(() => undefined, (e) => e);
  edit('one.txt', 'more\n');
  const e4 = await room.mergeTask(t.id, { dropUncommitted: true }).then(() => undefined, (e) => e);
  check(/one\.txt/.test(e2?.message) && e3?.code === 'UNCOMMITTED' && /two\.txt/.test(e3.message) && !/one\.txt/.test(e3.message), 'agreeing to lose one change does not cover another made meanwhile', String(e3?.message).slice(0, 160));
  check(e4?.code === 'UNCOMMITTED' && /one\.txt/.test(e4.message) && (t.status as string) === 'done', 'nor the same file changed again', String(e4?.message).slice(0, 160));
  await room.mergeTask(t.id, { dropUncommitted: true });
  check((t.status as string) === 'merged' && readFileSync(path.join(dir, 'local.env'), 'utf8') === 'TASK=1\n', 'once every change was asked about it merges');
  await room.dispose();
}

/** A merge that runs out of time while git writes the files, and one that was through by then. */
async function slowMerge(): Promise<void> {
  const make = (name: string) => {
    const dir = path.join(base, 'slow', name);
    repo(dir, { 'a.txt': 'a\n', '.gitattributes': '*.txt filter=slow\n' });
    git(dir, 'checkout', '-qb', 'ai-de/t');
    writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    git(dir, 'commit', '-qam', 'task');
    git(dir, 'checkout', '-q', 'main');
    writeFileSync(path.join(dir, 'other.md'), 'x\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'project moves');
    return dir;
  };
  const cut = make('cut');
  git(cut, 'config', 'filter.slow.smudge', "sh -c 'sleep 60 && cat'");
  // (So long because the time limit itself comes late on a busy computer: after 12 s the merge was done before it.)
  // Without this (and with a ";" above), a git whose filter is stopped a moment before itself may still finish the merge.
  git(cut, 'config', 'filter.slow.required', 'true');
  // Required means both ways: git reads the file again when it was written in the same moment as the index.
  git(cut, 'config', 'filter.slow.clean', 'cat');
  // Another program has the lock open until some seconds after git was stopped, as a virus scanner may: Windows doesn't
  // delete it then.
  const lock = path.join(cut, '.git', 'index.lock');
  const go = path.join(base, 'slow', 'let-go');
  const hold = `'ready'; while (-not (Test-Path '${go}')) { if (-not $f) { try { $f = [IO.File]::Open('${lock}', 'Open', 'Read', 'ReadWrite'); 'held' } catch { } }; Start-Sleep -Milliseconds 20 }`;
  const holder = spawn(programPath('powershell'), ['-NoProfile', '-Command', hold], { windowsHide: true });
  let said = '';
  const limit = 6000;
  holder.stdout.on('data', (d) => {
    // Counted from when it has the lock: what comes before the merge takes several seconds on a busy computer.
    if (!said.includes('held') && (said + d).includes('held')) setTimeout(() => writeFileSync(go, ''), limit + 1500);
    said += d;
  });
  await until(() => said.includes('ready'), 'the other program', 90_000);
  const r1 = await G.mergeBranch(cut, 'ai-de/t', 'merge it', limit);
  writeFileSync(go, '');
  check(!r1.ok && said.includes('held') && !existsSync(lock) && /초 안에/.test(r1.output), 'a merge stopped by the time limit leaves no lock, even one another program had open', `${JSON.stringify(r1).slice(0, 160)} ${said.replace(/\s+/g, ' ')}`);
  // The git on most PCs' PATH, and the app's own, is a small program that starts the real one: that one is stopped too.
  if (process.platform === 'win32') {
    const small = path.join(base, 'slow', 'small', 'git.exe');
    mkdirSync(path.dirname(small), { recursive: true });
    const real = programPath('git');
    writeFileSync(`${small}.cs`, `class P { static int Main() { string l = System.Environment.CommandLine; int at = l[0] == '"' ? l.IndexOf('"', 1) + 1 : l.IndexOf(' '); var p = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(@"${real}", l.Substring(at).TrimStart()) { UseShellExecute = false }); p.WaitForExit(); return p.ExitCode; } }`);
    execFileSync(path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), ['/nologo', `/out:${small}`, `${small}.cs`], { stdio: 'ignore' });
    const mark = path.join(base, 'slow', 'went-on').replace(/\\/g, '/');
    // It leaves a mark again and again for a minute: stopping it takes some seconds itself on a busy computer.
    git(cut, 'config', 'alias.slow', `!for i in $(seq 200); do echo x > '${mark}'; sleep 0.3; done`);
    const r = await run(small, ['slow'], cut, 5000);
    const ran = existsSync(mark);
    rmSync(mark, { force: true });
    await sleep(2500);
    check(!!r.killed && ran && !existsSync(mark), 'what a git program started is stopped with it', `${ran} ${JSON.stringify(r).slice(0, 160)}`);
  }
  const late = make('late');
  const hook = path.join(late, '.git', 'hooks', 'post-merge');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nsleep 5\n');
  const r2 = await G.mergeBranch(late, 'ai-de/t', 'merge it', 2500);
  check(r2.ok && git(late, 'log', '-1', '--format=%s') === 'merge it' && !existsSync(path.join(late, '.git', 'MERGE_HEAD')), 'one that was merged by then counts as merged', JSON.stringify(r2).slice(0, 160));
}

/** An answer that was cut off, a run still stopping, a project that is a folder in its repository, a submodule's edits. */
async function unfinished(): Promise<void> {
  const top = path.join(base, 'unfin', 'proj');
  const lib = path.join(base, 'unfin', 'lib');
  repo(lib, { 'l.txt': 'lib\n' });
  repo(top, { 'a.txt': 'base\n' });
  mkdirSync(path.join(top, 'packages', 'app'), { recursive: true });
  writeFileSync(path.join(top, 'packages', 'app', 'x.ts'), '1\n');
  git(top, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.replace(/\\/g, '/'), 'packages/app/lib');
  git(top, 'config', '-f', '.gitmodules', 'submodule.packages/app/lib.ignore', 'dirty');
  git(top, 'add', '-A');
  git(top, 'commit', '-qm', 'app');
  const dir = path.join(top, 'packages', 'app');
  const runs: string[] = [];
  let stopReason = 'end_turn';
  let hold: Promise<void> | undefined;
  let open: (() => void) | undefined;
  const room = new Room({
    projectDir: dir,
    profiles,
    settings: { mode: 'parallel', leaderId: 'a', hooks: { copy: [], setup: '', dev: '', postMerge: '', check: 'if (-not (Test-Path x.ts)) { exit 1 }' } },
    worktreeRoot: path.join(base, 'unfin', 'wt'),
    createDriver: (p, cwd) => ({
      ...driver(p, cwd, async () => ''),
      prompt: async (_t: string, ev: DriverEvents) => {
        runs.push(cwd);
        await hold;
        writeFileSync(path.join(cwd, `new${runs.length}.ts`), 'half {\n');
        ev.onText('여기까지');
        return { stopReason };
      },
    }),
    onEvent: () => undefined,
  });
  await room.init();
  stopReason = 'max_tokens';
  const t = (await room.createTask('b', '길게 만들기', 'user'))!;
  await until(() => t.status !== 'running' && t.status !== 'queued', 'cut run ends');
  check(t.status === 'failed' && /출력 한도/.test(t.error ?? '') && git(t.worktree, 'rev-parse', 'HEAD') === t.baseCommit, 'a task whose answer was cut off is not done, and nothing is committed', `${t.status} ${t.error}`);
  check(t.sub === 'packages/app' && runs[0] === path.join(t.worktree, 'packages', 'app') && existsSync(path.join(runs[0], 'new1.ts')), "the agent works in the project's own folder of the copy", runs[0]);

  // Stopped, and told to go on while the first run is still closing.
  stopReason = 'end_turn';
  hold = new Promise<void>((r) => (open = r));
  await room.followUpTask(t.id, '이어서 해');
  await until(() => runs.length === 2, 'second run');
  await room.cancelTask(t.id);
  const again = room.followUpTask(t.id, '다시 이어서 해');
  await sleep(300);
  check(runs.length === 2, 'a follow-up waits for the stopped run to end');
  hold = undefined;
  open!();
  await again;
  await until(() => t.status === 'done' && runs.length === 3, 'third run done');
  check(git(t.worktree, 'log', '--format=%s', `${t.baseCommit}..HEAD`).split('\n').length === 1 && /new3/.test(git(t.worktree, 'show', '--stat', '--format=')), 'and then runs on its own');

  // An edit in a submodule that is set to be left out of git status.
  git(t.worktree, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
  writeFileSync(path.join(t.worktree, 'packages', 'app', 'lib', 'l.txt'), 'mine\n');
  const e = await room.mergeTask(t.id).then(() => undefined, (x) => x);
  check(e?.code === 'UNCOMMITTED' && /lib/.test(e.message), "an edit in a submodule stops the merge, the check runs in the project's folder", String(e?.message).slice(0, 200));
  await room.updateSettings({ hooks: { copy: [], setup: '', dev: '', postMerge: '', check: 'if (-not (Test-Path x.ts) -or (Get-Location).Path -ne $env:AI_DE_TASK_DIR) { exit 1 }' } });
  await room.mergeTask(t.id, { dropUncommitted: true });
  check((t.status as string) === 'merged' && t.check?.ok === true, 'the check of just the commit runs in the corresponding project subfolder with its own AI_DE_TASK_DIR');

  // The change list and a commit of a folder inside a repository.
  writeFileSync(path.join(dir, 'x.ts'), '2\n');
  writeFileSync(path.join(top, 'a.txt'), 'beside\n');
  const st = await gitStatus(dir);
  const files = st.files.map((f) => f.path).join();
  await commitFiles(dir, 'from the folder', ['x.ts']);
  check(files === 'x.ts' && git(top, 'show', '--name-only', '--format=%s') === 'from the folder\n\npackages/app/x.ts' && git(top, 'status', '--porcelain') === 'M a.txt', "git status shows the folder's own changes, and they can be committed", files);
  await room.dispose();
}

/** A folder whose own git settings start programs: asked about once, and again when they change. */
async function gitPrograms(): Promise<void> {
  const dir = path.join(base, 'programs', 'proj');
  const data = path.join(base, 'programs', 'data');
  const ran = path.join(base, 'programs', 'ran').replace(/\\/g, '/');
  mkdirSync(data, { recursive: true });
  repo(dir, { 'a.txt': 'a\n', '.gitattributes': '*.txt filter=x\n*.bin filter=lfs\n' });
  const lib = path.join(base, 'programs', 'lib');
  repo(lib, { 'l.txt': 'lib\n' });
  git(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.replace(/\\/g, '/'), 'lib');
  git(dir, 'commit', '-qm', 'lib');
  git(dir, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f');
  git(dir, 'config', 'filter.lfs.process', 'git-lfs filter-process');
  git(dir, 'config', 'core.fsmonitor', 'true');
  check((await repoPrograms(dir)).length === 0, "Git LFS and git's own watcher are nothing to ask about");
  git(dir, 'config', '--unset', 'core.fsmonitor');
  git(dir, 'config', 'filter.x.clean', `sh -c 'echo x >> ${ran}; cat'`);
  git(path.join(dir, 'lib'), 'config', 'core.fsmonitor', `sh -c 'echo x >> ${ran}; exit 1'`);
  const list = (await repoPrograms(dir)).map((p) => p.key).join();
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  rmSync(ran, { force: true });
  const app = new App(data, () => undefined);
  const e1 = await app.openProject(dir).then(() => undefined, (e) => e);
  check(e1?.code === 'GIT_PROGRAMS' && /filter\.x\.clean/.test(e1.message) && list === 'filter.x.clean,lib: core.fsmonitor' && !existsSync(ran) && !app.state().room, 'a folder whose git settings start programs is not opened unasked, and none ran', `${list} ${existsSync(ran)}`);
  git(dir, 'config', 'diff.external', 'other.exe');
  const e2 = await app.openProject(dir, true).then(() => undefined, (e) => e);
  check(e2?.code === 'GIT_PROGRAMS' && /other\.exe/.test(e2.message), 'a yes counts for the programs that were shown', String(e2?.message).slice(0, 80));
  await app.openProject(dir, true);
  check(!!app.state().room, 'and opens the folder once they are');
  await app.shutdown();
  const next = new App(data, () => undefined);
  await next.openProject(dir);
  check(!!next.state().room, 'the answer is kept');
  await next.shutdown();
  // A config from before this question: its folders are taken as they are, once.
  const config = path.join(data, 'config.json');
  const { trustedRepos: _, ...old } = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify(old));
  const upgraded = new App(data, () => undefined);
  await upgraded.openProject(dir);
  git(dir, 'config', 'filter.x.clean', 'changed.exe');
  await upgraded.shutdown();
  const later = new App(data, () => undefined);
  const e3 = await later.openProject(dir).then(() => undefined, (e) => e);
  check(e3?.code === 'GIT_PROGRAMS' && /changed\.exe/.test(e3.message), 'a folder opened before the update opens as before, until its programs change', String(e3?.message ?? e3).slice(0, 80));
  await later.shutdown();
}

/** Plugin manifests with the wrong kind of value in them: named as wrong, and the window still gets its state. */
async function badPlugins(): Promise<void> {
  const data = path.join(base, 'bad', 'data');
  const put = (id: string, m: Record<string, unknown>) => {
    mkdirSync(path.join(data, 'plugins', id), { recursive: true });
    writeFileSync(path.join(data, 'plugins', id, 'ai-de-plugin.json'), JSON.stringify({ id, name: id, ...m }));
  };
  put('p1', { mcpServers: [{ name: 's', command: 'node', args: { a: 1 } }, { name: 'ok', command: 'node', args: ['x.js'] }] });
  put('p2', { mcpServers: [{ name: 's', command: ['node'], env: { A: 1 } }], agents: [{ id: 'z', name: { x: 1 } }, 5] });
  put('p3', { name: { a: 1 }, version: 3, description: ['x'], mcpServers: [null], commands: [null] });
  const app = new App(data, () => undefined);
  const list = JSON.parse(JSON.stringify(app.state().plugins)) as { id: string; name: string; error?: string; mcpServers: { name: string }[]; agents: unknown[]; version?: string; description?: string }[];
  const by = (id: string) => list.find((p) => p.id === id)!;
  check(/MCP/.test(by('p1').error ?? '') && by('p1').mcpServers.map((s) => s.name).join() === 'ok', 'a server with wrong arguments is left out and named', by('p1').error);
  check(/에이전트/.test(by('p2').error ?? '') && !by('p2').agents.length && !by('p2').mcpServers.length, 'so is an agent', by('p2').error);
  check(by('p3').name === 'p3' && by('p3').version === undefined && by('p3').description === undefined, 'a name that is no text is not shown');
  await app.shutdown();
}

/** Which terminals an update asks about: those with a command running, not those waiting at the prompt. */
async function terminals(): Promise<void> {
  setAppRoot(process.cwd());
  const dir = path.join(base, 'terms');
  mkdirSync(dir, { recursive: true });
  const t = new Terminals(dir, () => undefined);
  const wait: Record<string, string> = { powershell: 'ping -n 60 127.0.0.1', cmd: 'ping -n 60 127.0.0.1', bash: 'sleep 60' };
  const open = await Promise.all(t.shells().filter((s) => wait[s.id]).map((s) => t.open(dir, s.id, 80, 24)));
  const names = async () => (await t.running()).map((x) => x.shell).sort().join();
  // Started up, with whatever their profiles run: at the prompt several looks in a row.
  let idle = await names();
  for (let i = 0, quiet = 0; i < 60 && quiet < 5; i++) {
    await sleep(500);
    idle = await names();
    quiet = idle ? 0 : quiet + 1;
  }
  for (const x of open) t.input(x.id, `${wait[x.shell]}\r`);
  const all = open.map((x) => x.shell).sort().join();
  let busy = await names();
  for (let i = 0; i < 40 && busy !== all; i++) {
    await sleep(500);
    busy = await names();
  }
  check(open.length >= 2 && idle === '' && busy === all, 'a terminal counts as busy while a command runs in it, not at its prompt', `prompt: ${idle || 'none'}, command: ${busy} of ${all}`);
  // Over the 1MB the terminal host takes at a time.
  for (const x of open) t.input(x.id, '가😀'.repeat(250_000));
  await sleep(1500);
  const alive = open.filter((x) => x.alive).length;
  check(alive === open.length, 'a paste of over 1MB does not end the terminal', `${alive} of ${open.length}`);
  await t.closeAll();
}

/** A command that leaves a program running, which holds its output: the answer, the time limit and 중단 don't wait for that. */
async function leftRunning(): Promise<void> {
  const dir = path.join(base, 'left');
  mkdirSync(dir, { recursive: true });
  // It prints all the time, as a server does, and ends by itself long after anything here.
  writeFileSync(path.join(dir, 'left.mjs'), `import { appendFileSync, writeFileSync } from 'node:fs';
const f = process.argv[2];
writeFileSync(f + '.pid', String(process.pid));
setInterval(() => { console.log('tick'); appendFileSync(f, '.'); }, 100);
setTimeout(() => process.exit(0), 90000);`);
  const leave = (name: string) => `Start-Process -NoNewWindow node -ArgumentList 'left.mjs','${name}'; while (-not (Test-Path ${name}.pid)) { Start-Sleep -Milliseconds 50 }; 'started'`;
  const size = (name: string) => (existsSync(path.join(dir, name)) ? statSync(path.join(dir, name)).size : 0);
  const ctx = (signal = new AbortController().signal) => ({ cwd: dir, canWrite: true, ask: async () => true, signal }) as unknown as Parameters<typeof runTool>[2];
  const timed = async <T>(what: Promise<T>) => {
    const t = Date.now();
    const r = await what;
    return { r, ms: Date.now() - t };
  };
  const ac = new AbortController();
  const stop = until(() => existsSync(path.join(dir, 'c.pid')), 'the command to stop').then(() => ac.abort());
  const [tool, hook, stopped, late] = await Promise.all([
    timed(runTool('run_command', { command: leave('a'), timeout_sec: 60 }, ctx())),
    timed(runHook(leave('b'), dir, { timeoutMs: 60_000 })),
    timed(runTool('run_command', { command: `${leave('c')}; Start-Sleep 80`, timeout_sec: 85 }, ctx(ac.signal))),
    timed(runHook(`${leave('d')}; Start-Sleep 80`, dir, { timeoutMs: 12_000 })),
  ]);
  await stop;
  const said = [tool, hook, stopped, late].map((x) => `${x.ms}ms ${JSON.stringify(x.r).slice(0, 160)}`).join(' | ');
  check(tool.r.ok && hook.r.ok && Math.max(tool.ms, hook.ms) < 45_000, 'a command that leaves a program running is answered as it ends', said);
  check(/started/.test(tool.r.output) && /계속 돌고 있어/.test(tool.r.output) && /계속 돌고 있어요/.test(hook.r.output), 'and says that it runs on', said);
  check(!stopped.r.ok && !late.r.ok && Math.max(stopped.ms, late.ms) < 45_000, 'one that is stopped, or out of time, is answered then', said);
  const was = [size('a'), size('b')];
  await until(() => size('a') > was[0] + 5 && size('b') > was[1] + 5, 'the programs left to go on', 10_000).catch(() => undefined);
  check(size('a') > was[0] + 5 && size('b') > was[1] + 5, 'the program left behind goes on, also when it prints', `${was} → ${[size('a'), size('b')]}`);
  // The two others ended with their command: their numbers may be someone else's by now.
  for (const name of ['a', 'b'])
    try {
      process.kill(Number(readFileSync(path.join(dir, `${name}.pid`), 'utf8')));
    } catch {
      /* gone already */
    }
}

/** git's own settings show a Korean file name as numbers: here it is the name. */
async function koreanNames(): Promise<void> {
  const dir = path.join(base, 'korean');
  repo(dir, { '한글 이름.txt': 'a\n', '메모.md': 'a\n' });
  const from = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'config', 'core.quotepath', 'true');
  writeFileSync(path.join(dir, '메모.md'), 'b\n');
  writeFileSync(path.join(dir, '새 파일.txt'), 'c\n');
  const plain = git(dir, 'diff');
  const now = await G.workingDiff(dir);
  const seen = [`${now.diff}\n${now.status}`, (await G.git(dir, ['status', '--short'])).stdout];
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'more');
  seen.push(await G.diffRange(dir, from, 'HEAD'), await G.diffStat(dir, from, 'HEAD'));
  check(/\\3\d\d/.test(plain) && seen.every((x) => /메모\.md/.test(x) && /새 파일\.txt/.test(x) && !/\\\d{3}/.test(x)), 'Korean file names stay readable in changes, whatever git is set to', JSON.stringify(seen.map((x) => x.slice(0, 160))));
}

// They share nothing (each has its own folder), so they run at once; names on the command line pick some of them.
const sections = { restores, heldFile, starts, cleanUp, leftOut, manyNew, restoreOrder, atOnce, pluginLinks, keys, saves, deletedAgent, stuckMerge, foreignMerge, lateEdits, leftMerge, pushes, gitUpdate, overwrites, slowMerge, unfinished, gitPrograms, badPlugins, terminals, leftRunning, koreanNames };
const picked = process.argv.slice(2);
await Promise.all(Object.entries(sections).map(([name, run]) => (picked.length && !picked.includes(name) ? undefined : section(name, run))));
for (let i = 0; i < 5; i++) {
  try {
    rmSync(base, { recursive: true, force: true });
    break;
  } catch {
    await sleep(300);
  }
}
console.log(failures ? `\n${failures}개 실패` : '\n모두 통과');
process.exit(failures ? 1 : 0);
