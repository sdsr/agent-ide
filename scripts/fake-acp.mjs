// A tiny fake ACP agent for driver tests: newline-delimited JSON-RPC over stdio, no AI. Behaviour is argv[2]:
//   ok        answers each prompt after 300 ms, stops early on session/cancel
//   slowstart like ok, but initialize takes 1.5 s (a cold start)
//   slow      like ok, but takes 8 s to answer (to stop it mid-turn)
//   hang      never answers a prompt and ignores session/cancel
//   asks      asks to run a command, then says what it was told; refused, it ends its turn as cancelled, as Grok Build
//             does (asks2 does so for its second prompt too, asksever for every one)
//   askbare   tells of an edit, then asks naming only that call; asktext asks with the command as text; askvague tells
//             of a command, then asks with only "Do you want to proceed?"; askmoved asks to edit another file than told
//   askbatch  tells of several edits in one call, then of its text only, then asks naming only that call; askwhere
//             tells and asks no more than which file
//   askclaude asks to run a command as Claude's adapter does, with what it is for; askcwd as Codex's does
//   asklate   asks to run a command only when it is cancelled, and says what it was told
//   slowmode  takes 400 ms to change its mode, and says at the end of a prompt which it is in
//   nomode    has no "plan" mode
//   modefail  session/set_mode always fails
//   rich      like ok, plus what newer agents send (shapes from the ACP schema): tool calls with input, output and a
//             diff, a plan, usage, a model list, image support. Each prompt also appends two lines to notes.txt in
//             the working folder and answers with how many images it got.
//   image     like ok, plus a browser-like tool that sends a screenshot in its content, the same one again in its
//             raw output (an MCP result) and a second one there
//   login     lists two logins at initialize (a terminal one that reruns this script with --print-login, and one
//             the agent does on authenticate), reports auth/status, and refuses session/new with -32000 until
//             authenticate. Started with --print-login it prints LOGIN OK and exits.
//   savedlogin lists its saved login as a method (cached_token), as Grok Build does, and refuses session/new until it
//             is chosen; with FAKE_ACP_LOGGED_OUT set, choosing it fails too
//   slowlogin lists one login that never ends (a browser login the user doesn't finish)
//   mcpauth   session/new with MCP servers fails with -32000 and an MCP server's auth error; without them it works
//   quota     each prompt fails with -32000 "Quota exceeded" (not a login), and there is no auth/status
//   promptauth opens a session logged out (as Claude Code's adapter does) and fails each prompt with -32000
//             "Authentication required", unless the file FAKE_ACP_AUTH_FILE existed when the process started: it reads
//             its login only once, at the start
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'ok';
if (process.argv.includes('--print-login')) {
  process.stdout.write('LOGIN OK\n');
  process.exit(0);
}
let authed = false;
const authedAtStart = mode === 'promptauth' && !!process.env.FAKE_ACP_AUTH_FILE && existsSync(process.env.FAKE_ACP_AUTH_FILE);
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const update = (text) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
let pending = null;
let timer = null;
let prompts = 0;
let cwd = process.cwd();
let model = 'fast';
let current = 'auto';
const raw = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update } });

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id === 'ask' && mode === 'asklate') {
    update(` told ${m.result?.outcome?.outcome} ${m.result?.outcome?.optionId ?? ''}`.trimEnd());
    send({ jsonrpc: '2.0', id: pending, result: { stopReason: 'cancelled' } });
    return void (pending = null);
  }
  if (m.id === 'ask' && pending !== null) {
    const allowed = m.result?.outcome?.optionId === 'yes';
    update(allowed ? ' allowed' : ' refused');
    send({ jsonrpc: '2.0', id: pending, result: { stopReason: allowed ? 'end_turn' : 'cancelled' } });
    return void (pending = null);
  }
  if (m.method === 'initialize') {
    const caps = mode === 'rich' ? { promptCapabilities: { image: true } } : mode === 'login' ? { auth: { status: {} } } : {};
    const terminalOk = m.params?.clientCapabilities?.auth?.terminal === true;
    const authMethods =
      mode === 'login'
        ? [
            ...(terminalOk ? [{ id: 'fake-terminal', name: 'Fake Terminal', description: 'in a terminal', type: 'terminal', args: ['--print-login'] }] : []),
            { id: 'fake-agent', name: 'Fake Browser', description: 'the agent does it' },
          ]
        : mode === 'savedlogin'
          ? [{ id: 'cached_token', name: 'Saved login' }]
          : mode === 'slowlogin'
            ? [{ id: 'browser', name: 'Browser' }]
            : undefined;
    const reply = () => send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '0' }, agentCapabilities: caps, ...(authMethods ? { authMethods } : {}) } });
    return void setTimeout(reply, mode === 'slowstart' ? 1500 : 10);
  }
  if (m.method === 'auth/status' && mode === 'login') {
    return send({ jsonrpc: '2.0', id: m.id, result: authed ? { state: 'authenticated', accounts: [{ kind: 'fake', email: 'me@example.com' }] } : { state: 'unauthenticated' } });
  }
  if (m.method === 'authenticate' && mode === 'slowlogin') return;
  if (m.method === 'authenticate' && mode === 'savedlogin') {
    if (process.env.FAKE_ACP_LOGGED_OUT) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } });
    authed = m.params?.methodId === 'cached_token';
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'authenticate') {
    if (mode !== 'login' || m.params?.methodId !== 'fake-agent') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `Unsupported authentication method: ${m.params?.methodId}` } });
    authed = true;
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/new') {
    if ((mode === 'login' || mode === 'savedlogin') && !authed) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } });
    if (mode === 'mcpauth' && m.params?.mcpServers?.length) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'MCP server docs: authentication failed (401)' } });
    const modes = mode === 'nomode' ? [{ id: 'auto' }, { id: 'manual' }] : [{ id: 'auto' }, { id: 'plan' }, { id: 'default' }];
    if (typeof m.params?.cwd === 'string') cwd = m.params.cwd;
    const result = { sessionId: 's1', modes: { currentModeId: 'auto', availableModes: modes } };
    if (mode === 'rich') result.models = { currentModelId: model, availableModels: [{ modelId: 'fast', name: 'Fast' }, { modelId: 'smart', name: 'Smart' }] };
    return send({ jsonrpc: '2.0', id: m.id, result });
  }
  if (m.method === 'session/set_model') {
    model = String(m.params?.modelId ?? model);
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/set_mode') {
    if (mode === 'modefail') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'mode switch failed' } });
    if (mode === 'slowmode') return void setTimeout(() => ((current = m.params.modeId), send({ jsonrpc: '2.0', id: m.id, result: {} })), 400);
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/prompt') {
    prompts++;
    pending = m.id;
    update(`prompt ${prompts} received`);
    if (mode === 'hang' || mode === 'asklate') return;
    if (mode === 'asksever' || (mode === 'asks' && prompts === 1) || (mode === 'asks2' && prompts <= 2))
      return send({ jsonrpc: '2.0', id: 'ask', method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 'c1', title: 'npm test', kind: 'execute' }, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] } });
    // The call first, then a request that only names it (Mistral Vibe), or one that shows its command as text (Kimi Code).
    if (mode === 'askvague' || mode === 'askmoved') {
      const vague = mode === 'askvague';
      const call = vague
        ? { toolCallId: 'c3', title: 'Bash', kind: 'execute', rawInput: { command: 'npm publish' } }
        : { toolCallId: 'c4', title: 'Edit', kind: 'edit', locations: [{ path: 'src/a.ts' }] };
      const toolCall = vague
        ? { toolCallId: 'c3', title: 'Bash', content: [{ type: 'content', content: { type: 'text', text: 'Do you want to proceed?' } }] }
        : { toolCallId: 'c4', title: 'Edit', kind: 'edit', rawInput: { file_path: '.git/config' } };
      raw({ sessionUpdate: 'tool_call', status: 'pending', ...call });
      return send({ jsonrpc: '2.0', id: 'ask', method: 'session/request_permission', params: { sessionId: 's1', toolCall, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }] } });
    }
    if (mode === 'askbatch' || mode === 'askwhere') {
      const batch = mode === 'askbatch';
      raw({ sessionUpdate: 'tool_call', toolCallId: 'c5', title: 'Edit', kind: 'edit', status: 'pending', locations: [{ path: 'src/a.ts' }, ...(batch ? [{ path: 'a.ts' }] : [])], ...(batch ? { rawInput: { count: 1, file_type: 'text', edits: [{ file_path: 'src/a.ts', file_text: '.env' }, { file_path: '.git/config' }], changes: { 'src/b.ts': 'x', '.env-local': 'y' } } } : {}) });
      if (batch) raw({ sessionUpdate: 'tool_call_update', toolCallId: 'c5', content: [{ type: 'content', content: { type: 'text', text: 'Two files' } }] }), raw({ sessionUpdate: 'tool_call_update', toolCallId: 'c5', status: 'in_progress' });
      return send({ jsonrpc: '2.0', id: 'ask', method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 'c5' }, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }] } });
    }
    if (mode === 'askclaude' || mode === 'askcwd') {
      const command = 'cat a.txt\nrm b.txt';
      const toolCall = mode === 'askclaude'
        ? { toolCallId: 'c5', title: '`cat a.txt`', kind: 'execute', rawInput: { command, description: 'Clean  up\nthe test', timeout: 5000 }, content: [{ type: 'content', content: { type: 'text', text: 'Clean  up\nthe test' } }] }
        : { toolCallId: 'c6', title: 'Read todo.html', kind: 'execute', rawInput: { command: ['git', 'status'], cwd: 'C:\\p' }, locations: [{ path: 'C:\\p\\todo.html' }], content: [{ type: 'content', content: { type: 'text', text: 'Network: on' } }] };
      return send({ jsonrpc: '2.0', id: 'ask', method: 'session/request_permission', params: { sessionId: 's1', toolCall, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }] } });
    }
    if (mode === 'askbare' || mode === 'asktext') {
      const call = { toolCallId: 'c1', title: 'Editing a.txt', kind: 'edit', status: 'pending', rawInput: { path: 'a.txt', text: 'new' }, locations: [{ path: 'C:\\p\\a.txt' }] };
      const text = { toolCallId: 'c2', title: 'Bash', kind: 'execute', status: 'pending' };
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', ...(mode === 'askbare' ? call : text) } } });
      const toolCall = mode === 'askbare' ? { toolCallId: 'c1' } : { toolCallId: 'c2', title: 'Bash', content: [{ type: 'content', content: { type: 'text', text: 'npm test' } }] };
      return send({ jsonrpc: '2.0', id: 'ask', method: 'session/request_permission', params: { sessionId: 's1', toolCall, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] } });
    }
    if (mode === 'rich') return void rich(m);
    if (mode === 'quota') {
      pending = null;
      return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Quota exceeded for today' } });
    }
    if (mode === 'promptauth' && !authedAtStart) {
      pending = null;
      return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } });
    }
    // Says what a file holds (FAKE_ACP_REPLY), e.g. a leader's /task lines for a look at the plan card.
    if (mode === 'say' && process.env.FAKE_ACP_REPLY) update('\n' + readFileSync(process.env.FAKE_ACP_REPLY, 'utf8'));
    if (mode === 'image') {
      // A 1x1 PNG and a 1x1 GIF, base64.
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
      raw({ sessionUpdate: 'tool_call', toolCallId: 'shot', title: 'browser_take_screenshot', kind: 'other', status: 'in_progress', rawInput: { type: 'png' } });
      raw({ sessionUpdate: 'tool_call_update', toolCallId: 'shot', status: 'in_progress', content: [{ type: 'content', content: { type: 'image', mimeType: 'image/png', data: png } }] });
      raw({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'shot',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'image', mimeType: 'image/png', data: png } }],
        rawOutput: { content: [{ type: 'text', text: 'Took the screenshot' }, { type: 'image', mimeType: 'image/png', data: png }, { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: gif } }] },
      });
    }
    timer = setTimeout(() => {
      update(mode === 'slowmode' ? ` in ${current}` : ' done');
      send({ jsonrpc: '2.0', id: pending, result: { stopReason: 'end_turn' } });
      pending = null;
    }, mode === 'slow' || mode === 'dies' ? 8000 : mode === 'slowmode' ? 700 : 300);
    return;
  }
  if (m.method === 'session/cancel' && mode === 'asklate' && pending !== null)
    return send({ jsonrpc: '2.0', id: 'ask', method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 'c1', title: 'npm test', kind: 'execute' }, options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] } });
  if (m.method === 'session/cancel' && mode === 'dies') process.exit(3);
  if (m.method === 'session/cancel' && mode !== 'hang' && pending !== null) {
    clearTimeout(timer);
    send({ jsonrpc: '2.0', id: pending, result: { stopReason: 'cancelled' } });
    pending = null;
  }
});

/** One turn of the rich agent: a command, an edit, a plan and usage, then the answer. */
function rich(m) {
  const blocks = Array.isArray(m.params?.prompt) ? m.params.prompt : [];
  const images = blocks.filter((b) => b?.type === 'image');
  const text = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
  const file = path.join(cwd, 'notes.txt');
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const after = before + `line ${prompts}a\nline ${prompts}b\n`;
  raw({ sessionUpdate: 'plan', entries: [
    { content: 'Read the request', priority: 'high', status: 'completed' },
    { content: 'Edit notes.txt', priority: 'medium', status: 'in_progress' },
    { content: 'Answer', priority: 'low', status: 'pending' },
  ] });
  raw({ sessionUpdate: 'tool_call', toolCallId: `t${prompts}-1`, title: 'Run command', kind: 'execute', status: 'in_progress', rawInput: { command: 'echo hello\necho second line' } });
  raw({ sessionUpdate: 'tool_call_update', toolCallId: `t${prompts}-1`, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'hello\nsecond line' } }] });
  raw({ sessionUpdate: 'tool_call', toolCallId: `t${prompts}-2`, title: 'Edit notes.txt', kind: 'edit', status: 'pending', locations: [{ path: file }], rawInput: { file_path: file } });
  appendFileSync(file, `line ${prompts}a\nline ${prompts}b\n`);
  raw({ sessionUpdate: 'tool_call_update', toolCallId: `t${prompts}-2`, status: 'completed', content: [{ type: 'diff', path: file, oldText: before, newText: after }] });
  raw({ sessionUpdate: 'usage_update', used: 12000 * prompts, size: 200000, cost: { amount: 0.01 * prompts, currency: 'USD' } });
  timer = setTimeout(() => {
    raw({ sessionUpdate: 'plan', entries: [
      { content: 'Read the request', priority: 'high', status: 'completed' },
      { content: 'Edit notes.txt', priority: 'medium', status: 'completed' },
      { content: 'Answer', priority: 'low', status: 'completed' },
    ] });
    update(` images=${images.length} model=${model}` + (/hello image/.test(text) ? ' saw-text' : ''));
    send({ jsonrpc: '2.0', id: pending, result: { stopReason: 'end_turn' } });
    pending = null;
  }, 300);
}
