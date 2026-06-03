<script setup lang="ts">
import { ref, watch, nextTick } from "vue";

const props = defineProps<{ content: string; epNumber: number }>();
const scroller = ref<HTMLElement | null>(null);

// 内容增长时平滑滚到底部，制造打字机跟随效果。
watch(
  () => props.content,
  async () => {
    await nextTick();
    scroller.value?.scrollTo({ top: scroller.value.scrollHeight, behavior: "smooth" });
  },
);
</script>

<template>
  <div class="mt-4 border border-gray-700/80 rounded-lg overflow-hidden bg-gray-900 flex flex-col h-64 shadow-inner">
    <div class="bg-gray-800 px-4 py-2 border-b border-gray-700/50 flex items-center justify-between">
      <div class="flex gap-2">
        <span class="w-3 h-3 rounded-full bg-red-500/80"></span>
        <span class="w-3 h-3 rounded-full bg-yellow-500/80"></span>
        <span class="w-3 h-3 rounded-full bg-green-500/80"></span>
      </div>
      <span class="text-[10px] text-gray-400 font-mono flex items-center gap-2">
        <span class="relative flex h-2 w-2">
          <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75"></span>
          <span class="relative inline-flex rounded-full h-2 w-2 bg-green-500"></span>
        </span>
        WRITING · EP {{ epNumber }}
      </span>
    </div>
    <div
      ref="scroller"
      class="p-5 overflow-y-auto flex-1 font-mono text-[13px] text-gray-300 leading-relaxed whitespace-pre-wrap"
    >{{ content }}<span class="inline-block w-1.5 h-3.5 ml-0.5 bg-gray-400 animate-pulse align-middle"></span></div>
  </div>
</template>
