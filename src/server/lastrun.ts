// How the last run ended. A run keeps running.json in logs\ and takes it away when it ends as it should; one that is
// still there at the next start means the app went down some other way. Setup, and the app window when Windows shuts
// down, end the run without that being a fault: they take the file away themselves (installer/Common.cs, Window.cs).
// The app window leaves window-crash.txt when it breaks.
import { mkdirSync, readFileSync, statSync, unlinkSync, utimes } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from './files';

export interface LastCrash {
  /** About when. */
  at: number;
  /** What the app knows of the reason; without it, it was ended from outside or broke without a word. */
  why?: string;
  version?: string;
  /** The log's last lines before it. */
  log?: string;
  /** The user has seen the notice. */
  seen?: boolean;
}

const KEEP_MS = 14 * 24 * 3600 * 1000;

export class LastRun {
  private started = 0;
  last?: LastCrash;

  constructor(
    private dir: string,
    private version: string,
  ) {}

  private file = (name: string) => path.join(this.dir, name);

  private json(name: string): any {
    try {
      return JSON.parse(readFileSync(this.file(name), 'utf8'));
    } catch {
      return undefined;
    }
  }

  private changed(name: string): number {
    try {
      return statSync(this.file(name)).mtimeMs;
    } catch {
      return 0;
    }
  }

  private drop(...names: string[]): void {
    for (const n of names) {
      try {
        unlinkSync(this.file(n));
      } catch {
        /* not there */
      }
    }
  }

  /**
   * For the process that holds the data folder, before it writes to the log: `tail` reads what the last run left there,
   * `hide` takes keys and names out of a reason.
   */
  begin(tail: () => string, hide: (s: string) => string): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      this.look(tail, hide);
    } catch {
      /* this run is marked all the same */
    }
    try {
      this.drop('window-crash.txt', 'fatal.json');
      this.started = Date.now();
      this.mark({});
    } catch {
      /* no notice at the next start; the app works all the same */
    }
    // Node's own report, for what ends it without an exception (out of memory). Only its headline is kept, by look().
    const r = process.report as (typeof process.report & { excludeEnv?: boolean }) | undefined;
    if (r) Object.assign(r, { reportOnFatalError: true, excludeEnv: true, excludeNetwork: true, compact: true, directory: this.dir, filename: 'fatal.json' });
  }

  private look(tail: () => string, hide: (s: string) => string): void {
    const reason = (s: string) => hide(s).trim().slice(0, 500);
    const was = this.json('running.json');
    const beat = this.changed('running.json');
    const fatal = this.json('fatal.json');
    const window = this.changed('window-crash.txt');
    let crash: LastCrash | undefined;
    if (was) {
      const at = Number(was.at) || beat;
      const why = was.why ?? (fatal ? reason(`${fatal.header?.event ?? '치명 오류'}: ${fatal.javascriptStack?.message ?? fatal.header?.trigger ?? ''}`) : undefined);
      // Windows started again since: the PC was turned off with the app in an Edge window or without one, most likely.
      if (why || at > Date.now() - os.uptime() * 1000) crash = { at, why, version: was.version };
    }
    if (!crash && window) crash = { at: window, why: `앱 창이 멈춰서 닫혔어요: ${reason(readFileSync(this.file('window-crash.txt'), 'utf8'))}`, version: was?.version };
    this.last = crash ?? this.json('crash.json');
    if (this.last && !(Date.now() - this.last.at < KEEP_MS)) {
      this.last = undefined;
      this.drop('crash.json');
    }
    if (!crash) return;
    crash.log = tail();
    writeFileAtomic(this.file('crash.json'), JSON.stringify(crash, null, 2));
  }

  /** The app window ended without a word of its own. */
  windowDied(why: string): void {
    try {
      if (!this.changed('window-crash.txt')) writeFileAtomic(this.file('window-crash.txt'), why);
    } catch {
      /* the log has it */
    }
  }

  private mark(more: object): void {
    writeFileAtomic(this.file('running.json'), JSON.stringify({ pid: process.pid, started: this.started, version: this.version, ...more }));
  }

  /** Called once a minute: the file's time says how long the app went on. */
  beat(): void {
    const now = new Date();
    if (this.started) utimes(this.file('running.json'), now, now, () => undefined);
  }

  /** An error ends the app. */
  fatal(why: string): void {
    if (!this.started) return;
    try {
      this.mark({ at: Date.now(), why: why.slice(0, 500) });
    } catch {
      /* the mark without a reason stays */
    }
  }

  /** The app ended as it should. */
  end(): void {
    if (this.started && this.json('running.json')?.pid === process.pid) this.drop('running.json');
  }

  seen(): void {
    if (!this.last || this.last.seen) return;
    this.last.seen = true;
    writeFileAtomic(this.file('crash.json'), JSON.stringify(this.last, null, 2));
  }
}
