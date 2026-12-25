<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import type { AccountRow, ChannelCapability } from '@/api/accounts';
import type { ChannelLook } from '@/api/channels';
import { canAddAccount } from '@/utils/account';
import ChannelIcon from '@/components/ChannelIcon.vue';

const props = defineProps<{
  initialChannel: string;
  busy: boolean;
  error: string | null;
  channels: ChannelCapability[];
  accounts: AccountRow[];
  /**
   * 「通道 id + 显示名 → 图标/兜底字母」。由 `api/channels.ts` 的 `looksOf()` 造，
   * **不要在这里自己拼兜底链**——三处各写一遍的话，漏一段就是静默留白。
   */
  look: (channelId: string, label: string) => ChannelLook;
}>();

const emit = defineEmits<{
  (e: 'start', channelId: string): void;
  (e: 'close'): void;
}>();

const countOf = (channelId: string) => props.accounts.filter((account) => account.channelId === channelId).length;

/**
 * 单账号通道已经有号 = 加不了。规则和账号页标题条共用一份（`canAddAccount`）——
 * 两处各写一遍会出现「标题条上没有 + 添加，面板里那个选项却可点」。
 */
const blocked = (channel: ChannelCapability) => !canAddAccount(channel, props.accounts);

const options = computed(() => props.channels.filter((channel) => channel.canLogin));

const available = options.value.filter(channel => !blocked(channel));
const selected = ref(available.find(channel => channel.id === props.initialChannel)?.id ?? available[0]?.id ?? '');
const current = computed(() => options.value.find(channel => channel.id === selected.value && !blocked(channel)));
const dialog = ref<HTMLDialogElement>();

onMounted(() => dialog.value?.showModal());
onBeforeUnmount(() => dialog.value?.close());

function dismiss(): void {
  if (!props.busy) emit('close');
}

function submit(): void {
  if (current.value && !props.busy) emit('start', current.value.id);
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="add-title" @cancel.prevent="dismiss" @click.self="dismiss">
    <form @submit.prevent="submit" :aria-busy="busy">
      <header>
        <h2 id="add-title">添加账号</h2>
        <button type="button" class="close" aria-label="关闭" :disabled="busy" @click="dismiss">×</button>
      </header>
      <div class="options" role="radiogroup" aria-label="选择通道">
        <p v-if="!options.length" class="muted">暂无支持自助登录的通道</p>
        <label v-for="channel in options" :key="channel.id" :class="{ blocked: blocked(channel) }">
          <ChannelIcon
            :icon="look(channel.id, channel.label).icon"
            :letter="look(channel.id, channel.label).letter"
            :size="26"
            alt=""
          />
          <span>{{ channel.label }}</span>
          <small>{{ blocked(channel) ? '请使用重新登录' : countOf(channel.id) + ' 个账号' }}</small>
          <input v-model="selected" type="radio" name="channel" :value="channel.id"
            :disabled="busy || blocked(channel)" :autofocus="selected === channel.id" />
        </label>
        <p v-if="error" role="alert" class="err">{{ error }}</p>
      </div>
      <footer>
        <span v-if="current" class="muted small">{{ current.opensWindow === false ? '在此登录' : '新标签页授权' }}</span>
        <span class="grow" />
        <button type="button" class="btn" :disabled="busy" @click="dismiss">取消</button>
        <button type="submit" class="btn primary" :disabled="busy || !current">
          {{ busy ? '连接中…' : '确认登录' }}
        </button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
:global(html:has(dialog[open])) { overflow: hidden; }
dialog {
  width: min(460px, calc(100% - 28px));
  max-height: 90dvh;
  padding: 0;
  border: 0;
  border-radius: 14px;
  background: var(--card);
  color: var(--fg);
  box-shadow: 0 20px 72px #091a3c40;
}
dialog::backdrop { background: rgb(10 24 51 / 48%); }
form { display: flex; flex-direction: column; max-height: 90dvh; }
header, footer, label { display: flex; align-items: center; gap: 10px; }
header { padding: 18px 20px 14px; justify-content: space-between; }
h2 { margin: 0; font-size: 18px; }
.close {
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  font-size: 24px;
  cursor: pointer;
}
.close:hover { background: var(--card2); }
.options { display: grid; gap: 8px; padding: 4px 20px 20px; overflow-y: auto; }
label {
  border: 1px solid var(--line);
  border-radius: 9px;
  padding: 13px;
  cursor: pointer;
  overflow-wrap: anywhere;
}
label:hover { background: var(--hover); }
label:has(:checked) { background: var(--accent-weak); border-color: var(--accent); }
label:has(:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
label.blocked { opacity: .6; cursor: not-allowed; }
small { color: var(--muted); margin-left: auto; }
input { margin: 0; width: 16px; height: 16px; accent-color: var(--accent); flex: none; }
footer { border-top: 1px solid var(--line); padding: 16px 20px; flex-wrap: wrap; }
@media (max-width: 400px) {
  footer { padding: 12px; gap: 6px; }
  footer .btn { padding-inline: 10px; }
}
</style>
