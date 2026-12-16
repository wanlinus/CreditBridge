// 统一的登录入口：`npm run login -- <通道 id>`。登录是交互式的（开浏览器、等人操作，最长 5 分钟），
// 网关那边做成「后台任务 + 前端轮询」，这里是阻塞式的一次性 CLI。哪个通道支持自助登录看它有没有实现 `Channel.login`。
// 和网关里那条路走同一个出口（`materializeAccount`）：凭据落成哪个账号、要不要复用已有的号，两边必须一致。

import { channelById, channels } from './channels/index.ts';
import { loadAccounts } from './core/accounts.ts';
import { materializeAccount } from './core/login-tasks.ts';
import { configureLogger } from './logger.ts';

configureLogger({ verbose: false });
loadAccounts();

const id = process.argv[2];
const channel = id ? channelById(id) : channels.find((entry) => typeof entry.login === 'function');

if (!channel) {
  console.error(`未知通道：${id}。可选：${channels.map((entry) => entry.id).join(', ')}`);
  process.exit(1);
}

if (typeof channel.login !== 'function') {
  console.error(`通道 ${channel.id} 不支持自助登录——它只能靠对应的桌面客户端登录一次。`);
  process.exit(1);
}

// 登录流程里会用到通道自己的日志出口（版本号、上游返回的提示），先接上。
channel.configure?.({ log: console.log, config: (await import('./config.ts')).config });

console.log(`开始登录通道：${channel.id}（${channel.label}）`);

// 表单式登录（Loomy 选登录方式 / 粘贴 cookie）用终端读输入兜底；带 `options` 的提示会把选项列出来，
// 输入序号或值都行。URL 式登录也顺手把授权链接打到屏幕上（CLI 里没法开窗口）。
const readline = (await import('node:readline')).createInterface({ input: process.stdin, output: process.stdout });
const onPrompt = (prompt: any) =>
  new Promise<string>((resolve) => {
    const options = Array.isArray(prompt.options) ? prompt.options : [];
    options.forEach((option: any, index: number) =>
      console.log(`  ${index + 1}. ${option.label}${option.hint ? ` —— ${option.hint}` : ''}`),
    );
    readline.question(`${prompt.label}：`, (answer: string) => {
      const picked = options[Number(answer) - 1];
      resolve(picked ? picked.value : answer);
    });
  });

const result = await channel.login({
  onPrompt,
  onUrl: (url: string) => console.log(`\n请在浏览器里打开这个地址完成授权：\n${url}`),
});
readline.close();
const account = materializeAccount(channel, result);

if (!account) {
  console.error('\n登录拿到了凭据，但没能落成账号。请检查 data/ 的写权限（账号现在存在 gateway.db 里）。');
  process.exit(1);
}
console.log('\n账号已更新');
console.log('  账号 id  : ' + account.id);
console.log('  显示名   : ' + account.label);
console.log('  上游账号 : ' + (account.profile?.username || account.profile?.uid || '(未知)'));
console.log('\n重启网关（或在管理台刷新）后生效。');
