// Reads a shell command the way someone who is asked to allow it would: what it does in a few words, and what about it
// deserves a look. The app's own reading, next to what the agent says about its command. It goes by the words in the
// text, scripts written into it included, so it errs on the side of asking: a word that only looks like a deletion asks
// once more. No list of words is whole, so a program the app doesn't know (steps.ts) is told of too. It can't see into
// files the command runs, nor through a command that hides its words on purpose.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { oneLiner, programsIn, type Program, type Unknown } from './steps';
import { MAX_INPUT } from './tooldetail';
import type { PermissionFact } from './types';

export interface CommandReading {
  /** What it does, for an agent that doesn't say. */
  summary: string;
  /** A card's first line, after the agent's name: "파일을 지우려고 해요". */
  wants: string;
  /** What else there is to know about it: not again what the first line says. */
  facts: PermissionFact[];
  /** Asked every time, also while the agent may run commands without asking. The first one names the card. */
  careful: Careful[];
  /** What it runs that the app doesn't know: asked once, then not again until the answer ends. */
  unknown: string[];
}
export type Careful = 'wider' | 'delete' | 'discard' | 'send' | 'install' | 'network' | 'system' | 'secret' | 'outside' | 'hidden';

const WANTS: Record<Careful, string> = {
  wider: '평소보다 넓은 권한으로 명령을 실행하려고 해요',
  delete: '파일을 지우려고 해요',
  discard: 'git에서 되돌리기 어려운 일을 하려고 해요',
  send: '밖으로 내보내려고 해요',
  install: '프로그램이나 패키지를 설치하거나 지우려고 해요',
  network: '인터넷에 연결하려고 해요',
  system: 'PC 설정이나 켜져 있는 프로그램을 바꾸려고 해요',
  secret: '비밀번호나 키가 있을 수 있는 곳을 보려고 해요',
  outside: '작업 폴더 밖에 접근하려고 해요',
  hidden: '앱이 다 읽지 못하는 명령을 실행하려고 해요',
};

/** A command's name at a place where one can stand, or in quotes in a script (spawn("rm"), execSync('npm i')). */
const cmd = (names: string) => new RegExp(String.raw`(?:^|[\s;&|({\x60"'=@/\\])(?:${names})(?:\.exe|\.cmd)?(?=$|[\s;&|)}"'\x60,])`, 'im');

/**
 * A git command, told by its name and by what comes after it up to the command's end. Each command is read once: looking
 * for that end again from every word took seconds with a long text, and the whole app stood still meanwhile.
 */
function git(name: string, how: RegExp): { test(text: string): boolean } {
  const at = new RegExp(String.raw`\s${name}\b`, 'i');
  return {
    test(text) {
      for (const [one] of text.matchAll(/\bgit\b[^\n;&|]*/gi)) {
        const from = one.search(at);
        if (from >= 0 && how.test(one.slice(from))) return true;
      }
      return false;
    },
  };
}

/** `git checkout a.txt`, `git checkout HEAD~1 src`: files put back over the changes in them, where one name alone is a branch. */
function checksOutFiles(text: string, cwd: string): boolean {
  for (const [, rest] of text.matchAll(/\bgit\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?){0,20}checkout\b([^\n;&|]*)/gi)) {
    if (/\s(-b|-B|--orphan|--detach|-d)\b/.test(rest)) continue;
    const names = rest.split(/\s+/).map((x) => x.replace(/[)"'`]/g, '')).filter((x) => x && !/^-|[<>]/.test(x));
    if (names.length > 1 || (names[0] && (/\.[a-z]\w{0,4}$/i.test(names[0]) || existsSync(path.join(cwd, names[0]))))) return true;
  }
  return false;
}

/** Programs whose work is to put something on the internet, or on other computers. */
const DEPLOYS = new Set(
  'vercel netlify wrangler firebase flyctl fly heroku surge gh-pages railway ngrok localtunnel lt cloudflared aws gcloud gsutil az azcopy kubectl helm terraform tofu pulumi cdk sam serverless sls sst eas fastlane clasp rclone s3cmd ansible ansible-playbook twine vsce ovsx np semantic-release release-it'.split(' '),
);
/** A script or target that says so by its name; "build:release" is only a build. */
const DEPLOY_NAME = /^(?!build|compile)(.*[:._/-])?(deploy|release|publish|ship)([:._-].*)?$/i;

/** What about a program, by its name and what it is given, deserves a look. */
function careOf({ name, args }: Program): Careful | undefined {
  const plain = args.filter((a) => !a.startsWith('-'));
  if (DEPLOYS.has(name)) return args.length === 1 && /^(--?version|--?help|-[vh])$/i.test(args[0]) ? undefined : 'send';
  if (/^(npm|pnpm|yarn|bun)$/.test(name)) return plain.slice(0, 4).some((a) => DEPLOY_NAME.test(a)) ? 'send' : undefined;
  if (name === 'make') return plain.some((a) => DEPLOY_NAME.test(a)) ? 'send' : plain.some((a) => /^(un)?install$/.test(a)) ? 'install' : undefined;
  // Whatever else these do changes what is installed.
  if (/^(pip3?|conda|winget|choco|scoop|gem|composer|brew|apt|apt-get)$/.test(name))
    return !plain.length || /^(list|show|freeze|check|search|info|outdated|view|config|help|env|cache|debug|index|validate|depends|export|source|status|bucket|leaves|deps)$/.test(plain[0]) ? undefined : 'install';
  if (name === 'truncate') return 'delete';
  if (name === 'kill-port' || name === 'fkill' || (name === 'spps' && !args.some((a) => a.startsWith('$')))) return 'system';
  // All of the environment, where keys are often kept.
  if (name === 'printenv' || ((name === 'env' || name === 'set') && !args.length) || (/^(export|declare)$/.test(name) && /^-[px]+$/.test(args.join()))) return 'secret';
  if (/^(get-childitem|gci|dir|ls|get-item|gi)$/.test(name) && args.some((a) => /^env:[\\/]?\*?$/i.test(a))) return 'secret';
  if (args.some((a) => (/(^|[\\/])[\w-]{2,}\.(key|keystore|jks|ppk)$/i.test(a) && !/^(event|item|this|props|entry|obj|object|data|node)\.key$/.test(a)))) return 'secret';
  return undefined;
}

const RULES: { is: Careful; text: string; on: { test(text: string): boolean }[] }[] = [
  {
    is: 'delete',
    text: '파일을 지워요',
    on: [
      cmd(String.raw`rm|rmdir|del|erase|rd|ri|unlink|shred|rimraf|remove-item|clear-content|clear-recyclebin|sdelete`),
      /\bfind\b[^\n|;]{0,400}\s-delete\b/i,
      /\brobocopy\b[^\n]{0,400}\s\/(mir|purge|mov)/i,
      /\brsync\b[^\n]{0,400}--delete/i,
      /\b(rmtree|rmSync|rmdirSync|unlinkSync|removedirs)\b|\bos\.(remove|unlink|rmdir)\b|\bfs(\.promises)?\.(rm|rmdir|unlink)\b|\.unlink\(|\b(File|Directory)\]?::Delete\b|\.Delete\(/,
      // cmd takes its options without a space; `: > file` empties one.
      /(^|[\s;&|("'])(del|erase|rd|rmdir)\/[a-z](?=[\/\s]|$)/im,
      /(^|[;&|(\n])[^\S\n]*:[^\S\n]*>[^&]|(^\s*|;[^\S\n]*|&&[^\S\n]*)>(?![>&=(])[^\S\n]*[\w."'$~\/\\]/,
    ],
  },
  {
    is: 'discard',
    text: 'git에서 수정한 내용을 버리거나 기록을 바꿔요',
    on: [
      /\bgit\b[^\n;&|]{0,400}\s(clean|restore|rebase|filter-branch|filter-repo|update-ref|gc|prune)\b/i,
      /\bgit\b[^\n;&|]{0,400}\sreset\b/i,
      git('checkout', /\s--(\s|$)|\s\.(\s|$)|\s-f\b|--force/i),
      git('checkout', /\s-B\b|--(ours|theirs)\b/),
      git('switch', /--discard-changes|--force|\s-[fC]\b/),
      git('branch', /\s(-[DdMC]|--delete|-f|--force)\b/),
      git('tag', /\s(-[df]|--delete|--force)\b/),
      // What was changed goes out of the files; `pop` brings it back.
      /\bgit\s+(-\S+\s+([^-\s]\S*\s+)?){0,20}stash\b(?!\s+(list|show|pop|apply)\b)/i,
      git('commit', /--amend/),
      git('read-tree', /--reset\b|\s-u\b/),
      git('checkout-index', /\s-\w*f|--force\b/),
      /\bgit\b[^\n;&|]{0,400}\s(stash\s+(drop|clear)|worktree\s+remove|reflog\s+(expire|delete)|submodule\s+deinit)/,
    ],
  },
  {
    is: 'send',
    text: '인터넷이나 다른 컴퓨터로 내보내요',
    on: [
      /\bgit\b[^\n;&|]{0,400}\s(push|send-email)\b/i,
      /\bgh\b\s+(pr|issue|release|repo|gist|api|workflow|secret|run|auth|variable|label)\b(?!\s+(view|list|status|diff|checks|watch)\b)/i,
      /\bgh\s+(-\S+\s+([^-\s]\S*\s+)?){1,5}(pr|issue|release|repo|gist|api|workflow|secret|run|auth|variable|label)\b(?!\s+(view|list|status|diff|checks|watch)\b)/i,
      /\b(npm|pnpm|yarn|bun)\s+(-\S+\s+([^-\s]\S*\s+)?){1,10}(publish|login|deploy)\b/i,
      /\b(npm|pnpm|yarn|bun|cargo|twine|poetry|dotnet\s+nuget|docker|podman|gem|vsce)\s+(publish|push|upload|login|deploy)\b/i,
      /\b(vercel|netlify|wrangler|firebase|flyctl|heroku|aws|gcloud|az|kubectl|terraform)\s+[a-z]/i,
      cmd(String.raw`scp|sftp|ssh|ftp|rsync|nc|ncat|telnet`),
      /\b(send-mailmessage)\b/i,
    ],
  },
  {
    is: 'install',
    text: '프로그램이나 패키지를 설치하거나 지워요',
    on: [
      /\b(npm|pnpm|yarn|bun)(\.cmd)?\s+(-\S+\s+){0,200}(i|install|add|ci|link|update|upgrade|up|dlx|create|init)\b/i,
      /(^|[\n;&|][^\S\n]*)(yarn|pnpm)\s*($|[\n;&|])/i,
      /\b(npx|bunx|uvx|pipx)(\.cmd)?\s+(-y|--yes|run|install|\S+@)/i,
      /\b(pip|pip3|uv|conda|mamba|poetry|gem|cargo|go|composer|brew|apt|apt-get|dnf|yum|winget|choco|scoop|msiexec|dotnet\s+(tool|add|workload))\b(\s+-\S+){0,200}\s+(pip\s+)?(install|add|get|sync|update|upgrade|require|package|\/i)\b/i,
      /\bplaywright\s+install\b|\buv\s+run\b[^\n;&|]{0,200}\s--with\b|\baudit\s+fix\b|--install-extension\b|\bsetup\.py\s+(install|develop)\b/i,
      /\b(install-module|install-package|install-script|add-appxpackage|msiexec|start-bitstransfer)\b/i,
    ],
  },
  {
    is: 'system',
    text: 'PC의 설정이나 켜져 있는 프로그램을 바꿔요',
    on: [
      cmd(String.raw`regedit|setx|schtasks|netsh|icacls|takeown|attrib|bcdedit|diskpart|cipher|wmic|shutdown|logoff|taskkill|pkill|killall|sudo|runas|chown|crontab|systemctl|mklink`),
      // What the command started itself ($!, $PID, %1, $p.Id) is its own to stop.
      /(^|[\s;&|({\x60"'])kill\s+(?!(-\S+\s+)*["']?[$%][\w!{])|\bstop-process\b(?!\s+(-id\s+)?\$)/im,
      /\|\s*(kill|spps)\b|\$_\.kill\(|\bget-process\b[^\n]{0,200}\.kill\(/i,
      /\breg(\.exe)?\s+(add|delete|import|copy|restore|load|unload)\b|\bnet(\.exe)?\s+(user|localgroup|start|stop|share|use|accounts)\b|\bsc(\.exe)?\s+(create|delete|config|start|stop|failure)\b|\bformat(\.com)?\s+[a-z]:/i,
      /\b(stop-service|start-service|set-service|new-service|restart-computer|stop-computer|set-executionpolicy|register-scheduledtask|new-itemproperty|set-itemproperty|remove-itemproperty|set-acl|set-mppreference)\b|(?<![-\w])(enable|disable)-[a-z]\w+/i,
      /-verb\s+["']?runas/i,
      /\bHK(LM|CU|CR|U|EY_\w+)[:\\]/i,
      /\[(system\.)?environment\]::setenvironmentvariable/i,
      /\bgit\s+config\b[^\n;&|]{0,400}--(global|system)/i,
      // Settings by which git runs something else from then on.
      git('config', /\s(alias|filter|include\w*)\.\S|\score\.(hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy)\b|\scredential\./i),
      /\bnpm\s+config\s+(set|delete)\b/i,
    ],
  },
  {
    is: 'secret',
    text: '비밀번호나 키가 있을 수 있는 곳을 봐요',
    on: [/(^|[\s"'\x60=/\\:])\.env(\.(?!example|sample|template)[\w.-]+)?(?=$|[\s"'\x60;|&)<>])/im, /[\\/]\.(ssh|aws|azure|gnupg|kube|docker|codex|claude|gemini|config[\\/]gh)\b/i, /\bid_(rsa|ed25519|ecdsa)\b|\.(pem|pfx|p12|kdbx)\b/i, /\b(credentials?|secrets?)\.(json|ya?ml|toml|txt|ini)\b|\.git-credentials|\.npmrc|\.netrc/i, /\b(cmdkey|get-credential|vaultcmd|gh\s+auth\s+token)\b/i, /\bprocess\.env\s*[),;]|\bos\.environ\b\s*([),;]|$)|::getenvironmentvariables\b/im],
  },
  {
    is: 'hidden',
    text: '무엇을 실행하는지 앱이 다 읽지 못해요',
    on: [
      /\b(powershell|pwsh)\b[^\n]{0,400}\s-(e|ec|enc|encodedcommand)\s/i,
      /\b(invoke-expression|iex)\b/i,
      /(^|[\s;&|(])eval\s/m,
      /\bfrombase64string\b|\bbase64\s+(-d|-D|--decode)\b|\bb64decode\b|\batob\(/i,
      /\|\s*(sudo\s+)?(ba|z|da)?sh\b(?!\s+-c)|\|\s*(powershell|pwsh|cmd|python3?|node)\b\s*(-\s*)?($|[\n;&|])/i,
      /\bdownloadstring\b|\[scriptblock\]::create\b|(^|[\s;&|(])(source|\.)\s+<\(/i,
    ],
  },
];

/** Programs worth naming on a card. */
const PROGRAMS: [RegExp, string][] = [
  [/\bmsedge\b/i, 'Edge 브라우저'],
  [/\bchrome(\.exe)?["'\s]|[\\/]chrome\b/i, 'Chrome 브라우저'],
  [/\bfirefox\b/i, 'Firefox 브라우저'],
  [/\bplaywright\b/i, 'Playwright'],
  [cmd('node'), 'Node'],
  [cmd('python3?|py'), 'Python'],
  [cmd('docker|podman'), 'Docker'],
];

const NET = /\b(start|start-process|saps|explorer|msedge|chrome|firefox)(\.exe)?\b[^\n;&|]{0,200}\shttps?:|\bgh\s+(--?(R|repo|hostname)\b|[a-z])|\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|httpie|aria2c)(\.exe)?\b|\bnet\.(webclient|sockets|http)\b|\b(fetch|get|request|urlopen)\(\s*["'`]https?:|\bgit\b[^\n;&|]{0,400}\s(clone|fetch|pull|ls-remote|submodule\s+update)\b/i;
/** Code written into the command itself: there an address may be anywhere, not only in the call. */
const INLINE = /\b(node|python3?|py|deno|bun|ruby|perl|php|tsx)\b[^\n]{0,200}\s(-[a-z]*[ecpr]|--eval|--print|-|<<\S*)(\s|$)/im;
const NET_CODE = /\bfetch\(\s*(?!\s|["'`]\/(?!\/))|\b(axios|urlopen|got|undici|superagent)\(|\baxios\.|\brequests\.\w+\(|\bhttps?["']?\)?\.(request|get)\(|\burllib\b|\bhttpx\.|\bhttp\.client\b|\bsocket\.(socket|create_connection)|\b(net|tls)\.(connect|createConnection)\(|\bnew\s+WebSocket\(|\bsmtplib\b|\bNet::HTTP\b/;
const LOCAL_CODE = /\bhost(name)?["']?\s*:\s*["'`](localhost|127\.0\.0\.1)["'`]/;
const URLS = /\bhttps?:\/\/([^\s"'`)<>/]+)/gi;
const LOCAL_HOST = /^(localhost|127(\.\d+){3}|\[::1\]|0\.0\.0\.0)(:|$)/i;

/** Only this computer: every address in it is local, and there is one. */
function onlyLocal(text: string): boolean {
  const hosts = [...text.matchAll(URLS)].map((m) => m[1]);
  return hosts.length > 0 && hosts.every((h) => LOCAL_HOST.test(h.replace(/^[^@]*@/, '')));
}

/** `C:/x`, `/c/x` (Git Bash) and the like as one Windows path; undefined for what isn't one. */
function absolute(p: string): string | undefined {
  const bash = /^\/(?:mnt\/|cygdrive\/)?([a-zA-Z])(\/.*)?$/.exec(p);
  const s = bash ? `${bash[1]}:${bash[2] ?? '/'}` : p;
  return /^[a-zA-Z]:[\\/]/.test(s) ? path.win32.normalize(s.replace(/\//g, '\\')) : undefined;
}

const inside = (dir: string, file: string): boolean => {
  const r = path.win32.relative(dir.toLowerCase(), file.toLowerCase());
  return !r || (r !== '..' && !r.startsWith('..\\') && !path.win32.isAbsolute(r));
};

/** Where programs live: naming one there is how it is started. Writing there needs an administrator. */
const PROGRAM_DIRS = /^[a-z]:\\(program files( \(x86\))?|windows|progra~\d)(\\|$)/i;
const TEMP_WORDS = /\bmktemp\b|(^|[\s"'=(])\/tmp\b|\$\{?(env:)?(TEMP|TMP|TMPDIR)\b|%(TEMP|TMP)%|\bGetTempPath\b|\bos\.tmpdir\b|\btempfile\./i;
const HOME_WORDS = /(^|[\s"'=(:<>{,])~(?=[\\/]|\s*($|[;&|\n]))|\$\{?(env:)?(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|OneDrive|ProgramData|PUBLIC)\b|%(HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|OneDrive|ProgramData|PUBLIC)%|\bhomedir\(|\bexpanduser\b|\bPath\.home\(|::getfolderpath\(|\b(process\.env\.|environ\W{1,3}|getenv\W{1,3})(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|OneDrive)\b/im;

/** A full path, also as Git Bash writes it (/c/Users; one letter and three more, or a script's /d/g would be one) and in a file: address. */
const FULL = String.raw`(?:file:\/{2,3})?((?:[a-zA-Z]:[\\/]|\/(?:mnt\/|cygdrive\/)?[c-zC-Z]\/(?=[\p{L}\p{N}_.]{3}))`;
const QUOTED_PATH = new RegExp(String.raw`(["'])${FULL}[^"'\n]*)\1`, 'gu');
const PLAIN_PATH = new RegExp(String.raw`(?:^|[\s=(,:"'<>{])${FULL}[^\s"'\x60;|&<>)]*)`, 'gmu');

/** What a command reaches outside its folder: the temporary folder, which is nobody's work, or anything else. */
function reaches(text: string, cwd: string, temp: string[], programs: Program[]): { temp: boolean; other?: string } {
  let inTemp = TEMP_WORDS.test(text);
  let other: string | undefined;
  // $env:LOCALAPPDATA\Temp is the temporary folder too.
  const bare = text.replace(/(\$\{?(env:)?LOCALAPPDATA\}?|%LOCALAPPDATA%)[\\/]+Temp\b/gi, () => ((inTemp = true), ' '));
  const at = HOME_WORDS.exec(bare);
  if (at) other = /^[^\s"'`;|&<>)]*/.exec(bare.slice(at.index).replace(/^[\s"'=(:<>{,]/, ''))![0];
  // In quotes a path may have spaces in it; without them it ends at the first one.
  const quoted = [...bare.matchAll(QUOTED_PATH)].map((m) => m[2]);
  const plain = [...bare.replace(QUOTED_PATH, ' ').matchAll(PLAIN_PATH)].map((m) => m[1]);
  for (const p of [...quoted, ...plain].map((x) => x.replace(/\\\\/g, '\\'))) {
    const file = absolute(p);
    if (!file || inside(cwd, file) || PROGRAM_DIRS.test(file)) continue;
    if (temp.some((t) => inside(t, file))) inTemp = true;
    else other ??= p;
  }
  const share = /(?:^|[\s"'=(<>])(\\\\[\w.-]+\\[\w$][^\s"'`;|&<>)]*)/.exec(bare);
  if (share) other ??= share[1];
  // "../x" from the folder it starts in; one more level up inside it is not told apart.
  // The imports of a script written here say nothing about where the command goes.
  const steps = bare.replace(/\b(from|import|require)\b\s*\(?\s*(["'])\.[^"'\n]*\2/g, ' ');
  const up = /(?:^|[\s"'=(])(\.\.(?:[\\/][^\s"'`;|&<>)]*)?)(?=$|[\s"'`;|&<>)])|[<>{,](\.\.[\\/][^\s"'`;|&<>)]*)/m.exec(steps);
  if (up) other ??= up[1] ?? up[2];
  // "src/../../x" goes out as well, "src/../x" doesn't.
  for (const [, p] of steps.matchAll(/(?:^|[\s"'=(<>{,])((?:[\w.@-]+[\\/])+\.\.(?:[\\/][^\s"'`;|&<>)]*)?)/gm))
    if (path.posix.normalize(p.replace(/\\/g, '/')).startsWith('..')) other ??= p;
  const unix = /(?:^|[\s"'=(<>{,])(\/(?:etc|root|proc)\/[^\s"'`;|&<>)]*)/m.exec(steps);
  if (unix) other ??= unix[1];
  // `cd` alone goes home, `cd -` to wherever it was before.
  let moved = false;
  for (const { name, args } of programs) {
    if (/^(ls|dir|cd|find|du|tree|rg|grep)$/.test(name) && args.includes('/')) other ??= '/';
    if (/^(cd|chdir|sl|pushd|set-location)$/.test(name)) {
      if (name === 'cd' && !args.length) other ??= '~';
      else if (args[0] === '-' && !moved) other ??= `${name} -`;
      moved = true;
    }
  }
  return { temp: inTemp, other };
}

/** The shell around a command (`powershell.exe -Command "…"`, `bash -lc '…'`), which says nothing about what it does. */
export function withoutShell(command: string): string {
  const m = /^\s*(?:"[^"]*[\\/])?\S*?(?:powershell|pwsh|bash|sh|zsh|cmd)(?:\.exe)?"?\s+(?:-(?:NoProfile|NonInteractive|NoLogo|l|i)\s+)*(?:-Command|-c|-lc|\/d\s+\/s\s+\/c|\/c)\s+([\s\S]+)$/i.exec(command);
  if (!m) return command.trim();
  const inner = m[1].trim();
  const q = inner[0];
  return (q === '"' || q === "'") && inner.length > 1 && inner.endsWith(q) ? inner.slice(1, -1).trim() : inner;
}

// git's options before its command, each with a value or none. A value never starts with a dash: were a word able to be either,
// every option in a row would double the ways to read them, and forty would stop the app for good.
const DOES: [RegExp, string][] = [
  [/^(rm|rmdir|del|erase|rd|ri|remove-item)\b/i, '파일을 지워요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*push\b/i, '커밋을 원격 저장소에 올려요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*(clone|pull|fetch)\b/i, '원격 저장소에서 받아 와요'],
  [/^(npm|pnpm|yarn|bun)(\.cmd)?\s+(i|install|add|ci)\b|^(python3?\s+-m\s+)?(pip3?|uv)\s+(pip\s+)?(install|add|sync)\b|^(winget|choco|scoop)\s+install\b/i, '패키지나 프로그램을 설치해요'],
  [/^(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i, '웹 주소에 요청을 보내요'],
  [/^(npm|pnpm|yarn|bun)(\.cmd)?\s+(run\s+)?test\b|^(npx\s+)?(vitest|jest|mocha|playwright\s+test)\b|^(python3?\s+-m\s+)?pytest\b|^(dotnet|cargo|go|mvn|gradle)\s+test\b/i, '시험을 돌려요'],
  [/^(npm|pnpm|yarn|bun)(\.cmd)?\s+(run\s+)?build\b|^(npx\s+)?(tsc|vite\s+build|webpack|esbuild)\b|^(dotnet|cargo|go)\s+build\b|^make\b|^msbuild\b/i, '빌드하거나 코드를 검사해요'],
  [/^(npm|pnpm|yarn|bun)(\.cmd)?\s+(run\s+)?(dev|start|serve|preview)\b|^(npx\s+)?(vite|next\s+dev|http-server|serve)\b|^python3?\s+-m\s+http\.server\b/i, '개발 서버를 켜요'],
  [/^(npx\s+)?(eslint|prettier|biome|ruff|black)\b|^(npm|pnpm|yarn|bun)(\.cmd)?\s+(run\s+)?(lint|format)\b/i, '코드 모양을 검사해요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*(status|diff|log|show|blame|branch|rev-parse|remote|describe)\b/i, 'git 기록과 바뀐 내용을 봐요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*ls-files\b|^(ls|dir|tree|find|fd|get-childitem|gci|pwd|get-location|test-path)\b/i, '파일 목록을 봐요'],
  [/^git\s+(-\S+\s+([^-\s]\S*\s+)?)*(add|commit|stage)\b/i, '바뀐 내용을 git에 커밋해요'],
  [/^git\s+init\b/i, 'git 저장소를 만들어요'],
  [/^(cat|type|head|tail|less|more|bat|get-content|gc|sed\s+-n)\b(?![^\n|;&]*[^2&]>)/i, '파일을 읽어요'],
  [/^(rg|grep|egrep|findstr|select-string|sls)\b/i, '파일에서 글자를 찾아요'],
  [/^(mkdir|md|new-item)\b/i, '폴더나 파일을 만들어요'],
  [/^(cp|copy|copy-item|xcopy|robocopy)\b/i, '파일을 복사해요'],
  [/^(mv|move|ren|rename|move-item|rename-item)\b/i, '파일을 옮기거나 이름을 바꿔요'],
  [/^(which|where|get-command|command\s+-v)\b|^\S+\s+(--version|-v|-V)\s*$/i, '깔려 있는 프로그램을 확인해요'],
  [/^(node|python3?|py|deno|ruby|php)\b/i, '스크립트를 실행해요'],
  [/^(cat|tee|out-file|set-content|echo|printf)\b/i, '파일을 만들거나 글자를 출력해요'],
];

/** What the command does, by its first steps that do something: `cd x && …` and settings on the way don't. */
function summaryOf(command: string): string {
  const steps = withoutShell(command.slice(0, 8000))
    // The text of a file written here is not a step.
    .replace(/<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, '$3')
    .replace(/@(["'])\n[\s\S]*?\n\1@/g, '')
    .split(/\n|&&|\|\||;/)
    .map((s) => s.trim().replace(/^\(+/, ''))
    .filter((s) => s && !/^(cd|pushd|popd|set-location|sl|export|set|source|\.|#|\/\/|echo\s+["'-]*=)\b/i.test(s) && !/^#/.test(s) && !/^(\$?\w+(:\w+)?\s*=)/.test(s));
  const does = [...new Set(steps.slice(0, 30).map((s) => DOES.find(([on]) => on.test(s))?.[1]).filter((x) => x !== undefined))];
  if (does.length) return does.slice(0, 3).join(' → ') + (does.length > 3 ? ' …' : '');
  const name = /^["']?(?:[^"'\s]*[\\/])?([\w.-]+?)(?:\.exe|\.cmd|\.ps1|\.sh|\.bat)?["']?(?=\s|$)/i.exec(steps[0] ?? '')?.[1];
  return name && name.length <= 40 ? `${name} 명령을 실행해요` : '명령을 실행해요';
}

/** Longer than anyone reads, or this can in a moment. */
const MAX_READ = 50_000;

/** `beside`: what the agent tells next to its command, such as the folder it runs in and an address it wants to reach. */
const COMMAND_FIELDS = ['command', 'cmd', 'CommandLine', 'commandLine'];
const ABOUT_FIELDS = ['description', 'explanation', 'justification'];

/** The command in a tool's input, what the agent says it is for, and the other fields. */
export function commandIn(input: any): { command: string; about?: string; rest: Record<string, unknown> } | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const key = COMMAND_FIELDS.find((k) => (typeof input[k] === 'string' && input[k].trim()) || (Array.isArray(input[k]) && input[k].length && input[k].every((x: unknown) => typeof x === 'string')));
  if (!key) return undefined;
  const command = typeof input[key] === 'string' ? input[key] : input[key].join(' ');
  const said = ABOUT_FIELDS.find((k) => typeof input[k] === 'string' && input[k].trim());
  const rest = Object.fromEntries(Object.entries(input).filter(([k]) => k !== key && k !== said));
  return { command, about: said && oneLine(input[said]), rest };
}

/** An agent's own words on one line of a card: no line breaks, no characters that turn the text around or hide it. */
export const oneLine = (s: string, max = 200): string => {
  const t = s.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

/** Said on a card of what the app doesn't know. */
const UNKNOWN: Record<Unknown['kind'], string> = {
  program: '앱이 모르는 프로그램이에요',
  script: '앱이 모르는 스크립트예요',
  package: '프로젝트에 없는 패키지를 받아서 실행해요',
};

/** `has`: whether the project has a package's program itself (its folder is looked at when that isn't given). */
export function readCommand(whole: string, cwd: string, temp: string[] = [], beside = '', has?: (name: string) => boolean): CommandReading {
  if (whole.length + beside.length > MAX_READ) return { summary: '아주 긴 명령을 실행해요', wants: WANTS.hidden, facts: [], careful: ['hidden'], unknown: [] };
  const command = oneLiner(whole);
  const runs = programsIn(command, cwd, has);
  const care = new Set(runs.programs.map(careOf));
  if (checksOutFiles(command, cwd)) care.add('discard');
  // More than the command itself: what its sandbox keeps from others.
  const careful: Careful[] = /\badditional_?permissions\b|\bdangerouslyDisableSandbox: true|\bsandbox_?permissions\b/i.test(beside) ? ['wider'] : [];
  // What it tells beside a command is cut when it is long.
  if (beside.length >= MAX_INPUT || !runs.whole) careful.push('hidden');
  const facts: PermissionFact[] = [];
  for (const r of RULES)
    if (!careful.includes(r.is) && (care.has(r.is) || r.on.some((x) => x.test(command)))) {
      if (careful.length) facts.push({ level: 'careful', text: r.text });
      careful.push(r.is);
    }
  const net = NET.test(command) || (INLINE.test(command) && NET_CODE.test(command) && !LOCAL_CODE.test(command));
  if ((net && !onlyLocal(command)) || (/https?:\/\//i.test(beside) && !onlyLocal(beside))) {
    if (careful.length) facts.push({ level: 'careful', text: '인터넷에 연결해요' });
    careful.push('network');
  }
  const far = reaches(`${command}\n${beside}`, cwd, temp, runs.programs);
  const out = far.other !== undefined;
  if (careful.includes('delete') && (out || far.temp)) facts.unshift({ level: 'careful', text: '작업 폴더 밖에서 지운 건 되돌리기로 못 살려요' });
  if (out) {
    careful.push('outside');
    facts.push({ level: 'careful', text: `작업 폴더 밖에 접근해요: ${far.other!.length > 60 ? `${far.other!.slice(0, 60)}…` : far.other}` });
  } else if (far.temp) facts.push({ level: 'note', text: '임시 폴더를 써요' });
  for (const u of runs.unknown.slice(0, 3)) facts.push({ level: 'note', text: `${UNKNOWN[u.kind]}: ${u.name}` });
  if (runs.unknown.length > 3) facts.push({ level: 'note', text: `앱이 모르는 것이 ${runs.unknown.length - 3}개 더 있어요` });
  const programs = PROGRAMS.filter(([on]) => on.test(command)).map(([, name]) => name);
  if (programs.length) facts.push({ level: 'note', text: `프로그램 실행: ${programs.slice(0, 3).join(', ')}` });
  return { summary: summaryOf(command), wants: careful.length ? WANTS[careful[0]] : '명령을 실행하려고 해요', facts, careful, unknown: runs.unknown.map((u) => `${u.kind} ${u.name}`) };
}
