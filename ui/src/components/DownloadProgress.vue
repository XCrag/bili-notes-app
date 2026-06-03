<script setup lang="ts">
import { DEP_LABELS, formatMB, type DependencyDownloadState } from "../lib/state";

// 依赖下载进度卡片：首次运行时展示 paddle/ffmpeg 等二进制的下载/解压进度。
// 数据为 job 级 reactive Map，由父组件从 download-* 事件原地更新。
defineProps<{ downloads: Map<string, DependencyDownloadState> }>();

function label(name: string): string {
  return DEP_LABELS[name] ?? name;
}

// 已知总大小时返回 0..100 百分比；total 缺失（服务器未给 content-length）时返回 null，改用不定进度条。
function percent(d: DependencyDownloadState): number | null {
  if (d.total == null || d.total === 0) return null;
  return Math.min(100, Math.max(0, (d.downloaded / d.total) * 100));
}
</script>

<template>
  <div data-testid="download-progress-card" class="bg-gray-900 border border-gray-800 rounded-xl p-5">
    <div class="flex items-center gap-3 mb-4">
      <span class="relative flex h-2 w-2 shrink-0">
        <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75"></span>
        <span class="relative inline-flex rounded-full h-2 w-2 bg-blue-500"></span>
      </span>
      <h2 class="text-sm font-medium text-gray-200">首次运行 · 正在准备运行环境</h2>
    </div>

    <div class="space-y-3">
      <div
        v-for="dep in Array.from(downloads.values())"
        :key="dep.name"
        :data-testid="`download-item-${dep.name}`"
        class="bg-gray-800/40 rounded-lg p-4 border border-gray-700/50 space-y-2"
      >
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-3 min-w-0">
            <div
              class="w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold transition-all shrink-0"
              :class="
                dep.phase === 'done'
                  ? 'bg-green-500 text-white'
                  : 'bg-blue-600 text-white ring-4 ring-blue-500/20'
              "
            >
              <span v-if="dep.phase === 'done'">✓</span>
              <span v-else>{{ dep.name.charAt(0).toUpperCase() }}</span>
            </div>
            <span class="text-sm text-gray-200 truncate">{{ label(dep.name) }}</span>
          </div>
          <span
            v-if="dep.phase === 'downloading'"
            class="text-xs text-gray-400 font-mono shrink-0"
            data-testid="download-size-text"
          >
            {{ formatMB(dep.downloaded) }}<template v-if="dep.total"> / {{ formatMB(dep.total) }}</template>
          </span>
          <span v-else-if="dep.phase === 'extracting'" class="text-xs text-blue-400 shrink-0">解压中…</span>
          <span v-else class="text-xs text-green-400 shrink-0">完成</span>
        </div>

        <div
          v-if="dep.phase !== 'done'"
          class="h-1.5 w-full bg-gray-950 rounded-full overflow-hidden"
          :data-testid="`download-progress-bar-${dep.name}`"
        >
          <div
            v-if="percent(dep) !== null"
            class="h-full bg-blue-500 transition-all duration-300 rounded-full"
            :style="{ width: `${percent(dep)}%` }"
          ></div>
          <div v-else class="h-full bg-blue-500/50 w-full animate-pulse rounded-full"></div>
        </div>
      </div>
    </div>
  </div>
</template>
