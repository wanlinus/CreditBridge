<script setup lang="ts">
/**
 * 签到。
 *
 * ## 这一页的重点是「谁没签上」
 *
 * 自动调度每天在 `config.checkinTime` 跑一次，成功时没人会来看这一页。所以列表的
 * 排序和视觉都该让**失败**先跳出来：失败行带原因，成功的行信息最简。
 *
 * 「来源」列区分自动和手动——排查时第一个要问的就是「这是它自己签的，还是有人点的」。
 */
import { computed, ref } from 'vue';

import { checkinAll, getCheckinLog, type CheckinLogEntry } from '@/api/checkin';
import { useAsync } from '@/composables/useAsync';
import { useFlash } from '@/composables/useFlash';
import { fmtNum, fmtTime } from '@/utils/format';
import CardPanel from '@/components/CardPanel.vue';
import CheckinBadge from '@/components/CheckinBadge.vue';

import { errorText } from '@/utils/error';

const state = useAsync(getCheckinLog);
const busy = ref(false);
// 签到结果要比其它提示留久一点：它可能是一句「0 个成功，2 个失败」。
const { flash, say } = useFlash({ duration: 6000 });

const entries = computed<CheckinLogEntry[]>(() => state.data.value?.entries ?? []);
const names = computed(() => state.data.value?.accountNames ?? {});

const onlyErrors = ref(false);
const failures = computed(() => entries.value.filter(entry => entry.status === 'error'));
const query = ref('');
const visible = computed(() => {
  const list = onlyErrors.value ? failures.value : entries.value;
  const term = query.value.trim().toLowerCase();
  return term ? list.filter(entry => [entry.account, accountName(entry.account), entry.message]
    .some(value => value?.toLowerCase().includes(term))) : list;
});

/** 一键签到：不重试、不跳过已签的——手动点就要看到每个号此刻的真实结果。 */
async function runAll(): Promise<void> {
  busy.value = true;
  try {
    const result = await checkinAll();
    void state.refresh();
    say(
      result.results.length === 0
        ? '没有可签到的账号（都未就绪或不支持签到）'
        : result.failCount === 0
          ? `已签完 ${result.okCount} 个账号`
          : `${result.okCount} 个成功，${result.failCount} 个失败——看下面标红的那几行`,
      result.failCount === 0 ? 'ok' : 'bad',
    );
  } catch (error) {
    say(errorText(error), 'bad');
  } finally {
    busy.value = false;
  }
}

function accountName(id: string): string {
  return names.value[id] ?? id;
}
</script>

<template>
  <div>
    <p v-if="state.error.value" class="alert bad">{{ state.error.value }}</p>

    <Teleport defer to="#page-actions">
      <input v-model="query" class="search" type="search" placeholder="搜索账号或签到消息" aria-label="搜索签到记录" />
      <button type="button" class="btn" :disabled="state.loading.value" @click="state.refresh()">
        {{ state.loading.value ? '读取中…' : '刷新' }}
      </button>
      <button type="button" class="btn primary" :disabled="busy" title="包含今日已签账号" @click="runAll">
        {{ busy ? '签到中…' : '一键签到' }}
      </button>
    </Teleport>

    <p v-if="flash" class="flash" :class="flash.tone">{{ flash.text }}</p>

    <div class="filters" role="group" aria-label="筛选签到结果">
      <button :aria-pressed="!onlyErrors" @click="onlyErrors = false">全部 {{ entries.length }}</button>
      <button :aria-pressed="onlyErrors" @click="onlyErrors = true">失败 {{ failures.length }}</button>
      <span class="grow" />
      <router-link class="small" to="/settings">设置签到时间</router-link>
    </div>
    <CardPanel flush>
      <table class="table">
        <thead>
          <tr>
            <th>时间</th>
            <th>账号</th>
            <th>结果</th>
            <th class="num">积分</th>
            <th class="num">连签</th>
            <th>来源</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(entry, i) in visible" :key="i" :class="{ badrow: entry.status === 'error' }">
            <td class="mono">{{ fmtTime(entry.ts) }}</td>
            <td>{{ accountName(entry.account) }}</td>
            <td><CheckinBadge :status="entry.status" :title="entry.message" /></td>
            <td class="num">{{ typeof entry.credits === 'number' ? fmtNum(entry.credits) : '—' }}</td>
            <td class="num">{{ entry.streakDays ?? '—' }}</td>
            <td class="muted small">{{ entry.source === 'auto' ? '自动' : '手动' }}</td>
            <td class="msg" :title="entry.message || ''">{{ entry.message || '' }}</td>
          </tr>
          <tr v-if="visible.length === 0 && !state.loading.value">
            <td colspan="7" class="empty">{{ query.trim() ? '未找到匹配记录' : onlyErrors ? '暂无失败记录' : '暂无签到记录' }}</td>
          </tr>
        </tbody>
      </table>
    </CardPanel>
  </div>
</template>

<style scoped>


.flash {
  margin: 0 0 12px;
  font-size: 12px;
}

.flash.ok {
  color: var(--ok);
}

.flash.bad {
  color: var(--bad);
}

.num {
  font-variant-numeric: tabular-nums;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
}

.msg {
  color: var(--muted);
  font-size: 12px;
  max-width: 360px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 失败行整行淡红：扫一眼就知道哪几条要处理。 */
.badrow {
  background: #fffafa;
}

</style>
