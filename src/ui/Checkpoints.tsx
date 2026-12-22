// Turn checkpoints in the chat: which files a turn changed, its diff, and putting files back.
import { useEffect, useRef, useState } from 'react';
import type { ChatMessage, FileChange, KeptFile, TurnFiles } from '../core/types';
import { editorGuard } from './FileEditor';
import { Icon } from './icons';
import { bumpFs, DiffView, LoadFailed, useApp, useModalKeys, type Ctx } from './util';

const STATUS_LABEL: Record<string, string> = { A: '추가', M: '수정', D: '삭제' };
/** In a restore preview the change goes from now to the checkpoint. */
const RESTORE_LABEL: Record<string, string> = { A: '다시 생김', M: '이전 내용으로', D: '지워짐' };
const KEPT_LABEL: Record<KeptFile['why'], string> = { ignored: '.gitignore에 있음', link: '프로젝트 밖으로 이어진 링크 폴더', locked: '저장할 때 다른 프로그램이 쓰고 있던 파일', unsaved: '지금 파일이 저장돼 있지 않음: 20MB가 넘거나 .gitignore에 있음', unknown: '한동안 저장하지 않아서 그때 있었는지 알 수 없음' };

function turnBusy(ctx: Ctx): boolean {
  const r = ctx.state.room;
  return !!r?.activeAgentId || (r?.queue.length ?? 0) > 0 || !!r?.asking;
}

/** Shows what restoring would change, asks, restores. */
export async function restoreTo(ctx: Ctx, id: string, title: string): Promise<void> {
  if (turnBusy(ctx)) {
    ctx.toast('에이전트가 답하는 중에는 되돌릴 수 없어요. 끝나거나 중단한 뒤에 해 주세요.');
    return;
  }
  const p = await ctx.act<{ changes: FileChange[]; kept?: KeptFile[] }>('checkpoint.preview', { id });
  if (!p) return;
  const kept = p.kept ?? [];
  if (!p.changes.length) {
    ctx.toast(kept.length ? `바꿀 파일이 없어요. 그대로 둘 파일만 ${kept.length}개 있어요.` : '바꿀 파일이 없어요. 이미 그 상태예요.', 'info');
    return;
  }
  const list = p.changes
    .slice(0, 12)
    .map((c) => `· ${c.path} (${RESTORE_LABEL[c.status] ?? c.status})`)
    .join('\n');
  const more = p.changes.length > 12 ? `\n… 외 ${p.changes.length - 12}개` : '';
  const keptList = kept.length
    ? `\n\n그대로 둘 파일 ${kept.length}개:\n` +
      kept
        .slice(0, 6)
        .map((k) => `· ${k.path} (${KEPT_LABEL[k.why]})`)
        .join('\n') +
      (kept.length > 6 ? `\n… 외 ${kept.length - 6}개` : '')
    : '';
  const dirty = editorGuard.dirty ? '\n\n편집기에 저장하지 않은 편집이 있어요. 같은 파일이면 디스크 내용과 달라져요.' : '';
  const ok = await ctx.confirm({
    title,
    body: `파일 ${p.changes.length}개가 바뀌어요:\n${list}${more}${keptList}\n\n지금 상태는 따로 저장해 둬서 '되돌리기 취소'로 다시 돌아올 수 있어요. 되돌린 뒤의 .gitignore에 있는 파일은 지우지 않아요.${dirty}`,
    ok: '되돌리기',
    danger: true,
  });
  if (!ok) return;
  const r = await ctx.act<{ total: number; failed: number }>('checkpoint.restore', { id });
  if (!r) return;
  bumpFs();
  if (r.failed) ctx.toast(`${r.total ? `파일 ${r.total}개를 되돌렸고, ` : ''}${r.failed}개는 되돌리지 못했어요. 이유는 대화에 적어 뒀어요.`);
  else ctx.toast(`파일 ${r.total}개를 되돌렸어요`, 'info');
}

/** User message: put the files back to how they were before this message. */
export function UserRestore({ m }: { m: ChatMessage }) {
  const ctx = useApp();
  if (!m.checkpoint || ctx.state.room?.checkpointsOff) return null;
  return (
    <button className="msg-act" title="이 메시지를 보내기 전의 파일 상태로 되돌려요" onClick={() => restoreTo(ctx, m.checkpoint!, '이 메시지 전으로 되돌리기')}>
      <Icon name="undo" size={14} />
      이 메시지 전으로
    </button>
  );
}

/** Agent message or restore notice: the files it changed, with diff and restore. */
export function FilesChip({ m }: { m: ChatMessage }) {
  const ctx = useApp();
  const [open, setOpen] = useState(false);
  const f = m.files;
  if (!f) return null;
  const counts = f.changes.reduce<Record<string, number>>((a, c) => ((a[c.status] = (a[c.status] ?? 0) + 1), a), {});
  const summary = ['A', 'M', 'D']
    .filter((s) => counts[s])
    .map((s) => `${STATUS_LABEL[s]} ${counts[s]}`)
    .join(' · ');
  const isRestore = m.author === 'system';
  return (
    <>
      <div className="files-row">
        <button className="files-chip" onClick={() => setOpen(true)} title={`바뀐 파일과 변경 내용 보기${summary ? ` (${summary})` : ''}`}>
          <Icon name="diff" size={14} />
          파일 {f.total}개 {isRestore ? '되돌림' : '변경'}
          {(f.added ?? 0) + (f.removed ?? 0) > 0 && (
            <span className="lines">
              <span className="add">+{f.added}</span> <span className="del">−{f.removed}</span>
            </span>
          )}
        </button>
        {!isRestore && !ctx.state.room?.checkpointsOff && (
          <button className="msg-act" title="이 답변이 시작되기 전의 파일 상태로 되돌려요. 먼저 무엇이 바뀌는지 보여 줘요." onClick={() => restoreTo(ctx, f.before, '이 답변 전으로 되돌리기')}>
            <Icon name="undo" size={14} />
            이 답변 전으로
          </button>
        )}
        {isRestore && m.undo && (
          <button className="msg-act" title="되돌리기 직전 상태로 다시 돌아가요" onClick={() => restoreTo(ctx, m.undo!, '되돌리기 취소')}>
            <Icon name="redo" size={14} />
            되돌리기 취소
          </button>
        )}
      </div>
      {open && <FilesModal files={f} title={isRestore ? '되돌린 파일' : '이 답변이 바꾼 파일'} onClose={() => setOpen(false)} />}
    </>
  );
}

function FilesModal({ files, title, onClose }: { files: TurnFiles; title: string; onClose: () => void }) {
  const { act, openFile } = useApp();
  /** null: it couldn't be read. */
  const [diff, setDiff] = useState<{ diff: string; truncated: boolean } | null>();
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let alive = true;
    setDiff(undefined);
    void act<{ diff: string; truncated: boolean }>('checkpoint.diff', { from: files.before, to: files.after }).then((d) => alive && setDiff(d ?? null));
    return () => {
      alive = false;
    };
  }, [files.before, files.after, tries]);
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, onClose);
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal wide" role="dialog" aria-label={title}>
        <h2>{title}</h2>
        <div className="files-list">
          {files.changes.map((c) => (
            <div key={c.path} className={`fl ${c.status}`}>
              <span className="st">{STATUS_LABEL[c.status] ?? c.status}</span>
              {c.status === 'D' ? (
                <span className="p">{c.path}</span>
              ) : (
                <button
                  className="p link"
                  title="편집기에서 열기"
                  onClick={() => {
                    onClose();
                    openFile(c.path);
                  }}
                >
                  {c.path}
                </button>
              )}
            </div>
          ))}
          {files.total > files.changes.length && <div className="hint">… 외 {files.total - files.changes.length}개</div>}
        </div>
        {diff ? <DiffView diff={diff.diff} /> : diff === null ? <LoadFailed again={() => setTries(tries + 1)} /> : <div className="hint">변경 내용을 불러오는 중…</div>}
        {diff?.truncated && <div className="hint">너무 길어서 앞부분만 보여 드려요.</div>}
        <div className="modal-foot">
          <div className="spacer" />
          <button className="btn" onClick={onClose} autoFocus>
            닫기
          </button>
        </div>
      </div>
    </div>
  );
}
