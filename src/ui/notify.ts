// Desktop notifications while the window is in the background: agents finished, an approval is waiting, a task ended.
import { useEffect, useRef, useState } from 'react';
import type { UiState } from './store';

const PREF_KEY = 'ai-de.notify';

export type NotifyPref = 'on' | 'off';

function readPref(): NotifyPref {
  try {
    return localStorage.getItem(PREF_KEY) === 'off' ? 'off' : 'on';
  } catch {
    return 'on';
  }
}

function permission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

const BASE_TITLE = document.title || 'Ai-De';

/** Notifications for the room's events; returns the bell's state and its click handler. */
export function useNotifications(state: UiState) {
  const [pref, setPref] = useState<NotifyPref>(readPref);
  const [perm, setPerm] = useState(permission);
  const unseen = useRef(0);
  const prev = useRef<{ busy: boolean; perms: Set<string>; tasks: Map<string, string>; project?: string } | null>(null);

  // Back in front: clear the count in the title.
  useEffect(() => {
    const clear = () => {
      unseen.current = 0;
      document.title = BASE_TITLE;
    };
    window.addEventListener('focus', clear);
    return () => window.removeEventListener('focus', clear);
  }, []);

  const show = (title: string, body: string, tag: string) => {
    if (document.hasFocus()) return;
    unseen.current++;
    document.title = `(${unseen.current}) ${BASE_TITLE}`;
    if (pref !== 'on' || permission() !== 'granted') return;
    try {
      const n = new Notification(title, { body: body.slice(0, 180), tag, icon: '/favicon.ico' });
      n.onclick = () => {
        window.focus();
        // The app's own window (WebView2) brings itself forward: a page can't raise the window it sits in.
        (window as any).chrome?.webview?.postMessage('focus');
        n.close();
      };
    } catch {
      /* the page can't show notifications */
    }
  };

  const room = state.room;
  useEffect(() => {
    if (!room) {
      prev.current = null;
      return;
    }
    const busy = !!room.activeAgentId || room.queue.length > 0 || !!room.asking;
    const perms = new Set(room.permissions.map((p) => p.id));
    const tasks = new Map(room.tasks.map((t) => [t.id, t.status]));
    const was = prev.current;
    prev.current = { busy, perms, tasks, project: room.projectDir };
    // First look at a room (connect, project switch): what is already there is not news.
    if (!was || was.project !== room.projectDir) return;
    const name = (id: string) => state.config?.profiles.find((p) => p.id === id)?.name ?? id;

    for (const p of room.permissions) {
      if (!was.perms.has(p.id)) show(`승인이 필요해요 · ${name(p.agentId)}`, p.about ?? p.title, 'ai-de-perm');
    }
    for (const t of room.tasks) {
      const before = was.tasks.get(t.id);
      if (before === t.status) continue;
      if (t.status === 'done') show(`작업 #${t.id} 끝났어요 · ${name(t.agentId)}`, t.description, 'ai-de-task');
      if (t.status === 'failed') show(`작업 #${t.id} 실패했어요 · ${name(t.agentId)}`, t.error ?? t.description, 'ai-de-task');
    }
    if (was.busy && !busy) {
      const last = [...room.messages].reverse().find((m) => m.author !== 'user' && m.author !== 'system');
      show(last ? `${name(last.author)} 답이 끝났어요` : '에이전트 답이 끝났어요', (last?.text || last?.reacted?.join(' ') || '').replace(/\s+/g, ' ').trim(), 'ai-de-done');
    }
  }, [room?.activeAgentId, room?.queue.length, room?.asking, room?.permissions, room?.tasks, room?.projectDir]);

  const click = async (): Promise<string | undefined> => {
    const p = permission();
    if (p === 'unsupported') return '이 창에서는 알림을 쓸 수 없어요';
    if (p === 'denied') {
      // The app's own window allows notifications each time it starts; an Edge window keeps the choice in its menu.
      return (window as any).chrome?.webview
        ? '이 창의 알림이 차단돼 있어요. 앱을 닫았다가 다시 열면 다시 허용돼요.'
        : 'Edge에서 이 앱의 알림이 차단돼 있어요. 창 오른쪽 위 메뉴(…)의 사이트 권한에서 알림을 허용해 주세요.';
    }
    if (p === 'default') {
      const r = await Notification.requestPermission();
      setPerm(r);
      if (r !== 'granted') return '알림 권한을 받지 못했어요';
      setPref('on');
      localStorage.setItem(PREF_KEY, 'on');
      return;
    }
    const next: NotifyPref = pref === 'on' ? 'off' : 'on';
    setPref(next);
    try {
      localStorage.setItem(PREF_KEY, next);
    } catch {
      /* private mode */
    }
  };

  const active = pref === 'on' && perm === 'granted';
  const title =
    perm === 'granted'
      ? active
        ? '알림 켜짐: 창이 뒤에 있을 때 답이 끝나거나 승인이 필요하면 알려 드려요. 누르면 꺼져요.'
        : '알림 꺼짐. 누르면 켜져요.'
      : perm === 'denied'
        ? '알림이 차단돼 있어요'
        : '알림 권한이 필요해요. 누르면 물어봐요.';
  return { active, title, click };
}
