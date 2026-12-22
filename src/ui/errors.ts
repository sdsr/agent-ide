// Errors in the window's own code go to the app's log: the window has no console to look at, and its notices go away.
import { call } from './api';

/** A page that fails over and over must not fill the log. */
const MOST = 20;
const told = new Set<string>();

export function logError(where: string, e: unknown, more = ''): void {
  const text = [e instanceof Error ? (e.stack ?? `${e.name}: ${e.message}`) : String(e), more].filter(Boolean).join('\n').slice(0, 8000);
  const key = `${where}\n${text}`;
  if (told.size >= MOST || told.has(key)) return;
  told.add(key);
  void call('log.screen', { where, text }).catch(() => undefined);
}

export function watchErrors(): void {
  window.addEventListener('error', (e) => {
    // Chromium's note that a layout took more than one pass: nothing went wrong.
    if (/^ResizeObserver loop/.test(e.message)) return;
    logError('화면', e.error ?? `${e.message} (${e.filename}:${e.lineno})`);
  });
  window.addEventListener('unhandledrejection', (e) => logError('화면', e.reason));
}
