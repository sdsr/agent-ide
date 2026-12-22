// What 문제 알리기 gathers for the user to read, edit and send by themselves. Versions, switches and states only: nothing
// that names the user, the project or its branches, and nothing from the conversation.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentProfile } from '../core/types';
import type { EnvItem } from './envcheck';
import type { LastCrash } from './lastrun';
import { hideFolder, lastLines, type AppLog } from './log';

export interface ReportFacts {
  version: string;
  /** Installed copy, or run from a git folder. */
  installed: boolean;
  build?: string;
  /** The page's user agent: the WebView2 or Edge version. */
  browser: string;
  inAppWindow: boolean;
  profiles: AgentProfile[];
  settings?: { mode?: string; autoReview?: boolean };
  tasks: Record<string, number>;
  /** The environment check; undefined when it took too long. */
  env?: EnvItem[];
  crash?: LastCrash;
  /** The open project's folder and the earlier ones: the log may name them. */
  projects: string[];
}

const MARK = { ok: '✓', warn: '!', err: '✕', info: '·' };
/** Items whose words, when all is well, are a version or a kind; the others' name an account, a branch or a folder. */
const PLAIN = new Set(['git', 'gh', 'node', 'window', 'terminal', 'powershell']);
const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)}GB`;
const time = (t: number) => new Date(t).toLocaleString('ko-KR', { hour12: false });
/** A log inside the report's code block. */
const block = (s: string) => ['```', s.replace(/```/g, "'''") || '(비어 있음)', '```'];

/** `text` without keys and names, and with the projects' folders called (프로젝트). */
function clean(text: string, log: AppLog, projects: string[]): string {
  let s = log.hide(text);
  // One inside another goes first. The log has the user's folder as ~ already.
  for (const dir of [...projects].sort((a, b) => b.length - a.length))
    for (const d of new Set([dir, hideFolder(dir, os.homedir(), '~')])) if (d.length > 3) s = hideFolder(s, d, '(프로젝트)');
  return s;
}

/** What the agents' programs printed. It may hold parts of the conversation, so it is asked for by itself. */
export const agentReport = (log: AppLog, projects: string[]): string => clean(['## 에이전트 로그', '', ...block(log.agentTail(120, 16_000))].join('\n'), log, projects);

export function makeReport(f: ReportFacts, log: AppLog): string {
  const engine = /Edg\/([\d.]+)/.exec(f.browser)?.[1];
  const out = [
    '## 앱',
    '',
    `- Ai-De ${f.version} (${f.installed ? '설치본' : 'git 폴더'}${f.build ? `, ${f.build}` : ''})`,
    `- ${os.version()} ${os.release()} ${os.arch()} · 메모리 ${gb(os.totalmem())} (남은 ${gb(os.freemem())})`,
    `- Node ${process.version} · ${f.inAppWindow ? 'WebView2' : '브라우저'} ${engine ?? '알 수 없음'}`,
    `- 켜진 지 ${Math.round(process.uptime() / 60)}분 · 서버 메모리 ${Math.round(process.memoryUsage().rss / 1048576)}MB`,
    `- 대화 방식 ${f.settings?.mode ?? '프로젝트 없음'}${f.settings?.autoReview ? ' · 자동 리뷰' : ''} · 작업 ${Object.entries(f.tasks).map(([k, n]) => `${k} ${n}`).join(', ') || '없음'}`,
    '',
    '## 에이전트',
    '',
    ...(f.profiles.length
      ? f.profiles.map((p) => `- @${p.id}: ${p.driver === 'api' ? `API ${p.apiFormat ?? ''}` : path.basename(p.command ?? '')} · 모델 ${p.model || '기본'} · ${p.enabled ? '켜짐' : '꺼짐'}`)
      : ['- 없음']),
    '',
    '## 환경 점검',
    '',
    ...(f.env ? f.env.map((x) => `- ${MARK[x.status]} ${x.label}${x.status !== 'ok' || PLAIN.has(x.id) ? `: ${x.detail.replace(/ \(브랜치 .*?\)/, '')}` : ''}`) : ['- 시간 안에 끝나지 않았어요']),
  ];
  if (f.crash) out.push('', '## 지난번 갑자기 꺼짐', '', `- ${time(f.crash.at)}쯤, 버전 ${f.crash.version ?? '알 수 없음'}`, `- 이유: ${f.crash.why ?? '알 수 없음'}`, '', ...block(f.crash.log ?? ''));
  const gaps = log.gaps();
  out.push('', '## 최근 로그', '', ...(gaps ? [`- ${gaps}`, ''] : []), ...block(log.tail(200, 24_000)));
  let window = '';
  try {
    window = lastLines(readFileSync(path.join(log.dir, 'window.log'), 'utf8'), 15, 4000);
  } catch {
    /* none: the window had no trouble */
  }
  if (window) out.push('', '## 창 로그', '', ...block(window));
  return clean(out.join('\n'), log, f.projects);
}
