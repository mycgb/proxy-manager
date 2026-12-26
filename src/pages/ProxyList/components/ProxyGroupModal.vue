<script setup lang="ts">
/** 分组管理弹窗（TASK 02）：新建 / 改名 / 换色 / 删除（显式解绑）。 */
import { onMounted, ref } from 'vue'
import { groupService, type ProxyGroup } from '../../../services/ipc'

const emit = defineEmits<{
  close: []
  changed: []
}>()

const groups = ref<ProxyGroup[]>([])
const newName = ref('')
const newColor = ref('#3d7eff')
const editingId = ref<string | null>(null)
const editingName = ref('')
const error = ref<string | null>(null)
const busy = ref(false)

async function reload(): Promise<void> {
  try {
    groups.value = await groupService.list()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
}

onMounted(reload)

async function run(action: () => Promise<unknown>): Promise<void> {
  error.value = null
  busy.value = true
  try {
    await action()
    emit('changed')
    await reload()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    busy.value = false
  }
}

function createGroup(): void {
  const name = newName.value.trim()
  if (!name) return
  void run(async () => {
    await groupService.create(name, newColor.value)
    newName.value = ''
  })
}

function startRename(group: ProxyGroup): void {
  editingId.value = group.id
  editingName.value = group.name
}

function rename(group: ProxyGroup): void {
  const name = editingName.value.trim()
  void run(async () => {
    await groupService.update(group.id, { name })
    editingId.value = null
  })
}

function remove(group: ProxyGroup): void {
  const hint =
    group.proxy_count > 0
      ? `分组「${group.name}」下有 ${group.proxy_count} 个代理，删除后将解绑（不删除代理）。继续？`
      : `删除分组「${group.name}」？`
  if (!window.confirm(hint)) return
  void run(() => groupService.remove(group.id))
}
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6" @click.self="emit('close')">
    <div class="max-h-full w-[480px] overflow-y-auto rounded-xl border border-white/10 bg-[#171b23] p-6 shadow-2xl">
      <div class="mb-4 flex items-center justify-between">
        <h3 class="text-base font-medium text-ink-100">分组管理</h3>
        <button class="btn px-2" @click="emit('close')">✕</button>
      </div>

      <div class="flex items-center gap-2">
        <input v-model="newName" class="input flex-1" placeholder="新分组名称" @keyup.enter="createGroup" />
        <input v-model="newColor" type="color" class="input h-9 w-12 cursor-pointer p-1" title="标识色" />
        <button class="btn-primary" :disabled="busy || newName.trim().length === 0" @click="createGroup">新建</button>
      </div>

      <div class="mt-4 space-y-2">
        <div
          v-for="group in groups"
          :key="group.id"
          class="flex items-center gap-2 rounded-lg border border-white/5 bg-white/[0.02] px-3 py-2"
        >
          <span class="h-3 w-3 shrink-0 rounded-full" :style="{ background: group.color ?? '#666' }" />
          <template v-if="editingId === group.id">
            <input v-model="editingName" class="input flex-1" @keyup.enter="rename(group)" />
            <button class="btn-primary" :disabled="busy" @click="rename(group)">保存</button>
          </template>
          <template v-else>
            <div class="flex-1 text-sm text-ink-100">
              {{ group.name }}
              <span class="ml-2 text-xs muted">{{ group.proxy_count }} 个代理</span>
            </div>
            <button class="btn" @click="startRename(group)">改名</button>
            <button class="btn" @click="remove(group)">删除</button>
          </template>
        </div>
        <div v-if="groups.length === 0" class="py-6 text-center text-sm muted">暂无分组</div>
      </div>

      <div v-if="error" class="mt-3 rounded-lg border border-red-400/20 bg-red-400/5 px-3 py-2 text-xs text-red-300">
        {{ error }}
      </div>
    </div>
  </div>
</template>
