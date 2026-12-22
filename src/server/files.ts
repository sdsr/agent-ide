// State files (config, projects, conversations, secrets): whole-or-nothing writes, and broken files kept aside.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Writes the whole file or leaves the old one: the text goes to a temporary file first and replaces the real one in a
 * single rename, so a forced shutdown or power cut mid-save can't leave half a file behind.
 */
export function writeFileAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeFileSync(fd, text, 'utf8');
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      /* left; the next save writes it again */
    }
    throw e;
  }
  closeSync(fd);
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e: any) {
      // A virus scanner or indexer may hold the file for a moment.
      if (i < 5 && ['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) {
        pause(50 * (i + 1));
        continue;
      }
      try {
        // Still held: writing in place beats losing the save.
        writeFileSync(file, text, 'utf8');
      } finally {
        try {
          unlinkSync(tmp);
        } catch {
          /* already gone */
        }
      }
      return;
    }
  }
}

/** A file name part for "when": 2026-12-18T12-04-02-863Z. */
export function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Reads a JSON state file. Missing: `{}` (a first run). Unreadable or the wrong shape: the file is renamed to
 * `<name>.bad-<time>` so the next save can't overwrite it, and `moved` says where it went.
 */
export function readJsonFile<T>(file: string, valid: (v: any) => boolean): { value?: T; moved?: string } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e: any) {
    if (e?.code === 'ENOENT') return {};
    throw e;
  }
  try {
    const v = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (valid(v)) return { value: v as T };
  } catch {
    /* broken: kept aside below */
  }
  const moved = `${file}.bad-${stamp()}`;
  renameSync(file, moved);
  return { moved };
}
