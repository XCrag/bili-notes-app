<script setup lang="ts">
import type { EpisodeState } from "../lib/state";
import { STAGES, stageStatusOf } from "../lib/state";

defineProps<{ state: EpisodeState }>();
</script>

<template>
  <div class="bg-gray-800/40 rounded-lg p-4 border border-gray-700/50">
    <div class="flex items-center justify-between mb-5">
      <h3 class="text-sm font-medium text-gray-200 flex items-center gap-3 min-w-0">
        <span class="text-gray-500 font-mono shrink-0">EP {{ state.episode }}</span>
        <span v-if="state.error" class="text-red-400 text-xs truncate">{{ state.error }}</span>
        <span v-else-if="state.isDone" class="text-green-400 text-xs flex items-center gap-1.5 min-w-0">
          <span class="shrink-0">✓ 已生成</span>
          <span
            v-if="state.notePath"
            class="text-gray-500 font-mono text-[10px] truncate select-all"
            :title="state.notePath"
          >{{ state.notePath }}</span>
        </span>
        <span v-else class="text-blue-400 text-xs flex items-center gap-2">
          <span class="relative flex h-2 w-2 shrink-0">
            <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75"></span>
            <span class="relative inline-flex rounded-full h-2 w-2 bg-blue-500"></span>
          </span>
          {{ state.stageDetail || "处理中…" }}
        </span>
      </h3>
    </div>

    <div class="flex items-center w-full px-1">
      <template v-for="(stage, index) in STAGES" :key="stage.id">
        <div class="flex flex-col items-center shrink-0">
          <div
            class="w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold transition-all duration-300"
            :class="{
              'bg-blue-600 text-white ring-4 ring-blue-500/20 scale-110': stageStatusOf(state, stage.id) === 'active',
              'bg-green-500 text-white': stageStatusOf(state, stage.id) === 'completed',
              'bg-gray-700 text-gray-500': stageStatusOf(state, stage.id) === 'pending',
            }"
          >
            <span v-if="stageStatusOf(state, stage.id) === 'completed'">✓</span>
            <span v-else>{{ index + 1 }}</span>
          </div>
          <span
            class="text-[10px] mt-2 transition-colors"
            :class="
              stageStatusOf(state, stage.id) === 'pending'
                ? 'text-gray-600'
                : stageStatusOf(state, stage.id) === 'active'
                  ? 'text-blue-400 font-medium'
                  : 'text-gray-400'
            "
          >{{ stage.label }}</span>
        </div>
        <div
          v-if="index < STAGES.length - 1"
          class="flex-1 h-0.5 mx-1 mb-5 transition-colors duration-300"
          :class="stageStatusOf(state, stage.id) === 'completed' ? 'bg-green-500/50' : 'bg-gray-700'"
        ></div>
      </template>
    </div>
  </div>
</template>
