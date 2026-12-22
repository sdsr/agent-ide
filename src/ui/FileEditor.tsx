import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { call } from './api';
import { createEditor, type EditorHandle } from './codemirror';
import { EmptyState } from './Mascot';
import { bumpFs, useApp, useFsVersion } from './util';

interface FileData {
  text: string;
  truncated: boolean;
  binary: boolean;
  /** Not UTF-8 (CP949 and the like): read-only, since saving would replace its characters. */
  legacy?: boolean;
  size: number;
  mtimeMs: number;
  eol: 'crlf' | 'lf';
  bom: boolean;
}

/** Read by App before switching files, so unsaved edits aren't dropped silently. */
export const editorGuard = { dirty: false };

export function FileEditor({ rel }: { rel: string | null }) {
  const { state, act, toast, confirm, promptText, openFile } = useApp();
  const [data, setData] = useState<FileData | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [loadId, setLoadId] = useState(0);
  const [dirty, setDirtyState] = useState(false);
  const [changedOnDisk, setChangedOnDisk] = useState(false);
  const [saving, setSaving] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  const ed = useRef<EditorHandle | null>(null);
  const savedText = useRef('');
  const dataRef = useRef<FileData | null>(null);
  dataRef.current = data;
  // Opening another file (even A → B → A) or starting a newer operation invalidates late replies.
  const request = useRef(0);
  const writing = useRef(false);

  const setDirty = (v: boolean) => {
    editorGuard.dirty = v;
    setDirtyState(v);
  };

  const editable = !!data && !data.binary && !data.truncated && !data.legacy;

  const load = async (path: string) => {
    const id = ++request.current;
    try {
      const r = await call<FileData>('fs.read', { rel: path });
      if (id !== request.current) return;
      savedText.current = r.text;
      setData(r);
      setLoadErr(null);
      setDirty(false);
      setChangedOnDisk(false);
      setLoadId((n) => n + 1);
    } catch (e: any) {
      if (id !== request.current) return;
      setData(null);
      setLoadErr(e?.message ?? String(e));
    }
  };

  useLayoutEffect(() => {
    dataRef.current = null;
    setData(null);
    setLoadErr(null);
    setChangedOnDisk(false);
    writing.current = false;
    setSaving(false);
    setDirty(false);
    if (rel) void load(rel);
    return () => {
      ++request.current;
      editorGuard.dirty = false;
    };
  }, [rel]);

  const save = async (force = false) => {
    const d = dataRef.current;
    const editor = ed.current;
    if (!rel || !d || !editor || (writing.current && !force)) return;
    const id = ++request.current;
    const text = editor.getText();
    writing.current = true;
    setSaving(true);
    try {
      const r = await call<{ mtimeMs: number; size: number }>('fs.write', { rel, text, baseMtime: force ? undefined : d.mtimeMs, eol: d.eol, bom: d.bom });
      if (id !== request.current) return;
      savedText.current = text;
      setData({ ...d, mtimeMs: r.mtimeMs, size: r.size, text });
      const moreEdits = editor.getText() !== text;
      setDirty(moreEdits);
      setChangedOnDisk(false);
      toast(moreEdits ? '저장했어요. 그 뒤에 입력한 내용은 아직 저장되지 않았어요.' : '저장했어요', 'info');
    } catch (e: any) {
      if (id !== request.current) return;
      if (e?.code === 'CONFLICT') {
        const ow = await confirm({
          title: '디스크의 파일이 바뀌었어요',
          body: `${e.message}\n내 편집으로 덮어쓸까요? 취소하면 편집 내용은 그대로 남아요.`,
          ok: '덮어쓰기',
          danger: true,
        });
        if (ow && id === request.current) return save(true);
      } else toast(e?.message ?? String(e));
    } finally {
      if (id === request.current) {
        writing.current = false;
        setSaving(false);
      }
    }
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  // (Re)create the editor for each load.
  useEffect(() => {
    if (!editable || !holder.current || !rel) return;
    const h = createEditor(holder.current, {
      text: savedText.current,
      rel,
      onChange: (t) => setDirty(t !== savedText.current),
      onSave: () => void saveRef.current(),
    });
    ed.current = h;
    return () => {
      h.destroy();
      ed.current = null;
    };
  }, [loadId, editable]);

  // Agents edit files too: when a turn or task ends, pick up changes on disk.
  const taskSig = state.room?.tasks.map((t) => t.status).join(',');
  const fsVersion = useFsVersion(); // files put back from a checkpoint, renamed, created
  useEffect(() => {
    const d = dataRef.current;
    if (!rel || !d || writing.current) return;
    const id = ++request.current;
    call<FileData>('fs.read', { rel })
      .then((r) => {
        if (id !== request.current) return;
        if (Math.abs(r.mtimeMs - d.mtimeMs) <= 1) return;
        if (editorGuard.dirty) {
          setChangedOnDisk(true);
          return;
        }
        savedText.current = r.text;
        setData(r);
        const canEdit = (f: FileData) => !f.binary && !f.truncated && !f.legacy;
        if (ed.current && canEdit(r) && canEdit(d)) ed.current.setText(r.text);
        else setLoadId((n) => n + 1);
        setDirty(false);
      })
      .catch(() => undefined);
  }, [state.room?.activeAgentId, taskSig, fsVersion]);

  if (!rel)
    return (
      <EmptyState pose="look" size={104}>
        왼쪽 파일 트리에서 파일을 고르세요.
        <br />
        여기에서 바로 읽고 고칠 수 있어요.
      </EmptyState>
    );

  const rename = async () => {
    if (dirty) {
      toast('먼저 저장하거나 되돌려 주세요');
      return;
    }
    const to = await promptText({ title: '이름 바꾸기 / 옮기기', body: '프로젝트 폴더 기준 경로예요.', value: rel, ok: '바꾸기' });
    if (!to || to === rel) return;
    const r = await act<{ rel: string }>('fs.rename', { from: rel, to });
    if (r) {
      bumpFs();
      openFile(r.rel);
    }
  };

  const remove = async () => {
    const ok = await confirm({ title: '파일 삭제', body: `${rel}\n휴지통으로 옮길까요? 휴지통에서 되살릴 수 있어요.`, ok: '휴지통으로', danger: true });
    if (!ok) return;
    const r = await act('fs.delete', { rel });
    if (r !== undefined) {
      editorGuard.dirty = false;
      bumpFs();
      openFile(null);
      toast('휴지통으로 옮겼어요', 'info');
    }
  };

  const revert = async () => {
    if (dirty && !(await confirm({ title: '되돌리기', body: '저장하지 않은 편집을 버리고 디스크의 내용으로 다시 열까요?', ok: '되돌리기', danger: true }))) return;
    await load(rel);
  };

  return (
    <div className="file-editor">
      <div className="tab-tools">
        <b className="file-name" title={rel}>
          {dirty && <span className="dirty-dot" title="저장 안 됨">●</span>}
          {rel}
        </b>
        {editable && (
          <button className="btn small primary" disabled={!dirty || saving} onClick={() => save()} title="Ctrl+S">
            저장
          </button>
        )}
        {editable && (
          <button className="btn small" disabled={saving} onClick={revert} title="디스크에서 다시 읽기">
            ↻
          </button>
        )}
        <button className="btn small ghost" onClick={rename}>
          이름
        </button>
        <button className="btn small ghost danger" onClick={remove}>
          삭제
        </button>
        <button
          className="btn small ghost"
          onClick={async () => {
            const opened = await act<boolean>('fs.openInCode', { rel });
            if (opened === false) toast('VS Code(code 명령)를 못 찾아서 탐색기로 열었어요', 'info');
          }}
        >
          VS Code
        </button>
        <button className="btn small ghost" onClick={() => act('fs.reveal', { rel })}>
          탐색기
        </button>
      </div>
      {changedOnDisk && (
        <div className="note warn-note">
          이 파일이 디스크에서 바뀌었어요 (에이전트가 고쳤을 수 있어요). 저장하면 덮어쓸지 물어볼게요. 디스크 내용을 보려면 ↻.
        </div>
      )}
      {loadErr ? (
        <div className="hint">열지 못했어요: {loadErr}</div>
      ) : !data ? (
        <div className="hint">불러오는 중…</div>
      ) : data.binary ? (
        <div className="hint">바이너리 파일이에요 ({data.size.toLocaleString()} 바이트). 앱에서는 편집할 수 없어요.</div>
      ) : data.truncated ? (
        <>
          <div className="hint" style={{ marginBottom: 6 }}>200KB가 넘는 파일이라 앞부분만 읽기 전용으로 보여 드려요. 편집은 VS Code로 해 주세요.</div>
          <div className="file-view">{data.text}</div>
        </>
      ) : data.legacy ? (
        <>
          <div className="hint" style={{ marginBottom: 6 }}>
            UTF-8이 아닌 파일이에요 (CP949 같은 옛 인코딩으로 보여 드려요). 앱에서 저장하면 글자가 깨져서 읽기 전용이에요. 편집은 VS Code로 해 주세요.
          </div>
          <div className="file-view">{data.text}</div>
        </>
      ) : (
        <>
          <div className="cm-holder" ref={holder} />
          <div className="hint editor-foot">
            {data.eol.toUpperCase()}
            {data.bom ? ' · BOM' : ''} · UTF-8 · Ctrl+S 저장 · Ctrl+F 찾기
          </div>
        </>
      )}
    </div>
  );
}
