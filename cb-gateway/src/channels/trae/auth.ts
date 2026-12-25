// Trae CN 的凭据：刷新 + 请求头。只管**只有 Trae 上游知道**的东西：令牌怎么刷、
// DeviceProof 怎么签、请求头长什么样。
// 坑：刷新签名必须用**登录时注册的那把 EC P-256 私钥**，换一对必然验签失败——所以密钥对跟着凭据存。

import crypto from 'node:crypto';

import type { IdentityPatch, TraeCredential } from '../../types.ts';
import { credentialExpired, credentialUnavailable } from '../../shared/credential-error.ts';
import { traeFetch } from './http2.ts';

/** 所有出站请求的超时。上游挂起时无限等待会让整个通道卡死，必须每个 fetch 都带。 */
export const TIMEOUT_MS = 20_000;

/** 账号 / 签到 / 额度 / 刷新令牌：同一个 host。 */
export const ACCOUNT_BASE = 'https://api.trae.cn';
/** 登录授权页的 host。 */
export const CONSOLE_BASE = 'https://www.trae.cn';
const EXCHANGE_PATH = '/trae/api/v3/oauth/ExchangeToken';
// 请求头的 `x-ide-version` / `x-ide-version-code`。版本号来自通道身份（会自动跟进官网），
// 版本码跟着客户端构建走：3.4.44 的官方值是 20261222。
// 实测 create_agent_task 目前不严卡版本码（3.4.33 / 20261124 也能过），但别因此当它不存在。
export const TRAE_VERSION_CODE = '20261222';
const APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8';
/** OAuth 客户端 id，登录换令牌和后续刷新都用它（取自客户端的 product.json）。 */
export const TRAE_CLIENT_ID = 'ono9krqynydwx5';

// 对话和模型目录走 agent 域。官方客户端写的逻辑域名是 trae-api-cn.mchost.guru，
// 但 TTNet 会 dispatch 到 api5-normal；网关直连 HTTP，直接用落点域名。
export const AGENT_BASE = 'https://api5-normal.mchost.guru';

/**
 * 报给上游的客户端版本号。**值由通道声明**（`traeChannel.identity`），经 `configureIdentity()` 传进来。
 * `clientVersion` 写错会得到 401 `20405`。
 */
export let TRAE_CLIENT_VERSION = '';
export let TRAE_BUILD_VERSION = '';
/** 账号接口（签到/额度）的 `x-app-version` 头，product.json 的 `appVersion`——和 `clientVersion` 不是一个字段。 */
export let TRAE_APP_VERSION = '';

/** Trae 的更新 manifest 接口（官网 SPA 用它，匿名可访问）。 */
const VERSION_URL = 'https://api.trae.cn/icube/api/v1/native/version/trae/cn/latest';

/**
 * 查上游最新版本。**构建号要从下载 URL 里切**——manifest 里没有单独的
 * `tronBuildVersion` 字段，只有路径 `.../stable/2.3.106768/win32/...`。
 *
 * `clientVersion` 不返回：官方包一直是 `1.107.1`（它是桌面端 `version` 字段，
 * 不是 `appVersion`），自动改它没有依据。
 */
export async function fetchIdentity(): Promise<IdentityPatch> {
  const response = await traeFetch(VERSION_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`版本接口 HTTP ${response.status}`);
  const body = (await response.json()) as any;
  const win32 = body?.data?.manifest?.win32;
  const downloadUrl = win32?.download?.[0]?.x64;
  const appVersion = win32?.versions?.[0]?.version;
  if (typeof downloadUrl !== 'string' || downloadUrl === '') throw new Error('manifest 里没有 win32 下载地址');
  if (typeof appVersion !== 'string' || appVersion === '') throw new Error('manifest 里没有 appVersion');
  const build = /\/stable\/([^/]+)\//.exec(downloadUrl);
  const patch: IdentityPatch = { appVersion };
  if (build) patch.channelVersion = build[1];
  return patch;
}


/** 启动时由通道把自述身份注入进来。 */
export function configureIdentity(identity: { clientVersion?: string; channelVersion?: string; appVersion?: string }) {
  if (typeof identity.clientVersion === 'string' && identity.clientVersion) TRAE_CLIENT_VERSION = identity.clientVersion;
  if (typeof identity.channelVersion === 'string' && identity.channelVersion) TRAE_BUILD_VERSION = identity.channelVersion;
  if (typeof identity.appVersion === 'string' && identity.appVersion) TRAE_APP_VERSION = identity.appVersion;
}

let logSink: any = null;

export function setLogger(fn: any) {
  logSink = fn;
}

function log(...args: unknown[]) {
  if (logSink) logSink(`[trae-auth] ${args.join(' ')}`);
}

/**
 * 把上游返回的凭据字段归一化。字段名有**两套**都要认（`expiredAt`/`host` 与 `expiresAt`/`refreshBase`）：
 * 只认一套踩过——读缓存时有效期一律变 0，刚写进去的令牌被判「不如另一份长寿」而覆盖，面板还显示登录成功。
 */
export function normalizeCredential(auth: any) {
  const accountName = auth.account && typeof auth.account.username === 'string' ? auth.account.username : '';
  return {
    token: auth.token,
    refreshToken: typeof auth.refreshToken === 'string' ? auth.refreshToken : '',
    userId: typeof auth.userId === 'string' ? auth.userId : '',
    username: accountName || (typeof auth.username === 'string' ? auth.username : ''),
    // 刷新走账号 host，对话走专门的 API host。两者分开存，别混。
    refreshBase: pickBase(auth.host) || pickBase(auth.refreshBase) || ACCOUNT_BASE,
    expiresAt: firstEpoch(auth.expiredAt, auth.expiresAt),
    refreshExpiresAt: firstEpoch(auth.refreshExpiredAt, auth.refreshExpiresAt),
    machineId: typeof auth.machineId === 'string' ? auth.machineId : '',
    // aha 注册过的设备号；只有账号类接口（签到领取）需要它。为空表示回退到 selfDeviceId。
    checkinDeviceId: typeof auth.checkinDeviceId === 'string' ? auth.checkinDeviceId : '',
    // 本机自造的兜底设备号，见 `effectiveDeviceId()`。
    selfDeviceId: typeof auth.selfDeviceId === 'string' ? auth.selfDeviceId : '',
    /** 登录时生成的 EC P-256 密钥对。刷新要拿私钥签 DeviceProof，公钥要原样回填。 */
    privateKeyPEM: typeof auth.privateKeyPEM === 'string' ? auth.privateKeyPEM : '',
    publicKeyPEM: typeof auth.publicKeyPEM === 'string' ? auth.publicKeyPEM : '',
    source: auth.source || 'login',
  };
}

/**
 * 造一个 16 位十进制设备号，和客户端 aha 注册回来的同形。用随机数而不是硬件指纹：复刻不了 metasecml 的
 * 签名流程，也没必要——这个号只需让服务端能把「一个账号的签到状态」区分开，**不需要可验证、只需账号稳定**。
 */
export function mintSelfDeviceId() {
  // 逐位生成：`crypto.randomInt` 上限是 2^48，一次要 10^15 会抛 ERR_OUT_OF_RANGE。
  let id = String(crypto.randomInt(1, 10));
  for (let i = 0; i < 15; i += 1) id += String(crypto.randomInt(0, 10));
  return id;
}

/** 账号接口该用哪个设备号：aha 注册号 → 该账号自己的自造号；`machineId`（遥测号）**不参与**，它不是账号接口认的身份。自造号必须**每账号一份**：上游按**设备**记签到，只有真发过 claim 的那个号是 `did_checked_in: true`。
 * **它和 9074 无关**：9074 是活动侧瞬时爆满（见 `usage.ts` 的 `TRANSIENT_BIZ_CODES`），换设备号不是解药。 */
export function effectiveDeviceId(credential: any) {
  const real = typeof credential?.checkinDeviceId === 'string' ? credential.checkinDeviceId : '';
  if (real) return real;
  const self = typeof credential?.selfDeviceId === 'string' ? credential.selfDeviceId : '';
  return self;
}

/** 取第一个能解析成时间戳的值。 */
function firstEpoch(...values: any[]) {
  for (const value of values) {
    const epoch = toEpoch(value);
    if (epoch) return epoch;
  }
  return 0;
}

/**
 * 从 JWT 的 `exp` 取过期时间。换令牌/刷新的返回里 `TokenExpireAt` 实测是空的（害得登录换来的
 * 令牌被记成「14 天后过期」的假值），而 token 本身就是 JWT，`exp` 是权威答案、不用猜字段名。
 */
export function jwtExpiry(token: unknown) {
  if (typeof token !== 'string') return 0;
  const parts = token.split('.');
  if (parts.length !== 3) return 0;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function pickBase(value: any) {
  if (typeof value !== 'string' || value === '') return '';
  return value.replace(/\/+$/u, '');
}

/** Trae 存的是 ISO 字符串，但时间戳数字也得认。 */
function toEpoch(value: any) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

/**
 * 从凭据里取设备密钥对。私钥只用于刷新签名，公钥要原样回填到 `DeviceInfo.DevicePublicKey`——服务端存的就是
 * 登录时注册的那把。密钥必须**跟着凭据走**：放共用文件里，第二个账号登录就会把第一个的覆盖掉。
 */
function deviceKeyOf(credential: any): { privateKeyPEM: string; publicKeyPEM: string } {
  const privateKeyPEM = typeof credential?.privateKeyPEM === 'string' ? credential.privateKeyPEM : '';
  const publicKeyPEM = typeof credential?.publicKeyPEM === 'string' ? credential.publicKeyPEM : '';
  if (!privateKeyPEM || !publicKeyPEM) {
    // 设备密钥缺失是**永久性**的：刷多少次都签不出 DeviceProof，只能重新登录。
    throw credentialExpired('这套 Trae 凭据里没有设备密钥（登录时随凭据一起存），签不出 DeviceProof，请重新登录');
  }
  return { privateKeyPEM, publicKeyPEM };
}

/** 刷新要带的设备证明。签名内容是 6 行、`\n` 连接：`POST\n<刷新端点>\n<ClientID>\n<RefreshToken>\n<秒级时间戳>\n<nonce>`。
 * 第 2 行是**刷新**端点，和 `login.ts` 换 AuthCode 用的路径不是同一个。少了这段 `DeviceProof`，刷新接口只回一个笼统的失败——这才是「令牌一过期就再也救不回来」的真正原因。换令牌也要这一段，只是第 4 行换成 AuthCode。 */
export function deviceProof(token: string, key: { privateKeyPEM: string }) {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(16).toString('hex');
  const canonical = ['POST', EXCHANGE_PATH, TRAE_CLIENT_ID, token, String(timestamp), nonce].join('\n');
  const signature = crypto.sign('sha256', Buffer.from(canonical), key.privateKeyPEM).toString('base64');
  return { Signature: signature, Timestamp: timestamp, Nonce: nonce };
}

/** 客户端 `_buildDeviceInfo()` 的同形结构。字段名大小写和服务端一致，别改。 */
function deviceInfo(credential: any, key: { publicKeyPEM: string }) {
  return {
    DeviceID: effectiveDeviceId(credential),
    MachineID: credential.machineId || '',
    PlatformCode: 'IDE_PC',
    DeviceType: 'PC',
    DeviceName: process.env.COMPUTERNAME || 'PC',
    DeviceModel: '',
    ClientVersion: TRAE_APP_VERSION || TRAE_CLIENT_VERSION,
    DevicePublicKey: key.publicKeyPEM,
    DeviceBrand: '',
    DeviceCPU: '',
    OSInfo: 'Windows',
    OSVersion: '10',
  };
}

/** 用 refreshToken 换一对新令牌。返回值交给 `usableCredential()` 写回账号文件——这里**不碰磁盘**。 */
export async function refreshTraeCredential(credential: TraeCredential): Promise<TraeCredential> {
  if (!credential.refreshToken) throw credentialExpired('没有可用的 Trae refreshToken，请重新登录');
  const key = deviceKeyOf(credential);
  const base = credential.refreshBase || ACCOUNT_BASE;
  let response;
  try {
    response = await traeFetch(`${base}${EXCHANGE_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(credential.token ? { Authorization: `Cloud-IDE-JWT ${credential.token}` } : {}),
      },
      body: JSON.stringify({
        ClientID: TRAE_CLIENT_ID,
        // 客户端这里就是空串，不是占位符。
        ClientSecret: '',
        RefreshToken: credential.refreshToken,
        DeviceInfo: deviceInfo(credential, key),
        DeviceProof: deviceProof(credential.refreshToken, key),
        IDEVersion: TRAE_APP_VERSION || TRAE_CLIENT_VERSION,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error: any) {
    throw credentialUnavailable(`Trae 刷新令牌请求失败：${error.message}`);
  }
  const text = await response.text();
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw credentialUnavailable(`Trae token refresh returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`);
  }
  if (!response.ok) {
    const detail = `Trae token refresh failed (http ${response.status}): ${text.slice(0, 200)}`;
    // 4xx：refreshToken 被拒（过期/已用/设备证明不对），重试无意义；5xx：上游在抖，别把账号封成 invalid。
    throw response.status >= 400 && response.status < 500 ? credentialExpired(detail) : credentialUnavailable(detail);
  }
  const result = doc && doc.Result ? doc.Result : doc;
  if (!result || typeof result.Token !== 'string' || result.Token === '') {
    throw credentialExpired(`Trae token refresh returned no token: ${text.slice(0, 200)}`);
  }
  const next: TraeCredential = {
    ...credential,
    token: result.Token,
    refreshToken: typeof result.RefreshToken === 'string' && result.RefreshToken !== '' ? result.RefreshToken : credential.refreshToken,
    expiresAt: toEpoch(result.TokenExpireAt) || toEpoch(result.ExpireAt) || jwtExpiry(result.Token) || Date.now() + 3600 * 1000,
    refreshExpiresAt: toEpoch(result.RefreshExpireAt) || credential.refreshExpiresAt,
    // 来源照旧：`login` 换来的这套刷过一次之后仍然是「自助登录」的凭据。
    source: credential.source,
  };
  log(`trae token refreshed, expires ${new Date(next.expiresAt).toISOString()}`);
  return next;
}

/**
 * 新版 agent 域请求头。`create_agent_task` 对请求头比旧接口严：缺 harness 族群会回
 * 403 access_rejected [U002]，补全后还要求请求体用 masticate 加密（见 upstream.ts）。
 * 模型目录、上传地址等明文接口共用这一套；加密接口再补 x-request-pin/x-requested-at。
 */
export function traeHeaders(credential: any, encryption?: { pin: string; requestedAt: string }) {
  const appVersion = TRAE_APP_VERSION || '3.4.44';
  const traceId = crypto.randomBytes(16).toString('hex');
  const spanId = crypto.randomBytes(8).toString('hex');
  const headers: Record<string, string> = {
    Authorization: `Cloud-IDE-JWT ${credential.token}`,
    'X-Cloudide-Token': credential.token,
    'X-Ide-Token': credential.token,
    'User-Agent': 'TraeClient/TTNet',
    'x-uid': credential.userId || '',
    'x-app-id': APP_ID,
    'app-version': appVersion,
    'x-app-version': appVersion,
    'x-app-version-code': TRAE_VERSION_CODE,
    'x-ide-version': appVersion,
    'x-ide-version-code': TRAE_VERSION_CODE,
    'x-ide-version-type': 'stable',
    'x-plugin-channel': 'stable_cn',
    'package-type': 'stable_cn',
    'x-device-id': effectiveDeviceId(credential),
    'x-machine-id': credential.machineId || '',
    'x-device-brand': 'ASUS',
    'x-device-cpu': 'Intel',
    'x-device-type': 'windows',
    'x-os-version': 'Windows 10',
    'request-traffic-type': 'prod',
    'x-user-region': 'CN',
    'x-harness': '1',
    'x-bridge-transport': 'aha',
    'x-agent-host-type': '0',
    'x-lgw-req-sdk-type': '3',
    'x-lscbd-aid': '787976',
    'x-lscbd-platform': 'windows',
    'x-ss-dp': '787976',
    'x-trae-exec-review-capability': 'exec_review_v1',
    'x-custom-trace-id': traceId,
    traceparent: `00-${traceId}-${spanId}-01`,
    'x-flow-traceparent': `04-${traceId}-${spanId}-01`,
    'x-request-id': `req_${crypto.randomUUID()}`,
    'x-trae-request-id': crypto.randomUUID(),
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (encryption) {
    headers['x-request-pin'] = encryption.pin;
    headers['x-requested-at'] = encryption.requestedAt;
    headers['x-requested-at-ms'] = String(Number(encryption.requestedAt) * 1000);
  }
  return headers;
}
