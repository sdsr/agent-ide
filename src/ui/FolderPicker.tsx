// Picking a folder inside the app: it opens over the app like its other windows, in the same colours. (The Windows folder
// dialog came from the hidden server, so it opened behind the app window and in its own look.)
import { useEffect, useRef, useState } from 'react';
import type { FolderListing, Place } from '../server/folders';
import { call } from './api';
import { Icon, type IconName } from './icons';
import { useApp, useModalKeys, type FolderPickOpts } from './util';

const ICON: Record<Place['kind'], IconName> = { home: 'home', desktop: 'monitor', documents: 'file', downloads: 'download', recent: 'clock', drive: 'drive' };

function join(dir: string, name: string): string {
  return dir.endsWith('\\') ? dir + name : `${dir}\\${name}`;
}

export function FolderPicker({ o, done }: { o: FolderPickOpts; done: (dir: string | null) => void }) {
  const { promptText, toast } = useApp();
  const [list, setList] = useState<FolderListing | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const input = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  const go = async (dir?: string) => {
    const n = ++seq.current;
    setLoading(true);
    try {
      const r = await call<FolderListing>('fs.folders', dir === undefined ? {} : { dir });
      if (n !== seq.current) return;
      setList(r);
      setText(r.dir);
      setError('');
    } catch (e: any) {
      if (n !== seq.current) return;
      setError(e?.message ?? String(e));
      if (list) setText(list.dir);
    } finally {
      if (n === seq.current) setLoading(false);
    }
  };

  useEffect(() => {
    void go(o.start);
    input.current?.focus();
  }, []);

  // Esc closes the picker wherever the focus is (a clicked folder button is gone after the list changes), unless a
  // window opened over it (the new-folder name) is the one on top.
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, () => done(null));

  const newFolder = async () => {
    if (!list) return;
    const name = await promptText({ title: '새 폴더', body: `${list.dir} 안에 만들어요.`, ok: '만들기', placeholder: '폴더 이름' });
    if (!name?.trim()) return;
    try {
      const made = await call<string>('fs.makeFolder', { parent: list.dir, name });
      await go(made);
    } catch (e: any) {
      toast(e?.message ?? String(e));
    }
    // Back to the picker, so Esc and Enter work on it again.
    input.current?.focus();
  };

  const groups: { label: string; items: Place[] }[] = list
    ? [
        { label: '빠른 이동', items: list.places.filter((p) => p.kind !== 'recent' && p.kind !== 'drive') },
        { label: '최근 프로젝트', items: list.places.filter((p) => p.kind === 'recent') },
        { label: '드라이브', items: list.places.filter((p) => p.kind === 'drive') },
      ].filter((g) => g.items.length)
    : [];
  const here = list?.dir.toLowerCase();

  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && done(null)}>
      <div className="modal wide folder-picker" role="dialog" aria-label={o.title}>
        <h2>{o.title}</h2>
        {o.hint && <p className="dialog-body">{o.hint}</p>}
        <div className="fp-bar">
          <button className="btn small" disabled={!list?.parent || loading} onClick={() => list?.parent && void go(list.parent)} title="위 폴더로" aria-label="위 폴더로">
            <Icon name="send" />
          </button>
          <input
            ref={input}
            className="inp fp-path"
            value={text}
            spellCheck={false}
            aria-label="폴더 경로"
            onChange={(e) => setText(e.target.value)}
            onFocus={(e) => e.target.select()}
            onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && text.trim() && void go(text)}
          />
          <button className="btn small" disabled={!text.trim() || loading} onClick={() => void go(text)}>
            이동
          </button>
        </div>
        <div className="fp-body">
          <div className="fp-places">
            {groups.map((g) => (
              <div key={g.label}>
                <div className="fp-group">{g.label}</div>
                {g.items.map((p) => (
                  <button key={p.kind + p.path} className={`fp-item ${here === p.path.toLowerCase() ? 'on' : ''}`} title={p.path} onClick={() => void go(p.path)}>
                    <Icon name={ICON[p.kind]} />
                    <span className="fp-name">{p.name}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
          <div className="fp-list" aria-busy={loading}>
            {error && <div className="fp-err">{error}</div>}
            {list && list.folders.length === 0 && !loading && <div className="hint fp-empty">안에 폴더가 없어요</div>}
            {list?.folders.map((f) => (
              <button key={f} className="fp-item" onClick={() => void go(join(list.dir, f))} title={join(list.dir, f)}>
                <Icon name="folder" />
                <span className="fp-name">{f}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="modal-foot">
          <button className="btn" disabled={!list || loading} onClick={() => void newFolder()}>
            새 폴더
          </button>
          <span className="hint fp-here">{list ? `고를 폴더: ${list.dir}` : ''}</span>
          <div className="spacer" />
          <button className="btn" onClick={() => done(null)}>
            취소
          </button>
          <button className="btn primary" disabled={!list || loading} onClick={() => list && done(list.dir)}>
            {o.ok ?? '이 폴더 고르기'}
          </button>
        </div>
      </div>
    </div>
  );
}
