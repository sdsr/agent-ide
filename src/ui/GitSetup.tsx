// git and GitHub set-up shared by the guide's git step and the environment check: signing in to GitHub with a one-time
// code, the commit name and email, and making the project a repository.
import { useEffect, useRef, useState } from 'react';
import type { GitHubStatus } from '../server/github';
import { call } from './api';
import { Icon } from './icons';
import { useApp } from './util';

/** Signs in to GitHub through GitHub CLI: the code to enter, the page to enter it on, and the end by itself. */
export function GitHubConnect({ onDone }: { onDone: (login?: string) => void }) {
  const { state, act, toast } = useApp();
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const g = state.github;
  // Opened again while a login started here goes on, or after it failed: how it ends is this one's answer.
  const [asked, setAsked] = useState(!!g && g.state !== 'done');
  useEffect(() => {
    call<GitHubStatus>('github.status').then(setStatus, () => setStatus({ gh: true }));
  }, []);
  const told = useRef(false);
  useEffect(() => {
    if (told.current) return;
    if (status?.login || (asked && g?.state === 'done')) {
      told.current = true;
      onDone(g?.login ?? status?.login);
    }
  }, [status, g?.state, asked]);

  const start = async () => {
    // How the last one ended is not this one's answer.
    await act('github.cancel');
    if ((await act('github.login')) !== undefined) setAsked(true);
  };
  const copyAndOpen = async () => {
    await navigator.clipboard.writeText(g!.code!).catch(() => toast('코드를 복사하지 못했어요. 보이는 대로 적어 주세요.'));
    window.open(g!.url, '_blank', 'noopener');
  };

  if (!status) return <div className="hint">GitHub 로그인을 확인하는 중…</div>;
  if (!status.gh)
    return (
      <div className="guide-note">
        이 실행에는 GitHub CLI(gh)가 없어요. 터미널에서 <code>winget install --id GitHub.cli</code>로 설치한 뒤 앱을 다시 열어 주세요.
      </div>
    );
  const login = status.login ?? (asked && g?.state === 'done' ? (g.login ?? '') : undefined);
  if (login !== undefined) return <div className="guide-done">✓ GitHub에 로그인돼 있어요{login ? ` (${login})` : ''}</div>;
  if (g?.state === 'code')
    return (
      <div className="gh-code">
        <span>아래 코드를 GitHub 페이지에 넣고 허용해 주세요. 끝나면 자동으로 넘어가요.</span>
        <code className="gh-digits">{g.code}</code>
        <div className="ai-row">
          <button className="btn primary" onClick={() => void copyAndOpen()}>
            코드 복사하고 GitHub 열기 <Icon name="external" size={13} />
          </button>
          <button className="btn small ghost" onClick={() => void act('github.cancel')}>
            그만두기
          </button>
        </div>
      </div>
    );
  if (g?.state === 'starting')
    return (
      <div className="ai-row">
        <span className="hint">GitHub에서 코드를 받는 중…</span>
        <button className="btn small ghost" onClick={() => void act('github.cancel')}>
          그만두기
        </button>
      </div>
    );
  return (
    <>
      {asked && g?.state === 'failed' && <div className="guide-note bad">로그인하지 못했어요.{g.error ? `\n${g.error}` : ''}</div>}
      <button className="btn primary" onClick={() => void start()}>
        GitHub에 로그인
      </button>
    </>
  );
}

/** Commit name and email (git config --global). */
export function GitIdentity({ start, done }: { start?: { name: string; email: string }; done: (v: { name: string; email: string }) => void }) {
  const { act } = useApp();
  const [name, setName] = useState(start?.name ?? '');
  const [email, setEmail] = useState(start?.email ?? '');
  const ready = !!name.trim() && !!email.trim();
  const save = async () => {
    if (ready && (await act('env.gitIdentity', { name, email })) !== undefined) done({ name: name.trim(), email: email.trim() });
  };
  return (
    <div className="guide-form">
      <input className="inp" autoFocus aria-label="이름" placeholder="이름 (예: 홍길동)" value={name} onChange={(e) => setName(e.target.value)} />
      <input
        className="inp"
        aria-label="이메일"
        placeholder="이메일"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && void save()}
      />
      <button className="btn primary" disabled={!ready} onClick={() => void save()}>
        저장
      </button>
    </div>
  );
}

/** Makes the project a git repository with a first commit, after asking. True when something was made. */
export function useGitInit(): () => Promise<boolean> {
  const { state, act, toast, confirm } = useApp();
  return async () => {
    const ok = await confirm({
      title: 'git 저장소와 첫 커밋',
      body: `${state.room?.projectDir}\n\n이 폴더를 git 저장소로 만들고(이미 저장소면 그대로 써요), 지금 있는 파일을 모두 첫 커밋으로 담아요. .gitignore에 적힌 건 빠져요. node_modules, .env, 키 파일, 폴더 밖을 가리키는 링크가 들어갈 것 같으면 커밋하지 않고 알려 드려요.`,
      ok: '만들기',
    });
    if (!ok) return false;
    const r = await act<{ initialized: boolean; committed: boolean; files: number; risky: string[] }>('env.gitInit');
    if (!r) return false;
    if (r.committed) toast(`${r.initialized ? '저장소를 만들고 ' : ''}파일 ${r.files}개로 첫 커밋을 했어요`, 'info');
    else if (r.risky.length)
      toast(
        `${r.initialized ? '저장소는 만들었지만 ' : ''}첫 커밋은 하지 않았어요. 이것들이 들어갈 뻔했어요: ${r.risky.join(', ')}\n.gitignore에 넣은 뒤 다시 눌러 주세요. 커밋해도 되는 파일이면 터미널에서 직접 커밋해 주세요.`,
      );
    else toast(r.initialized ? '저장소를 만들었어요. 담을 파일이 없어서 커밋은 하지 않았어요.' : '담을 파일이 없어요', 'info');
    return true;
  };
}
