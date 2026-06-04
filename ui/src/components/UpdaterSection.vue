<script setup lang="ts">
// P2.1 应用更新入口：嵌入设置弹窗底部。状态机与操作复用 lib/updater 的单例，
// 与 App 启动静默检查共享状态（启动发现的新版在此可直接「下载并安装」）。
import { useUpdater } from "../lib/updater";

const { state, check, install, relaunchApp } = useUpdater();
</script>

<template>
  <div class="pt-4 border-t border-gray-800 flex flex-col gap-2">
    <span class="text-xs font-semibold text-gray-400 uppercase tracking-wider">应用更新</span>

    <div class="flex items-center justify-between gap-3">
      <div class="text-sm flex-1 min-w-0">
        <span v-if="state.status === 'idle'" class="text-gray-500">检查是否有新版本可用</span>
        <span v-else-if="state.status === 'checking'" class="text-gray-400">正在检查更新…</span>
        <span v-else-if="state.status === 'latest'" class="text-green-400">已是最新版本</span>
        <span v-else-if="state.status === 'available'" class="text-blue-400">发现新版本 v{{ state.version }}</span>
        <span v-else-if="state.status === 'downloading'" class="text-gray-300">{{ state.progress > 0 ? `下载中 ${state.progress}%` : "下载中…" }}</span>
        <span v-else-if="state.status === 'ready'" class="text-green-400">更新已就绪，重启后生效</span>
        <span v-else-if="state.status === 'error'" class="text-red-400 break-words">{{ state.errorMsg }}</span>
      </div>

      <!-- 检查中 / 下载中：按钮禁用并给出进行态文案，避免重复触发。 -->
      <button
        v-if="state.status === 'checking' || state.status === 'downloading'"
        type="button"
        disabled
        class="px-3 py-1.5 text-sm rounded-md border border-gray-700 text-gray-500 cursor-not-allowed whitespace-nowrap"
      >{{ state.status === "checking" ? "检查中…" : "下载中…" }}</button>
      <button
        v-else-if="state.status === 'available'"
        type="button"
        @click="install()"
        data-testid="settings-updater-install"
        class="px-3 py-1.5 text-sm rounded-md bg-blue-600 hover:bg-blue-700 text-white transition-colors whitespace-nowrap"
      >下载并安装</button>
      <button
        v-else-if="state.status === 'ready'"
        type="button"
        @click="relaunchApp()"
        data-testid="settings-updater-relaunch"
        class="px-3 py-1.5 text-sm rounded-md bg-green-600 hover:bg-green-700 text-white transition-colors whitespace-nowrap"
      >立即重启</button>
      <button
        v-else
        type="button"
        @click="check()"
        data-testid="settings-updater-check"
        class="px-3 py-1.5 text-sm rounded-md border border-gray-700 text-gray-300 hover:border-blue-500 hover:text-blue-400 transition-colors whitespace-nowrap"
      >检查更新</button>
    </div>

    <div v-if="state.status === 'downloading'" class="w-full bg-gray-800 rounded-full h-1">
      <div
        class="bg-blue-500 h-1 rounded-full transition-all duration-300"
        :style="{ width: `${state.progress}%` }"
      ></div>
    </div>

    <!-- 更新说明（release body）：有则展示，限高可滚动，保留换行。 -->
    <p
      v-if="state.status === 'available' && state.body"
      class="text-xs text-gray-500 whitespace-pre-wrap max-h-20 overflow-y-auto bg-gray-950 border border-gray-800 rounded p-2"
    >{{ state.body }}</p>
  </div>
</template>
