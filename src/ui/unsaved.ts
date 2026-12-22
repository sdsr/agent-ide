// What this window holds that is saved nowhere yet: asked about before the window closes or reloads itself.
import { useEffect } from 'react';

const KEPT = 'ai-de.drafts';

/** What the user is writing in the chat, a commit message, a task (see useDraft). A reload of the page keeps it. */
export const drafts = new Map<string, unknown>(restore());

function restore(): [string, unknown][] {
  try {
    const kept = sessionStorage.getItem(KEPT);
    sessionStorage.removeItem(KEPT);
    return kept ? JSON.parse(kept) : [];
  } catch {
    return [];
  }
}

window.addEventListener('pagehide', () => {
  try {
    // A picture still on its way to the server has nobody waiting for it after the reload.
    const list = [...drafts].map(([k, v]) => [k, k.endsWith(':atts') ? (v as { pending?: boolean }[]).filter((a) => !a.pending) : v]);
    if (list.length) sessionStorage.setItem(KEPT, JSON.stringify(list));
  } catch {
    /* too much for the browser to keep */
  }
});

/** Settings windows with changes in them, by what they are called. */
const forms = new Map<object, string>();

export function useUnsaved(what: string, changed: boolean): void {
  useEffect(() => {
    if (!changed) return;
    const me = {};
    forms.set(me, what);
    return () => void forms.delete(me);
  }, [what, changed]);
}

export const unsavedForms = (): string[] => [...forms.values()];

/** Something of some length is written and not sent. A word or two is not worth a question. */
export function longDraft(): boolean {
  return [...drafts].some(([k, v]) => (typeof v === 'string' ? v.trim().length > 20 : k.endsWith(':comments') && Array.isArray(v) && v.length > 0));
}
