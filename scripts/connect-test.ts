// Connecting AIs and GitHub: the provider list, installing agent programs (from a made-up npm registry on this computer
// and made-up installers), finding local model servers, and GitHub's login with a fake gh. Nothing goes to the
// internet and no real agent, account or git setting is touched. Usage: npx tsx scripts/connect-test.ts
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AcpDriver } from '../src/core/acp-driver';
import { listApiModels } from '../src/core/api-driver';
import { ALL_PRESETS, DEFAULT_PROFILES, PROFILE_UPGRADES, upgradeSavedProfiles } from '../src/core/presets';
import { cliProgram, missingProgram, resolveCommand, setAppRoot, setToolsDir, tooOld, which } from '../src/core/proc';
import { agentOf, chatModels, connectedProfile, providerOf, PROVIDERS, recommendModel, TOOL_COMMANDS, TOOLS, usesWay, withProfile, type ToolId } from '../src/core/providers';
import { Room } from '../src/core/room';
import type { AgentProfile } from '../src/core/types';
import { GitHub, githubStatus, type GitHubLogin } from '../src/server/github';
import { push } from '../src/server/gitops';
import { findLocalServers, Tools, type InstallInfo } from '../src/server/tools';
import { buildFakeGh, fakeNpm } from './fakes';

let failures = 0;
function check(ok: boolean, what: string, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` — ${detail.slice(0, 500)}` : ''}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: () => boolean, ms = 30000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) if (what()) return true;
  return what();
}
const thrown = (fn: () => unknown): string => {
  try {
    fn();
    return '';
  } catch (e: any) {
    return String(e?.message ?? e);
  }
};

const base = path.join(os.tmpdir(), 'ai-de-connect-test');
rmSync(base, { recursive: true, force: true });
mkdirSync(base, { recursive: true });
// Everything the installers and git would write to is scratch.
const home = path.join(base, 'home');
for (const d of ['AppData/Local', 'AppData/Roaming']) mkdirSync(path.join(home, d), { recursive: true });
Object.assign(process.env, { USERPROFILE: home, HOME: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), APPDATA: path.join(home, 'AppData', 'Roaming'), GIT_CONFIG_GLOBAL: path.join(base, 'gitconfig') });
writeFileSync(path.join(base, 'gitconfig'), '');
for (const k of ['GH_TOKEN', 'GITHUB_TOKEN']) delete process.env[k];

// ---------------------------------------------------------------- the list of AIs
const of = (id: string) => PROVIDERS.find((p) => p.id === id)!;
const way = (id: string, kind: string) => of(id).ways.find((w) => w.kind === kind)!;
{
  check(PROVIDERS.filter((p) => !p.more).map((p) => p.id).join() === 'claude,gpt,gemini,grok,deepseek,kimi,local', 'the first list has Claude, GPT, Gemini, Grok, DeepSeek, Kimi and a local AI');
  const account = PROVIDERS.filter((p) => p.ways.some((w) => w.kind === 'cli'));
  check(account.map((p) => p.id).join() === 'claude,gpt,gemini,grok,kimi,qwen' && account.every((p) => p.ways[0].kind === 'cli' && p.ways.at(-1)!.kind === 'api'), "where the maker has a program, that is the first way and the API the last", account.map((p) => `${p.id}: ${p.ways.map((w) => w.kind)}`).join(' / '));
  check(account.every((p) => p.ways.some((w) => w.kind === 'app') === (p.id !== 'gemini')), "between them, the app's own copy, where npm has one");
  const cli = account.flatMap((p) => p.ways).filter((w) => w.kind !== 'api');
  check(cli.every((w) => w.tool === 'agy' || (TOOL_COMMANDS[w.connection.command!]?.id === w.tool && !!TOOL_COMMANDS[w.connection.command!].app === (w.kind === 'app'))), 'each runs the program it installs');
  check(cli.every((w) => w.connection.modes?.advisor && w.connection.modes.leader && w.connection.modes.worker), "each account way sets a mode for every role: the agent's own settings may say never to ask", JSON.stringify(cli.map((w) => w.connection.modes)));
  const api = PROVIDERS.flatMap((p) => p.ways).filter((w) => w.kind === 'api');
  check(api.every((w) => w.keyUrl?.startsWith('https://') && w.connection.baseUrl?.startsWith('https://') && !!w.connection.apiKeyRef), 'each API way has a page to make a key, an address and a name for the key');
  check(new Set(api.map((w) => w.connection.apiKeyRef)).size === api.length, 'no two APIs share a key');

  const pick = (id: string, ids: string[]) => recommendModel(ids, way(id, 'api').prefer);
  check(pick('gpt', ['gpt-4o', 'gpt-5.2', 'gpt-6-mini', 'gpt-6', 'gpt-image-2', 'gpt-realtime-3', 'o3']) === 'gpt-6', 'the newest main GPT is picked, not a small, image or voice one');
  check(pick('grok', ['grok-3', 'grok-4', 'grok-4.5', 'grok-imagine-2']) === 'grok-4.5' && pick('kimi', ['kimi-k2.5', 'kimi-k3', 'kimi-latest']) === 'kimi-k3' && pick('deepseek', ['deepseek-v4-pro', 'deepseek-flash']) === 'deepseek-flash', 'Grok, Kimi and DeepSeek get a model of theirs');
  check(pick('gemini', ['gemini-embedding-1', 'gemini-2.5-pro', 'gemini-3-pro', 'gemini-4-flash']) === 'gemini-3-pro' && pick('claude', ['claude-haiku-5-5', 'claude-opus-5-5']) === 'claude-opus-5-5', 'so do Gemini and Claude');
  check(pick('claude', ['claude-opus-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5']) === 'claude-opus-5-6', 'the newest Opus is picked, whichever that is');
  check(pick('claude', ['claude-opus-4-20250514', 'claude-opus-4-1-20250805', 'claude-opus-4-6']) === 'claude-opus-4-6' && pick('qwen', ['qwen-plus-2025-07-28', 'qwen3.6-plus', 'qwen3-coder-plus-2025-09-23']) === 'qwen3.6-plus', 'a date in a name is not its version');
  check(pick('openrouter', ['a/b', 'c/d']) === undefined && chatModels(['x', 'text-embedding-3', 'whisper-1']).join() === 'x', 'nothing known: the user picks, out of the chat models');

  const gpt = connectedProfile([], of('gpt'), way('gpt', 'cli'));
  check(gpt.id === 'gpt' && gpt.enabled && gpt.command === '$codex' && gpt.modes?.advisor === 'read-only', 'connecting an AI makes its agent, on', JSON.stringify(gpt));
  const copy = connectedProfile([gpt], of('gpt'), way('gpt', 'app'));
  check(copy.command === '$codex-app' && copy.modes?.advisor === 'read-only' && usesWay(copy, way('gpt', 'app')) && !usesWay(copy, way('gpt', 'cli')) && !usesWay(gpt, way('gpt', 'app')), "the app's own copy is another way, with the same modes", JSON.stringify(copy));
  const mine: AgentProfile = { ...structuredClone(DEFAULT_PROFILES[0]), enabled: false, name: '클로드', model: 'opus', instructions: '짧게' };
  const again = connectedProfile([mine], of('claude'), way('claude', 'cli'));
  check(JSON.stringify(again) === JSON.stringify({ ...mine, enabled: true }), 'one that is there already is only switched on');
  const toApi = connectedProfile([mine], of('claude'), way('claude', 'api'), { model: 'claude-opus-5-5' });
  check(toApi.id === 'claude' && toApi.name === '클로드' && toApi.instructions === '짧게' && toApi.driver === 'api' && toApi.command === undefined && toApi.modes === undefined && toApi.model === 'claude-opus-5-5', 'another way changes how it connects, not its name or instructions', JSON.stringify(toApi));
  check(withProfile([mine], toApi).length === 1 && withProfile([mine], gpt).length === 2, 'the list gets it in place, or at the end');
  const codex = { ...ALL_PRESETS.find((p) => p.id === 'codex')!, enabled: true };
  const apiGpt = ALL_PRESETS.find((p) => p.id === 'gpt')!;
  const nowCli = connectedProfile([apiGpt], of('gpt'), way('gpt', 'cli'));
  check(nowCli.id === 'gpt' && nowCli.driver === 'acp' && nowCli.name === 'GPT', 'the "GPT (API)" agent connected through the CLI is called GPT', nowCli.name);
  check(connectedProfile([apiGpt], of('gpt'), way('gpt', 'api')).name === 'GPT (API)' && connectedProfile([{ ...apiGpt, name: '내 GPT' }], of('gpt'), way('gpt', 'cli')).name === '내 GPT', 'through the API it keeps that name, and a name of the user\'s own stays');
  const saved = upgradeSavedProfiles([{ ...nowCli, name: 'GPT (API)' }, apiGpt], [...PROFILE_UPGRADES]).profiles;
  check(saved[0].name === 'GPT' && saved[1].name === 'GPT (API)', 'one saved under the wrong name by 0.9.0 is put right', saved.map((p) => p.name).join());
  const wrong = PROVIDERS.flatMap((v) => v.ways.filter((w) => providerOf(connectedProfile([], v, w)) !== v).map((w) => `${v.id}/${w.kind}`));
  check(!wrong.length && !providerOf({ ...codex, command: 'my-bot.exe' }), 'each connected agent is known as its own AI (its picture), and one of the user\'s making as none', wrong.join(' '));
  check(agentOf([codex], of('gpt'))?.id === 'codex' && usesWay(codex, way('gpt', 'cli')) && connectedProfile([codex], of('gpt'), way('gpt', 'cli')).id === 'codex', 'a Codex agent from before counts as GPT');
  check(usesWay({ ...DEFAULT_PROFILES[1], command: 'C:\\x\\agy.exe' }, way('gemini', 'cli')) && usesWay({ ...toApi, apiFormat: 'openai', baseUrl: 'http://localhost:1234/v1' }, way('local', 'local')), 'agy elsewhere and a local server at another port are known');
}

// ---------------------------------------------------------------- the app's own copies, from npm
// Only the programs this test makes are found: this PC may have the real ones.
const realPath = process.env.PATH;
process.env.PATH = [path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32'), path.dirname(process.execPath)].join(';');
const toolsDir = path.join(base, 'tools');
setToolsDir(toolsDir);
const CODEX = TOOLS.codex.npm!.pkg;
const say = (v: string) => ({ version: v, bin: { 'codex-acp': 'dist/index.js' }, files: { 'dist/index.js': `console.log('codex ${v}', process.argv.slice(2).join(' '))\n` } });
const packages: Record<string, unknown> = { [CODEX]: say('1.0.0') };
const slow = { delay: 0 };
const npm = await fakeNpm(packages, slow);
process.env.npm_config_registry = npm.url;
const seen: InstallInfo[] = [];
const agyLog = path.join(base, 'agy-installer.txt');
// What each maker's installer does here.
const scripts: Partial<Record<ToolId, string>> = {
  agy: `Set-Content -LiteralPath '${agyLog}' ran; New-Item -ItemType Directory -Force "$env:LOCALAPPDATA\\agy\\bin" | Out-Null; Copy-Item "$env:SystemRoot\\System32\\where.exe" "$env:LOCALAPPDATA\\agy\\bin\\agy.exe"`,
};
const tools = new Tools(toolsDir, (i) => seen.push(i), (id) => scripts[id] ?? `throw 'no installer for ${id}'`);
const ended = (id: ToolId, n = 1) => until(() => seen.filter((i) => i.tool === id && i.state !== 'running').length >= n, 90000);
const last = () => seen.at(-1)!;
{
  const not = ['$codex', '$codex-app'].map((c) => thrown(() => resolveCommand(c)));
  check(!tools.list().codex.cli && !tools.list().codex.app && not.every((t) => /Codex.*AI 연결/.test(t)) && not[0] !== not[1], 'before it is installed, running Codex says where to install it', not.join(' / '));
  tools.install('codex', true);
  tools.install('codex', true);
  const other = thrown(() => tools.install('codex'));
  check(seen.length === 1 && seen[0].state === 'running' && /앱 전용으로 설치하는 중/.test(other), 'asked twice, it installs once; asked the other way meanwhile, it says so', other);
  await ended('codex');
  check(last().state === 'done' && last().app === true && tools.list().codex.app === '1.0.0' && !tools.list().codex.cli, "the app's own Codex is installed from npm", JSON.stringify(last()));
  process.env.Codex_Path = 'C:\\elsewhere\\codex.exe';
  const rc = resolveCommand('$codex-app', ['a b']);
  delete process.env.Codex_Path;
  check(!Object.keys(rc.env).some((k) => k.toUpperCase() === 'CODEX_PATH'), 'it runs its own Codex, whatever the PC names');
  check(rc.file === process.execPath && execFileSync(rc.file, rc.args, { encoding: 'utf8' }).trim() === 'codex 1.0.0 a b', 'and runs with the app\'s own Node', rc.args.join(' '));
  const files = readdirSync(path.join(toolsDir, 'codex'));
  check(files.length === 2 && !existsSync(path.dirname(path.dirname(path.join(toolsDir, 'codex', files.find((f) => f !== 'current.json')!, 'x'))) + '\\.npm-cache') && !readdirSync(path.join(toolsDir, 'codex', files.find((f) => f !== 'current.json')!)).includes('.npm-cache'), 'the download is not kept', files.join());
  check(!existsSync(path.join(home, 'AppData', 'Local', 'npm-cache', '_cacache')), "nor left in the user's npm cache");

  packages[CODEX] = say('1.1.0');
  tools.install('codex', true);
  await ended('codex', 2);
  check(tools.list().codex.app === '1.1.0' && existsSync(rc.args[0]), 'installing again updates it, and an agent running from the old copy keeps its files', JSON.stringify(last()));
  mkdirSync(path.join(toolsDir, 'kimi', 'vcutoff'), { recursive: true });
  await tools.sweep();
  check(tools.list().codex.app === '1.1.0' && readdirSync(path.join(toolsDir, 'codex')).length === 2 && !existsSync(path.join(toolsDir, 'kimi', 'vcutoff')), 'the next start removes the old copy, and one cut off half way');

  packages[CODEX] = { ...say('1.2.0'), bin: undefined };
  tools.install('codex', true);
  await ended('codex', 3);
  check(last().state === 'failed' && tools.list().codex.app === '1.1.0', 'an update that fails leaves the one that works', JSON.stringify(last()));

  packages[CODEX] = say('1.3.0');
  slow.delay = 20000;
  tools.install('codex', true);
  await until(() => npm.hits.some((h) => h.includes('1.3.0')));
  const t0 = Date.now();
  await tools.cancel('codex');
  await ended('codex', 4);
  check(last().state === 'cancelled' && Date.now() - t0 < 10000 && tools.list().codex.app === '1.1.0' && readdirSync(path.join(toolsDir, 'codex')).length === 2, 'stopped half way, nothing of it stays', `${JSON.stringify(last())} ${readdirSync(path.join(toolsDir, 'codex')).join()}`);
  slow.delay = 0;

  tools.install('grok', true);
  await ended('grok');
  check(last().state === 'failed' && !tools.list().grok.app && /404|not found/i.test(last().error ?? ''), "a package that isn't there says so", last().error);
  process.env.npm_config_registry = 'http://127.0.0.1:9/';
  process.env.npm_config_fetch_retries = '0';
  tools.install('kimi', true);
  await ended('kimi');
  check(last().state === 'failed' && /인터넷 연결/.test(last().error ?? ''), 'no connection is told in plain words', last().error);
  check(/설치하는 프로그램이 아니/.test(thrown(() => tools.install('../x' as ToolId))) && /설치하는 프로그램이 아니/.test(thrown(() => tools.install('constructor' as ToolId))) && /설치하는 프로그램이 아니/.test(thrown(() => tools.install('agy', true))), 'only programs on the list are installed');
  // The app's own git: a bash.exe in usr\bin, and none in bin that would put ls and grep on PATH.
  const git = path.join(base, 'mingit');
  for (const f of ['cmd\\git.exe', 'usr\\bin\\bash.exe']) {
    mkdirSync(path.dirname(path.join(git, f)), { recursive: true });
    writeFileSync(path.join(git, f), '');
  }
  mkdirSync(path.join(toolsDir, 'kimi', 'v1'), { recursive: true });
  writeFileSync(path.join(toolsDir, 'kimi', 'v1', 'main.mjs'), '');
  writeFileSync(path.join(toolsDir, 'kimi', 'current.json'), JSON.stringify({ dir: 'v1', entry: 'main.mjs', version: '1.0.0' }));
  const pathWas = process.env.PATH;
  process.env.PATH = path.join(git, 'cmd') + ';' + pathWas;
  const first = (c: string) => Object.entries(resolveCommand(c).env).find(([k]) => k.toUpperCase() === 'PATH')?.[1]?.split(';')[0];
  const [kimi, codex] = [first('$kimi-app'), first('$codex-app')];
  mkdirSync(path.join(git, 'bin'));
  writeFileSync(path.join(git, 'bin', 'bash.exe'), '');
  check(kimi === path.join(git, 'usr', 'bin') && codex === path.join(git, 'cmd') && first('$kimi-app') === path.join(git, 'cmd'), "Kimi Code finds ls and grep in the app's own git; a full Git Bash brings them itself", `${kimi} / ${codex} / ${first('$kimi-app')}`);
  process.env.PATH = pathWas;
}

// ---------------------------------------------------------------- the makers' programs on this PC, with their installers
if (process.platform === 'win32') {
  // Stand-ins that say a version, as `claude --version` does.
  const exe = (name: string, v: string) => {
    const f = path.join(base, `${name}-${v}.exe`);
    writeFileSync(`${f}.cs`, `class P { static void Main() { System.Console.WriteLine("${v} (${name})"); } }`);
    execFileSync(path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), ['/nologo', `/out:${f}`, `${f}.cs`], { stdio: 'ignore' });
    return f;
  };
  const min = TOOLS.claude.min!;
  const [older, newer] = [exe('claude', '2.1.304'), exe('claude', '2.1.1000')];
  const at = path.join(home, '.local', 'bin', 'claude.exe');
  mkdirSync(path.dirname(at), { recursive: true });
  copyFileSync(older, at);
  const old = (await tools.look()).claude;
  const said = await tooOld('$claude');
  check(old.cli && old.version === '2.1.304' && old.old === true && !!said?.includes('2.1.304') && said.includes(min) && /AI 연결/.test(said), 'a Claude Code too old for the app is told, with the version it needs', `${JSON.stringify(old)} ${said}`);
  const driver = new AcpDriver({ ...DEFAULT_PROFILES[0] }, base, () => undefined);
  const start = await driver.start().then(() => '', (e) => e.message);
  await driver.dispose();
  check(start === said, 'and it is not started', start);
  scripts.claude = `Copy-Item -Force '${older}' '${at}'`;
  tools.install('claude');
  await ended('claude');
  check(last().state === 'failed' && /2\.1\.304/.test(last().error ?? ''), 'an installer that leaves the old one has failed', last().error);
  scripts.claude = `Copy-Item -Force '${newer}' '${at}'`;
  tools.install('claude');
  await ended('claude', 2);
  const now = tools.list().claude;
  check(last().state === 'done' && !last().app && now.version === '2.1.1000' && !now.old && !now.app && !(await tooOld('$claude')), 'the installer run again updates it (1000 is newer than 327)', JSON.stringify([last(), now]));
  const rc = resolveCommand('$claude', [], { X: '1' });
  check(rc.file === process.execPath && /claude-agent-acp[\\/]dist[\\/]index\.js$/.test(rc.args[0]) && rc.env.CLAUDE_CODE_EXECUTABLE === at && rc.set?.CLAUDE_CODE_EXECUTABLE === at && rc.env.X === '1', "Claude Code on this PC runs through the app's adapter", `${rc.args[0]} ${rc.env.CLAUDE_CODE_EXECUTABLE}`);
  check(resolveCommand('$claude', [], { CLAUDE_CODE_EXECUTABLE: 'C:\\mine.exe' }).env.CLAUDE_CODE_EXECUTABLE === 'C:\\mine.exe', "the agent's own setting of it wins");

  const bin = path.join(base, 'onpath');
  mkdirSync(bin);
  copyFileSync(exe('codex-cli', '0.200.0'), path.join(bin, 'codex.exe'));
  process.env.PATH = `${process.env.PATH};${bin}`;
  const cx = resolveCommand('$codex');
  check((await tools.look()).codex.version === '0.200.0' && cx.env.CODEX_PATH === path.join(bin, 'codex.exe') && /codex-acp\.mjs$/.test(cx.args[0]) && existsSync(cx.args[0]), 'a Codex elsewhere on PATH is used, through its adapter', `${cx.args[0]} ${cx.env.CODEX_PATH}`);
  check(!cx.shell && (await tooOld('$codex')) === undefined, 'and one new enough is started');

  // npm's own command file on PATH, as npm writes it.
  const npmBin = path.join(base, 'npm-global');
  const pkg = path.join(npmBin, 'node_modules', '@anthropic-ai', 'claude-code');
  mkdirSync(pkg, { recursive: true });
  const cmdShim = createRequire(path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'package.json'))('cmd-shim');
  copyFileSync(newer, path.join(pkg, 'claude.exe'));
  writeFileSync(path.join(pkg, 'cli.js'), '#!/usr/bin/env node\nconsole.log("2.0.1 (Claude Code)");\n');
  const away = `${at}.away`;
  renameSync(at, away);
  const before = process.env.PATH;
  process.env.PATH = `${before};${npmBin}`;
  for (const [file, version] of [['claude.exe', '2.1.1000'], ['cli.js', '2.0.1']]) {
    await cmdShim(path.join(pkg, file), path.join(npmBin, 'claude'));
    const t = (await tools.look()).claude;
    check(resolveCommand('$claude').env.CLAUDE_CODE_EXECUTABLE === path.join(pkg, file) && t.version === version && !!t.old === (version === '2.0.1'), `a Claude Code installed with npm is found behind its command file (${file})`, `${resolveCommand('$claude').env.CLAUDE_CODE_EXECUTABLE} ${JSON.stringify(t)}`);
  }
  process.env.PATH = '.';
  const near = which('package.json');
  process.env.PATH = before;
  check(near === undefined && existsSync('package.json'), 'a "." on PATH does not make a file of the open folder a program', near);
  renameSync(away, at);

  // The old Python Kimi CLI has the same name on PATH.
  copyFileSync(exe('kimi', '1.52.0'), path.join(bin, 'kimi.exe'));
  const legacy = (await tools.look()).kimi;
  const kimiAt = path.join(home, '.kimi-code', 'bin', 'kimi.exe');
  mkdirSync(path.dirname(kimiAt), { recursive: true });
  copyFileSync(exe('kimi', '2.10.1'), kimiAt);
  check(legacy.old === true && !(await tools.look()).kimi.old && resolveCommand('$kimi', ['acp']).file === kimiAt, "the old Python Kimi CLI is not taken for Kimi Code", JSON.stringify(legacy));

  // Qwen Code is a .cmd that starts the program beside it: an update changes only that one.
  const qwenAt = path.join(home, 'AppData', 'Local', 'qwen-code', 'bin', 'qwen.cmd');
  mkdirSync(path.dirname(qwenAt), { recursive: true });
  const says = path.join(path.dirname(qwenAt), 'version.txt');
  writeFileSync(qwenAt, '@type "%~dp0version.txt"\r\n');
  writeFileSync(says, '0.20.0\r\n');
  const oldQwen = (await tools.look()).qwen;
  writeFileSync(says, '0.31.1\r\n');
  const byHand = (await tools.look()).qwen;
  check(oldQwen.version === '0.20.0' && byHand.version === '0.31.1' && !byHand.old, 'so is one the user made outside the app', JSON.stringify([oldQwen, byHand]));
  writeFileSync(says, '0.20.0\r\n');
  scripts.qwen = `Set-Content -Path '${says}' -Value '0.31.0'`;
  tools.install('qwen');
  await ended('qwen');
  check(oldQwen.old === true && last().state === 'done' && tools.list().qwen.version === '0.31.0' && !(await tooOld('$qwen')), 'an update behind a .cmd that stays the same is seen', JSON.stringify([oldQwen, last(), tools.list().qwen]));
  // Stopped while the app asks the new program for its version, after the installer itself is through.
  const asked = path.join(path.dirname(qwenAt), 'asked.txt');
  scripts.qwen = `Set-Content -Path '${qwenAt}' -Value '@echo 1 > "%~dp0asked.txt"','@ping -n 4 127.0.0.1 >nul','@type "%~dp0version.txt"'`;
  tools.install('qwen');
  await until(() => existsSync(asked), 30000);
  await tools.cancel('qwen');
  await ended('qwen', 2);
  check(last().state === 'cancelled', 'stopped at the very end of an install, it is not taken for done', JSON.stringify(last()));
  writeFileSync(qwenAt, '@type "%~dp0version.txt"\r\n');
  await tools.look();
  const qw = resolveCommand('$qwen', ['--acp'], { QWEN_CODE_SYSTEM_DEFAULTS_PATH: 'C:\\mine.json' });
  const rules = JSON.parse(readFileSync(qw.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH!, 'utf8'));
  check(qw.plain?.file === qwenAt && ['Edit', 'WriteFile', 'NotebookEdit'].every((x) => rules.permissions.ask.includes(x)), "Qwen Code starts with the app's rule to ask before edits, which an advisor's role rests on", JSON.stringify([qw.plain, rules]));

  const grok = path.join(home, '.grok', 'bin', 'grok.exe');
  mkdirSync(path.dirname(grok), { recursive: true });
  writeFileSync(grok, '');
  check(resolveCommand('$grok', ['agent', 'stdio']).file === grok && resolveCommand('$grok', ['agent', 'stdio']).args.join(' ') === 'agent stdio', "Grok Build is run as it is where xAI's installer puts it");

  const gone = missingProgram('Gemini', resolveCommand(DEFAULT_PROFILES[1].command!, ['acp']));
  check(/AI 연결.*Gemini/.test(gone ?? ''), 'without agy, Gemini says where to install it', gone);
  tools.install('agy');
  await ended('agy');
  check(last().state === 'done' && existsSync(agyLog) && cliProgram('agy')?.toLowerCase() === path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe').toLowerCase(), "agy's installer runs, and agy is found where it puts it", JSON.stringify(last()));
  const bad: InstallInfo[] = [];
  const other = new Tools(toolsDir, (i) => bad.push(i), () => `throw 'The remote name could not be resolved'`);
  other.install('agy');
  await until(() => bad.at(-1)?.state !== 'running', 60000);
  check(bad.at(-1)?.state === 'failed' && /인터넷 연결/.test(bad.at(-1)?.error ?? '') && bad.at(-1)!.error!.includes(`irm ${TOOLS.agy.installer} | iex`), 'its failure is told, with how to do it by hand', JSON.stringify(bad.at(-1)));
}
npm.close();
process.env.PATH = realPath;

// ---------------------------------------------------------------- models on this computer, and wrong keys
{
  const serve = (body: string, status = 200) =>
    new Promise<http.Server>((r) => {
      const s = http.createServer((_, res) => ((res.statusCode = status), res.end(body)));
      s.listen(0, '127.0.0.1', () => r(s));
    });
  const url = (s: http.Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
  const up = await serve(JSON.stringify({ data: [{ id: 'qwen3:8b' }, { id: 'nomic-embed-text' }] }));
  const wrong = await serve('{"error":{"code":400,"message":"Please pass a valid API key"}}', 400);
  const found = await findLocalServers([
    { id: 'ollama', name: 'Ollama', baseUrl: url(up), site: '' },
    { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:9/v1', site: '' },
  ]);
  check(found.length === 1 && found[0].id === 'ollama' && found[0].models.join() === 'qwen3:8b', 'a running model server is found with its chat models', JSON.stringify(found));
  const said = await listApiModels({ driver: 'api', apiFormat: 'openai', baseUrl: url(wrong) } as AgentProfile, 'x').then(() => '', (e) => e.message);
  check(/API 키가 없거나 틀렸어요/.test(said), 'a wrong key answered with 400 is told as a wrong key', said);
  up.close();
  wrong.close();
}

// ---------------------------------------------------------------- the first AI connected edits
{
  const proj = path.join(base, 'proj');
  mkdirSync(proj);
  const room = new Room({ projectDir: proj, dataDir: path.join(base, 'room'), profiles: [], getSecret: async () => undefined, emit: () => undefined, persist: () => undefined } as any);
  const a = { ...DEFAULT_PROFILES[0], id: 'a', enabled: true };
  await room.updateProfiles([a]);
  check(room.snapshot().settings.executorIds.join() === 'a', 'connected with the project already open, the first AI may edit');
  await room.updateProfiles([a, { ...a, id: 'b' }]);
  check(room.snapshot().settings.executorIds.join() === 'a', 'the second only gives opinions');
  room.updateSettings({ executorIds: [] });
  await room.updateProfiles([{ ...a, enabled: false }]);
  await room.updateProfiles([a]);
  check(room.snapshot().settings.executorIds.length === 0, "the user's own choice stays when it is switched off and on");
  await room.dispose();
}

// ---------------------------------------------------------------- GitHub
if (process.platform === 'win32') {
  const bin = path.join(base, 'bin');
  const gh = path.join(base, 'gh');
  mkdirSync(gh, { recursive: true });
  buildFakeGh(bin);
  process.env.FAKE_GH = gh;
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin};${oldPath}`;
  const states: (GitHubLogin | undefined)[] = [];
  const g = new GitHub((s) => states.push(s));
  const at = (s: GitHubLogin['state']) => until(() => g.current?.state === s);
  check(JSON.stringify(await githubStatus()) === '{"gh":true}', 'gh is there, no one is logged in');
  g.start();
  check((await at('code')) && g.current?.code === 'ABCD-1234' && g.current.url === 'https://github.com/login/device', 'the one-time code and its page come up', JSON.stringify(g.current));
  const calls = () => readFileSync(path.join(gh, 'calls.txt'), 'utf8');
  check(/auth login --hostname github\.com --git-protocol https --web --skip-ssh-key/.test(calls()), 'through gh\'s own login');
  g.start();
  check((calls().match(/auth login/g) ?? []).length === 1, 'asked again while it waits, it stays one login');
  writeFileSync(path.join(gh, 'answer'), 'no');
  check((await at('failed')) && /access_denied/.test(g.current?.error ?? '') && !/ABCD/.test(g.current?.error ?? ''), 'refused on the page: it says so', JSON.stringify(g.current));
  g.start();
  await at('code');
  await g.cancel();
  await sleep(200);
  check(g.current === undefined && states.at(-1) === undefined, 'cancelled, nothing is left');
  g.start();
  await at('code');
  writeFileSync(path.join(gh, 'answer'), 'ok');
  await at('done');
  const cfg = readFileSync(path.join(base, 'gitconfig'), 'utf8');
  check(g.current?.login === 'octo-tester' && /name = 테스트 사용자/.test(cfg) && /email = 1234\+octo-tester@users\.noreply\.github\.com/.test(cfg), 'logged in, git gets the commit name and GitHub\'s private address', `${JSON.stringify(g.current)} ${cfg}`);
  writeFileSync(path.join(base, 'gitconfig'), '[user]\n\tname = Mine\n\temail = me@example.com\n');
  g.start();
  await at('code');
  writeFileSync(path.join(gh, 'answer'), 'ok');
  await at('done');
  check(/Mine/.test(readFileSync(path.join(base, 'gitconfig'), 'utf8')) && !g.current?.identity, 'a name git already has stays');
  check((await githubStatus()).login === 'octo-tester', 'the account shows as logged in');

  // A push with the app's own git uses gh's login; with the user's git it doesn't. The app's git here is a stand-in that
  // notes its arguments and passes them on.
  const real = execFileSync('where.exe', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0];
  const inst = path.join(base, 'inst');
  const own = path.join(inst, 'runtime', 'git', 'cmd');
  mkdirSync(own, { recursive: true });
  mkdirSync(path.join(inst, 'app'));
  writeFileSync(path.join(inst, 'runtime', 'node.exe'), '');
  const src = path.join(base, 'git.cs');
  writeFileSync(
    src,
    `using System; using System.IO; using System.Diagnostics; using System.Text; class P { static int Main(string[] a) {
  File.AppendAllText(@"${path.join(base, 'git-calls.txt')}", string.Join(" ", a) + "\\n");
  var sb = new StringBuilder(); foreach (string x in a) sb.Append(" \\"" + x.Replace("\\"", "\\\\\\"") + "\\"");
  var p = Process.Start(new ProcessStartInfo(@"${real}", sb.ToString()) { UseShellExecute = false }); p.WaitForExit(); return p.ExitCode; } }`,
  );
  execFileSync(path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), ['/nologo', '/codepage:65001', `/out:${path.join(own, 'git.exe')}`, src], { stdio: 'ignore' });
  const remote = path.join(base, 'remote.git');
  const repo = path.join(base, 'repo');
  const git = (...a: string[]) => execFileSync(real, ['-C', repo, ...a], { encoding: 'utf8', stdio: 'pipe' });
  execFileSync(real, ['init', '-q', '--bare', remote]);
  execFileSync(real, ['init', '-q', '-b', 'main', repo]);
  git('remote', 'add', 'origin', remote);
  git('commit', '-q', '--allow-empty', '-m', 'x');
  const pushes = () => (existsSync(path.join(base, 'git-calls.txt')) ? readFileSync(path.join(base, 'git-calls.txt'), 'utf8') : '').split('\n').filter((l) => /\bpush\b/.test(l));
  await push(repo);
  check(pushes().length === 0, "the user's own git pushes with its own settings");
  setAppRoot(path.join(inst, 'app'));
  process.env.PATH = `${own};${process.env.PATH}`;
  git('commit', '-q', '--allow-empty', '-m', 'y');
  await push(repo);
  const cred = `credential.https://github.com.helper=!"${bin.replace(/\\/g, '/')}/gh.exe" auth git-credential`;
  check(pushes().at(-1)?.includes(`-c credential.https://github.com.helper= -c ${cred} push`) === true && git('ls-remote', 'origin').includes(git('rev-parse', 'HEAD').trim()), "the app's git pushes to GitHub with gh's login", pushes().join(' | '));
  rmSync(path.join(gh, 'in.txt'));
  git('commit', '-q', '--allow-empty', '-m', 'z');
  await push(repo);
  check(!pushes().at(-1)?.includes('credential'), 'not logged in to gh, it keeps its own way');
  process.env.PATH = oldPath;
}

console.log(failures ? `${failures} FAILED` : 'ALL PASS');
process.exit(failures ? 1 : 0);
