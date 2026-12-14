// Trae CN → OpenAI 协议适配层：`POST /api/agent/v3/llm_utils_chat`（`function: "chat_v3"`）说的是另一种方言。
// 实测必须照做的四点：`tools[].function.parameters` 必须是 JSON **字符串**（传对象回 400）；
// 回放工具调用要沿用 `function_call` 字段名（用 OpenAI 的 `function` 会被拒，表现为流读取错误）；
// 每个 `messages[].content` 都必须是分片数组（`role: "tool"` 也不例外）；模型靠顶层 `config_name` + 带后缀 `model_name` 选中。

import crypto from 'node:crypto';

import type { Account, ChatOutcome, ChatRequest } from '../../types.ts';
import { usableCredential } from '../../core/accounts.ts';
import { UpstreamError, retryAfterAt } from '../../shared/upstream-error.ts';
import { asCredentialError } from '../../shared/credential-error.ts';
import { CHAT_BASE, refreshTraeCredential, traeHeaders } from './auth.ts';
import { fetchModels, traeVariantModelName, type TraeModelConfig } from './models.ts';

/** 模块级日志出口：`traeVariantModelName()` 拿不到流式函数里的 `log` 参数，由通道在 `configure()` 里接上。 */
let logSink: any = null;
export function setUpstreamLogger(fn: any) {
  logSink = fn;
}
function log(...args: unknown[]) {
  if (logSink) logSink(`[trae-upstream] ${args.join(' ')}`);
}

const CHAT_PATH = '/api/agent/v3/llm_utils_chat';
const UPSTREAM_TIMEOUT_MS = 600000;
/** 探测只读到第一帧，不需要等整段回答。 */
const PROBE_TIMEOUT_MS = 20000;
/** 探测最多试几个模型：目录里第三方模型常回 `4001 param is invalid`，不能只看第一个。 */
const PROBE_MODEL_ATTEMPTS = 8;

/** Trae 的思考档位是 light / high / extra_high，和 OpenAI 的 `reasoning_effort` 不是一套，所以显式映射、不透传。 */
function mapReasoningLevel(effort: any) {
  if (effort === undefined || effort === null || effort === '') return 'high';
  const value = String(effort).toLowerCase();
  if (value === 'off' || value === 'none' || value === 'minimal' || value === 'low' || value === 'light') return 'light';
  if (value === 'xhigh' || value === 'max' || value === 'extra_high') return 'extra_high';
  return 'high';
}

/**
 * Trae 认模型的**唯一**正确姿势：顶层 `config_name` + 带后缀的 `model_name`（`__dev`/`__max`）。
 * 实测：只发裸 `model` → 服务端忽略模型、落到账号默认模型（23 万 token 就 4026）；裸 `model_name` → `4023 model is unknown`。
 * `custom_model` 里照抄客户端形状（服务端不看，但更像真客户端）。拿不到变体名时不发这两个字段。
 */
function modelSelector(model: string, variant: string | null) {
  return variant ? { config_name: model, model_name: variant } : {};
}

/**
 * 取出上游模型名（只做类型收窄，**不做别名翻译**）：模型名对不对由 `chatTrae()` 拿实时配置核。
 * **不要加回别名映射表**——那是第二份会过期的模型映射，它烂过一次。
 */
function traeModelName(requested: unknown) {
  return typeof requested === 'string' ? requested : '';
}

/** 从 OpenAI 风格的 content 分片里取出图片 URL。Trae 只认一种形状： `{ type: "image_url", image_url: { url: "data:image/png;base64,..." } }`。
 * 其它写法（裸 `url`、Anthropic 的 `source` 等）一律回 4001 `param is invalid`，所以下面的分支是**兜底转换**，不是上游认的形状。 */
function imageUrlOf(part: any) {
  const inner = part.image_url;
  if (typeof inner === 'string' && inner !== '') return inner;
  if (inner && typeof inner === 'object' && typeof inner.url === 'string' && inner.url !== '') return inner.url;
  if (typeof part.url === 'string' && part.url !== '') return part.url;
  if (part.source && typeof part.source === 'object' && part.source.type === 'base64' && typeof part.source.data === 'string') {
    const media = typeof part.source.media_type === 'string' ? part.source.media_type : 'image/png';
    return `data:${media};base64,${part.source.data}`;
  }
  return '';
}

/** 把 OpenAI 的 content 值摊平成 Trae 的 content 分片数组。 */
function toParts(content: any) {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part !== '') parts.push({ type: 'text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const type = typeof part.type === 'string' ? part.type : '';
    if (type === 'text' && typeof part.text === 'string') {
      if (part.text !== '') parts.push({ type: 'text', text: part.text });
    } else if (type === 'input_text' && typeof part.text === 'string') {
      if (part.text !== '') parts.push({ type: 'text', text: part.text });
    } else if (type === 'image_url' || type === 'image' || type === 'input_image') {
      const url = imageUrlOf(part);
      if (url !== '') parts.push({ type: 'image_url', image_url: { url } });
    }
  }
  return parts;
}

/** 把回放的 assistant tool_calls 数组转成 Trae 的 `function_call` 形状。 */
function toTraeToolCalls(toolCalls: any) {
  if (!Array.isArray(toolCalls)) return undefined;
  const out = [];
  for (const call of toolCalls) {
    if (!call || typeof call !== 'object') continue;
    const fn = call.function_call || call.function || {};
    const name = typeof fn.name === 'string' ? fn.name : '';
    let args = fn.arguments;
    if (typeof args !== 'string') {
      try {
        args = JSON.stringify(args ?? {});
      } catch {
        args = '{}';
      }
    }
    if (name === '') continue;
    out.push({
      index: out.length,
      id: typeof call.id === 'string' && call.id !== '' ? call.id : crypto.randomUUID(),
      type: 'function',
      function_call: { name, arguments: args },
    });
  }
  return out.length > 0 ? out : undefined;
}

/** 把 OpenAI 的工具列表转成 Trae 的，并把 `parameters` 序列化成字符串。 */
function toTraeTools(tools: any) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const out = [];
  for (const tool of tools) {
    const fn = tool && (tool.function || tool);
    if (!fn || typeof fn.name !== 'string' || fn.name === '') continue;
    let parameters = fn.parameters;
    if (parameters === undefined || parameters === null) parameters = { type: 'object', properties: {} };
    let serialized;
    try {
      serialized = typeof parameters === 'string' ? parameters : JSON.stringify(parameters);
    } catch {
      serialized = '{"type":"object","properties":{}}';
    }
    out.push({
      type: 'function',
      function: {
        name: fn.name,
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters: serialized,
      },
    });
  }
  return out.length > 0 ? out : undefined;
}

/** 用 OpenAI 的 chat-completions 请求体拼出 Trae 的请求体。 `sessionId` 让同一段对话的轮次落在上游同一个会话里。
 * `variant` 是带 `__max`/`__dev` 后缀的上游模型名，见 `modelSelector()`。 */
function buildTraeBody(payload: any, sessionId: any, variant: string | null) {
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
  const messages = [];
  for (const message of rawMessages) {
    if (!message || typeof message !== 'object') continue;
    const role = typeof message.role === 'string' ? message.role : 'user';

    if (role === 'tool' || role === 'function') {
      const parts = toParts(message.content);
      messages.push({
        role: 'tool',
        tool_call_id: typeof message.tool_call_id === 'string' ? message.tool_call_id : '',
        content: parts.length > 0 ? parts : [{ type: 'text', text: '' }],
      });
      continue;
    }

    // Trae 没有 `developer` 角色。
    const normalizedRole = role === 'developer' ? 'system' : role;
    if (normalizedRole !== 'system' && normalizedRole !== 'user' && normalizedRole !== 'assistant') continue;

    const entry: any = { role: normalizedRole, content: toParts(message.content) };
    if (!entry.content.length) entry.content = [{ type: 'text', text: '' }];

    if (normalizedRole === 'assistant') {
      const toolCalls = toTraeToolCalls(message.tool_calls);
      if (toolCalls) entry.tool_calls = toolCalls;
    }
    messages.push(entry);
  }

  const model = traeModelName(payload.model);
  const level = mapReasoningLevel(payload.reasoning_effort);
  // `multimodal` 是能力声明、不是闸门：带图片的请求无论开不开都能成功，如实上报。
  const carriesImage = messages.some(
    (m: any) => Array.isArray(m.content) && m.content.some((p: any) => p && p.type === 'image_url'),
  );
  const body: any = {
    messages,
    model,
    ...modelSelector(model, variant),
    function: 'chat_v3',
    stream: true,
    request_id: sessionId,
    session_id: sessionId,
    reasoning_effort_level: level,
    custom_model: {
      provider: '',
      config_name: model,
      display_model_name: model,
      model_name: variant || model,
      is_preset: true,
      config_source: 1,
      multimodal: carriesImage,
      reasoning_effort_level: level,
    },
  };

  const tools = toTraeTools(payload.tools);
  if (tools) body.tools = tools;
  if (typeof payload.max_tokens === 'number' && payload.max_tokens > 0) body.max_tokens = payload.max_tokens;
  if (typeof payload.temperature === 'number') body.temperature = payload.temperature;
  return body;
}

/** 把裸 SSE 字节流按空行切成帧。 */
function frameSplitter() {
  let buffer = '';
  return {
    push(text: any) {
      buffer += text;
      const frames = [];
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        frames.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf('\n\n');
      }
      return frames;
    },
    flush() {
      const rest = buffer;
      buffer = '';
      return rest.trim() === '' ? [] : [rest];
    },
  };
}

/** 把一帧 SSE 解析成 `{ event, data }`。 */
function parseFrame(frame: any) {
  let event = '';
  const dataLines = [];
  for (const line of frame.split(/\r?\n/u)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  const raw = dataLines.join('');
  if (raw === '') return { event, data: undefined };
  try {
    return { event, data: JSON.parse(raw) };
  } catch {
    return { event, data: raw };
  }
}

function openAiChunk(id: any, model: any, delta: any, finishReason?: any, usage?: any) {
  const chunk: any = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: finishReason === undefined
      ? [{ index: 0, delta, finish_reason: null }]
      : [{ index: 0, delta: {}, finish_reason: finishReason }],
  };
  if (usage) chunk.usage = usage;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

function openAiErrorChunk(_id: any, _model: any, message: any) {
  return `data: ${JSON.stringify({ error: { message, type: 'trae_upstream_error', code: 'trae_error' } })}\n\n`;
}

/**
 * Trae 的 `token_usage` → OpenAI 形状的 usage。**缓存字段必须做字段名映射，不能只做放行**：Trae 原生叫
 * `cache_read_input_tokens`，而 pi-ai 只认 `prompt_tokens_details.cached_tokens`。原样透传，DSH 侧读不到、
 * 「缓存命中」恒为 0——看起来像上游没缓存，实际是中间这层把字段名丢了。
 * 口径是 OpenAI 口径（`prompt_tokens` 含缓存）：同一份 prompt 连发两次，`prompt_tokens` 恒为 9224 而
 * `cache_read_input_tokens` 从 5248 涨到 9216。上游改成 Anthropic 口径时必须跟着改，否则 pi-ai 的
 * `input = prompt_tokens - cacheRead - cacheWrite` 会重复扣减。没给缓存字段时**不产生** `prompt_tokens_details`。
 */
export function mapTraeTokenUsage(data: any): any | null {
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.prompt_tokens !== 'number') {
    return null;
  }
  // 负数 / NaN 一律当成「上游没说」：混进 usage 会让 pi-ai 的减法算出负的 input。
  const counter = (value: any): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  const cacheRead = counter(data.cache_read_input_tokens);
  const cacheWrite = counter(data.cache_creation_input_tokens);
  const details: any = {};
  if (cacheRead !== undefined) details.cached_tokens = cacheRead;
  if (cacheWrite !== undefined) details.cache_write_tokens = cacheWrite;

  return {
    prompt_tokens: data.prompt_tokens,
    completion_tokens: data.completion_tokens,
    total_tokens: data.total_tokens,
    ...(typeof data.reasoning_tokens === 'number' ? { completion_tokens_details: { reasoning_tokens: data.reasoning_tokens } } : {}),
    ...(Object.keys(details).length > 0 ? { prompt_tokens_details: details } : {}),
  };
}

export interface ChatProbeResult {
  ok: boolean;
  code: string;
  /** `device`：上游拒绝这套「客户端 + 设备号」（4011），换模型也没用；`model`：候选模型都不认这份请求。 */
  reason: 'device' | 'model';
}

/**
 * 探测候选顺序：官方 DeepSeek 排前面。第三方模型（`Kuka-T` 等）实测回 `4001 param is invalid`——
 * 那是模型自己的参数要求不同，不代表设备被拒，照它的结果换设备号是瞎折腾。
 */
function probeCandidates(models: TraeModelConfig[]): TraeModelConfig[] {
  const usable = models.filter((item) => item.maxModelName || item.devModelName);
  const preferred = usable.filter((item) => /deepseek/iu.test(item.id));
  const rest = usable.filter((item) => !preferred.includes(item));
  return [...preferred, ...rest].slice(0, PROBE_MODEL_ATTEMPTS);
}

/** 发一次最小对话，只读到第一帧。 */
async function probeOnce(credential: any, model: TraeModelConfig): Promise<{ ok: boolean; code: string }> {
  const body = buildTraeBody(
    { model: model.id, messages: [{ role: 'user', content: 'ping' }], stream: true },
    crypto.randomUUID(),
    model.maxModelName || model.devModelName || null,
  );
  const response = await fetch(`${CHAT_BASE}${CHAT_PATH}`, {
    method: 'POST',
    headers: traeHeaders(credential),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.text().catch(() => '');
    return { ok: false, code: `http_${response.status}` };
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    for await (const chunk of response.body!) {
      buffer += decoder.decode(chunk, { stream: true });
      if (buffer.includes('event:output')) return { ok: true, code: '' };
      const code = /"code":(\d+)/u.exec(buffer);
      if (code && buffer.includes('event:error')) return { ok: false, code: code[1] };
      // 只回 done、没有 output 也算不通：空答说明上游没真干活。
      if (buffer.includes('event:done')) return { ok: false, code: 'no_output' };
    }
  } finally {
    // 提前 return 时要主动断流，否则这条上游连接会一直挂着；已被迭代器关掉时 cancel 会抛，忽略即可。
    try {
      await response.body?.cancel();
    } catch {
      /* 流已经关了 */
    }
  }
  return { ok: false, code: 'no_output' };
}

/**
 * 用一次最小对话验证「这套凭据 + 凭据里的设备号」真能不能说话。
 *
 * **账号接口测不出来**：签到 / 额度 / 模型目录对不被上游接受的设备号一律放行——2026-12-14 的
 * tr-5 就是余额 1500、目录 19 个都正常，一对话全是 `4011`（文案写 rate limit，实为设备准入）。
 * 判据只能靠真发一次请求、读到 `event:output` 才算过；模型本身的错（4001）要换下一个模型再测。
 */
export async function probeChatCapability(credential: any): Promise<ChatProbeResult> {
  const candidates = probeCandidates(await fetchModels(credential));
  if (candidates.length === 0) throw new Error('Trae 模型目录里没有带变体的模型，没法验证对话');

  let lastCode = '';
  for (const model of candidates) {
    const result = await probeOnce(credential, model);
    if (result.ok) return { ok: true, code: '', reason: 'model' };
    // 4011 就是「我不服务你」（上限/设备/版本都回它），换模型不会变。
    if (result.code === '4011') return { ok: false, code: result.code, reason: 'device' };
    lastCode = result.code;
  }
  return { ok: false, code: lastCode || 'no_output', reason: 'model' };
}

/** 账号版的探测：先拿可用凭据（快过期会顺带刷新并写回），再验对话。 */
export async function probeAccountChat(account: Account): Promise<ChatProbeResult> {
  const credential = await usableCredential(account, refreshTraeCredential);
  return probeChatCapability(credential);
}

/** 把一次对话补全转发给 Trae，再按 OpenAI 形状吐回来。流式给 generator、非流式给聚合好的 JSON，失败抛 `UpstreamError` 让路由层改账号状态——通道不碰 HTTP 响应。
 * **Trae 不回报单次请求花了多少积分**（token 数它报），所以账本里 `credit` 恒为 `null`。 */
export async function chatTrae(account: Account, request: ChatRequest): Promise<ChatOutcome> {
  const started = Date.now();
  const payload = request.body;
  const requestedModel = traeModelName(payload.model);
  const sessionId = crypto.randomUUID();
  const completionId = `chatcmpl-tre-${crypto.randomUUID().replace(/-/gu, '').slice(0, 20)}`;
  const wantsStream = payload.stream !== false;

  // 上游模型名（带 `__max`/`__dev` 后缀）。取不到就当没有——退回默认模型，至少请求能成。
  let variant: string | null = null;
  try {
    const cred = await usableCredential(account, refreshTraeCredential);
    variant = await traeVariantModelName(cred, requestedModel);
  } catch (error: any) {
    log(`trae 取模型变体名失败，本次按默认模型发：${error.message}`);
  }

  // 客户端断开就掐掉上游；没给信号时按 10 分钟兜底。
  const timeout = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;

  // body 每次现建：`buildTraeBody` 里带了时间戳一类的字段，重试时复用会带上旧值。
  const callUpstream = (credential: any) =>
    fetch(`${CHAT_BASE}${CHAT_PATH}`, {
      method: 'POST',
      headers: traeHeaders(credential),
      body: JSON.stringify(buildTraeBody(payload, sessionId, variant)),
      signal,
    });

  // 凭据拿不到就直接抛，而且保留 `permanent`——裸 Error 冒到路由层会被当成默认 502，
  // 而 502 不改账号状态，于是过期的号永远显示「就绪」。
  let credential: any;
  try {
    credential = await usableCredential(account, refreshTraeCredential);
  } catch (error: any) {
    log(`trae chat credential error: ${error.message}`);
    throw asCredentialError(error, 'Trae 凭据不可用') ?? new UpstreamError(502, error.message, { code: 'trae_no_credential' });
  }
  let upstream: Response;
  try {
    upstream = await callUpstream(credential);
  } catch (error: any) {
    log(`trae chat transport error: ${error.message}`);
    throw new UpstreamError(502, `Trae upstream transport error: ${error.message}`, { code: 'trae_transport' });
  }

  if (upstream.status === 401) {
    log('trae chat got 401; refreshing credential and retrying once');
    await upstream.text().catch(() => '');
    // 必须强制刷新：本地有效期没到时，读回来的还是同一枚被拒的令牌。
    try {
      credential = await usableCredential(account, refreshTraeCredential, { forceRefresh: true });
    } catch (error: any) {
      log(`trae chat credential refresh error: ${error.message}`);
      throw asCredentialError(error, 'Trae 凭据不可用') ?? new UpstreamError(502, error.message, { code: 'trae_no_credential' });
    }
    try {
      upstream = await callUpstream(credential);
    } catch (error: any) {
      throw new UpstreamError(502, `Trae upstream transport error after refresh: ${error.message}`, { code: 'trae_transport' });
    }
  }

  if (!upstream.ok) {
    const text = (await upstream.text().catch(() => '')).slice(0, 2000);
    log(`trae chat upstream http ${upstream.status}: ${text.slice(0, 400)}`);
    throw new UpstreamError(upstream.status, `Trae upstream http ${upstream.status}: ${text}`, {
      code: `trae_${upstream.status}`,
      retryAt: retryAfterAt(upstream.headers.get('retry-after')),
    });
  }

  const splitter = frameSplitter();
  const decoder = new TextDecoder('utf-8');
  let usage: any = null;
  let upstreamError: string | null = null;
  let sawToolCall = false;
  let sawContent = false;

  /**
   * Trae 的 SSE 事件 → OpenAI delta。这段规则只写一份、流式和非流式共用——两边各写一遍的话，
   * 改一处忘一处，表现是「流式正常、非流式少一段 content」这种很难查的不一致。
   */
  const translate = (frame: string): { delta?: any; error?: string } | null => {
    const { event, data } = parseFrame(frame);
    if (event === 'error') {
      return { error: data && data.message ? String(data.message) : 'Trae upstream error' };
    }
    if (event === 'token_usage') {
      // 映射抽成纯函数 `mapTraeTokenUsage`：能被测试直接喂真实 payload、不用起假上游，
      // 缓存字段名那个坑（不对就静默为 0）正是靠那条测试钉住的。
      const mapped = mapTraeTokenUsage(data);
      if (mapped) usage = mapped;
      return null;
    }
    if (event !== 'output' || !data || typeof data !== 'object') return null;

    const delta: any = {};
    if (typeof data.reasoning_content === 'string' && data.reasoning_content !== '') {
      delta.reasoning_content = data.reasoning_content;
    }
    if (typeof data.response === 'string' && data.response !== '') {
      delta.content = data.response;
      sawContent = true;
    }
    if (Array.isArray(data.tool_calls) && data.tool_calls.length > 0) {
      const calls: any[] = [];
      for (const call of data.tool_calls) {
        if (!call || typeof call !== 'object') continue;
        const fn = call.function_call || call.function || {};
        const entry: any = { index: typeof call.index === 'number' ? call.index : 0 };
        if (typeof call.id === 'string' && call.id !== '') {
          entry.id = call.id;
          entry.type = 'function';
        }
        const functionDelta: any = {};
        if (typeof fn.name === 'string' && fn.name !== '') functionDelta.name = fn.name;
        if (typeof fn.arguments === 'string' && fn.arguments !== '') functionDelta.arguments = fn.arguments;
        if (Object.keys(functionDelta).length > 0) entry.function = functionDelta;
        if (entry.id || Object.keys(functionDelta).length > 0) calls.push(entry);
        if (entry.id) sawToolCall = true;
      }
      if (calls.length > 0) delta.tool_calls = calls;
    }
    return Object.keys(delta).length > 0 ? { delta } : null;
  };

  /** 读上游的帧并翻译。只会被下面两个分支里的一个消费，不会重复读流。 */
  async function* frames(): AsyncGenerator<{ delta?: any; error?: string }> {
    try {
      for await (const chunk of upstream.body!) {
        for (const frame of splitter.push(decoder.decode(chunk, { stream: true }))) {
          const item = translate(frame);
          if (item) yield item;
        }
      }
      for (const frame of splitter.push(decoder.decode())) {
        const item = translate(frame);
        if (item) yield item;
      }
      for (const frame of splitter.flush()) {
        const item = translate(frame);
        if (item) yield item;
      }
    } catch (error: any) {
      log(`trae chat stream error: ${error.message}`);
      yield { error: error.message };
    }
  }

  /** 记账回调 + 收尾日志。`usage` 里没有 `credit`——Trae 不报单次积分。 */
  const settle = (status: string) => {
    request.onUsage?.(usage);
    log(
      `trae chat done account=${account.id} model=${requestedModel} content=${sawContent} tools=${sawToolCall} status=${status} ${Date.now() - started}ms`,
    );
  };

  if (wantsStream) {
    const stream = (async function* (): AsyncGenerator<string> {
      let failed = false;
      for await (const item of frames()) {
        if (item.error) {
          upstreamError = item.error;
          failed = true;
          // 头早就发出去了，只能往流里写一个 error 帧再断——不能改成 500。
          yield openAiErrorChunk(completionId, requestedModel, item.error);
          continue;
        }
        if (item.delta) yield openAiChunk(completionId, requestedModel, item.delta);
      }
      if (!failed) {
        const finishReason = sawToolCall ? 'tool_calls' : 'stop';
        // 按 OpenAI 的标准顺序：先 finish 帧，再是 `choices` 为空的 usage 帧，最后是哨兵。
        yield openAiChunk(completionId, requestedModel, {}, finishReason);
        if (usage) {
          yield `data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: requestedModel,
            choices: [],
            usage,
          })}\n\n`;
        }
      }
      yield 'data: [DONE]\n\n';
      settle(upstreamError ? 'error' : '200');
    })();
    return {
      kind: 'stream',
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
      body: stream,
    };
  }

  // 非流式：上游只肯流式返回，所以完整 JSON 是在这里聚合出来的。
  const collectedContent: string[] = [];
  const collectedReasoning: string[] = [];
  const collectedToolCalls: any[] = [];
  for await (const item of frames()) {
    if (item.error) {
      upstreamError = item.error;
      continue;
    }
    const delta = item.delta;
    if (!delta) continue;
    if (typeof delta.content === 'string') collectedContent.push(delta.content);
    if (typeof delta.reasoning_content === 'string') collectedReasoning.push(delta.reasoning_content);
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = typeof call.index === 'number' ? call.index : 0;
        const slot = collectedToolCalls[index] || (collectedToolCalls[index] = { id: '', type: 'function', function: { name: '', arguments: '' } });
        if (call.id) slot.id = call.id;
        if (call.function && call.function.name) slot.function.name += call.function.name;
        if (call.function && call.function.arguments) slot.function.arguments += call.function.arguments;
      }
    }
  }
  if (upstreamError) {
    // 这里还没往客户端写过一个字节，所以能老老实实回 502（流式那边已经写了头，只能往流里塞 error 帧）。
    log(`trae chat failed account=${account.id} model=${requestedModel}: ${upstreamError.slice(0, 300)}`);
    settle('error');
    throw new UpstreamError(502, upstreamError, { code: 'trae_upstream_error' });
  }
  const toolCalls = collectedToolCalls.filter(Boolean);
  const message = {
    role: 'assistant',
    content: collectedContent.join(''),
    ...(collectedReasoning.length ? { reasoning_content: collectedReasoning.join('') } : {}),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  };
  const body = {
    id: completionId,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
    ...(usage ? { usage } : {}),
  };
  settle('200');
  return { kind: 'json', status: 200, body };
}
