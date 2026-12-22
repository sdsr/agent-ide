// Headless end-to-end check: real Claude <-> Gemini exchange through the Room (no UI).
// Usage: npx tsx scripts/headless-room.ts [mode]   (mode: lead | chat, default lead)
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpDriver } from '../src/core/acp-driver';
import { DEFAULT_PROFILES } from '../src/core/presets';
import { Room } from '../src/core/room';
import type { AgentProfile, ChatMessage } from '../src/core/types';

const mode = (process.argv[2] ?? 'lead') as 'lead' | 'chat';
const dir = path.join(os.tmpdir(), 'ai-de-headless');
mkdirSync(dir, { recursive: true });

const cheap: Record<string, string> = { claude: 'haiku', gemini: 'gemini-4-neon-low' };
const profiles: AgentProfile[] = DEFAULT_PROFILES.filter((p) => p.id === 'claude' || p.id === 'gemini').map((p) => ({ ...p, model: cheap[p.id] }));

const printed = new Set<string>();
let done!: () => void;
const finished = new Promise<void>((r) => (done = r));
let sawTurn = false;

const room = new Room({
  projectDir: dir,
  profiles,
  settings: { mode, leaderId: 'claude', maxHops: 4 },
  worktreeRoot: path.join(dir, '.wt'),
  createDriver: (profile, cwd, log) => new AcpDriver(profile, cwd, log),
  onEvent: (ev) => {
    if (ev.type === 'message' && !ev.message.streaming && !printed.has(ev.message.id) && ev.message.text) {
      printed.add(ev.message.id);
      const m: ChatMessage = ev.message;
      const tools = m.tools?.length ? ` [도구 ${m.tools.length}개: ${m.tools.map((t) => `${t.kind}/${t.status}`).join(', ')}]` : '';
      console.log(`\n=== ${m.author} (${m.kind})${tools}\n${m.text}`);
    }
    if (ev.type === 'agent-log' && /연결됨|모델|모드|실패|종료/.test(ev.line)) console.log(`  · ${ev.agentId}: ${ev.line}`);
    if (ev.type === 'status') {
      if (ev.activeAgentId) sawTurn = true;
      if (sawTurn && !ev.activeAgentId && ev.queue.length === 0) done();
    }
    if (ev.type === 'permissions' && ev.permissions.length) {
      console.log('  · 권한 요청:', ev.permissions.map((p) => `${p.agentId}: ${p.title}`).join('; '));
      for (const p of ev.permissions) room.answerPermission(p.id, null);
    }
  },
});
await room.init();

const question =
  mode === 'lead'
    ? '파이썬 리스트에서 순서를 유지하며 중복을 제거하는 방법을 한 줄로 제안해 줘. 그다음 Gemini에게 그 방법에 대한 의견을 한 번만 물어보고, 의견을 받으면 최종 답을 한 줄로 정리해. 파일은 만들지 마.'
    : '각자 한 문장씩만: 파이썬에서 순서를 유지하며 리스트 중복을 제거하는 가장 좋은 방법은? 파일은 만들지 마.';
console.log(`모드: ${mode}\n사용자: ${question}`);
room.postUser(question);

const timeout = setTimeout(() => {
  console.log('\n[시간 초과]');
  done();
}, 8 * 60 * 1000);
await finished;
clearTimeout(timeout);
const authors = room.snapshot().messages.filter((m) => m.author !== 'user' && m.author !== 'system').map((m) => m.author);
console.log(`\n[결과] 에이전트 차례 순서: ${authors.join(' → ')}`);
await room.dispose();
process.exit(0);
