import { memo, type MouseEvent, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isFileLink, linkedFile } from '../core/links';
import { mdParts } from '../core/mdparts';
import { QUICK_EMOJI, shownSoFar } from '../core/reactions';
import type { AgentProfile, Attachment, ChatMessage, PermissionRequestInfo, PlanEntry, ReplyTo, ToolDetail, ToolEvent } from '../core/types';
import { token } from './api';
import { Boundary } from './Boundary';
import { FilesChip, UserRestore } from './Checkpoints';
import { Chevron, Icon, type IconName } from './icons';
import { Mascot, MascotFace } from './Mascot';
import { PopButton } from './Menu';
import { ApprovalControl, ModeControl } from './RoomControls';
import { agentIcon, Avatar, clearWantedMessage, DiffView, exportConversation, leaderOf, onFocusMessage, onUiCommand, profileOf, sendUiCommand, subject, takeWantedMessage, timeText, usageText, useApp, useDraft, useModalKeys, useOneAtATime } from './util';

const KIND_LABEL: Record<string, string> = { edit: '파일 수정', execute: '명령 실행', delete: '삭제', move: '이동', read: '읽기', search: '검색', fetch: '웹', switch_mode: '모드 전환' };

/** What can be done with a message. One object for all of them, the same until the agents change: messages redraw only when they change. */
interface MessageActs {
  react: (id: string, emoji: string) => void;
  reply: (m: ChatMessage) => void;
  goTo: (id: string) => void;
  /** Who wrote it, for a reader: '나' or the agent's name. */
  name: (author: string) => string;
}

/**
 * Messages drawn to begin with, from the newest back; the older ones come as the reader goes up. With a long conversation
 * drawn whole, every letter typed below it took three times as long, and the window twice the memory.
 */
const DRAWN = 60;

export function Chat() {
  const { state, act, toast, openFile } = useApp();
  const room = state.room!;
  const profiles = state.config?.profiles ?? [];
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const [finding, setFinding] = useState(false);
  const [wanted, setWanted] = useState<string | null>(takeWantedMessage());

  // The first message drawn, by id: the list grows at one end and is cut at the other.
  const top = useRef<string | undefined>(undefined);
  const last = useRef<string | undefined>(undefined);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const all = room.messages;
  let start = all.findIndex((m) => m.id === top.current);
  // Gone: the oldest of a very long conversation were dropped, or this is another conversation, which opens at its end.
  const other = start < 0 && !all.some((m) => m.id === last.current);
  if (start < 0) start = other ? all.length : 0;
  if (other || (stick.current && all.length - start > 2 * DRAWN)) start = Math.max(0, all.length - DRAWN);
  const goal = wanted ? all.findIndex((m) => m.id === wanted) : -1;
  if (goal >= 0 && goal < start) start = Math.max(0, goal - 10);
  // Find looks through what is drawn.
  if (finding) start = 0;
  /** How far the view was from the end when older messages were put before it: it stays there. */
  const fromEnd = useRef<number | undefined>(undefined);
  const older = () => {
    const el = listRef.current;
    if (!el || !start) return;
    fromEnd.current = el.scrollHeight - el.scrollTop;
    stick.current = false;
    top.current = all[Math.max(0, start - (all.length - start))].id;
    redraw();
  };

  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (!stick.current && el.scrollTop < 600) older();
  };
  useLayoutEffect(() => {
    top.current = all[start]?.id;
    last.current = all.at(-1)?.id;
    if (other) stick.current = true;
    const el = listRef.current;
    if (!el) return;
    if (fromEnd.current !== undefined) el.scrollTop = el.scrollHeight - fromEnd.current;
    else if (stick.current) el.scrollTop = el.scrollHeight;
    fromEnd.current = undefined;
  }, [room.messages, room.permissions, start]);
  // The composer grows when a turn ends, over the end of the answer: follow that too.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const o = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    o.observe(el);
    return () => o.disconnect();
  }, []);

  const byId = useMemo(() => new Map(profiles.map((p) => [p.id, p])), [profiles]);
  useEffect(() => onUiCommand((c) => c === 'find' && setFinding(true)), []);

  const [, setReply] = useReplyDraft();
  const now = useRef({ act, setReply, messages: room.messages, toast });
  now.current = { act, setReply, messages: room.messages, toast };
  const acts = useMemo<MessageActs>(
    () => ({
      react: (id, emoji) => void now.current.act('msg.react', { id, emoji }),
      reply: (m) => {
        now.current.setReply({ id: m.id, n: m.n, author: m.author, text: m.text.slice(0, 300) });
        sendUiCommand('focus-composer');
      },
      goTo: (id) => (now.current.messages.some((m) => m.id === id) ? setWanted(id) : now.current.toast('오래돼서 대화에 남아 있지 않은 메시지예요', 'info')),
      name: (author) => (author === 'user' ? '나' : (byId.get(author)?.name ?? author)),
    }),
    [byId],
  );

  // A search result, or the message a reply answers: scroll to the message once it is in the list and flash it.
  useEffect(() => onFocusMessage(setWanted), []);
  useEffect(() => {
    if (!wanted) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-mid="${CSS.escape(wanted)}"]`);
    if (!el) return;
    stick.current = false;
    el.scrollIntoView({ block: 'center' });
    el.classList.add('flash');
    window.setTimeout(() => el.classList.remove('flash'), 1800);
    clearWantedMessage();
    setWanted(null);
  }, [wanted, room.messages]);

  /** A link to a file opens it here: to the browser it would be an address of this app, which has no such page. */
  const onLink = (e: MouseEvent<HTMLDivElement>) => {
    const href = (e.target as Element).closest?.('a')?.getAttribute('href');
    if (href == null) return;
    // A footnote.
    if (href.startsWith('#')) {
      e.preventDefault();
      return void document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ block: 'center' });
    }
    const file = linkedFile(href, room.projectDir);
    if (file === undefined) return;
    e.preventDefault();
    if (file) openFile(file);
    else toast(href ? '프로젝트 안의 파일이 아니라서 여기에서 열 수 없어요' : '주소가 없는 링크예요');
  };

  return (
    <section className="chat">
      {finding && <FindBar listRef={listRef} onClose={() => setFinding(false)} />}
      <div className="messages" ref={listRef} onScroll={onScroll} onClick={onLink}>
        {room.messages.length === 0 && <EmptyHint />}
        {start > 0 && (
          <button type="button" className="btn small older" onClick={older}>
            이전 메시지 {start}개 더 보기
          </button>
        )}
        {(start ? all.slice(start) : all).map((m) => (
          <Message key={m.id} m={m} profile={byId.get(m.author)} acts={acts} />
        ))}
      </div>
      {room.permissions.length > 0 && (
        <div className="perm-stack">
          {room.permissions.map((p) => (
            <Permission key={p.id} p={p} profile={byId.get(p.agentId)} />
          ))}
        </div>
      )}
      <Composer profiles={profiles.filter((p) => p.enabled)} />
    </section>
  );
}

export function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}초`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}분 ${s % 60}초`;
  return `${Math.floor(m / 60)}시간 ${m % 60}분`;
}

/** How long the answer took; counts up while it streams. */
function Elapsed({ m }: { m: ChatMessage }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!m.streaming) return;
    const t = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [m.streaming]);
  const ms = (m.streaming ? Date.now() : (m.doneTs ?? m.ts)) - m.ts;
  if (!m.streaming && ms < 1000) return null;
  return (
    <span className="time" title={m.streaming ? '답하는 중' : '답하는 데 걸린 시간'}>
      {durationText(ms)}
    </span>
  );
}

const PLAN_MARK: Record<PlanEntry['status'], string> = { completed: '✓', in_progress: '◐', pending: '○' };

/** The agent's to-do list: open while the answer streams, folded once it is done. */
function PlanView({ plan, live }: { plan: PlanEntry[]; live: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const shown = open ?? live;
  const done = plan.filter((e) => e.status === 'completed').length;
  const now = plan.find((e) => e.status === 'in_progress');
  return (
    <div className="plan">
      <button className="tools-sum" onClick={() => setOpen(!shown)}>
        <Chevron open={shown} /> 할 일 {done}/{plan.length}
        {!shown && now && <span className="hint"> · {now.content.length > 60 ? now.content.slice(0, 60) + '…' : now.content}</span>}
      </button>
      {shown && (
        <ul className="plan-list">
          {plan.map((e, i) => (
            <li key={i} className={e.status}>
              <span className="mark">{PLAN_MARK[e.status]}</span>
              <span>{e.content}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A long conversation: offers to carry on in a new one from a summary (never does it by itself). */
function LongHint({ onSummarize }: { onSummarize: () => void }) {
  const { state } = useApp();
  const room = state.room!;
  const [hidden, setHidden] = useState<string | null>(null);
  const sid = state.sessions?.activeId ?? '';
  let pct = 0;
  for (const m of room.messages) if (m.usage?.used && m.usage.size) pct = Math.max(pct, m.usage.used / m.usage.size);
  const long = room.messages.length >= 200 || pct >= 0.7;
  if (!long || hidden === sid || room.activeAgentId) return null;
  return (
    <div className="long-hint">
      <span>
        대화가 길어졌어요{pct >= 0.7 ? ` (컨텍스트 ${Math.round(pct * 100)}%)` : ''}. 요약해서 새 대화로 이어가면 에이전트가 더 정확하고 빨라져요.
      </span>
      <button className="btn small" onClick={onSummarize}>
        요약해서 새 대화로
      </button>
      <button className="icon-btn" title="닫기" aria-label="닫기" onClick={() => setHidden(sid)}>
        <Icon name="close" />
      </button>
    </div>
  );
}

/** Find in the conversation (Ctrl+F): highlights every match in the shown messages and steps through them. */
function FindBar({ listRef, onClose }: { listRef: React.RefObject<HTMLDivElement | null>; onClose: () => void }) {
  const { state } = useApp();
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const [count, setCount] = useState(0);
  const ranges = useRef<Range[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const hl = (globalThis as any).CSS?.highlights as Map<string, unknown> | undefined;
  const Highlight = (globalThis as any).Highlight;
  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      hl?.delete('find');
      hl?.delete('find-current');
    };
  }, []);
  useEffect(() => onUiCommand((c) => c === 'find' && inputRef.current?.select()), []);
  useEffect(() => {
    const root = listRef.current;
    const needle = q.toLowerCase();
    const found: Range[] = [];
    if (root && needle) {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n && found.length < 2000; n = walk.nextNode()) {
        const text = (n.nodeValue ?? '').toLowerCase();
        for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
          const r = document.createRange();
          r.setStart(n, at);
          r.setEnd(n, at + needle.length);
          found.push(r);
        }
      }
    }
    ranges.current = found;
    setCount(found.length);
    setIdx((i) => (found.length ? Math.min(i, found.length - 1) : 0));
    if (hl && Highlight) {
      if (found.length) hl.set('find', new Highlight(...found));
      else hl.delete('find');
    }
  }, [q, state.room?.messages]);
  useEffect(() => {
    const r = ranges.current[idx];
    if (!r) {
      hl?.delete('find-current');
      return;
    }
    if (hl && Highlight) hl.set('find-current', new Highlight(r));
    (r.startContainer.parentElement as HTMLElement | null)?.scrollIntoView({ block: 'center' });
  }, [idx, count]);
  const step = (d: number) => count && setIdx((i) => (i + d + count) % count);
  return (
    <div className="find-bar">
      <input
        ref={inputRef}
        className="inp"
        placeholder="대화에서 찾기"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setIdx(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <span className="hint">{q ? (count ? `${idx + 1}/${count}` : '없음') : ''}</span>
      <button className="icon-btn" title="이전 (Shift+Enter)" onClick={() => step(-1)}>
        ↑
      </button>
      <button className="icon-btn" title="다음 (Enter)" onClick={() => step(1)}>
        ↓
      </button>
      <button className="icon-btn" title="닫기 (Esc)" aria-label="닫기" onClick={onClose}>
        <Icon name="close" />
      </button>
    </div>
  );
}

function EmptyHint() {
  const { state, openConnect } = useApp();
  const room = state.room!;
  const profiles = state.config?.profiles ?? [];
  const leader = leaderOf(profiles, room.settings);
  const names = profiles.filter((p) => p.enabled).map((p) => '@' + p.id);
  if (!names.length)
    return (
      <div className="empty-chat">
        <Mascot pose="hello" size={120} />
        <b>함께할 AI를 먼저 연결해 주세요</b>
        <p>Claude, GPT, Gemini, Grok이나 내 컴퓨터의 AI를 쓸 수 있어요.</p>
        <button className="btn primary" onClick={openConnect}>
          AI 연결하기
        </button>
      </div>
    );
  return (
    <div className="empty-chat">
      <Mascot pose="hello" size={120} />
      <b>무엇을 함께 만들까요?</b>
      {room.settings.mode === 'chat' && names.length === 1 && <p>하고 싶은 일을 적으면 {names[0]}에게 가요. AI를 더 연결하면 함께 답해요.</p>}
      {room.settings.mode === 'chat' && names.length > 1 && <p>그냥 쓰면 {names.join(', ')} 순서로 모두 답해요. @이름을 붙이면 그 에이전트만 답해요.</p>}
      {room.settings.mode === 'lead' && <p>메시지는 리더 @{leader}에게 가요. 리더가 필요할 때 다른 에이전트에게 의견을 물어요.</p>}
      {room.settings.mode === 'parallel' && (
        <p>
          <code>/task @{names[0]?.slice(1) ?? '이름'} 할 일</code>이라고 쓰면 별도 브랜치에서 작업해요. 이름을 여럿 쓰면 같은 일을 각자 해서 비교할 수 있어요.
          {!room.isGitRepo && (
            <>
              <br />이 폴더는 아직 git 저장소가 아니라서 병렬 작업은 못 해요.
            </>
          )}
        </p>
      )}
    </div>
  );
}

const useReplyDraft = () => useDraft<ReplyTo | null>(`chat:${useApp().state.sessions?.activeId ?? ''}:reply`, null);

/** React and reply, next to the message's small print. */
function MessageTools({ m, acts }: { m: ChatMessage; acts: MessageActs }) {
  return (
    <span className="acts">
      <PopButton button={<Icon name="smile" size={15} />} title="이모지로 반응하기" className="msg-act" popClass="emoji-pop" side="top">
        {(close) =>
          QUICK_EMOJI.map((e) => (
            <button
              key={e}
              type="button"
              className={m.reactions?.some((r) => r.emoji === e && r.by.includes('user')) ? 'on' : ''}
              onClick={() => {
                close();
                acts.react(m.id, e);
              }}
            >
              {e}
            </button>
          ))
        }
      </PopButton>
      {!m.reacted && (
        <button type="button" className="msg-act" title="이 메시지에 답장하기" aria-label="이 메시지에 답장하기" onClick={() => acts.reply(m)}>
          <Icon name="reply" size={15} />
        </button>
      )}
    </span>
  );
}

/** The emoji on a message, with who put them there; a click adds the user's own or takes it back. */
function Reactions({ m, acts }: { m: ChatMessage; acts: MessageActs }) {
  if (!m.reactions?.length) return null;
  return (
    <div className="reacts">
      {m.reactions.map((r) => {
        const mine = r.by.includes('user');
        const who = r.by.map(acts.name).join(', ');
        return (
          <button key={r.emoji} type="button" className={mine ? 'on' : ''} title={`${who} · 누르면 ${mine ? '내 리액션을 지워요' : '나도 반응해요'}`} aria-label={`${r.emoji} ${who}`} aria-pressed={mine} onClick={() => acts.react(m.id, r.emoji)}>
            <span className="emoji">{r.emoji}</span>
            <span>{r.by.length === 1 ? who : r.by.length}</span>
          </button>
        );
      })}
    </div>
  );
}

/** The message this one answers; a click goes there. */
function Quote({ r, acts }: { r: ReplyTo; acts: MessageActs }) {
  return (
    <button type="button" className="quote" title="답장한 메시지로 가요" onClick={() => acts.goTo(r.id)}>
      <Icon name="reply" size={13} />
      <b>{acts.name(r.author)}</b>
      <span>{r.text.replace(/\s+/g, ' ')}</span>
    </button>
  );
}

const MD_PLUGINS = [remarkGfm];
const MD_COMPONENTS: Components = { a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer noopener">{children}</a> };

/** Paths on this computer too, which agents link files with (see linkedFile); the rest is what react-markdown lets through. */
const mdUrl = (u: string) => (isFileLink(u) ? u : defaultUrlTransform(u));

/** Part of an answer, read again only when its own text changes: a long answer read whole with every bit of text took a processor core and more. */
const MdPart = memo(function MdPart({ text, next }: { text: string; next: boolean }) {
  return (
    <>
      {next && '\n'}
      {/* An answer the reader of Markdown can't take is shown as it was written. */}
      <Boundary of={text} instead={<div className="md-plain">{text}</div>}>
        <Markdown remarkPlugins={MD_PLUGINS} components={MD_COMPONENTS} urlTransform={mdUrl}>
          {text}
        </Markdown>
      </Boundary>
    </>
  );
});

const Message = memo(function Message({ m, profile, acts }: { m: ChatMessage; profile?: AgentProfile; acts: MessageActs }) {
  if (m.kind === 'system') {
    return (
      <div className={`sys ${m.share ? 'share' : ''}`} data-mid={m.id}>
        <span>{m.text}</span>
        {m.files && <FilesChip m={m} />}
      </div>
    );
  }
  if (m.author === 'user') {
    return (
      <div className={`msg user${m.kind === 'error' ? ' error' : ''}`} data-mid={m.id}>
        <div className="body">
          {m.reply && <Quote r={m.reply} acts={acts} />}
          {!!m.attachments?.length && <Thumbs list={m.attachments} />}
          {m.text && <div className="bubble">{m.text}</div>}
          <Reactions m={m} acts={acts} />
          <div className="under">
            <MessageTools m={m} acts={acts} />
            <UserRestore m={m} />
            <span className="time">{timeText(m.ts)}</span>
          </div>
        </div>
      </div>
    );
  }
  const name = profile?.name ?? m.author;
  const color = profile?.color ?? '#888';
  return (
    <div className={`msg${m.kind === 'error' ? ' error' : ''}`} data-mid={m.id}>
      <Avatar name={name} color={color} icon={agentIcon(profile)} size={24} />
      <div className="body">
        <div className="head">
          <span className="who">{name}</span>
          {m.taskId && <span className="task-tag">작업 #{m.taskId}</span>}
          {m.review && <span className="task-tag review" title={`@${m.review.authorId}의 변경을 자동으로 리뷰했어요`}>리뷰 · @{m.review.authorId}{m.review.taskId ? ` #${m.review.taskId}` : ''}</span>}
          {m.askedBy && <span className="task-tag ask" title={m.question}>@{m.askedBy}의 질문에 답</span>}
          <span className="time">{timeText(m.ts)}</span>
          {/* How long it took and what it used: with the pointer or focus on the message. */}
          {m.streaming ? (
            <Elapsed m={m} />
          ) : (
            <span className="more">
              {m.doneTs && <Elapsed m={m} />}
              {m.usage && usageText(m.usage) && <span className="time">{usageText(m.usage)}</span>}
            </span>
          )}
          {!m.streaming && <MessageTools m={m} acts={acts} />}
        </div>
        {m.reply && <Quote r={m.reply} acts={acts} />}
        {m.askedBy && m.question && <div className="asked">{m.question.length > 300 ? m.question.slice(0, 300) + '…' : m.question}</div>}
        {m.thought && (
          <details className="thought">
            <summary>생각 과정</summary>
            <div>{m.thought}</div>
          </details>
        )}
        {!!m.plan?.length && <PlanView plan={m.plan} live={!!m.streaming} />}
        {!!m.tools?.length && <ToolList m={m} />}
        {!!m.attachments?.length && <Thumbs list={m.attachments} />}
        {m.reacted && <div className="reacted">{m.reacted.join(' ')} 로 반응했어요</div>}
        <div className="md">
          {mdParts(m.streaming ? shownSoFar(m.text) : m.text).map((part, i) => (
            <MdPart key={i} text={part} next={i > 0} />
          ))}
          {m.streaming && <span className="cursor" />}
        </div>
        {m.files && <FilesChip m={m} />}
        {m.proposal && <ProposalCard m={m} />}
        <Reactions m={m} acts={acts} />
      </div>
    </div>
  );
});

/** Tasks an agent proposed, waiting for the user: who does what can be changed before they start. */
function ProposalCard({ m }: { m: ChatMessage }) {
  const { state, act, toast } = useApp();
  const p = m.proposal!;
  const enabled = (state.config?.profiles ?? []).filter((x) => x.enabled);
  const [items, setItems] = useState(p.items);
  const [busy, setBusy] = useState(false);
  // The same message arrives again as a new object (a reconnect, another update): keep edits unless the plan changed.
  const sig = JSON.stringify(p.items);
  useEffect(() => setItems(p.items), [sig]);
  if (p.state !== 'pending')
    return (
      <div className="proposal done">
        작업 계획 {p.items.length}개 ·{' '}
        {p.state === 'approved' ? `승인했어요${p.tasks?.length ? ` (작업 ${p.tasks.map((id) => `#${id}`).join(', ')})` : ''}` : '버렸어요'}
      </div>
    );
  const set = (i: number, patch: Partial<(typeof items)[number]>) => setItems(items.map((x, k) => (k === i ? { ...x, ...patch } : x)));
  const ok = items.some((x) => x.description.trim() && x.agentIds.some((id) => enabled.some((p) => p.id === id)));
  const approve = async () => {
    setBusy(true);
    const r = await act<string[]>('task.approve', { msgId: m.id, items });
    setBusy(false);
    if (r) toast(`작업 ${r.length}개를 맡겼어요`, 'info');
  };
  return (
    <div className="proposal">
      <div className="p-head">작업 계획 {items.length}개 · 승인하면 시작해요</div>
      {items.map((it, i) => (
        <div key={i} className="p-item">
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            {enabled.map((a) => (
              <label key={a.id} className={`agent-pick ${it.agentIds.includes(a.id) ? 'on' : ''}`}>
                <input
                  type="checkbox"
                  checked={it.agentIds.includes(a.id)}
                  onChange={() => set(i, { agentIds: it.agentIds.includes(a.id) ? it.agentIds.filter((x) => x !== a.id) : [...it.agentIds, a.id] })}
                />
                {a.name}
              </label>
            ))}
            <button className="btn small ghost" onClick={() => setItems(items.filter((_, k) => k !== i))} title="이 작업을 계획에서 빼요">
              빼기
            </button>
          </div>
          <textarea className="inp" rows={2} value={it.description} onChange={(e) => set(i, { description: e.target.value })} />
        </div>
      ))}
      <div className="t-actions">
        <button className="btn small primary" disabled={!ok || busy} onClick={approve}>
          승인하고 시작
        </button>
        <button className="btn small ghost" disabled={busy} onClick={() => setItems([...items, { agentIds: enabled[0] ? [enabled[0].id] : [], description: '' }])}>
          작업 추가
        </button>
        <button className="btn small ghost" disabled={busy} onClick={() => act('task.dropPlan', { msgId: m.id })}>
          버리기
        </button>
      </div>
    </div>
  );
}

export const attUrl = (id: string) => `/att/${encodeURIComponent(id)}?t=${encodeURIComponent(token)}`;

/** Attached images as thumbnails; a click shows one large. */
function Thumbs({ list, onRemove }: { list: (Attachment & { pending?: boolean })[]; onRemove?: (id: string) => void }) {
  const [big, setBig] = useState<Attachment | null>(null);
  return (
    <div className="thumbs">
      {list.map((a) => (
        <div key={a.id} className={`thumb ${a.pending ? 'pending' : ''}`} title={`${a.name} · ${Math.max(1, Math.round(a.size / 1024))}KB`}>
          {a.pending ? <span className="hint">올리는 중…</span> : <img src={attUrl(a.id)} alt={a.name} onClick={() => setBig(a)} />}
          {onRemove && !a.pending && (
            <button className="x" title="첨부 빼기" aria-label="첨부 빼기" onClick={() => onRemove(a.id)}>
              <Icon name="close" size={12} />
            </button>
          )}
        </div>
      ))}
      {big && <Lightbox a={big} onClose={() => setBig(null)} />}
    </div>
  );
}

function Lightbox({ a, onClose }: { a: Attachment; onClose: () => void }) {
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, onClose);
  useEffect(() => back.current?.focus(), []);
  return (
    <div ref={back} className="modal-back" onMouseDown={onClose} tabIndex={-1}>
      <img className="lightbox" src={attUrl(a.id)} alt={a.name} />
    </div>
  );
}

/** Reads a picked, pasted or dropped image, scaled down so a screenshot stays small enough to send. Returns base64. */
async function prepareImage(file: File): Promise<{ name: string; data: string }> {
  const MAX_SIDE = 1600;
  const toBase64 = (b: Blob) =>
    new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
      r.onerror = () => reject(new Error('이미지를 읽지 못했어요'));
      r.readAsDataURL(b);
    });
  const name = file.name || 'image.png';
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error(`${name}: 이미지로 읽을 수 없는 파일이에요`);
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  if (scale === 1 && file.size <= 1_500_000 && /^image\/(png|jpeg|gif|webp)$/.test(file.type)) return { name, data: await toBase64(file) };
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  const blob = (type: string, q?: number) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, q));
  // PNG keeps screenshots' text sharp; photos that come out big go as JPEG.
  let out = await blob('image/png');
  if (!out || out.size > 2_000_000) out = await blob('image/jpeg', 0.85);
  if (!out) throw new Error(`${name}: 이미지를 줄이지 못했어요`);
  return { name, data: await toBase64(out) };
}

const STATUS_LABEL: Record<string, string> = { pending: '대기', in_progress: '실행 중', completed: '완료', failed: '실패' };
/** Tools shown while an answer streams and the list is closed: the latest few. */
const LIVE_TAIL = 3;

/** An answer's tool calls: one summary line that opens into the list; each tool opens into its input and output. */
function ToolList({ m }: { m: ChatMessage }) {
  const tools = m.tools!;
  const [open, setOpen] = useState(false);
  const counts = new Map<string, number>();
  let added = 0;
  let removed = 0;
  for (const t of tools) {
    const k = KIND_LABEL[t.kind ?? ''] ?? '기타';
    counts.set(k, (counts.get(k) ?? 0) + 1);
    for (const e of t.edits ?? []) {
      added += e.added;
      removed += e.removed;
    }
  }
  const running = tools.filter((t) => t.status === 'pending' || t.status === 'in_progress').length;
  const failed = tools.filter((t) => t.status === 'failed').length;
  const shown = open ? tools : m.streaming ? tools.slice(-LIVE_TAIL) : [];
  return (
    <div className="tools">
      <button className="tools-sum" onClick={() => setOpen((v) => !v)} title={open ? '도구 목록 접기' : '도구 목록 펼치기'}>
        <Chevron open={open} />
        <span className="sub">
          {[...counts].map(([k, n]) => `${k} ${n}`).join(' · ')}
          {running ? ` · 실행 중 ${running}` : ''}
          {failed ? ` · 실패 ${failed}` : ''}
        </span>
        {/* With the turn's changed files known, their count is said once, on the line for them. */}
        {!m.files && (added > 0 || removed > 0) && (
          <span className="lines">
            <span className="add">+{added}</span> <span className="del">−{removed}</span>
          </span>
        )}
      </button>
      {shown.length > 0 && (
        <div className="tool-rows">
          {!open && tools.length > shown.length && <div className="hint tool-more">… 앞의 {tools.length - shown.length}개</div>}
          {shown.map((t) => (
            <ToolRow key={t.id} msgId={m.id} t={t} />
          ))}
        </div>
      )}
    </div>
  );
}

/** A path inside the project, shown from the project folder. */
function rel(p: string, root: string | undefined): string {
  if (!root) return p;
  const norm = (x: string) => x.replace(/\//g, '\\').toLowerCase();
  const r = norm(root).replace(/\\+$/, '') + '\\';
  return norm(p).startsWith(r) ? p.slice(r.length).replace(/\\/g, '/') : p;
}

function ToolRow({ msgId, t }: { msgId: string; t: ToolEvent }) {
  const { act, state } = useApp();
  const root = state.room?.projectDir;
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<ToolDetail | null | undefined>(undefined);
  // The state the tool was in when its detail was read. Its output grows while it runs: read again each time it is
  // opened until then, and once more when it ends.
  const readAt = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!open || !t.hasDetail || (readAt.current === t.status && t.status !== 'in_progress' && t.status !== 'pending')) return;
    let live = true;
    void act<ToolDetail | null>('tool.detail', { msgId, toolId: t.id }).then((d) => {
      if (!live) return;
      if (d !== undefined) readAt.current = t.status;
      setDetail(d ?? null);
    });
    return () => {
      live = false;
    };
  }, [open, t.status, t.hasDetail]);
  const edits = t.edits ?? [];
  return (
    <div className={`tool-row ${t.status}`}>
      <button className="tool-line" aria-expanded={open} onClick={() => setOpen(!open)} title={`${KIND_LABEL[t.kind ?? ''] ?? t.kind ?? '도구'} · ${STATUS_LABEL[t.status] ?? t.status}`}>
        <i className="dot" />
        <span className="kind">{KIND_LABEL[t.kind ?? ''] ?? t.kind ?? '도구'}</span>
        <span className="t">{t.title}</span>
        {t.brief && t.brief !== t.title && <span className="brief">{rel(t.brief, root)}</span>}
        {edits.length > 0 && (
          <span className="lines">
            <span className="add">+{edits.reduce((n, e) => n + e.added, 0)}</span> <span className="del">−{edits.reduce((n, e) => n + e.removed, 0)}</span>
          </span>
        )}
      </button>
      {open && (
        <div className="tool-detail">
          {!t.hasDetail ? (
            <div className="hint">이 도구는 자세한 내용을 보내지 않았어요.</div>
          ) : detail === undefined ? (
            <div className="hint">불러오는 중…</div>
          ) : detail === null ? (
            <div className="hint">자세한 내용이 남아 있지 않아요.</div>
          ) : (
            <>
              {detail.input && (
                <>
                  <div className="lbl">입력</div>
                  <pre>{detail.input}</pre>
                </>
              )}
              {detail.diffs?.map((d) => (
                <div key={d.path}>
                  <div className="lbl">{rel(d.path, root)}</div>
                  <DiffView diff={d.text} />
                </div>
              ))}
              {detail.output && (
                <>
                  <div className="lbl">결과</div>
                  <pre>{detail.output}</pre>
                </>
              )}
              {!!detail.images?.length && (
                <>
                  <div className="lbl">이미지</div>
                  <Thumbs list={detail.images.map((i, k) => ({ id: i.id, mime: i.mime, name: `${t.title} ${k + 1}`, size: 0 }))} />
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Permission({ p, profile }: { p: PermissionRequestInfo; profile?: AgentProfile }) {
  const { act } = useApp();
  const answer = (optionId: string | null) => act('perm.answer', { id: p.id, optionId });
  // One main button: the yes that covers only this request.
  const main = (p.options.find((o) => o.kind === 'allow_once') ?? p.options.find((o) => o.kind.startsWith('allow')))?.optionId;
  // A command is folded: what it is for and what to look out for tell more than its text. Not a short one, which reads
  // as fast, nor one to be careful with that nobody described.
  const code = p.command;
  const short = code !== undefined && code.length <= 80 && !code.trim().includes('\n');
  const [open, setOpen] = useState(code === undefined || short || (!!p.careful && !p.said));
  const lines = code?.trim().split('\n').length ?? 0;
  // The plain yes and no in the app's words; where there is more than one of a kind, the agent's names tell them apart.
  const only = (kind: string) => p.kind !== 'switch_mode' && p.options.filter((o) => o.kind === kind).length === 1;
  const label = (o: PermissionRequestInfo['options'][number]) => (o.kind === 'allow_once' && only(o.kind) ? '이번만 허용' : o.kind === 'reject_once' && only(o.kind) ? '거절' : o.name);
  return (
    <div className={`perm${p.careful ? ' careful' : ''}`}>
      <div className="title">
        <Icon name={p.careful ? 'alert' : 'lock'} /> {subject(profile?.name ?? p.agentId)} {p.wants}
        {p.taskId && <span className="hint">작업 #{p.taskId}</span>}
      </div>
      <div className="about" title={p.said ? '에이전트가 적은 설명이에요. 실제 명령은 「명령 보기」에서 볼 수 있어요.' : undefined}>
        {p.about ?? p.title}
      </div>
      {!!p.facts?.length && (
        <div className="facts">
          {p.facts.map((f) => (
            <span key={f.text} className={f.level}>
              {f.text}
            </span>
          ))}
        </div>
      )}
      {code !== undefined && !(short && !p.detail) && (
        <button type="button" className="more" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Chevron open={open} /> 명령 보기{lines > 1 ? ` (${lines}줄)` : ''}
        </button>
      )}
      {open && code !== undefined && <pre>{code}</pre>}
      {open && p.detail && <pre>{p.detail}</pre>}
      <div className="opts">
        {p.options.map((o) => (
          <button
            key={o.optionId}
            className={`btn small ${o.optionId === main ? 'primary' : ''}`}
            title={o.hint ?? (o.kind === 'allow_always' ? '다시 묻지 않는 범위는 에이전트가 정해요' : undefined)}
            onClick={() => answer(o.optionId)}
          >
            {label(o)}
          </button>
        ))}
        {/* An agent that offers no way to say no to this one request (none at all, or only "never again") still gets one. */}
        {!p.options.some((o) => o.kind === 'reject_once') && (
          <button className="btn small" onClick={() => answer(null)}>
            거절
          </button>
        )}
      </div>
    </div>
  );
}

/** Who is answering, and how many wait their turn. */
function BusyNote() {
  const { state } = useApp();
  const room = state.room!;
  const nameOf = (id: string) => profileOf(state, id)?.name ?? id;
  const text = room.asking ? `${nameOf(room.asking.from)} → ${nameOf(room.asking.to)}에게 묻는 중` : room.activeAgentId ? `${nameOf(room.activeAgentId)} 응답 중` : '준비 중';
  return (
    <span className="busy-note" role="status">
      <MascotFace size={16} busy />
      <span className="busy-text">
        {text}
        {room.queue.length > 0 && ` · 대기 ${room.queue.length}`}
      </span>
    </span>
  );
}

type PendingAttachment = Attachment & { pending?: boolean };
const NO_ATTS: PendingAttachment[] = [];

function Composer({ profiles }: { profiles: AgentProfile[] }) {
  const { act, state, toast, confirm } = useApp();
  // Each conversation keeps its own unsent message.
  const chat = state.sessions?.activeId ?? '';
  const [text, setText] = useDraft(`chat:${chat}:text`, '');
  const [atts, setAtts] = useDraft(`chat:${chat}:atts`, NO_ATTS);
  const [reply, setReply] = useReplyDraft();
  const [sending, sendOnce] = useOneAtATime();
  // Group chat with no agent allowed to edit: every answer is an opinion, which a request to change files doesn't expect.
  const rs = state.room?.settings;
  const noEditor = rs?.mode === 'chat' && profiles.length > 0 && !profiles.some((p) => p.enabled && rs.executorIds.includes(p.id));
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const attach = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith('image/'));
    if (files.length && !images.length) toast('이미지 파일만 첨부할 수 있어요');
    for (const f of images.slice(0, 10)) {
      const tmp = `pending-${Math.random()}`;
      setAtts((a) => [...a, { id: tmp, name: f.name || 'image', mime: f.type, size: f.size, pending: true }]);
      try {
        const img = await prepareImage(f);
        const saved = await act<Attachment>('attach.add', img);
        setAtts((a) => (saved ? a.map((x) => (x.id === tmp ? saved : x)) : a.filter((x) => x.id !== tmp)));
      } catch (e: any) {
        setAtts((a) => a.filter((x) => x.id !== tmp));
        toast(e?.message ?? String(e));
      }
    }
  };
  const removeAtt = (id: string) => {
    setAtts((a) => a.filter((x) => x.id !== id));
    void act('attach.remove', { id });
  };
  const [pop, setPop] = useState<{ kind: '@' | '/'; query: string; index: number } | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => onUiCommand((c) => c === 'focus-composer' && ref.current?.focus()), []);
  useEffect(() => setPop(null), [chat]);
  // As tall as the text, however it got there: typed, sent, or another conversation's.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    if (text) el.style.height = Math.min(220, el.scrollHeight) + 'px';
  }, [text, chat]);

  const commands = useMemo(() => {
    const list: { id: string; name: string; color: string; icon?: IconName }[] = [
      { id: 'task', name: '병렬 작업: /task @이름 할 일', color: '#f0b44c' },
      { id: 'summary', name: '대화를 요약해서 새 대화로 이어가기: /summary [@이름]', color: '#7fb4ff' },
      { id: 'export', name: '이 대화를 Markdown 파일로 내보내기', color: '#7fb4ff' },
    ];
    for (const p of state.plugins) {
      if (!p.enabled) continue;
      for (const c of p.commands) if (!list.some((x) => x.id === c.name)) list.push({ id: c.name, name: `${c.description ?? ''} · ${p.name}`, color: '#c792ea' });
    }
    return list;
  }, [state.plugins]);

  const candidates = useMemo(() => {
    if (!pop) return [];
    const q = pop.query.toLowerCase();
    if (pop.kind === '/') return commands.filter((c) => c.id.startsWith(q)).slice(0, 10);
    const list = [...profiles.map((p) => ({ id: p.id, name: p.name, color: p.color, icon: agentIcon(p) })), { id: 'all', name: '전원', color: '#6f7891', icon: 'users' as const }];
    return list.filter((c) => c.id.startsWith(q) || c.name.toLowerCase().startsWith(q) || (c.id === 'all' && '모두'.startsWith(q))).slice(0, 8);
  }, [pop, profiles, commands]);

  const updatePop = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const slash = /^\/([\w-]*)$/.exec(before);
    if (slash) {
      setPop({ kind: '/', query: slash[1], index: 0 });
      return;
    }
    const m = /(^|\s)@([\w가-힣ㄱ-ㅎ-]*)$/.exec(before);
    setPop(m ? { kind: '@', query: m[2], index: 0 } : null);
  };

  const insert = (id: string) => {
    const el = ref.current;
    if (!el || !pop) return;
    const caret = el.selectionStart;
    const before = pop.kind === '/' ? `/${id} ` : text.slice(0, caret).replace(/@([\w가-힣ㄱ-ㅎ-]*)$/, `@${id} `);
    const next = before + text.slice(caret);
    setText(next);
    setPop(null);
    requestAnimationFrame(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = before.length;
    });
  };

  /** /summary: an agent sums up this conversation and a new one starts from it. Asks first: it is a real turn. */
  const summarize = async (agentId?: string): Promise<boolean> => {
    const room = state.room;
    if (!room) return false;
    const id = agentId ?? leaderOf(profiles, room.settings) ?? profiles[0]?.id;
    const p = profiles.find((x) => x.id === id);
    if (!p) {
      toast('켜진 에이전트가 없어요');
      return false;
    }
    const ok = await confirm({
      title: '요약해서 새 대화로',
      body: `${p.name}이(가) 지금 대화를 요약하고, 그 요약으로 새 대화를 시작해요. 에이전트가 한 번 답하는 만큼 사용량이 들어요. 지금 대화는 그대로 남아요.`,
      ok: '요약하기',
    });
    if (!ok) return false;
    setSummarizing(true);
    try {
      return (await act('session.summarize', { agentId: p.id })) !== undefined;
    } finally {
      setSummarizing(false);
    }
  };
  const [summarizing, setSummarizing] = useState(false);

  const ready = atts.filter((a) => !a.pending);
  const uploading = atts.length > ready.length;
  const canSend = (!!text.trim() || ready.length > 0) && !uploading && !summarizing && !sending;
  const busy = !!state.room?.activeAgentId || !!state.room?.queue.length || !!state.room?.asking;
  const send = async () => {
    const t = text.trim();
    if ((!t && !ready.length) || uploading || summarizing) return;
    // App commands: handled here, never sent to the agents.
    if (!ready.length && /^\/export\s*$/.test(t)) {
      setText('');
      setPop(null);
      if (state.sessions?.activeId) await exportConversation(act, state.sessions.activeId);
      return;
    }
    const sum = /^\/summary(?:\s+@([\w-]+))?\s*$/.exec(t);
    if (!ready.length && sum) {
      setPop(null);
      if (await summarize(sum[1])) setText('');
      return;
    }
    setPop(null);
    await sendOnce(async () => {
      if ((await act('room.post', { text: t, attachments: ready.map((a) => ({ id: a.id, name: a.name })), replyTo: reply?.id })) === undefined) return;
      // Sent: only now it leaves the box, and only what was sent, since typing may have gone on.
      setText((now) => (now.startsWith(text) ? now.slice(text.length).trimStart() : now));
      setAtts((now) => now.filter((a) => !ready.some((r) => r.id === a.id)));
      setReply((now) => (now?.id === reply?.id ? null : now));
    });
  };

  return (
    <div className="composer">
      {summarizing ? (
        <div className="long-hint">
          <span>대화를 요약하는 중이에요. 끝나면 새 대화가 열려요. 취소하려면 「중단」이나 Esc를 눌러 주세요.</span>
        </div>
      ) : (
        <LongHint onSummarize={() => void summarize()} />
      )}
      {noEditor && (
        <div className="long-hint">
          <span>지금은 모두 의견만 내요. 파일을 고치게 하려면 왼쪽 에이전트 이름 옆의 「의견만」을 눌러 「수정 가능」으로 바꿔 주세요.</span>
        </div>
      )}
      {pop && candidates.length > 0 && (
        <div className="mention-pop">
          {candidates.map((c, i) => (
            <div key={c.id} className={i === pop.index ? 'on' : ''} onMouseDown={(e) => (e.preventDefault(), insert(c.id))}>
              {pop.kind === '@' ? <Avatar name={c.name} color={c.color} icon={c.icon} size={20} /> : <Icon name="terminal" size={14} />}
              {pop.kind}
              {c.id} <span className="hint">{c.name}</span>
            </div>
          ))}
        </div>
      )}
      <div
        className={`composer-box ${dragging ? 'drop' : ''}`}
        onDragOver={(e) => {
          if (![...e.dataTransfer.types].includes('Files')) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          setDragging(false);
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          void attach([...e.dataTransfer.files]);
        }}
      >
        {reply && (
          <div className="replying">
            <Icon name="reply" size={14} />
            <b>{reply.author === 'user' ? '내 메시지에' : `${state.config?.profiles.find((p) => p.id === reply.author)?.name ?? reply.author}에게`} 답장</b>
            <span>{reply.text.replace(/\s+/g, ' ')}</span>
            <button type="button" className="icon-btn" title="답장 취소 (Esc)" aria-label="답장 취소" onClick={() => (setReply(null), ref.current?.focus())}>
              <Icon name="close" size={14} />
            </button>
          </div>
        )}
        {atts.length > 0 && <Thumbs list={atts} onRemove={removeAtt} />}
        <textarea
          ref={ref}
          className="composer-input"
          value={text}
          rows={2}
          placeholder="할 일이나 질문을 적어 주세요. @로 에이전트, /로 명령을 골라요."
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
            if (!files.length) return;
            e.preventDefault();
            void attach(files);
          }}
          onChange={(e) => {
            setText(e.target.value);
            updatePop(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return; // Korean IME: don't send mid-composition
            if (pop && candidates.length) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const d = e.key === 'ArrowDown' ? 1 : -1;
                setPop({ ...pop, index: (pop.index + d + candidates.length) % candidates.length });
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                insert(candidates[pop.index].id);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setPop(null);
                return;
              }
            }
            // Takes the reply back first; the next Esc stops the agents as always.
            if (e.key === 'Escape' && reply) {
              e.preventDefault();
              setReply(null);
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="composer-foot">
          <button className="icon-btn" title="이미지 첨부 (붙여넣기·끌어 놓기도 돼요)" aria-label="이미지 첨부" onClick={() => fileRef.current?.click()}>
            <Icon name="clip" />
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            hidden
            onChange={(e) => {
              void attach([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
          <ModeControl profiles={profiles} />
          <ApprovalControl />
          <div className="spacer" />
          {busy && <BusyNote />}
          {busy && (
            <button className="btn danger" onClick={() => act('room.stop')} title="진행 중인 답과 대기열을 모두 멈춰요 (Esc)">
              <Icon name="stop" size={14} />
              중단
            </button>
          )}
          {(!busy || canSend) && (
            <button className="btn primary" disabled={!canSend} onClick={send} title="보내기 (Enter) · 줄바꿈은 Shift+Enter">
              {busy ? '이어서 보내기' : '보내기'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
