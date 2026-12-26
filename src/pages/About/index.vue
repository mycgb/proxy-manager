<script setup lang="ts">
import qr from '../../assets/wechat_qr.jpg'
import { useAppStore } from '../../stores/app'

const store = useAppStore()
</script>

<template>
  <div class="mx-auto max-w-3xl">
    <div class="card">
      <div class="flex flex-col items-center gap-5 py-4 text-center sm:flex-row sm:text-left">
        <div
          class="flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl bg-brand-600/20 text-3xl text-brand-400"
        >
          ◈
        </div>
        <div>
          <h2 class="text-xl font-semibold text-ink-100">Proxy Manager V2.0</h2>
          <p class="mt-1 text-sm muted">
            跨平台桌面代理管理软件 · 版本 2.0.0（开发基线）
          </p>
          <p class="mt-2 text-xs muted">
            集中管理代理节点、浏览器独立代理、系统代理与网络监控。
            默认只监听回环地址，凭据存系统密钥库，代理失败不静默直连。
          </p>
        </div>
      </div>

      <div class="mt-4 grid grid-cols-2 gap-3 border-t border-white/10 pt-4 text-xs sm:grid-cols-4">
        <div><div class="muted">平台</div><div class="mt-1">{{ store.info?.platform ?? '—' }}</div></div>
        <div><div class="muted">Electron</div><div class="mt-1">{{ store.info?.electronVersion ?? '—' }}</div></div>
        <div><div class="muted">Node</div><div class="mt-1">{{ store.info?.nodeVersion ?? '—' }}</div></div>
        <div><div class="muted">数据库</div><div class="mt-1">schema v{{ store.info?.schemaVersion ?? '—' }}</div></div>
      </div>
    </div>

    <div class="card mt-4 flex flex-col items-center gap-5 sm:flex-row">
      <img :src="qr" alt="公众号二维码" class="h-40 w-40 rounded-lg border border-white/10 object-cover" />
      <div>
        <div class="text-base font-medium text-ink-100">前沿软智</div>
        <p class="mt-2 text-sm muted">扫码关注公众号，获取更多实用工具与版本更新。</p>
        <div class="mt-3 flex flex-wrap gap-2">
          <span class="tag">开源工具</span>
          <span class="tag">技术教程</span>
          <span class="tag">版本更新</span>
        </div>
      </div>
    </div>
  </div>
</template>
