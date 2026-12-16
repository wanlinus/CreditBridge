// Loomy 2.0.2 的传输层：两个域两套认证，**别混**。
// `loomy.xunfei.cn/api/workspace/*` 用 cookie（账号、积分、登录），
// `loomyad.xunfei.cn/api/v1/*` 用 `Authorization: Bearer <model session>`（对话、模型）。
// model session 是 cookie 派生出来的短票据，过期用 cookie 再换一张——这是 2.0.2 才有的机制。
// 协议事实见 `private/docs/protocols/loomy-2.0.md`。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { Account } from '../../types.ts';
import { usableCredential } from '../../core/accounts.ts';
import { credentialExpired } from '../../shared/credential-error.ts';
import { UpstreamError, retryAfterAt } from '../../shared/upstream-error.ts';
import { STATE_DIR } from '../../shared/paths.ts';
import {
  MODEL_BASE,
  TIMEOUT_MS,
  WORKSPACE_BASE,
  applySetCookies,
  clientHeader,
  deviceIdOf,
  formatCookieHeader,
} from './protocol.ts';

/** 客户端版本：`X-Loomy-Client` 用它。值由通道声明，经 `configureIdentity()` 注入。 */
export let CLIENT_VERSION = '';

export function configureIdentity(version: string): void {
  if (version) CLIENT_VERSION = version;
}

/** model session 的续期余量。官方口径：缓存复用要求 `expiresAt > now + 30s`。 */
const SESSION_SKEW_MS = 30_000;

let logSink: any = null;
export function setLogger(fn: any) {
  logSink = fn;
}
function log(...args: unknown[]) {
  if (logSink) logSink(`[loomy-auth] ${args.join(' ')}`);
}

/** Loomy 凭据。cookie 是长期的那一半，session 是它派生出来的短票据。 */
export interface LoomyCredential {
  /** `loomy.xunfei.cn` 下的 cookie 罐。**长期凭据**，过期只能重新登录。 */
  cookies: Record<string, string>;
  userId: string;
  phone: string;
  /** model session（Bearer）。用 cookie 换，可反复换。 */
  session: string;
  /** session 过期时间（毫秒）。`usableCredential` 按它判断要不要换。 */
  expiresAt: number;
  /** 设备 id：登录时生成一次，之后不变（换 id 等于换设备）。 */
  deviceId: string;
  source: 'desktop-authorize' | 'cookie-import';
}

const UA_HEADERS = {
  Accept: 'application/json',
};

function baseHeaders(cookies: Record<string, string> | undefined, method: string, withOrigin: boolean): Record<string, string> {
  const headers: Record<string, string> = { ...UA_HEADERS, ...clientHeader(CLIENT_VERSION) };
  const cookie = formatCookieHeader(cookies);
  if (cookie) headers.Cookie = cookie;
  // 官方只在**工作区**的非 GET 上带 Origin（`createWorkspaceFetch`）；登录三步不带。
  if (withOrigin && method !== 'GET' && method !== 'HEAD') headers.Origin = WORKSPACE_BASE;
  return headers;
}

export interface WorkspaceReply {
  data: any;
  doc: any;
  /** 合并 `Set-Cookie` 之后的罐，调用方负责写回凭据。 */
  cookies: Record<string, string>;
}

/**
 * 工作区请求。失败按语义抛：401/`UNAUTHENTICATED` → 凭据永久失效；429 → 透传退避；
 * 其余 → 502（不动账号状态）。
 *
 * `scope` 选 `desktop` 时走 `/api/auth/desktop/*`（登录三步不在 `/api/workspace` 下）。
 */
export async function workspaceCall(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    cookies?: Record<string, string>;
    scope?: 'workspace' | 'desktop';
    signal?: AbortSignal;
  } = {},
): Promise<WorkspaceReply> {
  const method = (options.method ?? 'GET').toUpperCase();
  const prefix = options.scope === 'desktop' ? `${WORKSPACE_BASE}/api/auth/desktop` : `${WORKSPACE_BASE}/api/workspace`;
  const url = `${prefix}/${path}`;
  const headers: Record<string, string> = { ...baseHeaders(options.cookies, method, options.scope !== 'desktop') };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
  } catch (error: any) {
    throw new Error(`Loomy 工作区网络错误（${path}）：${error.message}`);
  }

  const cookies = applySetCookies(options.cookies ?? {}, response.headers.getSetCookie?.() ?? []);
  const text = await response.text();
  let doc: any = null;
  try {
    doc = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Loomy 工作区返回非 JSON（HTTP ${response.status}，${path}）：${text.slice(0, 200)}`);
  }

  if (response.status === 401 || doc?.code === 'UNAUTHENTICATED') {
    throw credentialExpired(doc?.error || doc?.code || doc?.message || 'Loomy 登录已失效，请重新登录');
  }
  if (response.status === 429) {
    throw new UpstreamError(429, `Loomy 工作区限流（${path}）`, {
      code: 'loomy_rate_limited',
      retryAt: retryAfterAt(response.headers.get('retry-after')),
    });
  }
  if (!response.ok || doc?.success === false) {
    const message = String(doc?.error || doc?.message || text.slice(0, 200) || `HTTP ${response.status}`);
    throw new UpstreamError(502, `Loomy 工作区错误（${path}）：${doc?.code ? `${doc.code} ` : ''}${message}`, {
      code: doc?.code ? `loomy_${doc.code}` : 'loomy_workspace',
    });
  }

  return { data: doc?.data, doc, cookies };
}

function modelHeaders(credential: LoomyCredential, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...UA_HEADERS,
    ...clientHeader(CLIENT_VERSION),
    Authorization: `Bearer ${credential.session}`,
    ...extra,
  };
}

/** 模型域的原始请求。**不重试**——重试由 `callModelJson` 统一做，流式那边自己做。 */
export async function modelFetch(
  credential: LoomyCredential,
  path: string,
  options: { method?: string; body?: string | null; headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Response> {
  const method = (options.method ?? 'GET').toUpperCase();
  const headers = modelHeaders(credential, options.headers ?? {});
  if (options.body != null) headers['Content-Type'] = 'application/json';
  const timeout = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    return await fetch(`${MODEL_BASE}/${path}`, {
      method,
      headers,
      body: options.body ?? undefined,
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
  } catch (error: any) {
    throw new UpstreamError(502, `Loomy 上游网络错误（${path}）：${error.message}`, { code: 'loomy_transport' });
  }
}

/**
 * 模型域的 JSON 请求。401 时换一张 session **重放一次**（官方 `fetchCatalog` 就是这个行为），
 * 仍失败才判凭据失效。
 */
export async function callModelJson(
  account: Account,
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<any> {
  const send = async (credential: LoomyCredential) =>
    modelFetch(credential, path, {
      method: options.method,
      body: options.body === undefined ? null : JSON.stringify(options.body),
      signal: options.signal,
    });

  let credential: LoomyCredential = await usableCredential(account, refreshLoomyCredential, { skewMs: SESSION_SKEW_MS });
  let response = await send(credential);
  if (response.status === 401) {
    log(`${account.id} 模型域 401，换一张 session 重放一次`);
    credential = await usableCredential(account, refreshLoomyCredential, { skewMs: SESSION_SKEW_MS, forceRefresh: true });
    response = await send(credential);
  }

  const text = await response.text();
  let doc: any = null;
  try {
    doc = text ? JSON.parse(text) : {};
  } catch {
    if (response.ok) throw new Error(`Loomy /${path} 返回非 JSON：${text.slice(0, 200)}`);
    throw new UpstreamError(response.status, `Loomy /${path} HTTP ${response.status}：${text.slice(0, 200)}`, {
      code: `loomy_${response.status}`,
    });
  }

  // **HTTP 200 也可能是错误**：`/api/v1/*` 把业务错误放在 body 的 `code` 里。
  const code = typeof doc?.code === 'string' ? doc.code : '';
  if (response.status === 401 || code === '100002' || code === '020002') {
    throw credentialExpired(`Loomy 会话已失效（${code || 'HTTP 401'}），请重新登录`);
  }
  if (response.status === 429) {
    throw new UpstreamError(429, `Loomy 限流（/${path}）`, {
      code: 'loomy_rate_limited',
      retryAt: retryAfterAt(response.headers.get('retry-after')),
    });
  }
  if (!response.ok || (code !== '' && code !== '000000')) {
    const message = String(doc?.desc || doc?.message || text.slice(0, 200) || `HTTP ${response.status}`);
    throw new UpstreamError(502, `Loomy /${path} 错误：${code ? `${code} ` : ''}${message}`, {
      code: code ? `loomy_${code}` : `loomy_${response.status}`,
    });
  }
  return doc?.data ?? doc;
}

/**
 * 用 cookie 换一张 model session。**这是唯一的续期入口**：session 过期不再意味着重新登录，
 * 只要 cookie 还在就能一直换。换不到才是真的要重登。
 */
export async function refreshLoomyCredential(credential: LoomyCredential): Promise<LoomyCredential> {
  if (!credential || !credential.cookies || Object.keys(credential.cookies).length === 0) {
    throw credentialExpired('Loomy 缺少登录 cookie，无法换取会话，请重新登录');
  }
  const reply = await workspaceCall('auth/model-session', {
    method: 'POST',
    body: {},
    cookies: credential.cookies,
  });
  const data = reply.data ?? {};
  const session = typeof data.session === 'string' ? data.session : '';
  const expiresAt = Number(data.expiresAt);
  if (!session || session.length > 4096 || !Number.isFinite(expiresAt)) {
    throw credentialExpired('Loomy 没返回有效的 model session，请重新登录');
  }
  if (expiresAt <= Date.now() + SESSION_SKEW_MS) {
    throw credentialExpired('Loomy 返回的 model session 已过期，请重新登录');
  }
  // 串号看着像「换成功了」，实际之后每个请求都会带着别人的身份——必须当场拦。
  if (typeof data.userId === 'string' && credential.userId && data.userId !== credential.userId) {
    throw credentialExpired('Loomy 会话换了账号（串号），请重新登录');
  }
  log(`${credential.userId || '?'} 换到新 session，${Math.round((expiresAt - Date.now()) / 1000)}s 后过期`);
  return { ...credential, cookies: reply.cookies, session, expiresAt };
}

/** 读当前登录用户。cookie 失效会抛 `permanent`。 */
export async function fetchMe(credential: LoomyCredential): Promise<{ uid: string; username: string; phone: string }> {
  const reply = await workspaceCall('auth/me', { cookies: credential.cookies });
  const data = reply.data ?? {};
  if (!data || typeof data.userId !== 'string' || data.userId === '') {
    throw credentialExpired('Loomy 没有返回有效的用户信息，请重新登录');
  }
  return {
    uid: data.userId,
    username: typeof data.nickname === 'string' ? data.nickname : '',
    phone: typeof data.phone === 'string' ? data.phone : '',
  };
}

/** 手机号脱敏，只用来当账号默认名字。 */
export function maskPhone(phone: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length === 11 ? `${digits.slice(0, 3)}****${digits.slice(-4)}` : '';
}

/**
 * 让上游注销这条会话。**只管上游、不碰本地账号**——删凭据从来不是登出。
 * 远端失败只记日志：官方 `logout()` 也只是 `console.warn` 后继续清本地。
 */
export async function logoutSession(credential: LoomyCredential): Promise<void> {
  if (!credential?.cookies || Object.keys(credential.cookies).length === 0) return;
  try {
    await workspaceCall('auth/logout', { method: 'POST', body: {}, cookies: credential.cookies });
  } catch (error: any) {
    log(`远端注销未完成（本地照删）：${error?.message || error}`);
  }
}

/** 版本源：`desktop/release`（匿名可用），比 `latest.yml` 新——后者会滞后一个版本。 */
export async function fetchIdentity(): Promise<string> {
  const url = `${WORKSPACE_BASE}/api/workspace/desktop/release?platform=windows&version=${encodeURIComponent(CLIENT_VERSION || '0.0.0')}`;
  const response = await fetch(url, { headers: UA_HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`版本接口 HTTP ${response.status}`);
  const doc: any = await response.json().catch(() => null);
  const version = String(doc?.data?.version ?? '');
  if (/^\d+\.\d+\.\d+/.test(version)) return version;
  // 已经是最新时接口只回 `hasUpdate:false`、`version:""`。这不是失败，回当前值即可，
  // 否则每天都被当成「查不到」、`/api/health` 永远显示 `cached`。
  if (doc?.data?.hasUpdate === false && CLIENT_VERSION !== '') return CLIENT_VERSION;
  throw new Error('版本接口没返回 version');
}

/**
 * 网关这台机器的设备 id：**落盘一次、永不变**。换 id 等于换设备，上游会把风险分重新算。
 * 它不是你那台 PC 的指纹——网关就是另一台机器，这一点不做伪装。
 */
export function stableDeviceId(): string {
  const file = path.join(STATE_DIR, 'loomy-device.json');
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof saved?.deviceId === 'string' && /^desktop-machine-[0-9a-f]{32}$/.test(saved.deviceId)) return saved.deviceId;
  } catch {
    /* 没存过或坏了就重生成 */
  }
  const deviceId = deviceIdOf(crypto.randomUUID());
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ deviceId }), 'utf8');
  } catch (error: any) {
    log(`设备 id 写盘失败（本次仍可用，但下次登录会换 id）：${error?.message || error}`);
  }
  return deviceId;
}