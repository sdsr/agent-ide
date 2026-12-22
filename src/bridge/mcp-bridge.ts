// Ai-De's own MCP server, run by each ACP agent over stdio. It lets the agent whose turn it is ask another agent in
// the room a question mid-turn (ask_agent) and see who is there (list_agents). Calls go to the Ai-De server over
// HTTP on 127.0.0.1 with a per-run token; the server does the work.
import http from 'node:http';
import { createInterface } from 'node:readline';

const URL_BASE = process.env.AI_DE_BRIDGE_URL ?? '';
const TOKEN = process.env.AI_DE_BRIDGE_TOKEN ?? '';
const AGENT = process.env.AI_DE_AGENT ?? '';

const TOOLS = [
  {
    name: 'ask_agent',
    description:
      'Ask another AI agent in this Ai-De room a question and wait for its answer (it can take a few minutes). ' +
      'The other agent sees the recent room messages, can read the project files, and answers read-only. ' +
      'Use it for a quick second opinion or a fact the other agent knows, then continue your own turn with the answer.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Id of the agent to ask, e.g. "gemini". list_agents shows the ids.' },
        question: { type: 'string', description: 'The question, with the context the other agent needs.' },
      },
      required: ['agent', 'question'],
    },
  },
  {
    name: 'list_agents',
    description: 'List the AI agents in this Ai-De room, with their ids and roles.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

/** Calls under way, by JSON-RPC id: a cancel from the agent closes the request, which stops the asked agent. */
const inflight = new Map<string, http.ClientRequest>();
/** Cancelled calls get no reply (MCP: a cancelled request is not answered). */
const cancelled = new Set<string>();

function post(tool: string, args: unknown, id: unknown): Promise<{ ok: boolean; text?: string; error?: string }> {
  return new Promise((resolve) => {
    const body = JSON.stringify({ agent: AGENT, args });
    const req = http.request(
      `${URL_BASE}/bridge/${tool}`,
      { method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-ai-de-bridge': TOKEN } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            resolve({ ok: false, error: `Ai-De 서버 응답을 읽지 못했어 (HTTP ${res.statusCode})` });
          }
        });
        res.on('error', (e) => resolve({ ok: false, error: e.message }));
      },
    );
    const key = JSON.stringify(id ?? null);
    inflight.set(key, req);
    const done = () => {
      if (inflight.get(key) === req) inflight.delete(key);
    };
    req.on('close', done);
    req.on('error', (e) => resolve({ ok: false, error: `Ai-De 서버에 연결하지 못했어: ${e.message}` }));
    req.end(body);
  });
}

async function handle(m: any): Promise<void> {
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return reply({
        protocolVersion: typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ai-de', version: '1.0.0' },
      });
    case 'ping':
      return reply({});
    case 'notifications/cancelled': {
      const key = JSON.stringify(m.params?.requestId ?? null);
      const req = inflight.get(key);
      if (!req) return;
      inflight.delete(key);
      cancelled.add(key);
      req.destroy();
      return;
    }
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = String(m.params?.name ?? '');
      if (!TOOLS.some((t) => t.name === name)) return reply({ content: [{ type: 'text', text: `없는 도구야: ${name}` }], isError: true });
      const r = await post(name, m.params?.arguments ?? {}, m.id);
      if (cancelled.delete(JSON.stringify(m.id ?? null))) return;
      return reply(r.ok ? { content: [{ type: 'text', text: r.text ?? '' }] } : { content: [{ type: 'text', text: r.error ?? '실패했어' }], isError: true });
    }
    default:
      if (m.id !== undefined && m.id !== null) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m: any;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m && typeof m.method === 'string') void handle(m);
});
process.stdin.on('end', () => process.exit(0));
