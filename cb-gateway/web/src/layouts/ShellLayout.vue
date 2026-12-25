<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { getHealth, logout } from '@/api/config';
import { useAsync } from '@/composables/useAsync';
import { fmtTime } from '@/utils/format';

const route = useRoute();
const router = useRouter();

const loggingOut = ref(false);

async function signOut(): Promise<void> {
  loggingOut.value = true;
  try {
    await logout();
  } catch {
    // 网关不可达也照样跳：本地已经没有可用的会话了，留在这一页只会一直 401。
  } finally {
    loggingOut.value = false;
    void router.push('/login');
  }
}

interface NavItem {
  key: string;
  label: string;
  to: string;
}

const health = useAsync(getHealth);

const startedAtText = computed(() => {
  const raw = health.data.value?.startedAt;
  if (!raw) return '';
  const ts = Date.parse(String(raw));
  return Number.isFinite(ts) ? fmtTime(ts) : String(raw);
});

const navItems: NavItem[] = [
  { key: 'overview', label: '概览', to: '/' },
  { key: 'accounts', label: '账号', to: '/accounts' },
  { key: 'keys', label: '密钥', to: '/keys' },
  { key: 'models', label: '模型', to: '/models' },
  { key: 'checkin', label: '签到', to: '/checkin' },
  { key: 'settings', label: '设置', to: '/settings' },
];

const activeSection = computed(() => (route.meta.section as string | undefined) ?? '');

const crumb = computed<{ label: string; to?: string }[]>(() => {
  if (route.name === 'account-detail' || route.name === 'account-usage' || route.name === 'account-models') {
    const id = String(route.params.id ?? '');
    return [
      { label: '账号', to: '/accounts' },
      { label: id },
    ];
  }
  return [];
});

const pageTitle = computed(() => (route.meta.title as string | undefined) ?? '');

</script>

<template>
  <div class="shell">
    <div class="wrap">
      <nav class="nav" aria-label="主导航">
        <router-link class="brand" to="/"><span class="dot" />积分桥</router-link>

        <router-link
          v-for="item in navItems"
          :key="item.key"
          :to="item.to"
          class="item"
          :class="{ active: activeSection === item.key }"
          :aria-current="activeSection === item.key ? 'page' : undefined"
        >
          {{ item.label }}
        </router-link>

        <span class="right">
          <span v-if="health.data.value" class="where">
            v{{ health.data.value.version }} · 签到 {{ health.data.value.checkinTime }}
          </span>
          <button type="button" class="item link" :disabled="loggingOut" @click="signOut">
            {{ loggingOut ? '退出中…' : '退出' }}
          </button>
        </span>
      </nav>

      <div v-if="crumb.length" class="crumb">
        <template v-for="(item, index) in crumb" :key="item.label">
          <router-link v-if="item.to" :to="item.to">{{ item.label }}</router-link>
          <span v-else>{{ item.label }}</span>
          <span v-if="index < crumb.length - 1" class="sep">/</span>
        </template>
      </div>

      <main>
      <div class="head">
        <div>
          <h1>{{ pageTitle }}</h1>
        </div>
        <div id="page-actions" />
      </div>

      <router-view :key="String(route.params.id ?? '')" />

      </main>
      <footer class="foot">
        CreditBridge · 网关管理台
        <template v-if="startedAtText"> · 启动于 {{ startedAtText }}</template>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.nav {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  position: sticky;
  top: 0;
  z-index: 10;
  background: var(--bg);
  padding: 12px 0;
  margin-bottom: 22px;
  border-bottom: 1px solid var(--line);
}

.brand {
  color: var(--fg);
  font-size: 16px;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  margin-right: 14px;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 0 4px var(--ok-bg);
}

.item {
  padding: 6px 13px;
  font-weight: 500;
  border-radius: 7px;
  color: var(--muted);
}

/* 「退出」是 button 不是 a：它要发一个请求，不是导航。这里把浏览器默认样式抹平。 */
button.item.link {
  border: 0;
  background: transparent;
  font: inherit;
  font-size: 13px;
  line-height: 1.6;
  cursor: pointer;
}

button.item.link:disabled {
  opacity: 0.6;
  cursor: default;
}

.item:hover {
  background: var(--card2);
  color: var(--fg);
  text-decoration: none;
}

.item.active {
  background: var(--accent);
  color: #fff;
}

.right {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.where {
  color: var(--muted);
  font-size: 12px;
  margin-right: 10px;
}

.crumb {
  color: var(--muted);
  font-size: 12px;
  margin-bottom: 6px;
}

.crumb a {
  color: var(--muted);
}

.crumb a:hover {
  color: var(--accent);
}

.sep {
  margin: 0 6px;
}

.head {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 18px;
}

.head h1 {
  font-size: 21px;
  margin: 0 0 3px;
  font-weight: 600;
  letter-spacing: -0.2px;
}

#page-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-left: auto; min-width: 0; }
#page-actions:empty { display: none; }
@media (max-width: 800px) {
  .nav { position: static; display: grid; grid-template-columns: repeat(6, 1fr); row-gap: 8px; margin-bottom: 14px; }
  .brand { font-size: 14px; grid-area: 1 / 1 / 2 / 3; margin: 0; white-space: nowrap; }
  .right { grid-area: 1 / 3 / 2 / 7; }
  .nav a.item { font-size: 13px; text-align: center; padding-inline: 2px; }
  .head { gap: 8px; align-items: center; }
}
@media (max-width: 340px) {
  .where { display: none; }
}

.foot {
  margin-top: 32px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
  color: var(--muted);
  font-size: 12px;
}
</style>
