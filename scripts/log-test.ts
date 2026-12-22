// The app's log, the notice after a run that ended badly, and 문제 알리기: what is written, and what never is. Runs the
// built server on scratch data with faults put into it; the only agent is scripts/fake-acp.mjs, so no AI is asked.
// Usage: npm run test:log   (builds first)
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PROFILES } from '../src/core/presets';
import { AppLog, hideFolder, hideSecrets } from '../src/server/log';

let failures = 0;
function check(ok: boolean, what: string, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail && !ok ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const base = mkdtempSync(path.join(os.tmpdir(), 'ai-de-log-test-'));

// ---------------------------------------------------------------- what is hidden

const home = 'C:\\Users\\tester';
const known = 'zQ9-made-up-value-77';
const gone: [string, RegExp][] = [
  ['key sk-ant-api03-AAAAbbbbCCCCdddd1234 end', /AAAA/],
  ['Authorization: Bearer abcdefghijkl123456', /abcdefgh/],
  ['{"api_key":"abcd1234efgh"}', /abcd1234/],
  ['SOME_API_KEY=qwertyuiop123', /qwerty/],
  ['open https://auth.example.com/login?code=ABCDEF&state=xyz now', /ABCDEF|xyz/],
  ['GET /api/events?t=0123456789abcdef', /0123456789/],
  ['http://127.0.0.1:47615/#t=0123456789abcdef', /0123456789/],
  ['https://user:pa55word@github.com/x/y.git', /pa55word|user:/],
  [`Unexpected token '비', "비밀 글\" x" is not valid JSON`, /비밀/],
  ['ghp_abcdefghijklmnopqrstuvwxyz12 x', /abcdefghij/],
  ['fail for me.name+x@mail.example.com', /mail\.example/],
  [`the value ${known}`, /made-up/],
  ['C:\\Users\\tester\\a.txt c:/users/TESTER/b C:\\\\Users\\\\tester\\\\c', /tester/i],
];
const left = gone.filter(([s, re]) => re.test(hideSecrets(s, [known], home)));
const korean = 'at file:///C:/Users/%ED%99%8D%EA%B8%B8/app/server.js:1 C:\\Users\\홍길\\a C%3A%5CUsers%5C%ED%99%8D%EA%B8%B8%5Cb';
check(hideSecrets(korean, [], 'C:\\Users\\홍길') === 'at file:///~/app/server.js:1 ~\\a ~%5Cb', "the user's folder is found in addresses too", hideSecrets(korean, [], 'C:\\Users\\홍길'));
check(!left.length, `${gone.length} kinds of keys, addresses and names are taken out`, left.map(([s]) => hideSecrets(s, [known], home)).join(' | '));
const plain = ['codex-acp@0.5.1 @agentclientprotocol/x@1.2.3 @모두 tokens: 1234', 'C:\\Users\\tester2\\a', 'src/a.ts:42 오류: 파일이 없어요', 'https://example.com/a/b'];
check(plain.every((s) => hideSecrets(s, [known], home) === s), 'ordinary lines stay as they are', plain.map((s) => hideSecrets(s, [known], home)).join(' | '));
check(hideFolder('C:\\p\\app\\a.ts c:/p/app C:\\p\\app2', 'C:\\p\\app', '(P)') === '(P)\\a.ts (P) C:\\p\\app2', "the project's folder is named, one that only starts like it isn't");

// ---------------------------------------------------------------- the files

const cut = new AppLog(path.join(base, 'cut'));
cut.learn(known);
for (let n = 960; n < 1040; n += 3) cut.agent('a', 'x'.repeat(n - known.length) + known.repeat(3) + 'y'.repeat(3000)), cut.add('길이', 'x'.repeat(n) + known + 'y'.repeat(3000), 1000);
for (let n = 1960; n < 2040; n += 3) cut.agent('b', 'x'.repeat(n - known.length) + known + 'y'.repeat(n % 2 ? 0 : 3000));
const cutText = cut.tail(1000, 1e6) + cut.agentTail(1000, 1e6);
check(cutText.length > 50000 && !/zQ9/.test(cutText), "a key where a long line is cut doesn't stay in half", cutText.match(/.{20}zQ9.{10}/)?.[0]);

const small = new AppLog(path.join(base, 'files'));
mkdirSync(small.dir, { recursive: true });
for (const [f, mark] of [['app.log', 'newest'], ['app.1.log', 'older'], ['app.2.log', 'oldest']]) writeFileSync(path.join(small.dir, f), `${mark}\n${'x'.repeat(1100 * 1024)}\n`);
const full = new AppLog(path.join(base, 'files'));
full.add('시험', '넘긴 뒤의 줄');
full.flush();
const heads = ['app.log', 'app.1.log', 'app.2.log'].map((f) => readFileSync(path.join(full.dir, f), 'utf8').slice(0, 60));
check(/넘긴 뒤의 줄/.test(heads[0]) && /^newest/.test(heads[1]) && /^older/.test(heads[2]) && readdirSync(full.dir).length === 3, 'a full log moves on, and the oldest part is dropped', JSON.stringify(heads));
for (let i = 0; i < 1000; i++) full.add('반복', `${i}`), full.agent('a', `${i}`);
check(full.tail(5000, 1e6).split('[반복]').length - 1 === 301 && full.agentTail(5000, 1e6).split('[@a]').length - 1 === 120, 'something that repeats without end is cut off for the minute');
writeFileSync(path.join(base, 'nofolder'), 'a file where the folder should be');
const none = new AppLog(path.join(base, 'nofolder'));
none.add('시험', '못 적는 줄');
none.flush();
check(/1줄을 적지 못했어요/.test(none.gaps()), "a log that can't be written doesn't throw, and the report says so", none.gaps());

// ---------------------------------------------------------------- the server

const root = path.resolve(import.meta.dirname, '..');
const CHAT = '비밀-대화-문장-7431';
const FILE = '비밀-파일-내용-8652';
const KEY = 'made-up-key-value-5521';
const proj = path.join(base, 'proj');
mkdirSync(proj);
writeFileSync(path.join(proj, 'a.txt'), FILE);
/** Runs what is written to its file inside the server: that is how the faults get in. */
const poke = (file: string) => `data:text/javascript,${encodeURIComponent(`import fs from 'node:fs'; setInterval(() => { let s; try { s = fs.readFileSync(${JSON.stringify(file)}, 'utf8'); fs.unlinkSync(${JSON.stringify(file)}); } catch { return; } (0, eval)(s); }, 50).unref();`)}`;

interface Server {
  child: ChildProcess;
  data: string;
  code?: number | null;
  call(action: string, body?: object): Promise<any>;
  /** Runs code in the server. */
  run(js: string): void;
  ended(ms?: number): Promise<number | null | undefined>;
}
const all: Server[] = [];
async function start(data: string, o: { node?: string[]; wait?: boolean } = {}): Promise<Server> {
  mkdirSync(data, { recursive: true });
  const file = path.join(data, 'poke.js');
  const child = spawn(process.execPath, ['--import', poke(file), ...(o.node ?? []), 'dist/server.js', '--no-open', '--keep-alive', '--port', '0', '--project', proj], {
    cwd: root,
    env: { ...process.env, AI_DE_DATA_DIR: data, MADE_UP_API_KEY: KEY, GIT_CONFIG_GLOBAL: path.join(base, 'gitconfig') },
    stdio: 'ignore',
  });
  let info: { port: number; token: string; pid: number } | undefined;
  const s: Server = {
    child,
    data,
    call: async (action, body = {}) => {
      const r = await fetch(`http://127.0.0.1:${info!.port}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-de-token': info!.token }, body: JSON.stringify(body) });
      return r.json();
    },
    run: (js) => writeFileSync(file, js),
    ended: async (ms = 20000) => {
      for (const until = Date.now() + ms; s.code === undefined && Date.now() < until; ) await sleep(50);
      return s.code;
    },
  };
  all.push(s);
  child.on('exit', (code) => (s.code = code));
  for (let i = 0; o.wait !== false && i < 200 && s.code === undefined && !info; i++) {
    await sleep(50);
    try {
      const j = JSON.parse(readFileSync(path.join(data, 'server.json'), 'utf8'));
      if (j.pid === child.pid) info = j;
    } catch {
      /* not yet */
    }
  }
  return s;
}
const logs = (s: Server, f = 'app.log') => (existsSync(path.join(s.data, 'logs', f)) ? readFileSync(path.join(s.data, 'logs', f), 'utf8') : '');
const lastCrash = async (s: Server) => {
  const file = path.join(s.data, 'logs', 'crash.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
};
const quit = async (s: Server) => {
  s.run(`process.emit('SIGINT')`);
  return s.ended();
};

/** A run with work in it, ended as it should. */
async function ordinary(): Promise<void> {
  const data = path.join(base, 'ordinary');
  mkdirSync(data, { recursive: true });
  const profile = { ...DEFAULT_PROFILES.find((p) => p.id === 'claude')!, id: 'fake', name: 'Fake', enabled: true, command: '$node', args: [path.join(root, 'scripts', 'fake-acp.mjs'), 'ok'], model: '' };
  writeFileSync(path.join(data, 'config.json'), JSON.stringify({ profiles: [profile] }));
  const s = await start(data);
  // It answers before the project is open.
  for (let i = 0; i < 200 && !(await s.call('state')).result?.room; i++) await sleep(50);
  const posted = await s.call('room.post', { text: `@fake ${CHAT}` });
  for (let i = 0; i < 200 && !/@fake 끝/.test(logs(s)); i++) await sleep(50);
  await s.call('fs.read', { rel: 'a.txt' });
  const failed = await s.call('fs.read', { rel: 'no-such-file.txt' });
  await s.call('log.screen', { where: '채팅', text: `TypeError: boom\n at x (http://127.0.0.1/app.js?t=${'a1'.repeat(24)})` });
  await s.call('secrets.set', { name: 'TEST_KEY', value: 'another-made-up-secret-31' });
  await s.call('log.screen', { where: '채팅', text: `KEY ${KEY} another-made-up-secret-31` });
  s.run(`Promise.reject(new Error('stray rejection'))`);
  await sleep(300);
  const r = await s.call('report.make', { inAppWindow: true, browser: 'Mozilla/5.0 Edg/140.0.1.2' });
  const agents = String((await s.call('report.agents')).result?.text);
  const text = String(r.result?.text);
  const written = logs(s) + logs(s, 'agents.log');
  check(posted.ok && /\[차례\] @fake 시작/.test(written) && /\[차례\] @fake 끝 [\d.]+초/.test(written), "an agent's turn is noted, with how long it took", written.slice(-1500));
  check(!failed.ok && /\[동작\] fs\.read \d+ms 실패/.test(written) && !/\[동작\] fs\.read \d+ms\n/.test(written), 'a failed action is noted, reading a file without trouble is not');
  check(/\[화면\] 채팅: TypeError: boom/.test(written) && /\[오류\].*stray rejection/.test(written), 'errors of the window and stray rejections are noted');
  check(/켜는 중: Ai-De/.test(written) && /연결됨/.test(logs(s, 'agents.log')), 'the start is noted, and what the agent program says has its own file');
  const secret = [CHAT, FILE, KEY, 'another-made-up-secret-31', 'a1a1a1a1', JSON.parse(readFileSync(path.join(data, 'server.json'), 'utf8')).token];
  const leaks = secret.filter((x) => (written + text + agents).includes(x));
  check(!leaks.length, 'no chat, file contents, keys or tokens in the logs or the report', leaks.join(', '));
  check(/연결됨/.test(agents) && !/## 에이전트 로그/.test(text), "the agents' log comes only when asked for", agents);
  check(/WebView2 140\.0\.1\.2/.test(text) && /- @fake: \$node · 모델 기본 · 켜짐/.test(text) && /## 환경 점검/.test(text) && /## 최근 로그/.test(text), 'the report has versions, agents, the environment check and the log', text.slice(0, 1500));
  const names = [os.userInfo().username, proj].filter((x) => text.toLowerCase().includes(x.toLowerCase()));
  check(!names.length, "the report names neither the user's folder nor the project's", names.join(', '));
  check((await quit(s)) === 0 && !existsSync(path.join(data, 'logs', 'running.json')), 'ended as it should: no mark is left');
  const next = await start(data);
  check(!(await lastCrash(next)), 'and the next start says nothing');
  await quit(next);
}

/** Ends without a word (killed), then the notice, and its end. */
async function killed(): Promise<void> {
  const data = path.join(base, 'killed');
  const s = await start(data);
  await s.call('log.screen', { where: '시험', text: '꺼지기 직전' });
  // Written half a second later; longer on a busy computer.
  for (const end = Date.now() + 5000; !/꺼지기 직전/.test(logs(s)) && Date.now() < end; ) await sleep(50);
  s.child.kill();
  await s.ended();
  const next = await start(data);
  const c = await lastCrash(next);
  const text = String((await next.call('report.make')).result?.text);
  check(!!c && !c.why && Math.abs(Date.now() - c.at) < 60000 && /꺼지기 직전/.test(c.log), 'killed: the next start knows, with the log before it', JSON.stringify(c)?.slice(0, 300));
  check(/## 지난번 갑자기 꺼짐/.test(text) && /이유: 알 수 없음/.test(text), 'and the report has it');
  await next.call('crash.seen');
  await quit(next);
  const third = await start(data);
  check((await lastCrash(third))?.seen === true, 'once seen, it stays seen');
  await quit(third);
  // The app window broke while the server ended as usual.
  writeFileSync(path.join(data, 'logs', 'window-crash.txt'), 'WebView2 프로세스 문제: BrowserProcessExited');
  const fourth = await start(data);
  const w = await lastCrash(fourth);
  check(/앱 창이 멈춰서 닫혔어요: WebView2/.test(w?.why ?? '') && !w.seen && !existsSync(path.join(data, 'logs', 'window-crash.txt')), 'a window that broke is told too', JSON.stringify(w)?.slice(0, 200));
  await quit(fourth);
  // Windows started again since: no notice. And one from long ago is forgotten.
  const mark = path.join(data, 'logs', 'running.json');
  rmSync(path.join(data, 'logs', 'crash.json'));
  writeFileSync(mark, JSON.stringify({ pid: 1, started: 1000, version: '0' }));
  const before = new Date(Date.now() - os.uptime() * 1000 - 3600000);
  utimesSync(mark, before, before);
  const fifth = await start(data);
  check(!(await lastCrash(fifth)), 'the PC was turned off since: no notice');
  await quit(fifth);
}

async function threw(): Promise<void> {
  const data = path.join(base, 'threw');
  const s = await start(data);
  s.run(`setTimeout(() => { throw new Error('boom ${KEY}'); })`);
  const code = await s.ended();
  const next = await start(data);
  const c = await lastCrash(next);
  check(code === 1 && /처리되지 않은 예외: boom \(가림\)/.test(c?.why ?? '') && /\[치명\]/.test(logs(next)), 'an exception ends the app: the next start says which', JSON.stringify(c)?.slice(0, 300));
  await quit(next);
}

/** An error while it saves and closes: an ordinary end until then. */
async function threwLate(): Promise<void> {
  const data = path.join(base, 'late');
  const s = await start(data);
  s.run(`process.emit('SIGINT'); throw new Error('late boom')`);
  const code = await s.ended();
  const next = await start(data);
  check(code === 1 && /late boom/.test((await lastCrash(next))?.why ?? ''), 'an error on the way out is told too', `${code}`);
  await quit(next);
}

async function outOfMemory(): Promise<void> {
  const data = path.join(base, 'memory');
  const s = await start(data, { node: ['--max-old-space-size=80'] });
  s.run(`const a = []; for (;;) a.push(new Array(1000).fill(Math.random()).map(String));`);
  await s.ended(40000);
  const next = await start(data);
  const c = await lastCrash(next);
  check(s.code !== 0 && /memory/i.test(c?.why ?? ''), 'out of memory: the next start says so', JSON.stringify({ code: s.code, why: c?.why }));
  check(!existsSync(path.join(data, 'logs', 'fatal.json')), "and Node's own report isn't kept");
  await quit(next);
}

async function failedStart(): Promise<void> {
  const data = path.join(base, 'start');
  const s = await start(data, { node: ['--import', `data:text/javascript,import http from 'node:http'; http.createServer = () => { throw new Error('no server today'); };`], wait: false });
  const code = await s.ended();
  check(code === 1 && /\[치명\] 시작하지 못했어요: Error: no server today/.test(logs(s)), 'a start that fails is noted', `${code} ${logs(s).slice(0, 400)}`);
  const next = await start(data);
  check(/시작하지 못했어요: no server today/.test((await lastCrash(next))?.why ?? ''), 'and told at the next one');
  await quit(next);
}

/** Setup ends the app by force (installer/Common.cs, compiled here): not a crash. */
async function setup(): Promise<void> {
  if (process.platform !== 'win32') return;
  const data = path.join(base, 'setup');
  const install = path.join(base, 'install');
  mkdirSync(path.join(install, 'runtime'), { recursive: true });
  const src = path.join(base, 'stop.cs');
  writeFileSync(src, `class P { static int Main(string[] a) { return Common.StopNodeIn(a[0]); } }`);
  const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(csc, ['/nologo', '/codepage:65001', `/out:${path.join(base, 'stop.exe')}`, src, path.join(root, 'installer', 'Common.cs')], { stdio: 'ignore' });
  const node = path.join(install, 'runtime', 'node.exe');
  execFileSync(process.execPath, ['-e', `require('fs').copyFileSync(process.execPath, ${JSON.stringify(node)})`]);
  mkdirSync(data, { recursive: true });
  const child = spawn(node, ['dist/server.js', '--no-open', '--keep-alive', '--port', '0', '--project', proj], { cwd: root, env: { ...process.env, AI_DE_DATA_DIR: data }, stdio: 'ignore' });
  let ended = false;
  child.on('exit', () => (ended = true));
  const mark = path.join(data, 'logs', 'running.json');
  for (let i = 0; i < 200 && !existsSync(path.join(data, 'server.json')); i++) await sleep(50);
  const had = existsSync(mark);
  let n = 0;
  try {
    execFileSync(path.join(base, 'stop.exe'), [install], { env: { ...process.env, AI_DE_DATA_DIR: data } });
  } catch (e: any) {
    n = e.status;
  }
  for (let i = 0; i < 100 && !ended; i++) await sleep(50);
  check(had && n === 1 && ended && !existsSync(mark), 'setup stops the app: no mark is left, so no notice', JSON.stringify({ had, n, ended }));
}

try {
  const started = Date.now();
  await Promise.all([ordinary(), killed(), threw()]);
  await Promise.all([outOfMemory(), failedStart(), setup(), threwLate()]);
  const big = all.map((s) => path.join(s.data, 'logs', 'app.log')).filter((f) => existsSync(f) && statSync(f).size > 1024 * 1024);
  check(!big.length, `none of ${all.length} runs filled its log`, `${big.join(', ')} ${Date.now() - started}ms`);
} catch (e) {
  check(false, 'ran to the end', String((e as Error)?.stack ?? e));
} finally {
  for (const s of all) if (s.code === undefined) s.child.kill();
  await Promise.all(all.map((s) => s.ended(5000)));
  await sleep(300);
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failures ? `\n${failures}개 실패` : '\n모두 통과');
process.exit(failures ? 1 : 0);
