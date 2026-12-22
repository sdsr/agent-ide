import { useRef, useState } from 'react';
import type { PluginInfo } from '../server/plugins';
import { MenuButton } from './Menu';
import { call } from './api';
import { EmptyState } from './Mascot';
import { useApp, useModalKeys } from './util';

export function PluginsPanel({ onClose }: { onClose: () => void }) {
  const { state, act, toast, confirm, pickFolder } = useApp();
  const [help, setHelp] = useState(false);
  const plugins = state.plugins;
  const global = plugins.filter((p) => p.scope === 'global');
  const project = plugins.filter((p) => p.scope === 'project');

  const toggle = async (p: PluginInfo) => {
    if (!p.enabled && p.scope === 'project' && p.mcpServers.length) {
      const ok = await confirm({
        title: '프로젝트 플러그인 켜기',
        body: `${p.changed ? '켜 둔 뒤에 파일이 바뀐 플러그인이에요.\n' : ''}${p.name}은(는) 이 프로젝트 폴더에 들어 있는 플러그인이고, 에이전트가 아래 프로그램을 실행하게 해요:\n\n${p.mcpServers.map((s) => `• ${s.name}: ${s.target}`).join('\n')}\n\n믿을 수 있는 프로젝트일 때만 켜세요.`,
        ok: '켜기',
        danger: true,
      });
      if (!ok) return;
    }
    const r = await act<{ restarted: boolean | null }>('plugins.toggle', { key: p.key, enabled: !p.enabled });
    if (r?.restarted === true) toast('MCP 서버를 반영하려고 에이전트 세션을 새로 시작했어요. 대화 기록은 그대로예요.', 'info');
    if (r?.restarted === false) toast('에이전트가 일하는 중이라 MCP 서버 변경은 새 대화나 앱 재시작 뒤에 반영돼요.', 'info');
  };

  const install = async () => {
    const dir = await pickFolder({ title: '플러그인 설치', hint: 'ai-de-plugin.json이 든 플러그인 폴더를 골라 주세요.', ok: '이 폴더 설치' });
    if (!dir) return;
    try {
      const r = await call<{ id: string }>('plugins.install', { dir });
      toast(`${r.id} 플러그인을 설치했어요`, 'info');
    } catch (e: any) {
      if (e?.code === 'EXISTS') {
        const ok = await confirm({ title: '플러그인 덮어쓰기', body: `${e.message}. 새 폴더 내용으로 바꿀까요?`, ok: '바꾸기', danger: true });
        if (ok) {
          const r = await act<{ id: string }>('plugins.install', { dir, overwrite: true });
          if (r) toast(`${r.id} 플러그인을 바꿨어요`, 'info');
        }
      } else toast(e?.message ?? String(e));
    }
  };

  const remove = async (p: PluginInfo) => {
    const ok = await confirm({ title: '플러그인 삭제', body: `${p.name} 플러그인 폴더를 휴지통으로 옮길까요?\n${p.dir}`, ok: '휴지통으로', danger: true });
    if (ok) await act('plugins.remove', { key: p.key });
  };

  const card = (p: PluginInfo) => (
    <div key={p.key} className="card" style={{ opacity: p.enabled ? 1 : 0.7 }}>
      <div className="c-head">
        <span className="c-title" title={p.dir}>
          {p.name} {p.version && <span className="hint">v{p.version}</span>}
        </span>
        {p.scope === 'global' && (
          <button className="btn small ghost danger" onClick={() => remove(p)}>
            삭제
          </button>
        )}
        <button className={`toggle ${p.enabled ? 'on' : ''}`} title={p.enabled ? '끄기' : '켜기'} disabled={!!p.error && !p.enabled && !p.commands.length && !p.instructions} onClick={() => toggle(p)} />
      </div>
      {p.description && <div className="c-sub">{p.description}</div>}
      {p.error && <div className="c-sub" style={{ color: 'var(--err)' }}>{p.error}</div>}
      {p.changed && <div className="c-sub" style={{ color: 'var(--warn)' }}>켜 둔 뒤에 플러그인 파일이 바뀌어서(pull, 브랜치 전환 등) 꺼 뒀어요. 내용을 확인하고 다시 켜 주세요.</div>}
      <div className="c-sub">
        {[
          p.commands.length ? `명령 ${p.commands.map((c) => '/' + c.name).join(' ')}` : '',
          p.instructions ? '지침' : '',
          p.agents.length ? `에이전트 프리셋 ${p.agents.map((a) => a.name).join(', ')}` : '',
          p.mcpServers.length ? `MCP ${p.mcpServers.map((s) => s.name).join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' · ') || '추가하는 기능 없음'}
      </div>
    </div>
  );

  const addExample = async () => {
    if (await act('plugins.example')) toast('예제 플러그인을 만들었어요. /review, /explain 명령이 생겨요.', 'info');
  };
  const addBrowserCheck = async () => {
    const r = await act<{ restarted: boolean | null }>('plugins.browser');
    if (!r) return;
    toast(
      r.restarted === false
        ? '브라우저 검증 플러그인을 추가했어요. 에이전트가 일하는 중이라, 지금 턴이 끝나고 새 대화를 시작하거나 플러그인을 껐다 켜면 playwright 도구가 생겨요.'
        : '브라우저 검증 플러그인을 추가했어요. 에이전트의 다음 세션부터 playwright 도구와 /browser-check 명령을 쓸 수 있어요.',
      'info',
    );
  };

  const back = useRef<HTMLDivElement>(null);
  useModalKeys(back);
  return (
    <div ref={back} className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal wide">
        <h2>플러그인</h2>
        <div className="row" style={{ marginBottom: 12 }}>
          <button className="btn primary" onClick={install}>
            폴더에서 설치…
          </button>
          <div className="spacer" />
          <MenuButton
            title="플러그인 메뉴"
            items={[
              !global.some((p) => p.id === 'browser-check') && {
                label: '브라우저 검증 추가',
                icon: 'external',
                title: 'Playwright MCP 서버로 에이전트가 Edge를 화면 없이 띄워 페이지를 열고 스크린샷을 찍게 해요. 처음 쓸 때 npx가 @playwright/mcp를 받아요.',
                onClick: () => void addBrowserCheck(),
              },
              !global.some((p) => p.id === 'example') && { label: '예제 만들기', icon: 'plus', onClick: () => void addExample() },
              'line',
              { label: '플러그인 폴더 열기', icon: 'folder', onClick: () => void act('plugins.openDir', { scope: 'global' }) },
              { label: '다시 읽기', icon: 'refresh', onClick: () => void act('plugins.reload') },
              { label: help ? '플러그인 형식 닫기' : '플러그인 형식', icon: 'help', onClick: () => setHelp((v) => !v) },
            ]}
          />
        </div>
        {help && <PluginHelp />}
        <div className="plain-list">
          <div className="hint">설치한 플러그인 (모든 프로젝트)</div>
          {global.length ? (
            global.map(card)
          ) : (
            <EmptyState pose="plugin" size={88}>
              설치한 플러그인이 없어요. 폴더에서 설치하거나 예제를 만들어 보세요.
            </EmptyState>
          )}
          {state.room && (
            <>
              <div className="hint" style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
                이 프로젝트의 플러그인 (.ai-de/plugins, 처음엔 꺼져 있어요)
                <button className="btn small ghost" onClick={() => act('plugins.openDir', { scope: 'project' })}>
                  폴더 열기
                </button>
              </div>
              {project.length ? project.map(card) : <div className="hint">없어요.</div>}
            </>
          )}
        </div>
        <div className="modal-foot">
          <span className="hint">MCP 서버는 CLI(ACP) 에이전트에만 전달돼요. API 키 에이전트는 MCP를 못 써요.</span>
          <div className="spacer" />
          <button className="btn" onClick={onClose}>
            닫기
          </button>
        </div>
      </div>
    </div>
  );
}

function PluginHelp() {
  return (
    <div className="note" style={{ marginBottom: 12 }}>
      플러그인은 <code>ai-de-plugin.json</code>이 들어 있는 폴더예요. 앱이 플러그인 코드를 직접 실행하지는 않아요.
      <pre className="update-log" style={{ marginTop: 8 }}>{`{
  "id": "my-plugin",            // 영어 소문자, 숫자, -, _
  "name": "내 플러그인",
  "version": "1.0.0",
  "description": "설명",
  "instructions": "모든 에이전트가 따를 지침",
  "instructionsFile": "RULES.md", // 플러그인 폴더 안의 파일 (선택)
  "commands": [                  // 채팅에서 /review 처럼 써요
    { "name": "review", "description": "리뷰",
      "prompt": "@all 변경 사항을 리뷰해 줘. {{args}}" }
  ],
  "agents": [                    // 에이전트 추가 화면의 프리셋
    { "id": "codex", "name": "Codex", "driver": "acp",
      "command": "codex-acp", "args": [] }
  ],
  "mcpServers": [                // CLI 에이전트에게 주는 MCP 서버
    { "name": "files", "command": "$node",
      "args": ["\${pluginDir}/server.js"], "env": {} },
    { "name": "docs", "url": "https://example.com/mcp" }
  ]
}`}</pre>
      {'{{args}}'}는 명령 뒤에 쓴 글, {'{{project}}'}는 프로젝트 폴더로 바뀌어요. $node는 앱의 Node, {'${pluginDir}'}는 플러그인 폴더예요. JSON에는 주석을 쓰면 안 돼요(위 // 는 설명용).
    </div>
  );
}
