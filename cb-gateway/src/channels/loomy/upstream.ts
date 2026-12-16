// Loomy 对话传输层：上游本身就是标准 OpenAI 兼容接口，所以这里是**透传**，只做四件事：
// ① 按官方形状补 `stream_options.include_usage`（不带就拿不到 usage 帧）；
// ② 删掉客户端塞进来的 provider 私有字段（`store` / `metadata` / `service_tier` / `prediction`）；
// ③ 补 `traceparent`（缺了会挂死到超时）与客户端身份头；
// ④ 同一账号**串行**——官方一次只跑一个 turn，并发是最容易被识别成非客户端的行为。
// `/api/v1/*` 出错时 HTTP 仍是 200，错误只在 body 的 `code` 里，所以**先判 code 再看状态码**。

import type { Account, ChatOutcome, ChatRequest } from '../../types.ts';
import { usableCredential } from '../../core/accounts.ts';
import { aggregateSse, usageFromSseLine } from '../../shared/openai-sse.ts';
import { asCredentialError, credentialExpired } from '../../shared/credential-error.ts';
import { UpstreamError, retryAfterAt } from '../../shared/upstream-error.ts';
import { MODEL_BASE, clientHeader, traceparent } from './protocol.ts';
import { CLIENT_VERSION, refreshLoomyCredential } from './auth.ts';
import type { LoomyCredential } from './auth.ts';

const CHAT_URL = `${MODEL_BASE}/chat/completions`;
const UPSTREAM_TIMEOUT_MS = 600_000;
const SESSION_SKEW_MS = 30_000;
/** 排队上限。静默等 10 分钟比直接说「账号忙」更糟。 */
const QUEUE_TIMEOUT_MS = 30_000;

let logSink: any = null;
export function setUpstreamLogger(fn: any) {
  logSink = fn;
}
function log(...args: unknown[]) {
  if (logSink) logSink(`[loomy-upstream] ${args.join(' ')}`);
}

// 同一账号同时只允许一个 turn 在飞。锁要活到**流读完**，所以释放权交给调用方。
const tails = new Map<string, Promise<void>>();

/** 排队拿到这个账号的执行权。返回的 `release` 幂等，超时会自己让位并把等待者排到队尾。 */
async function acquire(accountId: string): Promise<() => void> {
  const previous = tails.get(accountId) ?? Promise.resolve();
  let resolveMine!: () => void;
  const mine = new Promise<void>((resolve) => {
    resolveMine = resolve;
  });
  const tail = previous.then(() => mine);
  tails.set(accountId, tail);
  void tail.then(() => {
    if (tails.get(accountId) === tail) tails.delete(accountId);
  });

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    resolveMine();
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new UpstreamError(503, 'Loomy 账号正在处理上一个请求，请稍后重试', { code: 'loomy_busy' })), QUEUE_TIMEOUT_MS);
      previous.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

/** 官方客户端自己的字段一个不多发；客户端塞的私有字段上游会读错或直接拒。 */
function normalizeWireBody(payload: any) {
  delete payload.store;
  delete payload.metadata;
  delete payload.service_tier;
  delete payload.prediction;
  payload.stream = true;
  payload.stream_options = { ...(payload.stream_options ?? {}), include_usage: true };
}

/** 账本读 `credit`，上游可能报 `points_consumed`。两个都没有就保持 null——「不知道」不是「0」。 */
function normalizeUsage(usage: any) {
  if (!usage || typeof usage !== 'object') return usage;
  if (typeof usage.credit === 'number') return usage;
  const points = usage.points_consumed;
  return typeof points === 'number' ? { ...usage, credit: points } : usage;
}

function chatHeaders(credential: LoomyCredential): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${credential.session}`,
    ...clientHeader(CLIENT_VERSION),
    // 官方主线对话的 purpose 是 `agent.run`；ChatId/MsgId/TurnId 是它自己的会话 id，
    // OpenAI 协议里没有对应物，**不编**——空着比编一个假 id 好。
    'X-Loomy-Request-Purpose': 'agent.run',
    traceparent: traceparent(),
  };
  if (credential.deviceId) headers['X-Loomy-Device-ID'] = credential.deviceId;
  return headers;
}

async function postChat(credential: LoomyCredential, body: string, signal: AbortSignal): Promise<Response> {
  try {
    return await fetch(CHAT_URL, { method: 'POST', headers: chatHeaders(credential), body, signal });
  } catch (error: any) {
    throw new UpstreamError(502, `Loomy 上游网络错误：${error.message}`, { code: 'loomy_transport' });
  }
}

/**
 * 一行日志里说清「这次请求贵不贵」。Loomy 是**前缀缓存**：首次出现的内容必然全价，
 * 「塞进几十万 token 新内容」和「在已有对话上追加一句」成本差几十倍。
 */
function finishedLine(usage: any, accountId: string, model: string, status: number, started: number) {
  const base = `chat done account=${accountId} model=${model} status=${status} ${Date.now() - started}ms`;
  const prompt = usage?.prompt_tokens;
  if (typeof prompt !== 'number' || prompt <= 0) return base;
  const cached = usage?.prompt_tokens_details?.cached_tokens;
  const credit = usage?.credit;
  const creditText = typeof credit === 'number' ? ` credit=${credit}` : '';
  if (typeof cached !== 'number') return `${base} prompt=${prompt}${creditText}`;
  const ratio = cached / prompt;
  const line = `${base} prompt=${prompt} cached=${cached} uncached=${prompt - cached} hit=${(ratio * 100).toFixed(1)}%${creditText}`;
  return ratio < 0.5 ? `${line} ⚠️ 缓存命中偏低（大段新内容按全价计费）` : line;
}

/** 转发一次对话补全。 */
export async function chatLoomy(account: Account, request: ChatRequest): Promise<ChatOutcome> {
  const started = Date.now();
  const payload = request.body;
  const wantsStream = payload.stream !== false;
  normalizeWireBody(payload);
  const model = typeof payload.model === 'string' ? payload.model : '(none)';
  log(`chat start account=${account.id} model=${model} messages=${Array.isArray(payload.messages) ? payload.messages.length : 0}`);

  const release = await acquire(account.id);
  try {
    const signal = request.signal
      ? AbortSignal.any([request.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)])
      : AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);

    let credential: LoomyCredential;
    try {
      credential = await usableCredential(account, refreshLoomyCredential, { skewMs: SESSION_SKEW_MS });
    } catch (error: any) {
      // cookie 没了 / 换不到 session：一定是 `permanent`，原样透传让路由把账号标 invalid。
      throw asCredentialError(error, 'Loomy 凭据不可用') ?? new UpstreamError(401, error.message, { code: 'loomy_no_credential' });
    }

    const body = JSON.stringify(payload);
    let upstream = await postChat(credential, body, signal);
    if (upstream.status === 401) {
      // 换一张 session 重放一次（官方也是「401 → 刷新 → 重试一次」）。
      await upstream.body?.cancel().catch(() => {});
      try {
        credential = await usableCredential(account, refreshLoomyCredential, { skewMs: SESSION_SKEW_MS, forceRefresh: true });
      } catch (error: any) {
        throw asCredentialError(error, 'Loomy 凭据不可用') ?? new UpstreamError(401, error.message, { code: 'loomy_no_credential' });
      }
      upstream = await postChat(credential, body, signal);
    }

    if (!upstream.ok) {
      const text = (await upstream.text().catch(() => '')).slice(0, 2000);
      log(`chat ${model} upstream http ${upstream.status}: ${text.slice(0, 400)}`);
      throw new UpstreamError(upstream.status, `Loomy upstream http ${upstream.status}: ${text}`, {
        code: `loomy_${upstream.status}`,
        retryAt: retryAfterAt(upstream.headers.get('retry-after')),
      });
    }

    const contentType = upstream.headers.get('content-type') || '';
    if (wantsStream && contentType.includes('text/event-stream')) {
      const upstreamBody = upstream.body!;
      const stream = (async function* (): AsyncGenerator<string> {
        let pending = '';
        let usage: any = null;
        const decoder = new TextDecoder('utf-8');
        try {
          for await (const chunk of upstreamBody) {
            const text = decoder.decode(chunk, { stream: true });
            pending += text;
            const lines = pending.split('\n');
            pending = lines.pop() || '';
            for (const line of lines) {
              const seen = usageFromSseLine(line);
              if (seen) usage = seen;
            }
            yield text;
          }
          const rest = decoder.decode();
          if (rest) {
            pending += rest;
            yield rest;
          }
          const tail = usageFromSseLine(pending);
          if (tail) usage = tail;
        } catch (error: any) {
          const reason = error?.message || (request.signal?.aborted ? '客户端断开（aborted）' : String(error) || '上游断了');
          log(`chat ${model} stream error: ${reason}`);
        } finally {
          release();
          const normalized = normalizeUsage(usage);
          request.onUsage?.(normalized);
          log(`${finishedLine(normalized, account.id, model, upstream.status, started)}`);
        }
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

    const text = await upstream.text();
    release();

    let doc: any = null;
    try {
      doc = JSON.parse(text);
    } catch {
      doc = null;
    }
    const code = typeof doc?.code === 'string' ? doc.code : '';
    if (code === '100002' || code === '020002') throw credentialExpired(`Loomy 会话已失效（${code}），请重新登录`);
    if (code !== '' && code !== '000000') {
      throw new UpstreamError(502, `Loomy 对话错误：${code} ${doc?.desc ?? ''}`.trim(), { code: `loomy_${code}` });
    }
    // 上游直接回了完整 `chat.completion`（非流式兜底）：原样交出，用量照收。
    if (doc && Array.isArray(doc.choices)) {
      const normalized = normalizeUsage(doc.usage);
      request.onUsage?.(normalized);
      log(`${finishedLine(normalized, account.id, model, upstream.status, started)} (json)`);
      return { kind: 'json', status: 200, body: doc };
    }

    const aggregated = aggregateSse(text);
    const normalized = normalizeUsage(aggregated.usage ?? null);
    request.onUsage?.(normalized);
    log(`${finishedLine(normalized, account.id, model, upstream.status, started)} (aggregated)`);
    return { kind: 'json', status: 200, body: aggregated };
  } catch (error) {
    release();
    throw error;
  }
}