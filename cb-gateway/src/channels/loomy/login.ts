// Loomy 2.0.2 自助登录：两种入口，都是「把长期凭据（cookie）拿回来」。
// ① 浏览器授权：网关发 PKCE 请求 → 交出授权链接 → 用户登录后把回调链接粘回来 → 换 cookie；
// ② 粘贴 cookie：没有浏览器的服务器用这条，直接验活。
// 网关**不开端口、不碰浏览器**，也不驱动人机验证——那是官方客户端的事。

import crypto from 'node:crypto';

import type { LoginPrompt, LoginResult } from '../../types.ts';
import { normalizeModels, parseCookieHeader, parseDesktopCallback, WORKSPACE_BASE } from './protocol.ts';
import type { LoomyCredential } from './auth.ts';
import { fetchMe, maskPhone, modelFetch, refreshLoomyCredential, setLogger, stableDeviceId, workspaceCall } from './auth.ts';

export { setLogger };

const CLIENT_ID = 'loomy-desktop';
const REDIRECT_URI = 'loomy-desktop://auth/callback';

function token(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** 官方只接受同源的授权地址；不校验就会把用户送去任意站点登录。 */
function checkAuthorizeUrl(raw: string): string {
  const url = new URL(raw);
  const base = new URL(WORKSPACE_BASE);
  if (url.protocol !== 'https:' || url.origin !== base.origin) throw new Error('登录服务返回的授权地址不可信');
  return url.href;
}

async function ask(asker: (prompt: LoginPrompt) => Promise<string>, prompt: LoginPrompt, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted?.();
  const answer = await asker(prompt);
  signal?.throwIfAborted?.();
  return String(answer ?? '').trim();
}

/** 用 cookie 拼出一份「还没换 session」的凭据。 */
function credentialOf(cookies: Record<string, string>, source: LoomyCredential['source']): LoomyCredential {
  return {
    cookies,
    userId: '',
    phone: '',
    session: '',
    expiresAt: 0,
    deviceId: stableDeviceId(),
    source,
  };
}

/**
 * 验活：cookie → 用户信息 → model session → 模型目录。
 * 四步缺一步就是「导入成功但什么都拉不到」，所以宁可在登录时就失败。
 */
async function activate(
  credential: LoomyCredential,
): Promise<{ credential: LoomyCredential; profile: { uid: string; username: string }; phone: string }> {
  if (Object.keys(credential.cookies).length === 0) throw new Error('没有解析出任何 cookie，请从浏览器复制完整的一整串');
  const me = await fetchMe(credential);
  const withSession = await refreshLoomyCredential({ ...credential, userId: me.uid });
  const response = await modelFetch(withSession, 'desktop/models');
  if (!response.ok) throw new Error(`cookie 用不了：模型目录返回 HTTP ${response.status}，请重新登录后再导出`);
  const doc = await response.json().catch(() => null);
  if (normalizeModels(doc).length === 0) throw new Error('cookie 用不了：这个账号看不到任何模型');
  return { credential: withSession, profile: { uid: me.uid, username: me.username }, phone: me.phone };
}

/** ③ 浏览器授权：请求 → 打开授权页 → 粘贴回调 → 换 token → 确认安装。 */
async function runDesktopAuthorize(
  asker: (prompt: LoginPrompt) => Promise<string>,
  options: { onUrl?: (url: string) => void; signal?: AbortSignal },
): Promise<{ credential: LoomyCredential; profile: { uid: string; username: string }; phone: string }> {
  const signal = options.signal;
  const verifier = token();
  const state = token();
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  const created = await workspaceCall('requests', {
    scope: 'desktop',
    method: 'POST',
    signal,
    body: {
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      state,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      deviceEvidence: { version: 1 },
      deviceId: stableDeviceId(),
    },
  });
  const requestId = String(created.data?.requestId ?? '');
  const authorizeUrl = String(created.data?.authorizeUrl ?? '');
  if (!requestId || !authorizeUrl) throw new Error('登录服务没有返回授权地址');

  if (typeof options.onUrl === 'function') options.onUrl(checkAuthorizeUrl(authorizeUrl));

  const pasted = await ask(asker, {
    id: 'callback',
    label: '在浏览器里完成登录，然后把跳转后的链接粘回来',
    placeholder: 'loomy-desktop://auth/callback?code=…&state=…&request_id=…',
    inputType: 'text',
    submitLabel: '完成登录',
  }, signal);
  const callback = parseDesktopCallback(pasted);
  if (callback.state !== state || callback.requestId !== requestId) {
    throw new Error('这条回调链接不属于当前这次登录（state 对不上），请重新发起');
  }

  const exchanged = await workspaceCall('token', {
    scope: 'desktop',
    method: 'POST',
    signal,
    cookies: created.cookies,
    body: { requestId, code: callback.code, codeVerifier: verifier, clientId: CLIENT_ID, redirectUri: REDIRECT_URI },
  });
  const completionToken = typeof exchanged.data?.completionToken === 'string' ? exchanged.data.completionToken : '';

  // 官方重试 3 次 × 500 ms，失败不致命：它只是「确认这台机器装好了」，不影响登录态。
  for (let attempt = 0; attempt < 3 && completionToken; attempt += 1) {
    try {
      await workspaceCall('complete', {
        scope: 'desktop',
        method: 'POST',
        signal,
        cookies: exchanged.cookies,
        body: { requestId, codeVerifier: verifier, completionToken },
      });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  return activate({ ...credentialOf(exchanged.cookies, 'desktop-authorize'), userId: '' });
}

/** ② 粘贴 cookie。 */
async function runCookieImport(
  asker: (prompt: LoginPrompt) => Promise<string>,
  options: { signal?: AbortSignal },
): Promise<{ credential: LoomyCredential; profile: { uid: string; username: string }; phone: string }> {
  const pasted = await ask(asker, {
    id: 'cookie',
    label: '粘贴 loomy.xunfei.cn 的 cookie',
    placeholder: '在浏览器 DevTools → Application → Cookies 里复制，形如 loomy_web_session=… ; 其它=…',
    inputType: 'text',
    submitLabel: '导入',
  }, options.signal);
  return activate(credentialOf(parseCookieHeader(pasted), 'cookie-import'));
}

/**
 * 跑一次登录。`onPrompt` 会先问「用哪种方式」，再问该方式需要的那一条输入。
 * `onUrl` 只在浏览器授权分支出现——前端拿到它要把已经开好的窗口导航过去。
 */
export async function runLoomyLogin(
  options: { onUrl?: (url: string) => void; onPrompt?: (prompt: LoginPrompt) => Promise<string>; signal?: AbortSignal } = {},
): Promise<LoginResult> {
  const asker = options.onPrompt;
  if (typeof asker !== 'function') {
    throw new Error('Loomy 登录需要表单交互（onPrompt），请通过网关账号页发起');
  }

  const method = await ask(asker, {
    id: 'method',
    label: '选择登录方式',
    options: [
      {
        value: 'desktop',
        label: '浏览器授权',
        hint: '用默认浏览器打开 Loomy 官网登录，登录完把跳转链接粘回来（需要能打开浏览器的设备）',
      },
      {
        value: 'cookie',
        label: '粘贴 cookie',
        hint: '从浏览器复制 loomy.xunfei.cn 的 cookie（网关跑在服务器上、本机没有浏览器时用这个）',
      },
    ],
    submitLabel: '下一步',
  }, options.signal);

  let result;
  if (method === 'desktop') result = await runDesktopAuthorize(asker, options);
  else if (method === 'cookie') result = await runCookieImport(asker, options);
  else throw new Error('没有选择登录方式');

  const { profile, credential, phone } = result;
  const label = profile.username || maskPhone(phone) || 'Loomy 账号';
  return {
    credential: { ...credential, phone },
    profile: { uid: profile.uid, username: profile.username },
    label,
  };
}