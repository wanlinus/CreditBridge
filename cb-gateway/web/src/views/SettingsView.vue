<script setup lang="ts">
/**
 * 设置：改密 + 签到时间 + 网关信息。
 *
 * ## 三块东西放一页的理由
 *
 * 它们都是「一年改一次」的东西。分成三页只是让导航多两个项，不增加任何清晰度。
 *
 * ## 改密为什么不用弹窗
 *
 * 弹窗适合「打断流程的确认」，改密是个完整表单（三个字段 + 校验 + 结果），塞进弹窗
 * 会变成一个小格子里的长表单。行内表单在这里更合适。
 */
import { computed, ref, watch } from 'vue';

import { getHealth, updateConfig } from '@/api/config';
import { useAsync } from '@/composables/useAsync';
import { fmtTime } from '@/utils/format';
import { errorText } from '@/utils/error';
import CardPanel from '@/components/CardPanel.vue';
import PasswordForm from '@/components/PasswordForm.vue';

const health = useAsync(getHealth);

/* ------------------------------ 签到时间 ------------------------------ */

const checkinTime = ref('');
const savingTime = ref(false);
const timeNote = ref<{ text: string; tone: 'ok' | 'bad' } | null>(null);

const currentTime = computed(() => health.data.value?.checkinTime ?? '09:00');

// 拉到当前值之后填进输入框：让用户改一个数字，而不是从头输入 05:00。
watch(
  () => health.data.value?.checkinTime,
  (value) => {
    if (value && checkinTime.value === '') checkinTime.value = value;
  },
  { immediate: true },
);

async function saveTime(): Promise<void> {
  savingTime.value = true;
  timeNote.value = null;
  try {
    const result = await updateConfig({ checkinTime: checkinTime.value });
    void health.refresh();
    timeNote.value = { text: `已改为 ${result.checkinTime}，到点自动生效（不用重启）。`, tone: 'ok' };
  } catch (error) {
    timeNote.value = { text: errorText(error), tone: 'bad' };
  } finally {
    savingTime.value = false;
  }
}

/* ------------------------------ 快照 TTL ------------------------------ */

/**
 * API key 校验快照的 TTL。
 *
 * 为什么要在页面上可调：快照的键是 `sha256(secret)`，命中就直接放行、跳过 scrypt
 * （单次 61ms）。TTL 决定「进程外改库（比如手动 sqlite3 删一行）」多久被发现。
 * 手动改库概率很小，所以默认 1 天；真改了库想立刻生效，把这里调小或重启网关。
 */
const ttlDays = ref<number | null>(null);
const savingTtl = ref(false);
const ttlNote = ref<{ text: string; tone: 'ok' | 'bad' } | null>(null);

const currentTtlDays = computed(() => {
  const ms = health.data.value?.keysSnapshotTtlMs;
  return typeof ms === 'number' ? ms / 86_400_000 : 1;
});

watch(
  () => health.data.value?.keysSnapshotTtlMs,
  (ms) => {
    if (typeof ms === 'number' && ttlDays.value === null) {
      ttlDays.value = Math.round((ms / 86_400_000) * 100) / 100;
    }
  },
  { immediate: true },
);

async function saveTtl(): Promise<void> {
  if (ttlDays.value === null) return;
  savingTtl.value = true;
  ttlNote.value = null;
  try {
    const ms = Math.round(ttlDays.value * 86_400_000);
    const result = await updateConfig({ keysSnapshotTtlMs: ms });
    void health.refresh();
    const days = Math.round((result.keysSnapshotTtlMs / 86_400_000) * 100) / 100;
    ttlNote.value = { text: `已改为 ${days} 天，立即生效（不用重启）。`, tone: 'ok' };
  } catch (error) {
    ttlNote.value = { text: errorText(error), tone: 'bad' };
  } finally {
    savingTtl.value = false;
  }
}

/* ------------------------------ 网关信息 ------------------------------ */

const info = computed(() => {
  const h = health.data.value;
  if (!h) return [];
  // `startedAt` 是 ISO 串。直接显示 `2026-11-12T17:33:05.724Z` 对人不友好——
  // 而且那是 UTC，看着比本地时间早 8 小时。
  const startedTs = Date.parse(String(h.startedAt));
  return [
    { label: '版本', value: h.version },
    { label: '启动于', value: Number.isFinite(startedTs) ? fmtTime(startedTs) : String(h.startedAt) },
    { label: '账号', value: `${h.accounts?.length ?? 0} 个` },
    { label: '模型 id 形如', value: h.modelIdFormat },
  ];
});
</script>

<template>
  <div>
    <p v-if="health.error.value" class="alert bad">{{ health.error.value }}</p>

    <div class="grid2">
      <CardPanel title="改密码">
        <p class="hint">修改密码不影响 API 密钥。</p>
        <PasswordForm />
      </CardPanel>

      <CardPanel title="每日签到时间">
        <p class="hint">失败后分别间隔 10、30、60 分钟重试。</p>
        <form class="tf" @submit.prevent="saveTime">
          <label>
            <span>时间（24 小时制）</span>
            <input v-model="checkinTime" type="time" :placeholder="currentTime" required />
          </label>
          <p class="muted small">当前：<code>{{ currentTime }}</code></p>
          <div>
            <button type="submit" class="btn primary" :disabled="savingTime || checkinTime === ''">
              {{ savingTime ? '保存中…' : '保存' }}
            </button>
          </div>
        </form>
        <p v-if="timeNote" class="note" :class="timeNote.tone">{{ timeNote.text }}</p>
      </CardPanel>

      <CardPanel title="密钥验证缓存">
        <p class="hint">停用或删除密钥立即生效。</p>
        <form class="tf" @submit.prevent="saveTtl">
          <label>
            <span>有效期（天）</span>
            <input v-model.number="ttlDays" type="number" min="1" max="30" step="0.5" required />
          </label>
          <p class="muted small">当前：<code>{{ currentTtlDays }}</code> 天</p>
          <div>
            <button type="submit" class="btn primary" :disabled="savingTtl || ttlDays === null">
              {{ savingTtl ? '保存中…' : '保存' }}
            </button>
          </div>
        </form>
        <p v-if="ttlNote" class="note" :class="ttlNote.tone">{{ ttlNote.text }}</p>
      </CardPanel>
    </div>

    <CardPanel title="网关信息">
      <dl class="kv">
        <template v-for="row in info" :key="row.label">
          <dt>{{ row.label }}</dt>
          <dd><code>{{ row.value }}</code></dd>
        </template>
      </dl>
    </CardPanel>
  </div>
</template>

<style scoped>
.grid2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr));
  gap: 16px;
  align-items: start;
}

.hint {
  margin: 0 0 12px;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.8;
}

/* 签到时间的小表单。改密表单在 `components/PasswordForm.vue`，样式跟着那个组件走。 */
.tf {
  display: grid;
  gap: 10px;
}

.tf label {
  display: grid;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}

.tf input {
  font: inherit;
  font-size: 13px;
  color: var(--fg);
  padding: 6px 10px;
  border: 1px solid var(--line);
  border-radius: 7px;
  outline: none;
  background: var(--card);
}

.tf input:focus {
  border-color: var(--accent);
}

.note {
  margin: 10px 0 0;
  font-size: 12px;
}

.kv {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  overflow-wrap: anywhere;
  gap: 6px 14px;
  margin: 0;
  font-size: 13px;
}

.kv dt {
  color: var(--muted);
  font-size: 12px;
}

.kv dd {
  margin: 0;
}

</style>
