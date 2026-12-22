// Environment check: runs when the button is pressed (git, gh, Node.js, the app window, terminal, PowerShell, the data
// folder, the project's git, and each switched-on agent started up to its session, without a prompt).
import { useEffect, useRef, useState } from 'react';
import type { AgentProfile } from '../core/types';
import type { EnvItem, EnvStatus } from '../server/envcheck';
import { call } from './api';
import { GitHubConnect, GitIdentity, useGitInit } from './GitSetup';
import { useApp, useModalKeys } from './util';

const GROUPS: { id: EnvItem['group'] | 'agents'; label: string }[] = [
  { id: 'tools', label: '도구' },
  { id: 'agents', label: '에이전트' },
  { id: 'app', label: '앱' },
  { id: 'project', label: '프로젝트' },
];
const MARK: Record<EnvStatus | 'run', string> = {
  ok: '✓',
  warn: '!',
  err: '✕',
  info: '·',
  run: '…',
};

interface Row {
  id: string;
  label: string;
  status: EnvStatus | 'run';
  detail: string;
  fix?: EnvItem['fix'] | 'agent' | 'connect';
  agentId?: string;
}

export function EnvPanel({ onClose }: { onClose: () => void }) {
  const { state, act, openAgent, openConnect } = useApp();
  const gitInit = useGitInit();
  const back = useRef<HTMLDivElement>(null);
  const [items, setItems] = useState<EnvItem[] | null>(null);
  const [agents, setAgents] = useState<Row[]>([]);
  const [running, setRunning] = useState(false);
  const [at, setAt] = useState<number | undefined>();
  const [identity, setIdentity] = useState(false);
  const [github, setGithub] = useState(false);
  const run = useRef(0);
  const room = state.room;
  useModalKeys(back, onClose);
  // Agents still starting when the window closes are stopped.
  const pending = useRef(new Set<string>());
  useEffect(() => () => pending.current.forEach((checkId) => void call('agents.checkCancel', { checkId }).catch(() => undefined)), []);

  const start = async () => {
    const n = ++run.current;
    // A check run again (after a fix) stops the agents the last run is still starting, rather than starting more.
    for (const checkId of pending.current) void call('agents.checkCancel', { checkId }).catch(() => undefined);
    pending.current.clear();
    setRunning(true);
    setIdentity(false);
    setGithub(false);
    const on = (state.config?.profiles ?? []).filter((p) => p.enabled);
    setAgents(
      on.length
        ? on.map((p) => ({
            id: `agent:${p.id}`,
            label: p.name,
            status: 'run',
            detail: '시작해 보는 중… (프롬프트는 보내지 않아요)',
            agentId: p.id,
          }))
        : [
            {
              id: 'agents',
              label: '켜진 에이전트',
              status: 'warn',
              detail: '켜진 에이전트가 없어요. 쓸 AI를 연결해 주세요.',
              fix: 'connect',
            },
          ],
    );
    const checkOne = async (p: AgentProfile) => {
      let row: Row;
      const checkId = `env-${p.id}-${n}`;
      pending.current.add(checkId);
      try {
        const r = await call<{ agent: string; ms: number; models: unknown[] }>('agents.check', { profile: p, checkId });
        row = {
          id: `agent:${p.id}`,
          label: p.name,
          status: 'ok',
          detail: `${r.agent} · ${(r.ms / 1000).toFixed(1)}초${r.models.length ? ` · 모델 ${r.models.length}개` : ''}`,
          agentId: p.id,
        };
      } catch (e: any) {
        row = {
          id: `agent:${p.id}`,
          label: p.name,
          status: 'err',
          detail: String(e?.message ?? e),
          fix: 'agent',
          agentId: p.id,
        };
      } finally {
        pending.current.delete(checkId);
      }
      if (run.current === n) setAgents((a) => a.map((x) => (x.id === row.id ? row : x)));
    };
    const tools = act<EnvItem[]>('env.check', {
      inAppWindow: !!(window as any).chrome?.webview,
    }).then((r) => {
      if (run.current === n) setItems(r ?? [{ id: 'failed', group: 'tools', label: '도구와 설정', status: 'err', detail: '확인하지 못했어요. 다시 점검해 주세요.' }]);
    });
    await Promise.all([tools, ...on.map(checkOne)]);
    if (run.current === n) {
      setRunning(false);
      setAt(Date.now());
    }
  };

  const rows = (g: (typeof GROUPS)[number]['id']): Row[] => (g === 'agents' ? agents : (items ?? []).filter((x) => x.group === g));
  const counts = [...(items ?? []), ...agents].reduce((c, x) => ((c[x.status] = (c[x.status] ?? 0) + 1), c), {} as Record<string, number>);

  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal wide env">
        <h2>환경 점검</h2>
        <div className="hint" style={{ marginBottom: 10 }}>
          앱이 쓰는 도구와 설정, 프로젝트의 git 상태를 확인해요. 에이전트는 켜지는지만 보고, 무엇이든 버튼을 눌렀을 때만 바꿔요.
        </div>
        <div className="env-body">
          {!items && !running ? (
            <div className="note">「점검 시작」을 누르면 확인해요. 에이전트를 띄워 보느라 몇십 초 걸릴 수 있어요.</div>
          ) : (
            GROUPS.filter((g) => (g.id !== 'project' || room) && (!items || rows(g.id).length > 0)).map((g) => (
              <div key={g.id} className="env-group">
                <div className="env-head">{g.label}</div>
                {g.id !== 'agents' && !items && <div className="env-row run">… 확인하는 중</div>}
                {rows(g.id).map((x) => (
                  <div key={x.id} className={`env-row ${x.status}`}>
                    <span className="env-mark">{MARK[x.status]}</span>
                    <span className="env-label">{x.label}</span>
                    <span className="env-detail">{x.detail}</span>
                    <span className="env-act">
                      {x.fix === 'git-identity' && !identity && (
                        <button className="btn small" onClick={() => setIdentity(true)}>
                          이름·이메일 입력
                        </button>
                      )}
                      {x.fix === 'gh-login' && !github && (
                        <button className="btn small" onClick={() => setGithub(true)}>
                          로그인
                        </button>
                      )}
                      {x.fix === 'connect' && (
                        <button
                          className="btn small"
                          onClick={() => {
                            onClose();
                            openConnect();
                          }}
                        >
                          AI 연결
                        </button>
                      )}
                      {x.fix === 'git-init' && room && (
                        <button className="btn small" disabled={running} onClick={async () => (await gitInit()) && void start()}>
                          저장소·첫 커밋 만들기
                        </button>
                      )}
                      {x.fix === 'agent' && x.agentId && (
                        <button
                          className="btn small"
                          onClick={() => {
                            onClose();
                            openAgent(x.agentId!);
                          }}
                        >
                          에이전트 설정
                        </button>
                      )}
                    </span>
                    {x.fix === 'git-identity' && identity && (
                      <div className="env-fix">
                        <GitIdentity done={() => void start()} />
                      </div>
                    )}
                    {x.fix === 'gh-login' && github && (
                      <div className="env-fix">
                        <GitHubConnect onDone={() => void start()} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
        <div className="modal-foot">
          {at && !running && (
            <span className="hint">
              {new Date(at).toLocaleTimeString()} 점검 · 문제 {counts.err ?? 0}개 · 확인 필요 {counts.warn ?? 0}개
            </span>
          )}
          <span style={{ flex: 1 }} />
          <button className="btn ghost" onClick={onClose}>
            닫기
          </button>
          <button className="btn primary" disabled={running} onClick={start}>
            {running ? '점검하는 중…' : items ? '다시 점검' : '점검 시작'}
          </button>
        </div>
      </div>
    </div>
  );
}
