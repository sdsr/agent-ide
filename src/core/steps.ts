// Which programs a shell command starts, and which of them the app doesn't know. A command is cut into its steps the way
// Bash and PowerShell both roughly do; what can't be told is left out rather than guessed at. Reading is one pass over the
// text, so a long one doesn't hold the app up.
import { existsSync } from 'node:fs';
import path from 'node:path';

export interface Program {
  /** Its name alone, lower case: no folder, no .exe. */
  name: string;
  args: string[];
}

/** Something a command runs that the app can't place: a program, a script of package.json, a package npx would fetch. */
export interface Unknown {
  kind: 'program' | 'script' | 'package';
  name: string;
}

interface Word {
  text: string;
  quoted: boolean;
}
interface Step {
  words: Word[];
  /** Behind PowerShell's `&`: what follows is a program, also in quotes. */
  called: boolean;
  /** Not commands: the arguments of a method, a table of values, a sum. */
  dead: boolean;
}

const words = (list: string) => new Set(list.split(/\s+/).filter(Boolean));

/** Programs that read, build, test, or run the project's own files. One that sends, installs or deletes is told by its words (RULES). */
const KNOWN = words(`
  ls dir cat type head tail less more bat wc grep egrep fgrep rg ag findstr select-string sls find fd tree pwd cd chdir sl pushd popd
  echo printf date sleep true false test which where whereis basename dirname realpath readlink cygpath mktemp stat file du df
  sort uniq cut tr sed awk gawk diff cmp comm paste join column nl tac rev seq expr yes tee fold strings xxd od hexdump md5sum
  sha1sum sha256sum cksum certutil jq yq mkdir md touch cp copy xcopy robocopy mv move ren rename ln chmod tar zip unzip gzip gunzip 7z
  set export unset local declare typeset readonly alias shopt trap wait jobs fg bg read shift exit break continue return let eval source umask
  hash ulimit nproc netstat ipconfig iconv base64 pgrep ps tasklist whoami hostname uname ver cls clear title chcp color rem pause setlocal endlocal shuf kill spps
  node python python3 py deno ruby php perl lua java javac kotlinc go cargo rustc dotnet gcc g++ cc clang clang++ cmake ctest
  ninja msbuild mvn gradle gradlew swift csc tsc tsx ts-node vitest jest mocha ava c8 nyc pytest tox ruff black isort mypy pyright flake8
  pylint eslint prettier biome stylelint oxlint vite webpack esbuild rollup parcel turbo nx next astro nuxt svelte-check playwright cypress
  pip pip3 conda winget choco scoop gem composer brew apt apt-get
  rm rmdir del erase rd ri unlink shred rimraf sdelete truncate scp sftp ssh ftp rsync nc ncat telnet regedit reg setx schtasks netsh icacls
  takeown attrib bcdedit diskpart cipher wmic shutdown logoff taskkill pkill killall runas chown crontab systemctl mklink msiexec printenv gh
  msedge chrome firefox curl wget iwr irm gc gci gi gp gcm gps gm select where-object foreach foreach-object measure ft fl fw oh group sort-object
  mi ni cpi rni clc sc ac iex saps sleep start-sleep tee-object
`);
/** PowerShell commands go by their verb. The rest (Invoke-, Set-, Import-Module…) is asked about unless it is named here. */
const VERBS = /^(get|select|where|foreach|sort|group|measure|format|out|write|convertto|convertfrom|convert|test|compare|join|split|resolve|copy|move|rename|wait|push|pop|receive|tee|show|read|expand|compress)-[a-z]/;
const CMDLETS = words(`set-location set-content add-content clear-content new-item new-object new-guid new-timespan new-temporaryfile start-sleep start-process
  start-job stop-job remove-job remove-item remove-variable set-variable clear-variable set-strictmode set-psdebug import-csv export-csv
  add-type add-member update-typedata stop-process invoke-webrequest invoke-restmethod invoke-expression clear-host`);
const GIT = words(`status diff log show blame annotate branch rev-parse rev-list remote describe ls-files ls-tree ls-remote cat-file add stage commit init
  merge merge-base merge-tree config switch checkout tag stash cherry-pick revert apply am mv rm grep reflog worktree submodule shortlog archive
  notes bisect hash-object check-ignore check-attr name-rev for-each-ref show-ref symbolic-ref var version help whatchanged count-objects fsck
  format-patch range-diff diff-tree diff-files diff-index write-tree interpret-trailers clone fetch pull push reset restore clean rebase gc prune
  filter-branch filter-repo update-ref send-email update-index read-tree checkout-index mktree commit-tree pack-refs lfs`);
const NPM = words(`test t tst start stop restart ls list ll la view info show outdated audit pack version prefix root bin why explain config get help search doctor
  fund query run run-script i install add ci link update upgrade up dlx create init exec x pkg cache rebuild dedupe prune shrinkwrap publish unpublish login logout deploy uninstall remove rm`);
/** Scripts of package.json whose name says what they are for, also with more behind it ("test:unit"). */
const SCRIPTS = /^(pre|post)?(tests?|t|build|lint|format|fmt|type-?check|types|tsc|check|dev|start|serve|preview|watch|compile|coverage|e2e|unit|storybook|bench|docs|validate|verify|generate|codegen)([:._-].*)?$/i;

/** Targets of a Makefile, likewise. */
const TARGETS = words('all clean distclean install uninstall help run debug default');

/** Words before a command that only say when or how it runs. */
const BEFORE = words('if then else elif elseif while until do ! not exist time exec command builtin nohup noglob return throw try finally begin process end & . {');
/** Steps that start nothing themselves. */
const NOTHING = words('for foreach case esac in select function param fi done switch catch class enum using namespace trap default break continue');
const PS_WORDS = /^([-+*/%]?=|[-+*/%,]|\+\+|--|in|-(not|and|or|xor|is|isnot|as|in|notin|band|bor|f|join|split|c?i?(eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|replace)))$/i;
/** Runners of another program: what is before it, options aside. */
const RUNS: Record<string, number> = { xargs: 0, env: 0, nice: 0, stdbuf: 0, setsid: 0, sudo: 0, doas: 0, 'cross-env': 0, winpty: 0, timeout: 1, watch: 0 };
const WITH_RUN = words('uv poetry pipenv pdm rye hatch');
const SHELLS = words('bash sh zsh dash powershell pwsh cmd');
const VALUED = /^(-n|-I|-P|-L|-s|-d|-k|-u|-w|-C|-F|--workspace|--prefix|--filter|--cwd|--registry|--dir|--project|--python|--directory|-p|--package|-o|-e)$/;

/** A file of the project's own, run by its language. */
const SOURCE = /\.([cm]?[jt]sx?|py|rb|pl|lua|php)$/i;

const MAX_DEPTH = 4;
const MAX_STEPS = 400;

const fresh = (dead = false): Step => ({ words: [], called: false, dead });

/** One pass: the steps in the text, and the commands in "$(…)" inside quotes. */
function cut(text: string): { steps: Step[]; inner: string[]; whole: boolean } {
  const steps: Step[] = [];
  const inner: string[] = [];
  const stack: { step: Step; word: string; has: boolean; quoted: boolean; target: boolean }[] = [];
  let step = fresh();
  let word = '';
  let has = false;
  let quoted = false;
  // The next word is a file the output goes to.
  let target = false;
  // Where the line's steps begin: up to an unmatched ")" they are a pattern of `case`.
  let line = 0;
  let unmatched = false;
  const endWord = () => {
    if (has && !target) step.words.push({ text: word, quoted });
    if (has) target = false;
    word = '';
    has = quoted = false;
  };
  const endStep = (keep = true) => {
    endWord();
    target = false;
    if (keep && !step.dead && step.words.length) steps.push(step);
    step = fresh(step.dead);
  };
  const open = (dead: boolean) => {
    stack.push({ step, word, has, quoted, target });
    step = fresh(dead || (step.dead && !word.endsWith('$')));
    word = '';
    has = quoted = target = false;
  };
  const close = () => {
    const back = stack.pop();
    endStep(!!back);
    if (!back) return void (steps.length = Math.min(line, steps.length));
    ({ step, quoted, target } = back);
    word = `${back.word}$`;
    has = true;
  };
  let i = 0;
  for (; i < text.length && steps.length < MAX_STEPS; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (!has) quoted = true;
      word += text.slice(i + 1, end < 0 ? undefined : end);
      has = true;
      i = end < 0 ? text.length : end;
    } else if (c === '"') {
      if (!has) quoted = true;
      has = true;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if ((text[i] === '\\' || text[i] === '`') && text[i + 1] === '"') word += text[++i];
        else if (text[i] === '$' && text[i + 1] === '(' && text[i + 2] !== '(' && !unmatched) {
          let deep = 0;
          let j = i + 1;
          for (; j < text.length; j++) if (text[j] === '(') deep++;
            else if (text[j] === ')' && !--deep) break;
          if (deep) unmatched = true;
          else {
            inner.push(text.slice(i + 2, j));
            i = j;
          }
          word += '$';
        } else word += text[i];
      }
    } else if (c === '\\' && next !== undefined && /[\s;&|()<>"'`$\\{}#]/.test(next)) {
      word += next;
      has = true;
      i++;
    } else if (c === '\n' || c === ';' || c === '|' || c === '`') {
      endStep();
      if (c === '\n' || c === ';') line = steps.length;
    }
    else if (/\s/.test(c)) endWord();
    else if (c === '#' && !has) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end - 1;
    } else if (c === '<' || c === '>' || (c === '&' && next === '>')) {
      // 2>&1, *> all.txt: the number belongs to the arrow.
      if (/^(\d+|\*)$/.test(word)) (word = ''), (has = false);
      endWord();
      if (c === '&') i++;
      while (text[i + 1] === '<' || text[i + 1] === '>' || text[i + 1] === '|') i++;
      if (text[i + 1] === '&') {
        i++;
        while (/[\d-]/.test(text[i + 1] ?? '')) i++;
      } else if (text[i + 1] !== '(') target = true;
    } else if (c === '&') {
      if (next === '&') i++;
      const first = !has && !step.words.length;
      endStep();
      if (first) step.called = true;
    } else if (c === '(') {
      // Max(1,2) has values in it; $(…), @(…) and [int](…) commands.
      const call = has && /[\w-]$/.test(word);
      if (word === '$' || word === '@') (word = word === '$' ? '$' : ''), (has = word !== '');
      open(call || next === '(');
    } else if (c === ')' || (c === '}' && !has)) close();
    else if (c === '}') {
      endWord();
      close();
    } else if (c === '{') {
      const run = /[^\s{}]*/y;
      run.lastIndex = i + 1;
      const body = run.exec(text)![0];
      if (text[i + 1 + body.length] === '}' && (has ? !word.endsWith('@') : body.includes(','))) {
        word += `{${body}}`;
        has = true;
        i += body.length + 1;
      } else {
        const table = word.endsWith('@');
        open(table);
      }
    } else {
      word += c;
      has = true;
    }
  }
  endStep();
  for (const s of stack.reverse()) if (!s.step.dead && s.step.words.length) steps.push(s.step);
  return { steps, inner, whole: i >= text.length };
}

/** The command without the texts written in it (heredocs, here-strings); one that a shell reads as commands is kept in `run`. */
function bare(command: string): { text: string; run: string[] } {
  const lines = command.split('\n');
  const run: string[] = [];
  if (lines.length === 1) return { text: command, run };
  // Where each line stands last, so that a text without an end is not looked for again and again.
  const last = new Map<string, number>();
  const endOf = (l: string) => /^\s*["']@/.exec(l)?.[0].trim() ?? l.trim();
  lines.forEach((l, n) => last.set(endOf(l), n));
  const out: string[] = [];
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const doc = /<<-?\s*(["']?)(\w+)\1/.exec(line);
    const here = /@(["'])\s*$/.exec(line);
    const end = doc ? doc[2] : here ? `${here[1]}@` : undefined;
    if (end === undefined || (last.get(end) ?? -1) <= n) {
      out.push(line);
      continue;
    }
    const from = n + 1;
    for (n = from; endOf(lines[n]) !== end; ) n++;
    if (doc) {
      out.push(line.replace(doc[0], ' '));
      if (/(^|[\s;&|])(ba|z|da)?sh\s*(-s?\s*)?$/.test(line.slice(0, doc.index))) run.push(lines.slice(from, n).join('\n'));
    } else out.push(`${line.slice(0, here!.index)}""${lines[n].trim().slice(2)}`);
  }
  return { text: out.join('\n'), run };
}

/** Lines that go on: Bash's `\`, PowerShell's backtick. */
export const oneLiner = (command: string): string => command.replace(/[\\`]\r?\n[^\S\n]*/g, ' ');

const inProject = (cwd: string, name: string): boolean => {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const bin = path.join(dir, 'node_modules', name.startsWith('@') ? name : path.join('.bin', name));
    if (existsSync(bin) || existsSync(`${bin}.cmd`)) return true;
    if (dir === path.dirname(dir)) return false;
  }
};

/**
 * What a command starts. `has`: whether the project has a package's program itself, so that npx fetches nothing. `whole`:
 * all of the command was read.
 */
export function programsIn(command: string, cwd: string, has = (name: string) => inProject(cwd, name)): { programs: Program[]; unknown: Unknown[]; whole: boolean } {
  const programs: Program[] = [];
  const unknown = new Map<string, Unknown>();
  const vars = new Map<string, string>();
  const own = new Set<string>();
  let whole = true;
  const ask = (kind: Unknown['kind'], name: string) => {
    const n = name.length > 40 ? `${name.slice(0, 40)}…` : name;
    unknown.set(`${kind} ${n}`, { kind, name: n });
  };

  const read = (text: string, depth: number) => {
    if (depth > MAX_DEPTH) return void (whole = false);
    const b = bare(text);
    for (const m of b.text.matchAll(/(?:^|[\s;{])(?:function\s+([\w-]+)|([\w-]+)\s*\(\)\s*\{)/g)) own.add((m[1] ?? m[2]).toLowerCase());
    const { steps, inner, whole: all } = cut(b.text);
    whole &&= all;
    for (const s of steps) step(s.words, s.called, depth);
    for (const x of [...inner, ...b.run]) read(x, depth + 1);
  };

  const step = (list: Word[], called: boolean, depth: number): void => {
    let i = 0;
    // Behind `$x =` text in quotes is a value.
    let given = false;
    for (; i < list.length; i++) {
      const w = list[i];
      if (w.quoted) break;
      const set = /^([A-Za-z_]\w*)\+?=(.*)$/s.exec(w.text) ?? /^\$(?:env:)?(\w+)=(.*)$/s.exec(w.text);
      if (set) {
        vars.set(set[1], set[2]);
        continue;
      }
      const name = /^\$(?:env:)?(\w+)$/.exec(w.text)?.[1];
      if (name && list[i + 1]?.text === '=') {
        if (list[i + 2]) vars.set(name, list[i + 2].text);
        given = true;
        i++;
        continue;
      }
      const low = w.text.toLowerCase();
      if (NOTHING.has(low)) {
        // cmd's `for %i in (…) do x`
        if (low === 'for' && list[i + 2]?.text === 'in' && list[i + 3]) vars.set(list[i + 1].text, list[i + 3].text);
        const go = list.findIndex((x, n) => n > i && x.text.toLowerCase() === 'do');
        if (low !== 'for' || go < 0) return;
        i = go;
        continue;
      }
      if (!BEFORE.has(low)) break;
      if (low === 'exist') i++;
    }
    const first = list[i];
    if (!first) return;
    const rest = list.slice(i + 1);
    const known = /^\$\{?(?:env:)?(\w+)\}?$/.exec(first.text)?.[1];
    if (known !== undefined) {
      // `$x` alone, `$x -eq 1`, `$x in …`: a value in PowerShell.
      if (!called && (!rest.length || PS_WORDS.test(rest[0].text))) return;
      const value = vars.get(known);
      if (value && !/\$[^\\/]*$/.test(value)) return start(value, rest, depth);
      return ask('program', first.text);
    }
    // A program whose name another command tells: `$(which x) a`.
    if ((first.text.startsWith('$$') || (first.quoted && first.text === '$' && rest.length)) && (called || !given)) return ask('program', '$(…)');
    // Text in quotes is a value unless it is a program's path, called, or given something.
    const told = rest.length > 0 && !/,$/.test(first.text) && !PS_WORDS.test(rest[0].text) && !/^[-+*/%,.=]/.test(rest[0].text.replace(/^--?[a-z]/i, ''));
    if (first.quoted && !called && (given || (!told && !/[\\/]|\.(exe|cmd|bat)$/i.test(first.text)))) return;
    start(first.text, rest, depth);
  };

  const start = (said: string, rest: Word[], depth: number): void => {
    const args = rest.map((w) => w.text);
    const file = said.replace(/\\/g, '/');
    const name = file.slice(file.lastIndexOf('/') + 1).replace(/\.(exe|cmd|bat|ps1|sh)$/i, '').toLowerCase();
    if (/[\\/]\$\w+$/.test(said)) return ask('program', said);
    if (!/^[\p{L}_][\p{L}\p{N}_.+-]*$/u.test(name) && !/\.(exe|cmd|bat|ps1|sh)$/i.test(file) && !(args.length && /^\d+[a-z]+(\d+[a-z]*)?$/.test(name))) return;
    if (SOURCE.test(name)) return;
    programs.push({ name, args });
    const shift = (n: number) => step(rest.slice(n), true, depth);

    if (SHELLS.has(name)) {
      const at = args.findIndex((a) => /^(-[a-z]*c|-command|\/c|\/k)$/i.test(a));
      if (at >= 0) read((name === 'cmd' || name.startsWith('p') ? args.slice(at + 1).join(' ') : args[at + 1]) ?? '', depth + 1);
      // PowerShell takes a command without -Command too.
      else if (name.startsWith('p') && !args.some((a) => /^-(f|file|e|ec|enc|encodedcommand)$/i.test(a))) read(args.filter((a) => !a.startsWith('-')).join(' '), depth + 1);
      return;
    }
    if (name in RUNS) {
      let n = 0;
      let left = RUNS[name];
      for (; n < args.length; n++) {
        if (VALUED.test(args[n])) n++;
        else if (!/^-|^\w+=/.test(args[n]) && !left--) break;
      }
      return shift(n);
    }
    if (name === 'start-process' || name === 'saps' || name === 'start') {
      const at = args.findIndex((a, n) => /^-filepath$/i.test(args[n - 1] ?? '') || (!/^[-/]/.test(a) && a !== '' && !/^-(argumentlist|workingdirectory|windowstyle|redirect\w+|verb|args)$/i.test(args[n - 1] ?? '')));
      // A page or a document opens in its own program.
      return at < 0 || /^https?:|\.(html?|md|txt|png|pdf|svg)$/i.test(args[at]) ? undefined : step(rest.slice(at), true, depth);
    }
    if (name === 'find') {
      const at = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
      return at < 0 ? undefined : shift(at + 1);
    }
    if (WITH_RUN.has(name)) {
      const at = args.indexOf('run');
      if (at < 0) return void (/^(-|$)/.test(args[0] ?? '') || ask('program', `${name} ${args[0]}`));
      let n = at + 1;
      while (n < args.length && args[n].startsWith('-')) n += VALUED.test(args[n]) || args[n] === '--with' ? 2 : 1;
      return shift(n);
    }
    // A file of the project's own is like `node a.js`: what is in it can't be seen from here. Its programs' folder is not that.
    if (/\//.test(file) && !/(^|\/)node_modules\//.test(file)) {
      const full = /^([a-z]:|\/)/i.test(file) ? file.replace(/^\/([a-z])\//i, '$1:/') : undefined;
      const mine = full ? !path.win32.relative(cwd.toLowerCase(), path.win32.normalize(full).toLowerCase()).match(/^\.\.|^[a-z]:/i) : !/^[$%~]/.test(file) || /\.(sh|ps1|cmd|bat)$/i.test(file);
      if (mine) return;
    }

    const bareArgs: string[] = [];
    for (let n = 0; n < args.length; n++) {
      if (args[n].startsWith('-')) n += VALUED.test(args[n]) ? 1 : 0;
      else bareArgs.push(args[n]);
    }
    const [sub, then] = bareArgs;
    if (name === 'git') {
      const at = args.findIndex((a, n) => !a.startsWith('-') && !/^(-c|-C|--git-dir|--work-tree)$/.test(args[n - 1] ?? ''));
      const cmd = args[at];
      if (cmd && !cmd.includes('$') && !GIT.has(cmd.toLowerCase())) ask('program', `git ${cmd}`);
      // Two that run something else.
      if (cmd === 'bisect' && args[at + 1] === 'run') shift(at + 2);
      if (cmd === 'submodule' && args[at + 1] === 'foreach') read(args.slice(at + 2).filter((a) => a !== '--recursive').join(' '), depth + 1);
      return;
    }
    if (['npx', 'bunx', 'uvx', 'pnpx'].includes(name) || (['npm', 'pnpm', 'yarn', 'bun'].includes(name) && ['exec', 'x'].includes(sub ?? ''))) {
      const from = name.endsWith('x') ? 0 : args.indexOf(sub) + 1;
      let n = from;
      let named: string | undefined;
      for (; n < args.length && args[n].startsWith('-'); n++) {
        if (/^(-p|--package)$/.test(args[n])) named = args[++n];
        else if (args[n].startsWith('--package=')) named = args[n].slice(10);
        else if (VALUED.test(args[n])) n++;
      }
      const pkg = (named ?? args[n])?.replace(/(?!^)@.*$/, '');
      if (!pkg) return;
      if (args[n]) programs.push({ name: args[n].replace(/(?!^)@.*$/, '').toLowerCase(), args: args.slice(n + 1) });
      if (!args.slice(from, n).some((a) => /^--no(-install)?$/.test(a)) && !has(pkg)) ask('package', pkg);
      return;
    }
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) {
      const run = sub === 'run' || sub === 'run-script';
      const script = run ? then : sub;
      if (!script || script.includes('$') || SCRIPTS.test(script) || (name === 'bun' && SOURCE.test(script))) return;
      if (!run && (NPM.has(script) || SOURCE.test(script))) return;
      // yarn, pnpm and bun also start the programs of the project by their name.
      if (!run && name !== 'npm' && has(script)) return void programs.push({ name: script.toLowerCase(), args: args.slice(args.indexOf(script) + 1) });
      return ask('script', `${name}${name === 'npm' || run ? ' run' : ''} ${script}`);
    }
    if (name === 'make') {
      const target = bareArgs.find((a) => !/[$=./\\]/.test(a) && !SCRIPTS.test(a) && !TARGETS.has(a));
      return target ? ask('script', `make ${target}`) : undefined;
    }
    if (KNOWN.has(name) || CMDLETS.has(name) || VERBS.test(name) || own.has(name)) return;
    // Only its version or its help.
    if (args.length === 1 && /^(--?version|--?help|-[vVh])$/.test(args[0])) return;
    if (/(^|\/)node_modules\//.test(file)) return;
    ask('program', name);
  };

  read(command, 0);
  return { programs, unknown: [...unknown.values()], whole };
}
