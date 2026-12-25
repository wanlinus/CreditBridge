// Loomy 2.0.2 协议层：只测纯函数，不起服务、不发网络请求。
//
// 钉的是「不报错只错数字」那一类：字段读到上一层、协议过滤放在继承上限之后、
// cookie 删除被忽略、余额读成 `balance` 少四成——这些都能过类型检查。
// 协议事实见 `private/docs/protocols/loomy-2.0.md`。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, section, done } from './_helpers.mjs';

const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-loomy-'));
process.env.QB_DATA_DIR = tempData;

const {
  applySetCookies,
  formatCookieHeader,
  parseCookieHeader,
  parseDesktopCallback,
  normalizeModels,
  normalizeSummary,
  todayUsedOf,
  traceparent,
  apiFailed,
  deviceIdOf,
} = await import('../src/channels/loomy/protocol.ts');

section('1. cookie');

check('整串 Cookie 头', parseCookieHeader('loomy_web_session=abc; other=1'), { loomy_web_session: 'abc', other: '1' });
check(
  '带属性的整段落盘只留名值',
  parseCookieHeader('loomy_web_session=abc; Path=/; HttpOnly; SameSite=Lax'),
  { loomy_web_session: 'abc' },
);
check('空串', parseCookieHeader('   '), {});
check('丢弃没有等号的片段', parseCookieHeader('junk; a=1'), { a: '1' });

check('格式化', formatCookieHeader({ a: '1', b: '2' }), 'a=1; b=2');
check('空罐', formatCookieHeader(undefined), '');

check(
  'Max-Age=0 视为删除',
  applySetCookies({ a: '1', b: '2' }, ['a=; Max-Age=0; Path=/']),
  { b: '2' },
);
const past = new Date(Date.now() - 60_000).toUTCString();
check('过期 Expires 视为删除', applySetCookies({ a: '1' }, [`a=x; Expires=${past}`]), {});
check('新 cookie 合并', applySetCookies({ a: '1' }, ['b=2; Path=/; HttpOnly']), { a: '1', b: '2' });

section('2. 深链回调');

check(
  '正常回调',
  parseDesktopCallback('loomy-desktop://auth/callback?code=c1&state=s1&request_id=r1'),
  { code: 'c1', state: 's1', requestId: 'r1' },
);
check(
  '带引号和换行也能解析',
  parseDesktopCallback('  "loomy-desktop://auth/callback?code=c&state=s&request_id=r"\n'),
  { code: 'c', state: 's', requestId: 'r' },
);
const badCallback = (() => {
  try {
    parseDesktopCallback('https://loomy.xunfei.cn/auth/desktop/authorize?request_id=r');
    return 'no-throw';
  } catch (error) {
    return 'throw';
  }
})();
check('不是回调地址要拒绝', badCallback, 'throw');
const missingState = (() => {
  try {
    parseDesktopCallback('loomy-desktop://auth/callback?code=c&request_id=r');
    return 'no-throw';
  } catch (error) {
    return 'throw';
  }
})();
check('缺 state 要拒绝', missingState, 'throw');

section('3. 模型目录');

const catalog = {
  code: '000000',
  data: [
    { id: 'm1', name: '模型一', protocol: 'openai', contextWindow: 200000, outputTokenLimit: 8000, capabilities: { reasoning: true, input_modalities: ['text', 'image'] } },
    { id: 'm2', protocol: 'openai_chat' },
    { id: 'm3', protocol: 'anthropic_messages', contextWindow: 999, outputTokenLimit: 999 },
    { id: 'm4', protocol: 'openai', name: '图片', type: 'image', capabilities: { vision: true } },
  ],
};
const models = normalizeModels(catalog, { protocol: 'openai' });
check('只收 openai 系', models.map((model) => model.id), ['m1', 'm2', 'm4']);
check('name 兜底成 id', models[1].name, 'm2');
check('capabilities.reasoning 被读出来', models[0].reasoning, true);
check('input 含 image', models[0].input, ['text', 'image']);
check('vision 作为兜底', models[2].input, ['text', 'image']);
check('图片模型 output 不带 text', models[2].output, ['image']);
const chatLimits = models.filter((model) => model.output.includes('text'));
check('缺 limit 的对话模型继承最小值', chatLimits.map((model) => model.contextLength), [200000, 200000]);
check('最大输出继承', chatLimits[1].maxOutput, 8000);

check(
  'token_pricing 只认完整字段',
  normalizeModels({
    data: [{ id: 'p1', token_pricing: { input_points_per_million_tokens: 1, output_points_per_million_tokens: 2, cached_input_points_per_million_tokens: 0.1, rounding: 'ceil_per_request' } }],
  })[0].pricing,
  { input: 1, output: 2, cached: 0.1, rounding: 'ceil_per_request' },
);
check('pricing 缺字段就当没有', normalizeModels({ data: [{ id: 'p2', token_pricing: { input_points_per_million_tokens: 1 } }] })[0].pricing, null);

const filteredInherit = normalizeModels({
  data: [
    { id: 'big', protocol: 'openai', contextWindow: 64000 },
    { id: 'small', protocol: 'openai' },
    { id: 'claude', protocol: 'anthropic_messages', contextWindow: 1000 },
  ],
}, { protocol: 'openai' });
check('协议过滤发生在继承之前（不被 claude 拉低）', filteredInherit.map((model) => model.contextLength), [64000, 64000]);

check('裸数组也认', normalizeModels([{ id: 'only' }]).length, 1);
check('重复 id 去重', normalizeModels([{ id: 'x' }, { id: 'x' }]).length, 1);

section('4. 余额');

check(
  '个人：permanent + daily',
  normalizeSummary({ permanent: 5000, daily: 3595 }),
  { totalRemain: 8595, permanent: 5000, daily: 3595, team: null, dailyCheckIn: null },
);
check(
  '个人：availableBalance 优先',
  normalizeSummary({ permanent: 5500, daily: 3595, availableBalance: 9095 }).totalRemain,
  9095,
);
check(
  '个人：旧字段兜底（形状变化时少瞎一轮）',
  normalizeSummary({ balance: 5500, dailyBalance: 3595 }).totalRemain,
  9095,
);
const team = normalizeSummary({
  currentBalance: 120,
  dailyLimitEnabled: true,
  dailyLimitPoints: 500,
  dailyConsumedPoints: 80,
  dailyRemainingPoints: 420,
  timezone: 'Asia/Shanghai',
});
check('团队：余额取 currentBalance', team.totalRemain, 120);
check('团队：限额字段', [team.team?.dailyLimitEnabled, team.team?.dailyLimitPoints, team.team?.dailyConsumedPoints], [true, 500, 80]);
check(
  '签到状态被读出来',
  normalizeSummary({ permanent: 1, daily: 2, dailyCheckIn: { status: 'available', amount: 200, businessDate: '2026-12-16', resetsAt: '2026-12-17T00:00:00+08:00' } }).dailyCheckIn,
  { status: 'available', amount: 200, businessDate: '2026-12-16', resetsAt: '2026-12-17T00:00:00+08:00' },
);
check(
  '非法签到状态丢掉而不是瞎猜',
  normalizeSummary({ permanent: 1, daily: 2, dailyCheckIn: { status: 'unknown', amount: 200, businessDate: '2026-12-16', resetsAt: 'x' } }).dailyCheckIn,
  null,
);

check('今日已用取 current', todayUsedOf({ today: '2026-12-16', current: 37 }), 37);
check('今日已用缺失就是 null（不是 0）', todayUsedOf({ today: '2026-12-16' }), null);
check('今日已用 0 如实记 0', todayUsedOf({ current: 0 }), 0);

section('5. 报文格式');

check('traceparent 合规', /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(traceparent()), true);
check('traceparent 每次都不同', traceparent() === traceparent(), false);
check('设备 id 合规', /^desktop-machine-[0-9a-f]{32}$/.test(deviceIdOf('seed')), true);
check('设备 id 稳定', deviceIdOf('seed'), deviceIdOf('seed'));

check('code=000000 算成功', apiFailed({ code: '000000' }), false);
check('HTTP 200 但 code=100002 也算失败', apiFailed({ code: '100002', desc: '缺少 token' }), true);
check('没有 code 的裸对象算成功', apiFailed({ data: [] }), false);

section('6. 版本号（库里可能还留着旧协议的抓取值）');

const { loomyChannel } = await import('../src/channels/loomy/index.ts');
const { capabilitiesOf } = await import('../src/core/channel-info.ts');
check('选择登录方式前不开空白页', capabilitiesOf(loomyChannel).opensWindow, false);
// 解构会把值拷一份；要读实时值必须走命名空间（`configure()` 之后才注入）。
const authModule = await import('../src/channels/loomy/auth.ts');
const fakeConfig = { host: '127.0.0.1', port: 7801, defaultContextWindow: 200000, defaultMaxTokens: 8000, verbose: false, checkinTime: '10:05' };
loomyChannel.identity.clientVersion = '0.9.39';
loomyChannel.configure({ log: () => {}, config: fakeConfig });
check('旧缓存被抬回兜底', loomyChannel.identity.clientVersion, '2.0.2');
check('抬回后的值进了请求头', authModule.CLIENT_VERSION, '2.0.2');
loomyChannel.identity.clientVersion = '2.3.1';
loomyChannel.configure({ log: () => {}, config: fakeConfig });
check('比兜底新就保留', loomyChannel.identity.clientVersion, '2.3.1');

const { closeDb } = await import('../src/shared/db.ts');
closeDb();
fs.rmSync(tempData, { recursive: true, force: true });
done();
