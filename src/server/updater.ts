// In-app updates, two ways:
// - git: the app folder is a clone of the repository. Update = fast-forward pull → `npm ci` when dependencies
//   changed → build → restart (done by the server entry).
// - release: the app was installed from Ai-De-Setup.exe (app/RELEASE.json). Update = download the newest
//   GitHub release's setup exe → the server entry runs it with /update and exits; the installer swaps the files
//   and starts the new version.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { rm, rmdir } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { endAt, programPath } from '../core/proc';

export interface ReleaseInfo {
  version: string;
  tag: string;
  sha?: string;
  repo: string;
}

export type ApplyResult = { kind: 'none' } | { kind: 'restart' } | { kind: 'installer'; file: string };

const SETUP_RE = /^Ai-De-Setup-.*\.exe$/i;
/** Where release mode downloads setup files. Only the updater writes here. */
const downloadRoot = () => path.join(os.tmpdir(), 'ai-de-update');

/**
 * The SHA256 a release gives for its setup file: GitHub's own digest of the asset, or the "SHA256: `…`" line the release
 * script writes in the notes. It catches a broken or swapped download; it can't vouch for the release itself.
 */
export function releaseSha256(asset: { digest?: string } | undefined, notes: string): string | undefined {
  const d = /^sha256:([0-9a-f]{64})$/i.exec(asset?.digest ?? '');
  if (d) return d[1].toLowerCase();
  return /SHA256:\s*`?([0-9a-f]{64})/i.exec(notes)?.[1].toLowerCase();
}

/** Throws (and deletes the file) when a download doesn't match the release's hash. */
export async function verifyDownload(file: string, expected: string): Promise<void> {
  const got = await new Promise<string>((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
  if (got === expected.toLowerCase()) return;
  try {
    unlinkSync(file);
  } catch {
    /* already gone */
  }
  throw new Error(`내려받은 설치 파일이 릴리스에 적힌 것과 달라서(SHA256 불일치) 지웠어요. 다시 시도해 주세요. 계속 그러면 내려받는 중에 파일이 깨지는 거예요.`);
}

/** Compares dotted versions ("v0.2.10" > "0.2.9"). */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split(/[.+-]/).map((x) => Number(x) || 0);
  const pb = b.replace(/^v/i, '').split(/[.+-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

export interface UpdateInfo {
  mode: 'git' | 'release' | 'none';
  /** Release mode: newest release tag on GitHub. */
  latest?: string;
  supported: boolean;
  reason?: string;
  checking: boolean;
  applying: boolean;
  current?: string;
  behind: number;
  ahead: number;
  dirty: boolean;
  commits: string[];
  checkedAt?: number;
  error?: string;
  log: string[];
  /** Git mode: an earlier update pulled the new code but its install or build failed; applying again finishes it. */
  unfinished?: boolean;
}

interface RunResult {
  code: number;
  out: string;
}

/**
 * Env for git calls against the app's own repository. The user's fine-grained GITHUB_TOKEN can't read this private repo,
 * and the user chose to use the gh keyring login for updates only, so the token variables are dropped here and nowhere else.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  return env;
}

function exec(file: string, args: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(programPath(file), args, { cwd, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err: any, stdout, stderr) => {
      clearTimeout(limit);
      const out = `${stdout ?? ''}${stderr ?? ''}`.trim() || String(err?.message ?? '');
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out });
    });
    const limit = endAt(child, timeoutMs);
  });
}

const firstLines = (s: string, n = 6) => s.split(/\r?\n/).filter(Boolean).slice(0, n).join('\n');

export class Updater {
  info: UpdateInfo = { mode: 'none', supported: false, checking: false, applying: false, behind: 0, ahead: 0, dirty: false, commits: [], log: [] };
  readonly release?: ReleaseInfo;
  private latestAsset?: { name: string; url?: string; sha256?: string; size?: number };

  constructor(
    private appRoot: string,
    private onChange: (info: UpdateInfo) => void,
  ) {
    try {
      const r = JSON.parse(readFileSync(path.join(appRoot, 'RELEASE.json'), 'utf8')) as ReleaseInfo;
      if (r?.version && r?.repo) this.release = r;
    } catch {
      /* not an installed copy */
    }
    if (this.release) this.info = { ...this.info, mode: 'release', current: this.release.version };
    else if (existsSync(path.join(appRoot, '.git'))) this.info.mode = 'git';
    else this.info.reason = '앱 폴더가 git 저장소도, 설치본도 아니라서 자동 업데이트를 못 해요.';
  }

  /** Git mode: kept in .git (not the work tree) from a successful pull until the build after it succeeds. */
  private get pendingFile(): string {
    return path.join(this.appRoot, '.git', 'ai-de-update-pending.json');
  }

  private readPending(): { install: boolean } | undefined {
    try {
      const p = JSON.parse(readFileSync(this.pendingFile, 'utf8'));
      return { install: !!p?.install };
    } catch {
      return undefined;
    }
  }

  private git(args: string[], timeoutMs = 30000) {
    return exec('git', args, this.appRoot, timeoutMs, gitEnv());
  }

  private set(patch: Partial<UpdateInfo>): void {
    this.info = { ...this.info, ...patch };
    this.onChange(this.info);
  }

  private say(line: string): void {
    console.log(`업데이트: ${line}`);
    this.set({ log: [...this.info.log, line].slice(-200) });
  }

  /** The installer was downloaded but not started (work began meanwhile): the log says so instead of "restarting". */
  installHeldBack(reason: string): void {
    this.say(reason);
    this.set({ error: reason });
  }

  async check(): Promise<UpdateInfo> {
    if (this.info.mode === 'none') return this.info;
    if (this.info.checking || this.info.applying) return this.info;
    if (this.info.mode === 'release') return this.checkRelease();
    this.set({ checking: true, error: undefined });
    try {
      const upstream = await this.git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
      if (upstream.code !== 0) {
        this.set({ supported: false, reason: '현재 브랜치에 연결된 원격 브랜치(upstream)가 없어서 업데이트를 확인할 수 없어요.' });
        return this.info;
      }
      const fetched = await this.git(['fetch', '--quiet', '--prune'], 90000);
      if (fetched.code !== 0) throw new Error(`업데이트 확인 실패 (git fetch):\n${firstLines(fetched.out)}`);
      const [cur, behind, ahead, log, status] = await Promise.all([
        this.git(['rev-parse', '--short', 'HEAD']),
        this.git(['rev-list', '--count', 'HEAD..@{u}']),
        this.git(['rev-list', '--count', '@{u}..HEAD']),
        this.git(['log', '--format=%h %s', '-20', 'HEAD..@{u}']),
        this.git(['status', '--porcelain', '--untracked-files=no']),
      ]);
      this.set({
        supported: true,
        reason: undefined,
        current: cur.out,
        behind: Number(behind.out) || 0,
        ahead: Number(ahead.out) || 0,
        commits: log.out ? log.out.split(/\r?\n/) : [],
        dirty: status.out.length > 0,
        unfinished: !!this.readPending(),
        checkedAt: Date.now(),
      });
    } catch (e: any) {
      this.set({ error: String(e?.message ?? e), checkedAt: Date.now() });
    } finally {
      this.set({ checking: false });
    }
    return this.info;
  }

  // ---------------------------------------------------------------- release mode

  /**
   * Deletes setup files that earlier updates downloaded. It runs in the version the update installed, so the setup
   * that just ran may still be exiting: whatever is still in use is left for the next check.
   */
  private async cleanDownloads(): Promise<void> {
    const root = downloadRoot();
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      return;
    }
    for (const name of entries) {
      try {
        await rm(path.join(root, name), { recursive: true, force: true, maxRetries: 2, retryDelay: 300 });
      } catch {
        /* still in use */
      }
    }
    try {
      await rmdir(root);
    } catch {
      /* not empty yet */
    }
  }

  private async checkRelease(): Promise<UpdateInfo> {
    const rel = this.release!;
    this.set({ checking: true, error: undefined });
    try {
      await this.cleanDownloads();
      let tag = '';
      let title = '';
      let notes = '';
      let asset: typeof this.latestAsset;
      // gh first (its keyring login also reads a private repo); without gh, or logged out, the public API.
      const gh = await exec('gh', ['release', 'view', '--repo', rel.repo, '--json', 'tagName,name,body,assets'], this.appRoot, 60000, gitEnv());
      if (gh.code === 0) {
        const j = JSON.parse(gh.out);
        tag = j.tagName;
        title = j.name ?? '';
        notes = j.body ?? '';
        const a = (j.assets ?? []).find((x: any) => SETUP_RE.test(x.name));
        if (a) asset = { name: a.name, sha256: releaseSha256(a, notes), size: a.size };
      } else if (/release not found/i.test(gh.out)) {
        tag = '';
      } else {
        const r = await fetch(`https://api.github.com/repos/${rel.repo}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Ai-De-updater' } }).catch(() => null);
        if (!r?.ok) {
          const noGh = /ENOENT|not recognized/i.test(gh.out);
          throw new Error(
            noGh
              ? `GitHub에서 새 버전을 확인하지 못했어요 (${r ? `HTTP ${r.status}` : '연결 실패'}). 인터넷 연결을 확인하고 잠시 뒤 다시 시도해 주세요.`
              : `업데이트 확인 실패 (gh release view):\n${firstLines(gh.out)}`,
          );
        }
        const j: any = await r.json();
        tag = j.tag_name;
        title = j.name ?? '';
        notes = j.body ?? '';
        const a = (j.assets ?? []).find((x: any) => SETUP_RE.test(x.name));
        if (a) asset = { name: a.name, url: a.browser_download_url, sha256: releaseSha256(a, notes), size: a.size };
      }
      const newer = !!tag && compareVersions(tag, rel.version) > 0;
      this.latestAsset = asset;
      this.set({
        supported: true,
        reason: undefined,
        current: rel.version,
        latest: tag || undefined,
        behind: newer && asset ? 1 : 0,
        ahead: 0,
        dirty: false,
        commits: newer ? [title || tag, ...notes.split(/\r?\n/).filter((l) => l.trim())].slice(0, 30) : [],
        error: newer && !asset ? `새 버전 ${tag}에 설치 파일(Ai-De-Setup-*.exe)이 없어요.` : undefined,
        checkedAt: Date.now(),
      });
    } catch (e: any) {
      this.set({ error: String(e?.message ?? e), checkedAt: Date.now() });
    } finally {
      this.set({ checking: false });
    }
    return this.info;
  }

  private async downloadRelease(): Promise<string> {
    const rel = this.release!;
    const tag = this.info.latest!;
    const dir = path.join(downloadRoot(), tag.replace(/[^\w.-]/g, '_'));
    mkdirSync(dir, { recursive: true });
    this.say(`${tag} 설치 파일을 내려받는 중… (${Math.round((this.latestAsset?.size || 130e6) / 1e6)}MB쯤이라 몇 분 걸릴 수 있어요)`);
    const gh = await exec('gh', ['release', 'download', tag, '--repo', rel.repo, '--pattern', 'Ai-De-Setup-*.exe', '--dir', dir, '--clobber'], this.appRoot, 30 * 60000, gitEnv());
    if (gh.code !== 0) {
      const url = this.latestAsset?.url;
      if (!url) throw new Error(`내려받기 실패 (gh release download):\n${firstLines(gh.out)}`);
      const r = await fetch(url, { headers: { 'user-agent': 'Ai-De-updater' } });
      if (!r.ok || !r.body) throw new Error(`내려받기 실패: HTTP ${r.status}`);
      await pipeline(Readable.fromWeb(r.body as any), createWriteStream(path.join(dir, this.latestAsset!.name)));
    }
    const file = readdirSync(dir).find((f) => SETUP_RE.test(f));
    if (!file) throw new Error('내려받은 설치 파일을 찾지 못했어요');
    const full = path.join(dir, file);
    const expected = this.latestAsset?.sha256;
    if (expected) {
      await verifyDownload(full, expected);
      this.say('내려받은 파일이 릴리스의 SHA256과 맞아요.');
    } else {
      this.say('릴리스에 SHA256이 없어서 내려받은 파일을 확인하지 못했어요.');
    }
    return full;
  }

  /**
   * Brings the app up to date. `beforeInstall` lets the caller stop agent processes that hold files in node_modules.
   * `stillFree` throws when work began meanwhile that the install, the build or the restart would cut off (git mode; the
   * caller asks by itself before it starts a downloaded installer).
   */
  async apply(beforeInstall: () => Promise<void>, stillFree: () => void | Promise<void>): Promise<ApplyResult> {
    if (this.info.applying || this.starting) throw new Error('이미 업데이트 중이에요');
    this.starting = true;
    try {
      return await this.applyNow(beforeInstall, stillFree);
    } finally {
      this.starting = false;
    }
  }

  /** Asked to update, still checking what there is: a second click would download it twice. */
  private starting = false;

  private async applyNow(beforeInstall: () => Promise<void>, stillFree: () => void | Promise<void>): Promise<ApplyResult> {
    await this.check();
    if (this.info.mode === 'release') {
      if (this.info.error) throw new Error(this.info.error);
      if (!this.info.behind) return { kind: 'none' };
      this.set({ applying: true, error: undefined, log: [] });
      try {
        const file = await this.downloadRelease();
        this.say('설치 프로그램으로 바꾸고 다시 시작하는 중…');
        return { kind: 'installer', file };
      } catch (e: any) {
        this.set({ error: String(e?.message ?? e) });
        throw e;
      } finally {
        this.set({ applying: false });
      }
    }
    return (await this.applyGit(beforeInstall, stillFree)) ? { kind: 'restart' } : { kind: 'none' };
  }

  // ---------------------------------------------------------------- git mode

  private async applyGit(beforeInstall: () => Promise<void>, stillFree: () => void | Promise<void>): Promise<boolean> {
    const i = this.info;
    if (!i.supported) throw new Error(i.reason ?? '자동 업데이트를 쓸 수 없어요');
    if (i.error) throw new Error(i.error);
    if (i.dirty) throw new Error('앱 폴더에 커밋하지 않은 수정이 있어서 자동 업데이트를 멈췄어요. 수정을 커밋하거나 되돌린 뒤 다시 해 주세요.');
    if (i.ahead > 0) throw new Error(`앱 폴더에 GitHub에 없는 커밋이 ${i.ahead}개 있어서 자동 업데이트를 멈췄어요. 직접 git pull 해 주세요.`);
    const pending = this.readPending();
    if (i.behind === 0 && !pending) return false;

    this.set({ applying: true, error: undefined, log: [] });
    try {
      // A pull whose install or build failed last time is finished first; a new pull adds to what it must do.
      let install = pending?.install ?? false;
      if (pending) this.say('지난번에 끝나지 않은 업데이트를 이어서 하는 중…');
      if (i.behind > 0) {
        const before = (await this.git(['rev-parse', 'HEAD'])).out;
        this.say('새 버전을 받는 중… (git pull --ff-only)');
        const pull = await this.git(['pull', '--ff-only', '--quiet'], 120000);
        if (pull.code !== 0) throw new Error(`git pull 실패:\n${firstLines(pull.out)}`);
        const changed = (await this.git(['diff', '--name-only', before, 'HEAD'])).out.split(/\r?\n/);
        install ||= changed.some((f) => f === 'package.json' || f === 'package-lock.json');
        writeFileSync(this.pendingFile, JSON.stringify({ install }), 'utf8');
      }

      // Pulling took a while. Held back here, the new code waits in the folder (pendingFile) and nothing else changed.
      await stillFree();
      if (install) {
        this.say('의존성이 바뀌어서 다시 설치하는 중… (npm ci, 1~2분)');
        await beforeInstall();
        const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
        const r = existsSync(npmCli)
          ? await exec(process.execPath, [npmCli, 'ci', '--no-audit', '--no-fund'], this.appRoot, 600000)
          : await exec('cmd.exe', ['/d', '/s', '/c', 'npm ci --no-audit --no-fund'], this.appRoot, 600000);
        if (r.code !== 0) throw new Error(`npm ci 실패:\n${firstLines(r.out, 12)}`);
      }

      this.say('빌드하는 중…');
      const b = await exec(process.execPath, ['scripts/build.mjs'], this.appRoot, 300000);
      if (b.code !== 0) throw new Error(`빌드 실패:\n${firstLines(b.out, 12)}`);
      // Before pendingFile goes: held back here, applying again builds once more and restarts.
      await stillFree();
      try {
        unlinkSync(this.pendingFile);
      } catch {
        /* none */
      }
      this.set({ unfinished: false });
      this.say('다시 시작하는 중…');
      return true;
    } catch (e: any) {
      this.set({ error: String(e?.message ?? e), unfinished: !!this.readPending() });
      throw e;
    } finally {
      this.set({ applying: false });
    }
  }
}
