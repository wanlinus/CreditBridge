<script setup lang="ts">
/**
 * 账号页：**这一页只做管理动作**。
 *
 * 和概览的分工不动：概览回答「现在怎么样」，这里负责加号、验活、停用、换设备号、删除。
 * 所以这里不画趋势图、不重复余额明细——每行只留「够判断要不要动手」的两个数字（余额、今日），
 * 明细在账号详情页。
 *
 * ## 为什么按通道分组，而不是一张大表
 *
 * 「添加账号」这个动作发生在**通道**上（用户想的是「给 WorkBuddy 加一个号」），
 * 能加几个、能不能登录也是通道的能力。分组之后，添加按钮就落在它该在的地方，
 * 单账号通道加满时可以在同一行写清原因。
 *
 * ## 登录是这一页最复杂的部分
 *
 * 步骤：点「确认登录」→ **同步开一个空白窗**（借用户手势，否则弹窗被拦）→ 起任务 →
 * 轮询到授权链接 → 把链接填进那个窗口 → 后台等完成 → 刷新列表。
 * 细节和坑都在 `composables/useLoginTask.ts` 与 `LoginTaskPanel.vue` 的注释里。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { getAccounts, refreshAccountCredits, refreshChannelCredits, type CreditRefreshRow } from '@/api/accounts';
import { getChannels, looksOf } from '@/api/channels';
import { useAsync } from '@/composables/useAsync';
import { useFlash } from '@/composables/useFlash';
import { useLoginTask } from '@/composables/useLoginTask';
import { canAddAccount } from '@/utils/account';
import AccountRow from '@/components/AccountRow.vue';
import AddAccountPanel from '@/components/AddAccountPanel.vue';
import ChannelIcon from '@/components/ChannelIcon.vue';
import LoginTaskPanel from '@/components/LoginTaskPanel.vue';
import Toast from '@/components/Toast.vue';
import { errorText } from '@/utils/error';

const route = useRoute();
const router = useRouter();

const accountsState = useAsync(getAccounts);
const channelsState = useAsync(getChannels);

const accounts = computed(() => accountsState.data.value?.accounts ?? []);
const channelList = computed(() => accountsState.data.value?.channels ?? []);

/** 通道外观（图标 / 字母），只用来渲染，不参与任何判断。 */
const looks = computed(() => looksOf(channelsState.data.value?.channels));

/* ------------------------------ 主动刷新积分 ------------------------------ */

/**
 * 手动刷新拿回来的余额，按账号 id 覆盖到那几行上。
 *
 * **不整页重拉**：`useAsync` 的 `data` 是 `shallowRef`，重拉会把整棵树换掉——正展开的
 * 「更多」菜单、正在改的名字全被打断。只有这几个数字变了，就只换这几个数字。
 *
 * 覆盖而不是就地改：`shallowRef` 下就地改嵌套字段不会触发重渲染（改了也白改）。
 */
const creditPatch = ref<Record<string, CreditRefreshRow>>({});

/** 正在查的账号 / 通道。按钮据此禁用，避免连点把上游打满。 */
const refreshingAccounts = ref<Record<string, boolean>>({});
const refreshingChannels = ref<Record<string, boolean>>({});

const { flash, say } = useFlash({ duration: 6000 });

/** 按注册表顺序分组，每行带上所属通道的能力位 + 手动刷新回来的余额覆盖。 */
const selected = ref('');
const query = ref('');
const groups = computed(() => {
  const term = query.value.trim().toLowerCase();
  const byChannel = new Map<string, typeof accounts.value>();
  for (const account of accounts.value) {
    if (term && ![account.label, account.id].some(value => value?.toLowerCase().includes(term))) continue;
    const rows = byChannel.get(account.channelId);
    if (rows) rows.push(account);
    else byChannel.set(account.channelId, [account]);
  }
  return channelList.value.map(channel => ({
    channel,
    rows: (byChannel.get(channel.id) ?? []).sort((a, b) => a.seq - b.seq)
      .map(account => ({ ...account, ...creditPatch.value[account.id] })),
  }));
});
const shownGroups = computed(() => groups.value.filter(group =>
  (!selected.value || selected.value === group.channel.id) && (!query.value.trim() || group.rows.length),
));

/**
 * 把一次刷新结果落进界面，并**如实报告失败**。
 *
 * 成功 → 右上角浮层（6 秒消失，不占版面）；失败 → 页内那条要人点「知道了」的错误条。
 * 两者分开是有意的：会自己消失的提示不能用来承载「这件事没成功」。
 */
function applyCredits(credits: Record<string, CreditRefreshRow>): void {
  const next = { ...creditPatch.value };
  const failures: string[] = [];
  let okCount = 0;
  for (const [id, row] of Object.entries(credits)) {
    next[id] = row;
    if (row.error) failures.push(`${id}：${row.error}`);
    else okCount += 1;
  }
  creditPatch.value = next;
  if (failures.length > 0) actionError.value = failures.join('；');
  if (okCount > 0) say(`已向上游确认 ${okCount} 个账号的积分`, 'ok');
}

async function refreshCreditsOfAccount(accountId: string): Promise<void> {
  if (refreshingAccounts.value[accountId]) return;
  refreshingAccounts.value = { ...refreshingAccounts.value, [accountId]: true };
  try {
    applyCredits((await refreshAccountCredits(accountId)).credits);
  } catch (error: any) {
    actionError.value = error?.message || String(error);
  } finally {
    refreshingAccounts.value = { ...refreshingAccounts.value, [accountId]: false };
  }
}

async function refreshCreditsOfChannel(channelId: string): Promise<void> {
  if (refreshingChannels.value[channelId]) return;
  refreshingChannels.value = { ...refreshingChannels.value, [channelId]: true };
  try {
    applyCredits((await refreshChannelCredits(channelId)).credits);
  } catch (error: any) {
    actionError.value = error?.message || String(error);
  } finally {
    refreshingChannels.value = { ...refreshingChannels.value, [channelId]: false };
  }
}

const adding = ref<string | null>(null);
const addError = ref<string | null>(null);

function openAdd(channelId = ''): void {
  addError.value = null;
  adding.value = channelId;
}
const actionError = ref<string | null>(null);

let pendingWindow: Window | null = null;
let openWhenReady = false;

function closeUnusedWindow(): void {
  if (pendingWindow && !pendingWindow.closed) {
    try {
      pendingWindow.close();
    } catch {
      // 有些浏览器不允许脚本关闭自己打开的窗口；关不掉就算了，别抛。
    }
  }
  pendingWindow = null;
  openWhenReady = false;
}

onBeforeUnmount(closeUnusedWindow);

const login = useLoginTask({
  onFirstUrl: (url) => {
    const win = pendingWindow;
    if (openWhenReady) {
      openWhenReady = false;
      if (navigator.userActivation?.isActive) window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (!win || win.closed) return; // 被拦了：面板里始终有链接，不用额外提示。
    try {
      win.location.href = url;
      pendingWindow = null;
    } catch {
      // 跨源赋值失败极少数情况下会抛（浏览器策略）。链接仍然在面板上。
    }
  },
  onSettled: (settled) => {
    closeUnusedWindow();
    // 任务结束了，地址栏不该再带着它——否则刷新会恢复一个已经结束的任务面板。
    clearTaskQuery();
    if (settled.state === 'done') {
      query.value = '';
      void accountsState.refresh();
    }
  },
});

const task = computed(() => login.task.value);
const taskError = computed(() => login.error.value);

const channelLabel = computed(() => {
  const want = task.value?.channelId ?? '';
  return channelList.value.find((channel) => channel.id === want)?.label ?? want;
});

function clearTaskQuery(): void {
  const query = { ...route.query };
  delete query.channel;
  delete query.task;
  void router.replace({ query });
}

function rememberTask(channelId: string, taskId: string): void {
  void router.replace({ query: { ...route.query, channel: channelId, task: taskId } });
}

/**
 * 起一次登录。
 *
 * `window.open` 必须在 `await` 之前调用——它是用户点击的直接下游，浏览器才认这个手势。
 * 打开失败（返回 null）也要继续：面板里会给出手动链接。
 */
async function startLogin(channelId: string): Promise<void> {
  if (login.busy.value) return;
  addError.value = null;
  actionError.value = null;

  const channel = channelList.value.find((item) => item.id === channelId);
  openWhenReady = channel?.opensWindow === false;
  if (!openWhenReady) pendingWindow = window.open('about:blank', '_blank');

  try {
    const created = await login.start(channelId);
    if (adding.value !== null && selected.value) selected.value = channelId;
    adding.value = null;
    if (created.state === 'running') rememberTask(channelId, created.taskId);
  } catch (error) {
    closeUnusedWindow();
    if (adding.value !== null) {
      addError.value = errorText(error);
      login.reset();
    } else {
      actionError.value = errorText(error);
    }
  }
}

function closeTask(): void {
  closeUnusedWindow();
  login.reset();
  clearTaskQuery();
}

/** 标题条上要不要显示「+ 添加」。规则和「添加账号」面板共用一份。 */
function canAdd(channelId: string): boolean {
  const channel = channelList.value.find((item) => item.id === channelId);
  return channel ? canAddAccount(channel, accounts.value) : false;
}

/**
 * 通道报给上游的版本号，拼成一行给人看。
 *
 * 各家字段名和个数都不同（WorkBuddy 三个、Qoder 一个），所以**只列实际有的**，
 * 不补空值——`channelVersion: —` 会让人以为「这个字段读失败」。
 * `clientVersion` 排最前：它是换令牌的门禁字段，排查「客户端太旧」先看它。
 */
function versionText(channel: { identity?: Record<string, string> }): string {
  const identity = channel.identity ?? {};
  const order = ['clientVersion', 'channelVersion', 'ideVersion', 'appVersion'];
  const keys = [...order.filter((key) => identity[key]), ...Object.keys(identity).filter((key) => !order.includes(key))];
  if (keys.length === 0) return '';
  // 只有一个字段时省略字段名（`0.5.18` 比 `clientVersion 0.5.18` 好读）。
  if (keys.length === 1) return identity[keys[0]];
  return keys.map((key) => `${key.replace(/Version$/, '')} ${identity[key]}`).join(' · ');
}


/**
 * 页面级错误条。
 *
 * **有任务面板时不重复显示 `login.error`**：回填失败这类错误已经在面板里出现一次，
 * 上面再挂一条一模一样的只会让人以为出了两件事。没有面板时（比如从地址栏恢复任务
 * 却发现网关重启过）它必须出现在这里，否则用户看不到任何反馈。
 */
const error = computed(
  () =>
    actionError.value
    || (task.value ? null : login.error.value)
    || accountsState.error.value
    || channelsState.error.value,
);
const loading = computed(() => accountsState.loading.value);

function dismissError(): void {
  actionError.value = null;
  // 没有任务面板时，这条错误是从地址栏恢复任务失败留下的——顺手把那段 query 抹掉，
  // 否则刷新一次它又回来了。
  if (!task.value) {
    login.reset();
    clearTaskQuery();
  }
}

function refresh(): void {
  void accountsState.refresh();
  void channelsState.refresh();
}

function onAccountChanged(): void {
  void accountsState.refresh();
}

onMounted(() => {
  // 地址栏里带着任务句柄 = 刷新前正在登录，接上它。网关侧的任务不因浏览器刷新而消失。
  const channel = typeof route.query.channel === 'string' ? route.query.channel : '';
  const taskId = typeof route.query.task === 'string' ? route.query.task : '';
  if (channel && taskId) void login.resume(channel, taskId);
});
</script>

<template>
  <div>
    <p v-if="error" class="alert bad">
      <span>{{ error }}</span>
      <button type="button" class="btn sm" @click="dismissError">知道了</button>
    </p>

    <!--
      手动刷新积分的**成功**回执走右上角浮层（不占版面、不推内容）。
      失败不走浮层而是回到上面那条 `error`：要人读、要点「知道了」，6 秒就消失会漏掉。
    -->
    <Toast v-if="flash" :text="flash.text" :tone="flash.tone" />

    <Teleport defer to="#page-actions">
      <input v-model="query" type="search" class="search" placeholder="搜索账号名称或 ID" aria-label="搜索账号" />
      <button type="button" class="btn" :disabled="loading" @click="refresh">
        {{ loading ? '读取中…' : '刷新' }}
      </button>
      <button type="button" class="btn primary" aria-haspopup="dialog" :disabled="!accountsState.data.value || login.busy.value" @click="openAdd(selected)">
        + 添加账号
      </button>
    </Teleport>

    <AddAccountPanel
      v-if="adding !== null"
      :initial-channel="adding"
      :busy="login.busy.value"
      :error="addError"
      :channels="channelList"
      :accounts="accounts"
      :look="looks"
      @start="startLogin"
      @close="adding = null"
    />

    <LoginTaskPanel
      v-if="task"
      :task="task"
      :urls="login.urls.value"
      :error="taskError"
      :busy="login.busy.value"
      :channel-label="channelLabel"
      @answer="login.answer($event)"
      @cancel="login.cancel()"
      @close="closeTask"
    />

    <div class="filters" role="group" aria-label="按通道筛选">
      <button :aria-pressed="!selected" @click="selected = ''">全部 {{ groups.reduce((sum, group) => sum + group.rows.length, 0) }}</button>
      <button v-for="{ channel, rows } in groups" :key="channel.id"
        :aria-pressed="selected === channel.id" @click="selected = channel.id">
        {{ channel.label }} {{ rows.length }}
      </button>
    </div>
    <p v-if="query.trim() && !shownGroups.length" class="empty">未找到账号 <button class="btn sm" @click="query = ''">清除搜索</button></p>
    <section v-for="group in shownGroups" :key="group.channel.id" class="card">
      <div class="title">
        <ChannelIcon
          :icon="looks(group.channel.id, group.channel.label).icon"
          :letter="looks(group.channel.id, group.channel.label).letter"
          :size="21"
          :alt="group.channel.label"
        />
        <span :title="versionText(group.channel)">{{ group.channel.label }}</span>

        <span
          v-if="versionText(group.channel)"
          class="version"
          :title="`报给上游的客户端版本号：${versionText(group.channel)}`"
        >{{ versionText(group.channel) }}</span>
        <span v-if="!group.channel.multiAccount" class="muted small">单账号通道</span>
        <span v-if="!group.channel.canLogin" class="muted small">· 不支持自助登录</span>
        <span class="grow" />
        <!--
          通道级「刷新积分」：把这个通道下所有号一起问一遍（后端并发，各自记错）。
          一行一个号的通道它也照常出现——少点一次是一次。
        -->
        <button
          v-if="group.rows.length > 0"
          type="button"
          class="btn ghost sm"
          :disabled="refreshingChannels[group.channel.id]"
          :title="`去上游读一次 ${group.channel.label} 全部账号的积分`"
          @click="refreshCreditsOfChannel(group.channel.id)"
        >
          {{ refreshingChannels[group.channel.id] ? '查询中…' : '刷新积分' }}
        </button>
        <button
          v-if="group.channel.canLogin && canAdd(group.channel.id)"
          type="button"
          class="btn sm"
          aria-haspopup="dialog"
          :disabled="login.busy.value"
          @click="openAdd(group.channel.id)"
        >
          + 添加
        </button>
      </div>

      <div v-if="group.rows.length" class="body flush">
        <AccountRow
          v-for="account in group.rows"
          :key="account.id"
          :account="account"
          :channel="group.channel"
          :refreshing="refreshingAccounts[account.id]"
          @changed="onAccountChanged"
          @login="startLogin(group.channel.id)"
          @refresh="refreshCreditsOfAccount(account.id)"
        />
      </div>
    </section>


  </div>
</template>

<style scoped>
.alert span { flex: 1; overflow-wrap: anywhere; }
.filters { margin-bottom: 10px; gap: 4px; }
.filters button { padding: 5px 10px; }
.card { margin-bottom: 10px; border-radius: 8px; }
.card > .title {
  padding: 7px 14px;
  gap: 8px;
  font-size: 14px;
  background: #f9fbfe;
}
.title:only-child { border-bottom: 0; }
.version {
  color: var(--muted);
  font-size: 11px;
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: min(28vw, 40ch);
}
@media (min-width: 601px) {
  .title .btn { padding: 3px 9px; }
}
@media (max-width: 600px) {
  .filters { flex-wrap: nowrap; overflow-x: auto; padding-bottom: 3px; }
  .filters button { white-space: nowrap; min-height: 34px; }
  .card > .title { padding: 6px 10px; gap: 5px; }
  .version { display: none; }
}
</style>
