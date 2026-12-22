// First-run guide: what a new user sets up once (a project folder, the AIs, git and GitHub), each done right in its
// step, then the conversation modes. It opens by itself the first time (no guideSeen and no recent project) and from
// the ⋯ menu after that. Pictures: src/ui/assets/guide (drawn with Gemini) and the mascot.
import { useEffect, useRef, useState } from 'react';
import type { RoomMode } from '../core/types';
import type { GitStatus } from '../server/gitops';
import { AiConnect } from './AiConnect';
import { call } from './api';
import { GitHubConnect, GitIdentity, useGitInit } from './GitSetup';
import { Icon } from './icons';
import { Mascot } from './Mascot';
import { useApp, useModalKeys } from './util';

type StepId = 'hello' | 'folder' | 'ai' | 'git' | 'done';
const STEPS: { id: StepId; label: string }[] = [
  { id: 'hello', label: '시작' },
  { id: 'folder', label: '폴더' },
  { id: 'ai', label: 'AI 연결' },
  { id: 'git', label: 'git·GitHub' },
  { id: 'done', label: '대화' },
];

const MODES: { id: RoomMode; label: string; text: string }[] = [
  { id: 'chat', label: '그룹 채팅', text: '켜진 에이전트가 모두 차례로 답해요. 의견을 두루 들을 때 좋아요.' },
  { id: 'lead', label: '리더 + 자문', text: '리더 한 명이 답하고 파일을 고쳐요. 필요하면 다른 에이전트에게 의견을 물어요.' },
  { id: 'parallel', label: '병렬 개발', text: '/task @이름 할 일 로 일을 나누면 각자 자기 브랜치에서 작업해요. 결과를 보고 골라서 합쳐요.' },
];

export function Guide({ hidden, onClose, onAway }: { hidden: boolean; onClose: () => void; onAway: () => void }) {
  const { state, act, pickFolder, openAgent } = useApp();
  const back = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState<StepId>('hello');
  const [git, setGit] = useState<{ name: string; email: string } | null | undefined>();
  const [gitEdit, setGitEdit] = useState(false);
  /** The answer to "how will you use git": with GitHub, or only on this computer. */
  const [gitWay, setGitWay] = useState<'github' | 'local' | null>(null);
  /** The project is a repository without a commit: parallel tasks still need the first one. */
  const [unborn, setUnborn] = useState(false);
  /** Logged in to GitHub, and the commit name looked up after that. */
  const [online, setOnline] = useState(false);
  const gitInit = useGitInit();
  const room = state.room;
  const on = (state.config?.profiles ?? []).filter((p) => p.enabled);
  useModalKeys(back, hidden ? () => undefined : onClose);

  const loadGit = () => call<{ name: string; email: string } | null>('env.gitUser').then(setGit, () => setGit(null));
  useEffect(() => {
    if (step === 'git' && git === undefined) void loadGit();
  }, [step]);
  const loadRepo = () => call<GitStatus>('git.status').then((s) => setUnborn(!!s.unborn), () => setUnborn(false));
  useEffect(() => {
    if (step === 'git' && room) void loadRepo();
  }, [step, room?.projectDir]);

  const named = !!git?.name && !!git?.email;
  const done: Record<StepId, boolean> = { hello: true, folder: !!room, ai: on.length > 0, git: named, done: false };
  const i = STEPS.findIndex((s) => s.id === step);
  const go = (n: number) => setStep(STEPS[Math.max(0, Math.min(STEPS.length - 1, n))].id);

  const openFolder = async () => {
    const dir = await pickFolder({ title: '프로젝트 폴더 열기', ok: '이 폴더 열기' });
    if (dir) await act('project.open', { dir });
  };

  const pic = (name: string) => <img className="guide-pic" src={`/assets/guide/${name}.png`} alt="" draggable={false} />;
  const choice = (id: 'github' | 'local' | null, title: string, text: string) => (
    <button className={`guide-mode ${id && gitWay === id ? 'on' : ''}`} aria-pressed={!!id && gitWay === id} onClick={() => (id ? setGitWay(id) : go(i + 1))}>
      <b>{title}</b>
      <span>{text}</span>
    </button>
  );

  return (
    <div ref={back} className={hidden ? 'guide-hidden' : 'modal-back'}>
      <div className="modal guide" role="dialog" aria-label="처음 설정 안내">
        <button className="icon-btn guide-x" title="닫기 (Esc)" aria-label="닫기" onClick={onClose}>
          <Icon name="close" />
        </button>
        <ol className="guide-steps">
          {STEPS.map((s, n) => (
            <li key={s.id} className={`${s.id === step ? 'on' : ''} ${done[s.id] && n > 0 ? 'done' : ''}`}>
              <button onClick={() => setStep(s.id)}>
                <span className="guide-num">{done[s.id] && n > 0 && s.id !== step ? '✓' : n + 1}</span>
                {s.label}
              </button>
            </li>
          ))}
        </ol>

        {step === 'hello' && (
          <div className="guide-body">
            <Mascot pose="hello" size={150} />
            <h2>반가워요, Ai-De예요</h2>
            <p>여러 AI가 한 대화방에서 함께 코드를 보고 고쳐요. 시작하기 전에 세 가지만 정하면 돼요.</p>
            <ul className="guide-list">
              <li>
                <b>폴더</b> AI가 함께 작업할 곳
              </li>
              <li>
                <b>AI 연결</b> Claude, GPT, Gemini, Grok, 내 컴퓨터의 AI까지
              </li>
              <li>
                <b>git·GitHub</b> 바뀐 기록 남기기 (건너뛰어도 돼요)
              </li>
            </ul>
          </div>
        )}

        {step === 'folder' && (
          <div className="guide-body">
            {pic('folder')}
            <h2>프로젝트 폴더 열기</h2>
            <p>AI가 함께 작업할 폴더를 골라 주세요. 빈 폴더로 새로 시작해도 돼요.</p>
            {room ? (
              <div className="guide-done" title={room.projectDir}>
                <span className="guide-ok">✓ 열린 폴더</span>
                <span className="guide-path">{room.projectDir}</span>
                <button className="btn small ghost" onClick={() => void openFolder()}>
                  다른 폴더
                </button>
              </div>
            ) : (
              <button className="btn primary" onClick={() => void openFolder()}>
                폴더 고르기
              </button>
            )}
          </div>
        )}

        {/* Kept while another step shows, so an install or a login going on here is not lost. */}
        <div className="guide-body" hidden={step !== 'ai'}>
          <h2>쓸 AI를 연결해 주세요</h2>
          <p>하나만 연결해도 되고, 나중에 더 넣어도 돼요. 로그인은 각 회사의 페이지에서 하고, 앱은 비밀번호를 보지 않아요.</p>
          <AiConnect hidden={hidden || step !== 'ai'} onAway={onAway} onManual={() => openAgent('new')} />
        </div>

        {step === 'git' && (
          <div className="guide-body">
            <h2>git과 GitHub을 어떻게 쓸까요?</h2>
            <p>git은 파일이 바뀐 기록을 남겨서 언제든 되돌릴 수 있게 해요. GitHub은 그 기록을 온라인에 보관하고 함께 보는 곳이에요.</p>
            <div className="guide-modes">
              {choice('github', 'GitHub까지 연결 (추천)', '코드를 온라인에 올리고 PR도 만들어요. GitHub 계정이 필요해요.')}
              {choice('local', '이 컴퓨터에서만', '기록만 남기고 온라인에는 올리지 않아요. 이름과 이메일만 정해요.')}
              {choice(null, '지금은 안 할래요', '나중에 ⋯ 메뉴의 「환경 점검」에서 할 수 있어요.')}
            </div>
            {!gitWay && pic('git')}
            {git === null && <div className="guide-note bad">git을 찾지 못했어요. 오른쪽 위 ⋯ 메뉴의 「환경 점검」에서 확인해 주세요.</div>}
            {gitWay === 'github' && <GitHubConnect onDone={() => void loadGit().then(() => setOnline(true))} />}
            {gitWay && git && (named && !gitEdit ? (
              <div className="guide-done">
                <span className="guide-ok">✓ 커밋에 남길 이름</span>
                <span className="guide-who">
                  {git.name} &lt;{git.email}&gt;
                </span>
                <button className="btn small ghost" onClick={() => setGitEdit(true)}>
                  바꾸기
                </button>
              </div>
            ) : gitWay === 'local' || gitEdit || online ? (
              <>
                {gitWay === 'github' && <div className="hint">커밋에 남길 이름과 이메일을 정해 주세요.</div>}
                <GitIdentity
                  start={git}
                  done={(x) => {
                    setGit(x);
                    setGitEdit(false);
                  }}
                />
              </>
            ) : null)}
            {gitWay && git && room && (!room.isGitRepo || unborn) && (
              <div className="ai-row">
                <span className="hint">{room.isGitRepo ? '저장소는 있는데 첫 커밋이 아직 없어요. 병렬 작업을 하려면 필요해요.' : '지금 연 폴더는 아직 git 저장소가 아니에요.'}</span>
                <button className="btn" onClick={() => void gitInit().then(loadRepo)}>
                  {room.isGitRepo ? '첫 커밋 만들기' : '저장소 만들기'}
                </button>
              </div>
            )}
            {gitWay && room?.isGitRepo && !unborn && <div className="hint">✓ 지금 연 폴더는 git 저장소예요.</div>}
          </div>
        )}

        {step === 'done' && (
          <div className="guide-body">
            <Mascot pose="star" size={140} />
            <h2>준비 끝! 이제 말을 걸어 보세요</h2>
            {on.length === 0 && <div className="guide-note bad">아직 연결된 AI가 없어요. 「AI 연결」 단계에서 하나 이상 연결해야 대화할 수 있어요.</div>}
            <p>아래 대화창에 하고 싶은 일을 적으면 돼요. 대화 방식은 대화창 아래에서 언제든 바꿀 수 있어요{room ? '. 여기서 골라도 돼요.' : '.'}</p>
            <div className="guide-modes">
              {MODES.map((m) => (
                <button key={m.id} className={`guide-mode ${room?.settings.mode === m.id ? 'on' : ''}`} disabled={!room} onClick={() => void act('room.settings', { patch: { mode: m.id } })}>
                  <b>{m.label}</b>
                  <span>{m.text}</span>
                </button>
              ))}
            </div>
            <div className="hint">이 안내는 오른쪽 위 ⋯ 메뉴의 「처음 설정 안내」로 다시 볼 수 있어요.</div>
          </div>
        )}

        <div className="modal-foot">
          {i === 0 ? (
            <button className="btn ghost" onClick={onClose}>
              나중에 하기
            </button>
          ) : (
            <button className="btn" onClick={() => go(i - 1)}>
              이전
            </button>
          )}
          <div className="spacer" />
          {step === 'done' ? (
            <button className="btn primary" onClick={onClose}>
              대화 시작하기
            </button>
          ) : (
            <button className={`btn ${i === 0 || done[step] ? 'primary' : ''}`} onClick={() => go(i + 1)}>
              {i === 0 ? '안내 시작' : done[step] ? '다음' : '건너뛰기'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
