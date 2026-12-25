<script setup lang="ts">
/**
 * 改密页。**强制改密和常规改密是同一页**——`passwordGate` 只管「改了没」，
 * 不管你是被强制跳来还是自己点进来。
 *
 * 改完不回跳：强制改密的语义是「改完才能用」，回跳目标不可知，直接进概览。
 *
 * 表单本身在 `components/PasswordForm.vue`，和设置页共用——两处校验曾经是分叉的。
 */
import { useRouter } from 'vue-router';

import PasswordForm from '@/components/PasswordForm.vue';

const router = useRouter();

function onDone(): void {
  void router.replace({ name: 'overview' });
}
</script>

<template>
  <div class="auth">
    <div class="panel">
      <h1>设置新密码</h1>
      <p class="sub">首次登录，请修改默认密码。</p>

      <PasswordForm :reset-on-success="false" @done="onDone" />

      <p class="hint">已有 API 密钥继续有效。</p>
    </div>
  </div>
</template>

<style scoped>
h1 {
  margin: 0;
  font-size: 19px;
  font-weight: 600;
}

.sub {
  margin: 6px 0 22px;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.7;
}

.hint {
  margin: 16px 0 0;
  color: var(--muted);
  font-size: 12px;
}
</style>
