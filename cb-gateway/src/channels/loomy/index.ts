// Loomy 通道：讯飞 Loomy 2.0.2 桌面端的协议适配器。纯 HTTP。
// 两套认证：`loomy.xunfei.cn/api/workspace/*` 用 cookie（账号、积分、登录），
// `loomyad.xunfei.cn/api/v1/*` 用 cookie 换来的短时 session（对话、模型）。
// 登录是「浏览器授权 + 粘贴回调」或「粘贴 cookie」，都靠 `onPrompt` 跟用户要一条输入。
// 多账号每个号一套 cookie + session，模型 id 前半段 `lo-1` 区分。

import type { AppConfig } from '../../types.ts';
import { usableCredential } from '../../core/accounts.ts';
import { defineChannel } from '../types.ts';
import { configureIdentity, fetchIdentity as fetchLatestVersion, fetchMe, logoutSession, refreshLoomyCredential, setLogger } from './auth.ts';
import { runLoomyLogin } from './login.ts';
import { buildModelList, catalog } from './models.ts';
import { chatLoomy, setUpstreamLogger } from './upstream.ts';
import { getCredits, setUsageLogger } from './usage.ts';

let config!: AppConfig;

const CHANNEL_ID = 'loomy';
const SESSION_SKEW_MS = 30_000;

/** 代码兜底版本。**只在库里的值比它还旧时用它**：升级当天库里可能还留着旧协议的抓取结果（0.9.39），
 * 报出去会被上游当成「客户端太旧」。比它新就用库里的。 */
const FALLBACK_VERSION = '2.0.2';

function versionRank(version: string): number[] {
  return version.split(/[.+-]/).slice(0, 3).map((part) => Number(part) || 0);
}

/** `a` 比 `b` 新（或相同）返回 true。 */
function atLeast(a: string, b: string): boolean {
  const left = versionRank(a);
  const right = versionRank(b);
  for (let index = 0; index < 3; index += 1) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) > (right[index] ?? 0);
  }
  return true;
}

export const loomyChannel = defineChannel({
  id: CHANNEL_ID,
  idPrefix: 'lo',
  label: 'Loomy',

  /**
   * `url`：授权页要借点击手势先开好窗（否则被弹窗拦截）。选「粘贴 cookie」分支时
   * 那个空窗没人用，前端在任务收尾时会自己关掉。
   */
  loginMode: 'url',

  // 官方 2.0.2 报的是 `X-Loomy-Client: loomy-desktop/<version>`；这个值由 `fetchIdentity()` 每天跟新。
  identity: {
    clientVersion: FALLBACK_VERSION,
  },

  /** 更新源是 `desktop/release`（匿名可用）；`latest.yml` 会滞后一个版本，别用它。 */
  async fetchIdentity() {
    return { clientVersion: await fetchLatestVersion() };
  },

  configure({ log, config: next }) {
    config = next;
    // 启动时 `applyCachedIdentities()` 可能刚把库里的旧值（0.9.39）盖上来；旧值报给上游等于冒充老客户端，
    // 所以就地抬回兜底值——`identity` 本身也改，否则 `/api/health` 会和实际发出去的头不一致。
    if (!atLeast(loomyChannel.identity.clientVersion, FALLBACK_VERSION)) {
      log(`loomy 库里的版本 ${loomyChannel.identity.clientVersion} 比兜底还旧，改用 ${FALLBACK_VERSION}`);
      loomyChannel.identity.clientVersion = FALLBACK_VERSION;
    }
    // 必须在其它模块发请求之前注入：头里用它拼 `loomy-desktop/<version>`。
    configureIdentity(loomyChannel.identity.clientVersion);
    setLogger(log);
    setUpstreamLogger(log);
    setUsageLogger(log);
  },

  async modelsOf(account) {
    return buildModelList(account, config.defaultContextWindow, config.defaultMaxTokens);
  },

  async catalogOf(account) {
    return catalog(account, config.defaultMaxTokens);
  },

  async creditsOf(account) {
    return getCredits(account);
  },

  /** 凭据还能不能用：读一次当前用户（最轻的 cookie 域接口）。 */
  async probe(account) {
    const credential = await usableCredential(account, refreshLoomyCredential, { skewMs: SESSION_SKEW_MS });
    const me = await fetchMe(credential);
    return { uid: me.uid, username: me.username };
  },

  async login(options) {
    return runLoomyLogin({ onUrl: options?.onUrl, onPrompt: options?.onPrompt, signal: options?.signal });
  },

  async logoutOf(account) {
    await logoutSession(account.credential);
  },

  async chatAs(account, request) {
    return chatLoomy(account, request);
  },
});