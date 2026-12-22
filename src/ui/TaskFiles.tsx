// A read-only look into a parallel task's folder: its files as the agent left them, including ones not committed.
import { useEffect, useRef, useState } from 'react';
import type { TaskInfo } from '../core/types';
import { Icon } from './icons';
import { useApp, useModalKeys } from './util';

interface Entry {
  name: string;
  rel: string;
  dir: boolean;
}

interface FileText {
  rel: string;
  text: string;
  binary: boolean;
  truncated: boolean;
  size: number;
}

export function TaskFiles({ task, onClose }: { task: TaskInfo; onClose: () => void }) {
  const { act } = useApp();
  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back, onClose);
  const [dir, setDir] = useState('');
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [file, setFile] = useState<FileText | null>(null);

  useEffect(() => {
    setEntries(null);
    void act<Entry[]>('task.files', { id: task.id, rel: dir }).then((r) => setEntries(r ?? []));
  }, [dir, task.id]);

  const open = async (e: Entry) => {
    if (e.dir) {
      setDir(e.rel);
      return;
    }
    const r = await act<Omit<FileText, 'rel'>>('task.read', { id: task.id, rel: e.rel });
    if (r) setFile({ ...r, rel: e.rel });
  };
  const up = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';

  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal task-files" role="dialog" aria-label={`작업 #${task.id} 파일`}>
        <div className="tf-head">
          <b>
            작업 #{task.id} 파일 <span className="hint">· @{task.agentId} · 읽기 전용</span>
          </b>
          <span className="spacer" />
          <button className="btn small" onClick={() => act('task.reveal', { id: task.id, rel: file?.rel ?? dir })} title="Windows 탐색기에서 이 작업 폴더를 열어요">
            탐색기에서 보기
          </button>
          <button className="btn small ghost" onClick={onClose}>
            닫기
          </button>
        </div>
        <div className="hint tf-path" title={task.worktree}>
          {task.worktree}
          {dir ? `\\${dir.replace(/\//g, '\\')}` : ''}
        </div>
        <div className="tf-body">
          <div className="tf-list">
            {dir && (
              <button className="fp-item" onClick={() => setDir(up)}>
                <Icon name="send" />
                <span className="fp-name">위 폴더로</span>
              </button>
            )}
            {entries === null ? (
              <div className="hint" style={{ padding: 8 }}>
                불러오는 중…
              </div>
            ) : entries.length === 0 ? (
              <div className="hint" style={{ padding: 8 }}>
                비어 있어요
              </div>
            ) : (
              entries.map((e) => (
                <button key={e.rel} className={`fp-item ${file?.rel === e.rel ? 'on' : ''}`} onClick={() => open(e)} title={e.rel}>
                  <Icon name={e.dir ? 'folder' : 'file'} />
                  <span className="fp-name">{e.name}</span>
                </button>
              ))
            )}
          </div>
          <div className="tf-view">
            {!file ? (
              <div className="hint" style={{ padding: 8 }}>
                왼쪽에서 파일을 고르면 내용이 보여요. 에이전트가 아직 커밋하지 않은 변경도 그대로 보여요.
              </div>
            ) : file.binary ? (
              <div className="hint" style={{ padding: 8 }}>
                {file.rel}: 텍스트 파일이 아니에요 ({file.size.toLocaleString()}바이트)
              </div>
            ) : (
              <>
                <div className="hint" style={{ padding: '4px 8px' }}>
                  {file.rel}
                  {file.truncated ? ' · 앞부분만 보여요' : ''}
                </div>
                <pre>{file.text}</pre>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
