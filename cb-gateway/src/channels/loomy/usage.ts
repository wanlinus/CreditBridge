// Loomy 额度（积分余额）。2.0.2 挪到工作区接口，cookie 认证：
//   `auth/points-summary` → 个人 `{permanent, daily, dailyCheckIn}` / 团队另一套字段
//   `points/usage?timezone=Asia/Shanghai` → `current` 就是「今日已用」
// **字段改名是硬伤**：只读 `balance` 会少显示四成且不报错（0.9.39 踩过 5500 vs 9095）。
// 没有「总额度」概念，`limit` 留 `null`；每日池 0 点重置，所以「累计已用」不成立。

import type { Account, Credits, UsagePackage } from '../../types.ts';
import { usableCredential } from '../../core/accounts.ts';
import { normalizeSummary, todayUsedOf } from './protocol.ts';
import { refreshLoomyCredential, workspaceCall } from './auth.ts';

const SESSION_SKEW_MS = 30_000;
/** 官方固定北京时间算「今天」，不看系统时区。容器里 `TZ=UTC` 时按本地算会差一天。 */
const TIMEZONE = 'Asia/Shanghai';

let logSink: any = null;
export function setUsageLogger(fn: any) {
  logSink = fn;
}
function log(...args: unknown[]) {
  if (logSink) logSink(`[loomy-usage] ${args.join(' ')}`);
}

export async function getCredits(account: Account): Promise<Credits> {
  const credential = await usableCredential(account, refreshLoomyCredential, { skewMs: SESSION_SKEW_MS });
  const summaryReply = await workspaceCall('auth/points-summary', { cookies: credential.cookies });
  const summary = normalizeSummary(summaryReply.data);

  let used: number | null = null;
  if (summary.team) {
    // 限额关掉时 `dailyConsumedPoints` 才是真正的「今天花了多少」，不能跟着一起丢。
    used = summary.team.dailyConsumedPoints;
  } else {
    // 今日已用单开一个请求。拿不到就不给这一行（`packages` 是可选的），
    // 而不是写 `used: 0`——「不知道」和「今天没花」在界面上长得一样，数字却是错的。
    try {
      const usage = await workspaceCall(`points/usage?timezone=${TIMEZONE}`, { cookies: credential.cookies });
      used = todayUsedOf(usage.data);
    } catch (error: any) {
      log(`${account.id} 今日已用拉取失败（不影响余额）：${error?.message || error}`);
    }
  }

  const packages: UsagePackage[] = [];
  if (summary.team && used !== null) {
    const limit = summary.team.dailyLimitEnabled ? summary.team.dailyLimitPoints : null;
    packages.push({ name: '团队每日额度', limit, used, expireAt: null });
  } else if (!summary.team && used !== null) {    packages.push({ name: '今日积分', limit: null, used, expireAt: null });
  }

  const daily = summary.dailyCheckIn
    ? { status: summary.dailyCheckIn.status, amount: summary.dailyCheckIn.amount, businessDate: summary.dailyCheckIn.businessDate, resetsAt: summary.dailyCheckIn.resetsAt }
    : null;

  log(
    `${account.id} 可用 ${summary.totalRemain}` +
      (summary.team ? `（团队 ${summary.team.currentBalance}）` : `（长期 ${summary.permanent} + 当日 ${summary.daily}）`) +
      `，今日已用 ${used ?? '—'}`,
  );

  return {
    provider: account.channelId,
    supported: true,
    totalRemain: summary.totalRemain,
    // 拿不到「今日已用」时整段不给：宁缺一行，也不写一个看着像真的 0。
    ...(packages.length > 0 ? { packages } : {}),
    // 只读展示：领不领是客户端的事（要过极验 + 设备令牌），网关不代领。
    dailyCheckIn: daily,
    account: {
      uid: credential.userId || account.profile?.uid,
      username: account.profile?.username || '',
      domain: 'loomy.xunfei.cn',
      tokenExpiresAt: credential.expiresAt ? new Date(credential.expiresAt).toISOString() : null,
      source: credential.source,
    },
  };
}