import { useEffect, useRef, useState } from 'react';
import { useUnsaved } from './unsaved';
import { LoadFailed, useApp, useModalKeys } from './util';

interface InstructionsData {
  global: string;
  project: string;
  projectFile?: string;
  projectExists: boolean;
  plugins?: { plugin: string; text: string }[];
}

type Tab = 'global' | 'project' | 'agents';

export function InstructionsPanel({ onClose }: { onClose: () => void }) {
  const { state, act, toast, openAgent } = useApp();
  const [data, setData] = useState<InstructionsData | null>(null);
  const [tab, setTab] = useState<Tab>('global');
  const [global, setGlobal] = useState('');
  const [project, setProject] = useState('');
  const [saving, setSaving] = useState(false);

  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    void act<InstructionsData>('instructions.get').then((d) => {
      if (!d) return setFailed(true);
      setData(d);
      setGlobal(d.global);
      setProject(d.project);
    });
  };
  useEffect(load, []);

  const dirty = !!data && (global !== data.global || project !== data.project);
  useUnsaved('지침', dirty);

  const save = async () => {
    if (!data) return;
    setSaving(true);
    const body: Record<string, string> = {};
    if (global !== data.global) body.global = global;
    if (project !== data.project && data.projectFile) body.project = project;
    const r = await act('instructions.save', body);
    setSaving(false);
    if (r !== undefined) {
      toast('지침을 저장했어요. 다음 차례부터 에이전트에게 전달돼요.', 'info');
      onClose();
    }
  };

  const profiles = state.config?.profiles ?? [];

  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back);
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && !dirty && onClose()}>
      <div className="modal wide">
        <h2>지침</h2>
        <div className="panel-tabs">
          <button className={tab === 'global' ? 'on' : ''} onClick={() => setTab('global')}>
            전체 지침
          </button>
          <button className={tab === 'project' ? 'on' : ''} onClick={() => setTab('project')}>
            프로젝트 지침
          </button>
          <button className={tab === 'agents' ? 'on' : ''} onClick={() => setTab('agents')}>
            에이전트별·플러그인
          </button>
        </div>
        {failed ? (
          <LoadFailed again={load} />
        ) : !data ? (
          <div className="hint">불러오는 중…</div>
        ) : tab === 'global' ? (
          <>
            <p className="hint">모든 프로젝트, 모든 에이전트에게 전달돼요. 앱 데이터 폴더의 config.json에 저장돼요.</p>
            <textarea className="inp big-text" value={global} onChange={(e) => setGlobal(e.target.value)} placeholder={'예)\n- 한국어로 답해\n- 코드를 고치기 전에 계획을 먼저 말해'} />
          </>
        ) : tab === 'project' ? (
          data.projectFile ? (
            <>
              <p className="hint">
                이 프로젝트의 모든 에이전트에게 전달돼요. 프로젝트 폴더의 <code>AI-DE.md</code>에 저장되니 git으로 팀과 같이 쓸 수 있어요.
                {!data.projectExists && ' (아직 파일이 없어요. 내용을 쓰고 저장하면 만들어져요.)'}
              </p>
              <textarea className="inp big-text" value={project} onChange={(e) => setProject(e.target.value)} placeholder={'예)\n- 테스트는 npm test 로 돌려\n- src/legacy 폴더는 건드리지 마'} />
            </>
          ) : (
            <p className="hint">프로젝트를 열면 쓸 수 있어요.</p>
          )
        ) : (
          <div className="plain-list">
            <p className="hint" style={{ margin: 0 }}>에이전트 한 명에게만 주는 지침은 에이전트 설정에서 고치세요.</p>
            {profiles.map((p) => (
              <div key={p.id} className="card">
                <div className="c-head">
                  <span className="c-title">
                    {p.name} <span className="hint">@{p.id}</span>
                  </span>
                  <button
                    className="btn small"
                    onClick={() => {
                      if (dirty) {
                        toast('먼저 저장하거나 취소해 주세요');
                        return;
                      }
                      onClose();
                      openAgent(p.id);
                    }}
                  >
                    설정 열기
                  </button>
                </div>
                {p.instructions?.trim() ? <pre>{p.instructions}</pre> : <div className="c-sub">지침 없음</div>}
              </div>
            ))}
            {!!data.plugins?.length && <p className="hint" style={{ margin: '6px 0 0' }}>켜진 플러그인이 더하는 지침 (플러그인 메뉴에서 끄고 켤 수 있어요)</p>}
            {data.plugins?.map((x) => (
              <div key={x.plugin} className="card">
                <div className="c-head">
                  <span className="c-title">{x.plugin}</span>
                </div>
                <pre>{x.text}</pre>
              </div>
            ))}
          </div>
        )}
        <div className="modal-foot">
          <span className="hint">순서: 전체 → 프로젝트 → 플러그인 → 에이전트별. 고치면 진행 중인 에이전트에게도 다음 차례에 다시 전달돼요.</span>
          <div className="spacer" />
          <button className="btn" onClick={onClose}>
            {dirty ? '취소' : '닫기'}
          </button>
          <button className="btn primary" disabled={!dirty || saving} onClick={save}>
            저장
          </button>
        </div>
      </div>
    </div>
  );
}
