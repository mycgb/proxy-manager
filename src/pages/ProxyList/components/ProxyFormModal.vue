<script setup lang="ts">
/** 代理新建 / 编辑弹窗（TASK 02）。编辑时凭据留空表示不变。 */
import { computed, reactive, ref, watch } from 'vue'
import { PROTOCOLS, proxyService, type ProxyGroup, type ProxyRecord } from '../../../services/ipc'

const props = defineProps<{
  proxy: ProxyRecord | null
  groups: ProxyGroup[]
}>()

const emit = defineEmits<{
  close: []
  saved: [proxy: ProxyRecord]
}>()

const form = reactive({
  name: '',
  protocol: 'http' as (typeof PROTOCOLS)[number],
  host: '',
  port: '8080',
  username: '',
  password: '',
  country: '',
  region: '',
  group_id: '',
  remark: '',
  clearCredentials: false
})

const submitting = ref(false)
const error = ref<string | null>(null)

const isEdit = computed(() => props.proxy !== null)

watch(
  () => props.proxy,
  (p) => {
    form.name = p?.name ?? ''
    form.protocol = p?.protocol ?? 'http'
    form.host = p?.host ?? ''
    form.port = p ? String(p.port) : '8080'
    form.username = ''
    form.password = ''
    form.country = p?.country ?? ''
    form.region = p?.region ?? ''
    form.group_id = p?.group_id ?? ''
    form.remark = p?.remark ?? ''
    form.clearCredentials = false
    error.value = null
  },
  { immediate: true }
)

async function submit(): Promise<void> {
  error.value = null
  submitting.value = true
  try {
    const base = {
      name: form.name.trim() || undefined,
      protocol: form.protocol,
      host: form.host.trim(),
      port: Number(form.port),
      country: form.country.trim() || undefined,
      region: form.region.trim() || undefined,
      group_id: form.group_id || null,
      remark: form.remark.trim() || undefined
    }
    const saved = props.proxy
      ? await proxyService.update(props.proxy.id, {
          ...base,
          ...(form.clearCredentials ? { password: '' } : {}),
          ...(form.username.trim() ? { username: form.username.trim() } : {}),
          ...(form.password ? { password: form.password } : {})
        })
      : await proxyService.create({
          ...base,
          ...(form.username.trim() ? { username: form.username.trim() } : {}),
          ...(form.password ? { password: form.password } : {})
        })
    emit('saved', saved)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6" @click.self="emit('close')">
    <div class="max-h-full w-[520px] overflow-y-auto rounded-xl border border-white/10 bg-[#171b23] p-6 shadow-2xl">
      <div class="mb-4 flex items-center justify-between">
        <h3 class="text-base font-medium text-ink-100">{{ isEdit ? '编辑代理' : '新建代理' }}</h3>
        <button class="btn px-2" @click="emit('close')">✕</button>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <label class="col-span-2 flex flex-col gap-1 text-xs muted">
          名称（留空自动生成 protocol://host:port）
          <input v-model="form.name" class="input" placeholder="例如：上海机房-01" />
        </label>
        <label class="flex flex-col gap-1 text-xs muted">
          协议
          <select v-model="form.protocol" class="input">
            <option v-for="p in PROTOCOLS" :key="p" :value="p">{{ p }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-1 text-xs muted">
          端口
          <input v-model="form.port" class="input" type="number" min="1" max="65535" />
        </label>
        <label class="col-span-2 flex flex-col gap-1 text-xs muted">
          主机（IPv4 / IPv6 / 域名）
          <input v-model="form.host" class="input font-mono" placeholder="1.2.3.4 或 proxy.example.com" />
        </label>
        <label class="flex flex-col gap-1 text-xs muted">
          用户名
          <input v-model="form.username" class="input font-mono" :placeholder="isEdit ? '留空保持不变' : ''" autocomplete="off" />
        </label>
        <label class="flex flex-col gap-1 text-xs muted">
          密码（写入系统密钥库，不入数据库明文）
          <input v-model="form.password" class="input font-mono" type="password" :placeholder="isEdit ? '留空保持不变' : ''" autocomplete="new-password" />
        </label>
        <label v-if="isEdit" class="col-span-2 flex items-center gap-2 text-xs text-amber-300">
          <input v-model="form.clearCredentials" type="checkbox" />
          清除该代理的凭据（删除密钥库条目）
        </label>
        <label class="flex flex-col gap-1 text-xs muted">
          国家 / 地区
          <input v-model="form.country" class="input" placeholder="CN" />
        </label>
        <label class="flex flex-col gap-1 text-xs muted">
          地区
          <input v-model="form.region" class="input" placeholder="上海" />
        </label>
        <label class="flex flex-col gap-1 text-xs muted">
          分组
          <select v-model="form.group_id" class="input">
            <option value="">（未分组）</option>
            <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-1 text-xs muted">
          备注
          <input v-model="form.remark" class="input" />
        </label>
      </div>

      <div v-if="error" class="mt-3 rounded-lg border border-red-400/20 bg-red-400/5 px-3 py-2 text-xs text-red-300">
        {{ error }}
      </div>

      <div class="mt-5 flex justify-end gap-2">
        <button class="btn" @click="emit('close')">取消</button>
        <button class="btn-primary" :disabled="submitting" @click="submit">
          {{ submitting ? '保存中…' : '保存' }}
        </button>
      </div>
    </div>
  </div>
</template>
