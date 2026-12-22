import { useEffect, useRef, useState } from 'react';
import { MenuButton } from './Menu';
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
  // Counts up whenever what is being read is no longer wanted: another file, a newer read, a save. An answer that comes
  // after that would put one file's text into another's editor, or old text over new.
  const turn = useRef(0);
  const savingRef = useRef(false);

  const setDirty = (v: boolean) => {
    editorGuard.dirty = v;
    setDirtyState(v);
  };

  const editable = !!data && !data.binary && !data.truncated && !data.legacy;

  const load = async (path: string) => {
    const mine = ++turn.current;
    try {
      const r = await call<FileData>('fs.read', { rel: path });
      if (mine !== turn.current) return;
      turn.current++;
      savedText.current = r.text;
      setData(r);
      setLoadErr(null);
      setDirty(false);
      setChangedOnDisk(false);
      setLoadId((n) => n + 1);
    } catch (e: any) {
      if (mine !== turn.current) return;
      // Reading it again failed: what is in the editor stays.
      if (dataRef.current) return toast(e?.message ?? String(e));
      setLoadErr(e?.message ?? String(e));
    }
  };

  useEffect(() => {
    setData(null);
    dataRef.current = null;
    setLoadErr(null);
    setDirty(false);
    setChangedOnDisk(false);
    if (rel) void load(rel);
    return () => {
      turn.current++;
      editorGuard.dirty = false;
    };
  }, [rel]);

  const save = async () => {
    // One at a time: two at once could reach the disk in the wrong order.
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      for (let force = false; ; force = true) {
        const h = ed.current;
        const d = dataRef.current;
        if (!rel || !d || !h) return;
        const text = h.getText();
        const mine = ++turn.current;
        try {
          const r = await call<{ mtimeMs: number; size: number }>('fs.write', { rel, text, baseMtime: force ? undefined : d.mtimeMs, eol: d.eol, bom: d.bom });
          toast('저장했어요', 'info');
          // Another file is open by now.
          if (mine !== turn.current || ed.current !== h) return;
          turn.current++;
          savedText.current = text;
          setData({ ...d, mtimeMs: r.mtimeMs, size: r.size, text });
          // Typing went on while it was being written: that part is not saved yet.
          setDirty(h.getText() !== text);
          setChangedOnDisk(false);
          return;
        } catch (e: any) {
          if (e?.code !== 'CONFLICT') {
            toast(e?.message ?? String(e));
            return;
          }
          const ow = await confirm({
            title: '디스크의 파일이 바뀌었어요',
            body: `${e.message}\n내 편집으로 덮어쓸까요? 취소하면 편집 내용은 그대로 남아요.`,
            ok: '덮어쓰기',
            danger: true,
          });
          if (!ow || ed.current !== h) return;
        }
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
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
    if (!rel || !dataRef.current) return;
    const mine = turn.current;
    let live = true;
    call<FileData>('fs.read', { rel })
      .then((r) => {
        const d = dataRef.current;
        if (!live || mine !== turn.current || !d || Math.abs(r.mtimeMs - d.mtimeMs) <= 1) return;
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
    return () => {
      live = false;
    };
  }, [state.room?.activeAgentId, taskSig, fsVersion]);

  if (!rel)
    return (
      <EmptyState pose="look" size={104}>
        왼쪽 「파일」을 펼쳐서 고르거나 Ctrl+P로 찾아 주세요.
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
          {rel}
        </b>
        {dirty && <span className="dirty-dot" title="저장 안 됨" />}
        {editable && (
          <button className="btn small primary" disabled={!dirty || saving} onClick={() => save()} title="Ctrl+S">
            저장
          </button>
        )}
        <MenuButton
          title="파일 메뉴"
          items={[
            editable && { label: '디스크에서 다시 읽기', icon: 'refresh', disabled: saving, onClick: () => void revert() },
            {
              label: 'VS Code로 열기',
              icon: 'external',
              onClick: async () => {
                const opened = await act<boolean>('fs.openInCode', { rel });
                if (opened === false) toast('VS Code(code 명령)를 못 찾아서 탐색기로 열었어요', 'info');
              },
            },
            { label: '탐색기에서 보기', icon: 'folder', onClick: () => void act('fs.reveal', { rel }) },
            'line',
            { label: '이름 바꾸기 / 옮기기', icon: 'pencil', onClick: () => void rename() },
            { label: '휴지통으로', icon: 'trash', danger: true, onClick: () => void remove() },
          ]}
        />
      </div>
      {changedOnDisk && (
        <div className="note warn-note">
          이 파일이 디스크에서 바뀌었어요 (에이전트가 고쳤을 수 있어요). 저장하면 덮어쓸지 물어볼게요. 디스크 내용을 보려면 ⋯ 메뉴의 「디스크에서 다시 읽기」를 눌러 주세요.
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
