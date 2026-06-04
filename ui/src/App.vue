<script setup lang="ts">
// P2.3 完整 UI 编排：按需阻断 + reactive 状态机 + 组件组装。
import { ref, reactive, onMounted } from "vue";
import {
  AccordionRoot,
  AccordionItem,
  AccordionHeader,
  AccordionTrigger,
  AccordionContent,
} from "radix-vue";
import SettingsDialog from "./components/SettingsDialog.vue";
import EpisodeProgress from "./components/EpisodeProgress.vue";
import WriterPreview from "./components/WriterPreview.vue";
import DownloadProgress from "./components/DownloadProgress.vue";
import { startJob, loadSettings, extractBvid, hasSecret } from "./lib/tauri";
import { useUpdater } from "./lib/updater";
import {
  applyEvent,
  applyDownloadEvent,
  hasActiveDownloads,
  type EpisodeState,
  type DependencyDownloadState,
} from "./lib/state";

const settingsDialog = ref<InstanceType<typeof SettingsDialog> | null>(null);

const updater = useUpdater();
// 启动时静默检查更新：发现新版仅在 header 轻提示，无更新或网络失败均不打扰用户（见 lib/updater 的 silent 分支）。
onMounted(() => {
  void updater.check(true);
});

const bvid = ref("");
const quality = ref("1080p");
const episodesInput = ref("");
const isRunning = ref(false);
const jobTitle = ref("");
const errorMsg = ref("");

const episodes = reactive(new Map<number, EpisodeState>());
// 依赖二进制（paddle 等）首次下载进度，job 级；mac 无需下载、此 Map 恒空、下载卡片不渲染。
const downloads = reactive(new Map<string, DependencyDownloadState>());
const activeWriter = ref<number | null>(null);

// 按需阻断：缺 key 时点开始 → 弹设置，保存后由 @configured 续跑。
async function onStartClick() {
  if (!bvid.value.trim() || isRunning.value) return;
  // 零信任前端：是否已配置只问钥匙串（has_secret），前端不再持有明文 key。
  if (!(await hasSecret("apiKey"))) {
    settingsDialog.value?.open();
    return;
  }
  await runJob();
}

async function runJob() {
  const bv = extractBvid(bvid.value.trim());
  if (!bv) {
    errorMsg.value = "无法识别 BV 号（请粘贴 BV 号或 B 站视频链接）";
    return;
  }
  if (isRunning.value) return;
  const s = await loadSettings();
  isRunning.value = true;
  errorMsg.value = "";
  jobTitle.value = "";
  episodes.clear();
  downloads.clear();
  activeWriter.value = null;
  try {
    await startJob(
      {
        bvid: bv,
        out: `out/${bv}`,
        quality: quality.value,
        episodes: episodesInput.value.trim() || undefined,
        provider: s.provider,
        baseURL: s.baseURL || undefined,
        model: s.model,
        ocrModel: s.ocrModel || undefined,
      },
      (e) => {
        if (e.type === "job") jobTitle.value = e.title;
        if (e.type === "stage" && e.stage === "writer") activeWriter.value = e.episode;
        // 集级错误（带 episode）由 applyEvent 存入对应集、在 EpisodeProgress 卡片展示；
        // 顶部错误条只显示任务级错误（无 episode），避免多集失败时互相覆盖、丢失定位。
        if (e.type === "error" && e.episode == null) errorMsg.value = e.message;
        applyEvent(episodes, e);
        applyDownloadEvent(downloads, e);
      },
    );
  } catch (err) {
    if (!errorMsg.value) errorMsg.value = String(err);
  } finally {
    isRunning.value = false;
  }
}
</script>

<template>
  <div class="min-h-screen bg-gray-950 text-gray-100 p-6 overflow-y-auto">
    <div class="max-w-2xl mx-auto space-y-6">
      <header class="flex items-center justify-between pb-3 border-b border-gray-800/60">
        <div>
          <h1 class="text-xl font-semibold flex items-center gap-2">
            <span
              class="w-6 h-6 rounded-md bg-gradient-to-br from-blue-500 to-indigo-600 flex items-center justify-center text-white text-xs font-bold"
            >B</span>
            Bili Notes
          </h1>
          <p class="text-xs text-gray-500 mt-1">把 B 站视频转成结构化 Markdown 笔记</p>
        </div>
        <div class="flex items-center gap-2">
          <!-- P2.1 启动静默检查发现新版时的轻提示：点击打开设置页继续下载安装；无新版/检查失败不显示，不打扰。 -->
          <button
            v-if="updater.state.status === 'available'"
            @click="settingsDialog?.open()"
            data-testid="app-update-available"
            class="px-2.5 py-1 text-xs rounded-md bg-blue-600/20 text-blue-300 border border-blue-700/50 hover:bg-blue-600/30 transition-colors whitespace-nowrap"
          >🆕 新版本 v{{ updater.state.version }}</button>
          <button
            @click="settingsDialog?.open()"
            class="px-3 py-1.5 text-xs text-gray-400 hover:text-gray-200 hover:bg-gray-800 rounded-md transition-colors"
          >设置</button>
        </div>
      </header>

      <section class="bg-gray-900 border border-gray-800 rounded-xl p-5">
        <div class="flex gap-3">
          <input
            v-model="bvid"
            :disabled="isRunning"
            placeholder="BV 号或 B 站视频链接…"
            @keyup.enter="onStartClick"
            class="flex-1 bg-gray-950 border border-gray-700 rounded-lg px-4 py-3 text-sm font-mono focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 placeholder:text-gray-600"
          />
          <button
            @click="onStartClick"
            :disabled="!bvid.trim() || isRunning"
            class="bg-blue-600 hover:bg-blue-500 disabled:bg-gray-800 disabled:text-gray-500 disabled:cursor-not-allowed text-white px-6 py-3 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
          >
            {{ isRunning ? "处理中…" : "开始" }}
          </button>
        </div>

        <AccordionRoot type="single" collapsible class="mt-3">
          <AccordionItem value="adv" class="border-t border-gray-800/80">
            <AccordionHeader class="flex">
              <AccordionTrigger
                class="flex flex-1 items-center justify-between py-3 text-[13px] text-gray-400 hover:text-gray-300 group"
              >
                <span>高级参数</span>
                <span class="text-gray-500 transition-transform group-data-[state=open]:rotate-180">▾</span>
              </AccordionTrigger>
            </AccordionHeader>
            <AccordionContent
              class="overflow-hidden data-[state=open]:animate-slideDown data-[state=closed]:animate-slideUp"
            >
              <div class="py-2 flex gap-4">
                <label class="flex flex-col gap-1.5 flex-1">
                  <span class="text-xs text-gray-500">画质</span>
                  <select
                    v-model="quality"
                    :disabled="isRunning"
                    class="bg-gray-950 border border-gray-700 rounded-md px-3 py-2 text-sm text-gray-300 focus:outline-none focus:border-blue-500"
                  >
                    <option value="max">最高</option>
                    <option value="1080p">1080P</option>
                    <option value="720p">720P</option>
                    <option value="480p">480P</option>
                  </select>
                </label>
                <label class="flex flex-col gap-1.5 flex-1">
                  <span class="text-xs text-gray-500">
                    集数过滤 <span class="text-[10px] opacity-70">(留空=全部)</span>
                  </span>
                  <input
                    v-model="episodesInput"
                    :disabled="isRunning"
                    placeholder="例: 1,3,5-7"
                    class="bg-gray-950 border border-gray-700 rounded-md px-3 py-2 text-sm font-mono focus:outline-none focus:border-blue-500 placeholder:text-gray-700"
                  />
                </label>
              </div>
            </AccordionContent>
          </AccordionItem>
        </AccordionRoot>
      </section>

      <p
        v-if="errorMsg"
        class="text-sm text-red-400 bg-red-950/30 border border-red-900/50 rounded-lg px-4 py-3"
      >❌ {{ errorMsg }}</p>

      <DownloadProgress v-if="hasActiveDownloads(downloads)" :downloads="downloads" />

      <section v-if="episodes.size > 0" class="space-y-3">
        <h2 class="text-xs font-semibold text-gray-500 flex items-center gap-2 min-w-0">
          <span class="uppercase tracking-widest shrink-0">处理队列</span>
          <span v-if="jobTitle" class="text-gray-700 shrink-0">·</span>
          <span v-if="jobTitle" class="text-gray-400 truncate">{{ jobTitle }}</span>
        </h2>
        <EpisodeProgress v-for="[num, st] in episodes" :key="num" :state="st" />
        <WriterPreview
          v-if="activeWriter !== null && episodes.get(activeWriter)?.writerContent"
          :ep-number="activeWriter"
          :content="episodes.get(activeWriter)!.writerContent"
        />
      </section>
    </div>

    <SettingsDialog ref="settingsDialog" @configured="runJob" />
  </div>
</template>
