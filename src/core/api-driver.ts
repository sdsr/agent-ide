// API-connected agents: OpenAI-compatible (OpenAI, Gemini API, Ollama, LM Studio) and Anthropic (official SDK).
import Anthropic from '@anthropic-ai/sdk';
import { describeCall, runTool, TOOL_DEFS, type ToolCtx } from './api-tools';
import { cap, formatRawInput, MAX_INPUT, MAX_OUTPUT } from './tooldetail';
import { NotSentError, type AgentDriver, type AgentProfile, type DriverEvents, type PromptExtra, type PromptImage, type PromptResult, type Role } from './types';

const MAX_STEPS = 30;

function systemPrompt(cwd: string): string {
  // Kept constant for the whole session so the conversation prefix never changes (role goes in each user turn).
  return [
    'You are an AI coding agent inside Ai-De (AgentIDE), a desktop IDE where a user and several AI agents share one chat room.',
    `Your working folder is: ${cwd}`,
    'Use the provided tools to inspect files. Writing files and running commands only work when your current role allows it; the role is stated in each message.',
    'Reply in the language the user writes in. Keep replies short and concrete.',
  ].join('\n');
}

function supportsServerFallback(model: string): boolean {
  return /^claude-(fable-5|opus-5|sonnet-5-5)/.test(model);
}

export class ApiDriver implements AgentDriver {
  private role: Role = 'advisor';
  private busy = false;
  private abort?: AbortController;
  private openaiHistory: any[] = [];
  private anthropicHistory: Anthropic.Beta.BetaMessageParam[] = [];
  private client?: Anthropic;
  /** The key and address the client was made with: a key saved or changed later makes a new one. */
  private clientFor?: string;

  constructor(
    public profile: AgentProfile,
    public readonly cwd: string,
    private getSecret: (ref: string) => Promise<string | undefined>,
    private log: (line: string) => void,
  ) {}

  isBusy(): boolean {
    return this.busy;
  }

  async start(): Promise<void> {
    if (!this.profile.model?.trim()) throw new Error(`${this.profile.name}: 모델 이름이 비어 있어요. 에이전트 설정에서 넣어 주세요.`);
  }

  async setRole(role: Role): Promise<void> {
    this.role = role;
  }

  private async apiKey(): Promise<string | undefined> {
    const ref = this.profile.apiKeyRef?.trim();
    if (!ref) return undefined;
    if (ref.startsWith('env:')) return process.env[ref.slice(4)];
    return this.getSecret(ref);
  }

  private toolCtx(ev: DriverEvents, signal: AbortSignal): ToolCtx {
    return {
      cwd: this.cwd,
      canWrite: this.role !== 'advisor',
      signal,
      ask: async (kind, title, detail) => {
        const choice = await ev.onPermission({
          title,
          kind,
          detail,
          options: [
            { optionId: 'allow', name: '허용', kind: 'allow_once' },
            { optionId: 'deny', name: '거부', kind: 'reject_once' },
          ],
        });
        // A rejection applies to this tool only. Cancelling the turn also stops the rest of the batch.
        if (choice === null) this.abort?.abort();
        return choice === 'allow' && !signal.aborted;
      },
    };
  }

  /** Whether attached images go to the model: the model must take images, which OpenAI-compatible local models often don't. */
  private imagesOn(): boolean {
    return this.profile.sendImages ?? this.profile.apiFormat === 'anthropic';
  }

  async prompt(text: string, ev: DriverEvents, extra?: PromptExtra): Promise<PromptResult> {
    if (this.busy) throw new NotSentError(`${this.profile.name}은(는) 이미 다른 요청을 처리하는 중이에요`);
    this.busy = true;
    this.abort = new AbortController();
    const images = this.imagesOn() ? (extra?.images ?? []) : [];
    try {
      await this.start();
      return this.profile.apiFormat === 'anthropic'
        ? await this.runAnthropic(text, ev, this.abort.signal, images)
        : await this.runOpenAI(text, ev, this.abort.signal, images);
    } catch (e: any) {
      if (this.abort.signal.aborted) return { stopReason: 'cancelled' };
      throw e;
    } finally {
      this.busy = false;
      this.abort = undefined;
    }
  }

  // ------------------------------------------------------------ OpenAI-compatible (chat completions)

  private async runOpenAI(text: string, ev: DriverEvents, signal: AbortSignal, images: PromptImage[] = []): Promise<{ stopReason: string }> {
    let turnIn = 0;
    let turnOut = 0;
    const base = (this.profile.baseUrl ?? '').replace(/\/+$/, '');
    if (!base) throw new Error(`${this.profile.name}: API 주소(baseUrl)가 비어 있어요`);
    const key = await this.apiKey();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    const tools = TOOL_DEFS.map((d) => ({ type: 'function', function: { name: d.name, description: d.description, parameters: d.parameters } }));
    this.openaiHistory.push({
      role: 'user',
      content: images.length ? [{ type: 'text', text }, ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } }))] : text,
    });
    const ctx = this.toolCtx(ev, signal);
    for (let step = 0; step < MAX_STEPS; step++) {
      const body: any = { model: this.profile.model, messages: [{ role: 'system', content: systemPrompt(this.cwd) }, ...this.openaiHistory], tools };
      if (this.profile.maxTokens) body.max_tokens = this.profile.maxTokens;
      const res = await fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal });
      if (!res.ok) throw new Error(`API 오류 ${res.status}: ${(await res.text()).slice(0, 500)}`);
      const data: any = await res.json();
      if (data?.usage) {
        turnIn += Number(data.usage.prompt_tokens ?? 0);
        turnOut += Number(data.usage.completion_tokens ?? 0);
        ev.onUsage?.({ used: Number(data.usage.total_tokens ?? 0) || undefined, input: turnIn, output: turnOut });
      }
      const choice = data?.choices?.[0];
      const m = choice?.message ?? {};
      const calls: any[] = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const assistant: any = { role: 'assistant', content: m.content ?? null };
      if (calls.length) assistant.tool_calls = calls;
      this.openaiHistory.push(assistant);
      if (typeof m.content === 'string' && m.content) ev.onText(m.content + (calls.length ? '\n' : ''));
      if (!calls.length) return { stopReason: choice?.finish_reason ?? 'stop' };
      for (const tc of calls) {
        // A later prompt must still have a result for every tool call in the assistant message.
        if (signal.aborted) {
          this.openaiHistory.push({ role: 'tool', tool_call_id: tc.id, content: '취소됨' });
          continue;
        }
        let args: any = {};
        let result;
        try {
          args = JSON.parse(tc.function?.arguments || '{}');
        } catch {
          result = { ok: false, output: '도구 인자 JSON을 해석하지 못했어' };
        }
        const name = String(tc.function?.name ?? '');
        const def = TOOL_DEFS.find((d) => d.name === name);
        const toolEv = { id: String(tc.id), title: describeCall(name, args), kind: def?.kind, status: 'in_progress', hasDetail: true };
        const input = formatRawInput(args, MAX_INPUT);
        ev.onTool(toolEv, { input });
        if (!result) result = signal.aborted ? { ok: false, output: '취소됨' } : await runTool(name, args, ctx);
        ev.onTool({ ...toolEv, status: result.ok ? 'completed' : 'failed' }, { input, output: cap(String(result.output ?? ''), MAX_OUTPUT) });
        this.openaiHistory.push({ role: 'tool', tool_call_id: tc.id, content: result.output });
      }
      if (signal.aborted) return { stopReason: 'cancelled' };
    }
    ev.onText('\n(도구 호출 횟수 한도에 닿아 멈췄어요)');
    return { stopReason: 'max_steps' };
  }

  // ------------------------------------------------------------ Anthropic Messages API (official SDK)

  private async runAnthropic(text: string, ev: DriverEvents, signal: AbortSignal, images: PromptImage[] = []): Promise<{ stopReason: string }> {
    let turnIn = 0;
    let turnOut = 0;
    const key = await this.apiKey();
    const baseURL = this.profile.baseUrl?.trim() || undefined;
    // The key is read every turn (the OpenAI path does the same): one entered after a failed first turn is used now.
    const clientFor = JSON.stringify([key ?? null, baseURL ?? null]);
    if (!this.client || this.clientFor !== clientFor) {
      this.client = new Anthropic({ apiKey: key ?? null, baseURL });
      this.clientFor = clientFor;
    }
    const model = this.profile.model!.trim();
    const tools: Anthropic.Beta.BetaTool[] = TOOL_DEFS.map((d) => ({ name: d.name, description: d.description, input_schema: d.parameters as Anthropic.Beta.BetaTool.InputSchema }));
    this.anthropicHistory.push({
      role: 'user',
      content: images.length
        ? [
            { type: 'text', text },
            ...images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.mime as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', data: i.data } })),
          ]
        : text,
    });
    const ctx = this.toolCtx(ev, signal);
    for (let step = 0; step < MAX_STEPS; step++) {
      const params: Anthropic.Beta.MessageCreateParamsNonStreaming = {
        model,
        max_tokens: this.profile.maxTokens ?? 16000,
        system: systemPrompt(this.cwd),
        messages: this.anthropicHistory,
        tools,
      };
      if (this.profile.effort) params.output_config = { effort: this.profile.effort };
      if (supportsServerFallback(model)) {
        params.betas = ['server-side-fallback-2026-07-01'];
        params.fallbacks = 'default';
      }
      let resp: Anthropic.Beta.BetaMessage;
      try {
        resp = await this.client.beta.messages.create(params, { signal });
      } catch (e) {
        if (e instanceof Anthropic.AuthenticationError) throw new Error(`${this.profile.name}: API 키가 없거나 틀렸어요`);
        if (e instanceof Anthropic.RateLimitError) throw new Error(`${this.profile.name}: 요청 한도에 걸렸어요. 잠시 뒤 다시 해 주세요.`);
        if (e instanceof Anthropic.APIError) throw new Error(`${this.profile.name}: API 오류 ${e.status ?? ''} ${e.message}`);
        throw e;
      }
      if (resp.usage) {
        const u = resp.usage;
        const inTok = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
        turnIn += inTok;
        turnOut += u.output_tokens ?? 0;
        ev.onUsage?.({ used: inTok + (u.output_tokens ?? 0), input: turnIn, output: turnOut });
      }
      // Append the full content (thinking/fallback blocks included) so history stays append-only.
      this.anthropicHistory.push({ role: 'assistant', content: resp.content as Anthropic.Beta.BetaContentBlockParam[] });
      const toolUses: Anthropic.Beta.BetaToolUseBlock[] = [];
      for (const block of resp.content) {
        if (block.type === 'text') ev.onText(block.text);
        else if (block.type === 'tool_use') toolUses.push(block);
        else if (block.type === 'fallback') this.log(`${block.from.model} → ${block.to.model} (fallback)`);
      }
      if (resp.stop_reason === 'refusal') {
        ev.onText(`\n(모델이 요청을 거절했어요${resp.stop_details?.category ? `: ${resp.stop_details.category}` : ''})`);
        return { stopReason: 'refusal' };
      }
      if (resp.stop_reason === 'max_tokens') {
        ev.onText('\n(출력 한도에 닿아 잘렸어요)');
        return { stopReason: 'max_tokens' };
      }
      if (resp.stop_reason !== 'tool_use' || !toolUses.length) return { stopReason: resp.stop_reason ?? 'end_turn' };
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const tu of toolUses) {
        if (signal.aborted) {
          results.push({ type: 'tool_result', tool_use_id: tu.id, content: '취소됨', is_error: true });
          continue;
        }
        const def = TOOL_DEFS.find((d) => d.name === tu.name);
        const toolEv = { id: tu.id, title: describeCall(tu.name, tu.input), kind: def?.kind, status: 'in_progress', hasDetail: true };
        const input = formatRawInput(tu.input, MAX_INPUT);
        ev.onTool(toolEv, { input });
        const r = signal.aborted ? { ok: false, output: '취소됨' } : await runTool(tu.name, tu.input, ctx);
        ev.onTool({ ...toolEv, status: r.ok ? 'completed' : 'failed' }, { input, output: cap(String(r.output ?? ''), MAX_OUTPUT) });
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: r.output, is_error: !r.ok });
      }
      // All results go back in one user message.
      this.anthropicHistory.push({ role: 'user', content: results });
      if (signal.aborted) return { stopReason: 'cancelled' };
    }
    ev.onText('\n(도구 호출 횟수 한도에 닿아 멈췄어요)');
    return { stopReason: 'max_steps' };
  }

  /** The next request uses the new model; the conversation so far stays. */
  async setModel(model: string | undefined): Promise<boolean> {
    if (!model?.trim()) return false;
    this.profile = { ...this.profile, model: model.trim() };
    return true;
  }

  async cancel(): Promise<void> {
    this.abort?.abort();
  }

  async dispose(): Promise<void> {
    await this.cancel();
  }
}

/** The models an API offers, as a connection check: lists models, runs no completion (no usage). */
export async function listApiModels(profile: AgentProfile, key: string | undefined, signal?: AbortSignal): Promise<string[]> {
  if (profile.apiFormat === 'anthropic') {
    const client = new Anthropic({ apiKey: key ?? null, baseURL: profile.baseUrl?.trim() || undefined });
    const out: string[] = [];
    try {
      for await (const m of client.models.list({ limit: 100 }, { signal })) {
        out.push(m.id);
        if (out.length >= 300) break;
      }
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) throw new Error('API 키가 없거나 틀렸어요');
      if (e instanceof Anthropic.APIError) throw new Error(`API 오류 ${e.status ?? ''} ${e.message}`);
      throw e;
    }
    return out;
  }
  const base = (profile.baseUrl ?? '').replace(/\/+$/, '');
  if (!base) throw new Error('API 주소(baseUrl)가 비어 있어요');
  const headers: Record<string, string> = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${base}/models`, { headers, signal }).catch((e: any) => {
    if (signal?.aborted) throw e;
    throw new Error(`API 주소에 연결하지 못했어요 (${e?.cause?.code ?? e?.message ?? e})`);
  });
  if (res.status === 401 || res.status === 403) throw new Error(`API 키가 없거나 틀렸어요 (${res.status})`);
  if (!res.ok) throw new Error(`API 오류 ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data: any = await res.json();
  const list: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  return list.map((m) => String(m?.id ?? m?.name ?? '')).filter(Boolean).map((id) => id.replace(/^models\//, ''));
}
