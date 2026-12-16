// Loomy 2.0.2 的纯协议层：只做「报文 ↔ 领域对象」的换算，不发请求、不碰账号。
// 放这里是为了能单测——这个通道最贵的错都不是抛异常，而是字段读错后数字悄悄变 0。
// 协议事实见 `private/docs/protocols/loomy-2.0.md`。

import crypto from 'node:crypto';

/** 账号 / 工作区 / 积分 / 更新，cookie 认证。 */
export const WORKSPACE_BASE = 'https://loomy.xunfei.cn';
/** 对话与模型目录，`Authorization: Bearer <model session>`。 */
export const MODEL_BASE = 'https://loomyad.xunfei.cn/api/v1';

/** 所有出站请求的超时。上游挂起时无限等待会让整个通道卡死。 */
export const TIMEOUT_MS = 20_000;

/** 报给上游的客户端身份头。v2 用它取代了 0.9.39 的 `loomy-version`。 */
export const CLIENT_HEADER = 'X-Loomy-Client';

export function clientHeader(version: string): Record<string, string> {
  return { [CLIENT_HEADER]: `loomy-desktop/${version}` };
}

/**
 * W3C traceparent。**必须带**：0.9.39 实测缺了 `/chat/completions` 会挂死到超时。
 * 官方那 16 位后半段是 `native.mark()` 的签名，这里只保证格式合法，**不签名**。
 */
export function traceparent(): string {
  return `00-${crypto.randomBytes(16).toString('hex')}-${crypto.randomBytes(8).toString('hex')}-01`;
}

/** 设备 id：格式是上游的正则（`^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$`）。 */
export function deviceIdOf(seed: string): string {
  return `desktop-machine-${crypto.createHash('sha256').update(`loomy-gateway:${seed}`).digest('hex').slice(0, 32)}`;
}

/**
 * 解析用户粘贴的 cookie。`a=1; b=2` 和带属性的整段（`a=1; Path=/; HttpOnly`）都能吃，
 * 只认 `Name=Value`，其余片段当属性丢掉——属性不会进请求头。
 */
export function parseCookieHeader(raw: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of String(raw || '').split(';')) {
    const segment = part.trim();
    if (!segment) continue;
    const eq = segment.indexOf('=');
    if (eq <= 0) continue;
    const name = segment.slice(0, eq).trim();
    const value = segment.slice(eq + 1).trim();
    if (!name || /^(path|domain|expires|max-age|samesite|secure|httponly|priority)$/i.test(name)) continue;
    cookies[name] = value;
  }
  return cookies;
}

/**
 * 把 `Set-Cookie` 合进 cookie 罐。`Max-Age=0` / 已过期的 `Expires` 表示删除——
 * 漏掉这条，登出后罐里还留着旧 session，表现为「注销了但还是登录状态」。
 */
export function applySetCookies(jar: Record<string, string>, setCookies: readonly string[], now = Date.now()): Record<string, string> {
  const next = { ...jar };
  for (const line of setCookies) {
    const [pair, ...attributes] = String(line).split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    let expired = false;
    for (const attribute of attributes) {
      const [key, raw] = attribute.split('=').map((item) => item.trim());
      if (/^max-age$/i.test(key) && Number(raw) <= 0) expired = true;
      if (/^expires$/i.test(key)) {
        const at = Date.parse(raw ?? '');
        if (Number.isFinite(at) && at <= now) expired = true;
      }
    }
    if (expired) delete next[name];
    else next[name] = value;
  }
  return next;
}

/** 工作区请求的 `Cookie` 头。空罐返回空串（调用方据此提前报「没有 cookie」）。 */
export function formatCookieHeader(jar: Record<string, string> | undefined): string {
  return Object.entries(jar || {})
    .filter(([name, value]) => name && typeof value === 'string')
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

/**
 * 深链回调 `loomy-desktop://auth/callback?code=..&state=..&request_id=..`。
 * 用户还会把整段粘进来（带引号、带换行），这里只做形状校验，state/requestId 的比对交给登录流程。
 */
export function parseDesktopCallback(raw: string): { code: string; state: string; requestId: string } {
  const text = String(raw || '').trim().replace(/^["'<]+|["'>]+$/g, '');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('回调链接无效：请粘贴浏览器跳转后的完整 loomy-desktop://auth/callback?... 链接');
  }
  if (url.protocol !== 'loomy-desktop:' || url.hostname !== 'auth' || url.pathname !== '/callback') {
    throw new Error('回调链接无效：这不是 Loomy 的登录回调地址');
  }
  const code = url.searchParams.get('code') ?? '';
  const state = url.searchParams.get('state') ?? '';
  const requestId = url.searchParams.get('request_id') ?? '';
  if (!code || !state || !requestId) throw new Error('回调链接缺少 code/state/request_id，请重新复制');
  return { code, state, requestId };
}

/** 上游业务错误信封：`/api/v1/*` 出错时 HTTP 仍是 200，只把错误放在 body 的 `code` 里。 */
export function apiCodeOf(doc: any): string {
  const code = doc?.code;
  return typeof code === 'string' ? code : '';
}

/** `000000` 是成功；没带 `code` 的裸对象（例如直接回 `{data:[...]}`）也算成功。 */
export function apiFailed(doc: any): boolean {
  const code = apiCodeOf(doc);
  return code !== '' && code !== '000000';
}

export interface RawModel {
  id: string;
  name: string;
  protocol: 'openai' | 'anthropic' | 'other';
  /** 上下文窗口；0 = 上游没给。 */
  contextLength: number;
  /** 最大输出；0 = 上游没给。 */
  maxOutput: number;
  input: string[];
  output: string[];
  reasoning: boolean;
  free: boolean;
  /** 每百万 token 的积分，只用于界面展示。 */
  pricing: { input: number; output: number; cached: number; rounding: string } | null;
  pointsPerImage: number | null;
}

function listOf(...candidates: any[]): string[] {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate.map((item) => String(item).toLowerCase());
  }
  return [];
}

function finite(value: any): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function normalizeProtocol(raw: any): RawModel['protocol'] {
  const protocol = String(raw?.protocol ?? 'openai').toLowerCase();
  if (protocol === 'openai' || protocol === 'openai_chat') return 'openai';
  if (protocol === 'anthropic' || protocol === 'anthropic_messages') return 'anthropic';
  return 'other';
}

function normalizePricing(raw: any): RawModel['pricing'] {
  if (!raw || typeof raw !== 'object') return null;
  const input = Number(raw.input_points_per_million_tokens);
  const output = Number(raw.output_points_per_million_tokens);
  const cached = Number(raw.cached_input_points_per_million_tokens);
  if (![input, output, cached].every((value) => Number.isFinite(value) && value >= 0)) return null;
  return { input, output, cached, rounding: String(raw.rounding ?? '') };
}

/** 归一化一项。字段口径见协议文档 §5.1，**能力埋在 `capabilities` 里**，顶层只认兜底。 */
export function normalizeModel(raw: any): RawModel | null {
  const id = String(raw?.id ?? '').trim();
  if (!id) return null;
  const capabilities = raw?.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : {};
  const modalities = raw?.modalities && typeof raw.modalities === 'object' ? raw.modalities : {};
  const architecture = raw?.architecture && typeof raw.architecture === 'object' ? raw.architecture : {};
  const input = listOf(capabilities.input_modalities, modalities.input, architecture.input_modalities);
  if (input.length === 0 && capabilities.vision === true) input.push('text', 'image');
  if (!input.includes('text')) input.unshift('text');
  const output = listOf(capabilities.output_modalities, modalities.output, architecture.output_modalities);
  if (output.length === 0 && ['image', 'video'].includes(String(raw?.type ?? ''))) output.push(String(raw.type));
  if (output.length === 0) output.push('text');
  const pointsPerImage = Number(raw?.image_pricing?.points_per_image);
  return {
    id,
    name: String(raw?.name ?? '').trim().slice(0, 256) || id,
    protocol: normalizeProtocol(raw),
    contextLength: finite(raw?.contextWindow ?? raw?.context_length ?? raw?.context_window),
    maxOutput: finite(raw?.outputTokenLimit ?? raw?.max_output_tokens ?? raw?.max_tokens),
    input,
    output,
    reasoning: capabilities.reasoning === true || raw?.reasoning === true,
    free: raw?.is_free === true,
    pricing: normalizePricing(raw?.token_pricing),
    pointsPerImage: Number.isFinite(pointsPerImage) && pointsPerImage >= 0 ? pointsPerImage : null,
  };
}

/**
 * 缺 `contextWindow` 的对话模型**继承同类模型的最小值**（官方 `inheritCatalogLimits`），
 * 而不是回落到网关默认值——后者会让「上游只有 20 万」和「不知道」看起来一样。
 */
export function inheritLimits(models: RawModel[]): RawModel[] {
  const chat = models.filter((model) => model.output.includes('text'));
  const least = (pick: (model: RawModel) => number): number | null => {
    const values = chat.map(pick).filter((value) => value > 0);
    return values.length > 0 ? Math.min(...values) : null;
  };
  const contextLength = least((model) => model.contextLength);
  const maxOutput = least((model) => model.maxOutput);
  return models.map((model) => ({
    ...model,
    contextLength: model.contextLength > 0 ? model.contextLength : contextLength ?? 0,
    maxOutput: model.maxOutput > 0 ? model.maxOutput : maxOutput ?? 0,
  }));
}

/** 目录响应：`{code,data}` / `{data}` / 裸数组 三种形状。协议过滤在**继承上限之前**做，否则别的协议的模型会把下限拉低。 */
export function normalizeModels(payload: any, options: { protocol?: RawModel['protocol'] } = {}): RawModel[] {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
  const seen = new Set<string>();
  const models: RawModel[] = [];
  for (const item of list) {
    const model = normalizeModel(item);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return inheritLimits(options.protocol ? models.filter((model) => model.protocol === options.protocol) : models);
}

export interface DailyCheckIn {
  status: 'available' | 'claimed' | 'inactive';
  amount: number;
  businessDate: string;
  resetsAt: string;
}

export interface BalanceSummary {
  /** 可用积分 = `permanent + daily`（个人）或 `currentBalance`（团队）。 */
  totalRemain: number;
  permanent: number | null;
  daily: number | null;
  team: {
    currentBalance: number;
    dailyLimitPoints: number | null;
    dailyConsumedPoints: number | null;
    dailyRemainingPoints: number | null;
    dailyLimitEnabled: boolean;
    timezone: string;
  } | null;
  dailyCheckIn: DailyCheckIn | null;
}

function amountOf(value: any): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function checkInOf(raw: any): DailyCheckIn | null {
  if (!raw || typeof raw !== 'object') return null;
  const status = String(raw.status ?? '');
  if (!['available', 'claimed', 'inactive'].includes(status)) return null;
  const amount = amountOf(raw.amount);
  if (amount === null || typeof raw.businessDate !== 'string' || typeof raw.resetsAt !== 'string') return null;
  return { status: status as DailyCheckIn['status'], amount, businessDate: raw.businessDate, resetsAt: raw.resetsAt };
}

/**
 * `auth/points-summary`。个人是 `{permanent, daily}`，团队是另一套字段——读错一层就是
 * 「余额恒为 0 且不报错」。旧字段名（`balance`/`dailyBalance`）留作兜底，只为形状变化时少瞎一轮。
 */
export function normalizeSummary(payload: any): BalanceSummary {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload ?? {};
  const currentBalance = amountOf(data.currentBalance);
  if (currentBalance !== null) {
    return {
      totalRemain: currentBalance,
      permanent: null,
      daily: null,
      team: {
        currentBalance,
        dailyLimitPoints: amountOf(data.dailyLimitPoints),
        dailyConsumedPoints: amountOf(data.dailyConsumedPoints),
        dailyRemainingPoints: amountOf(data.dailyRemainingPoints),
        dailyLimitEnabled: data.dailyLimitEnabled === true,
        timezone: typeof data.timezone === 'string' ? data.timezone : 'Asia/Shanghai',
      },
      dailyCheckIn: checkInOf(data.dailyCheckIn),
    };
  }
  const permanent = amountOf(data.permanent ?? data.balance);
  const daily = amountOf(data.daily ?? data.dailyBalance);
  const available = amountOf(data.availableBalance);
  const usable = available ?? (permanent !== null && daily !== null ? permanent + daily : permanent);
  return {
    totalRemain: usable ?? 0,
    permanent,
    daily,
    team: null,
    dailyCheckIn: checkInOf(data.dailyCheckIn),
  };
}

/** 今日已用：`points/usage` 的 `current`。拿不到就是 `null`——「不知道」和「0」不是一回事。 */
export function todayUsedOf(payload: any): number | null {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload ?? {};
  return amountOf(data.current);
}