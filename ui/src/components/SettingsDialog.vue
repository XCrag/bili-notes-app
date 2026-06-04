<script setup lang="ts">
import { ref } from "vue";
import {
  DialogRoot,
  DialogPortal,
  DialogOverlay,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from "radix-vue";
import {
  loadSettings,
  saveSettings,
  PROVIDER_PRESETS,
  hasSecret,
  setSecret,
  deleteSecret,
  openLogDir,
  type ProviderKind,
  type SecretName,
} from "../lib/tauri";
import UpdaterSection from "./UpdaterSection.vue";

const emit = defineEmits<{ configured: [] }>();

const isOpen = ref(false);
const provider = ref<ProviderKind>("anthropic");
const apiKey = ref("");
const model = ref("claude-sonnet-4-6");
const baseURL = ref("");
const sessdata = ref("");
const ocrModel = ref("");

// 钥匙串中是否已存在对应凭据（零信任前端：只知有无、不回填明文）。
const hasApiKey = ref(false);
const hasSessdata = ref(false);
// 事务化清除标记：点"清除"仅置位、不立即删，直到保存才真正 delete，可撤销、防误删。
const pendingClearApiKey = ref(false);
const pendingClearSessdata = ref(false);
const errorMsg = ref("");

// 在打开弹窗时加载（而非 onMounted）：规避 app 启动期 Tauri IPC 尚未注入完成、
// plugin-store load() 抛 "invoke undefined" 的竞态；同时保证每次打开都拿到最新持久化值。
async function open() {
  isOpen.value = true;
  // 每次打开复位：密钥输入框永不回填明文（keyring 读不出明文），清除标记与错误一并重置。
  errorMsg.value = "";
  apiKey.value = "";
  sessdata.value = "";
  pendingClearApiKey.value = false;
  pendingClearSessdata.value = false;
  try {
    const s = await loadSettings();
    provider.value = s.provider;
    model.value = s.model;
    baseURL.value = s.baseURL;
    ocrModel.value = s.ocrModel;
    hasApiKey.value = await hasSecret("apiKey");
    hasSessdata.value = await hasSecret("sessdata");
  } catch (err) {
    // 兜底：加载失败时沿用 ref 默认值，不阻断弹窗交互
    console.error("加载设置失败，沿用默认值：", err);
  }
}
defineExpose({ open });

function applyPreset(idx: number) {
  const p = PROVIDER_PRESETS[idx];
  if (!p) return;
  provider.value = p.provider;
  baseURL.value = p.baseURL;
  model.value = p.model;
}

// 事务化保存：先写非敏感设置，再分别提交两个密钥；任一钥匙串写入失败即中止并提示，
// 不关闭弹窗，避免用户误以为已保存。
async function save() {
  errorMsg.value = "";
  try {
    await saveSettings({
      provider: provider.value,
      model: model.value,
      baseURL: baseURL.value,
      ocrModel: ocrModel.value,
    });
    await commitSecret("apiKey", apiKey.value, pendingClearApiKey.value);
    await commitSecret("sessdata", sessdata.value, pendingClearSessdata.value);
    isOpen.value = false;
    emit("configured");
  } catch (err) {
    errorMsg.value = `保存失败：${err}（系统密钥库可能不可用）`;
  }
}

// 单个密钥的三态提交：已标记清除→删除；输入非空→写入；留空→保持原值不动。
async function commitSecret(name: SecretName, value: string, pendingClear: boolean) {
  if (pendingClear) return deleteSecret(name);
  const trimmed = value.trim();
  if (trimmed) return setSecret(name, trimmed);
}

// 打开日志目录失败（如目录尚未创建）时，复用 errorMsg 给出可见反馈。
async function onOpenLogDir() {
  errorMsg.value = "";
  try {
    await openLogDir();
  } catch (err) {
    errorMsg.value = `打开日志目录失败：${err}`;
  }
}
</script>

<template>
  <DialogRoot v-model:open="isOpen">
    <DialogPortal>
      <DialogOverlay
        class="bg-black/60 fixed inset-0 z-40 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
      />
      <DialogContent
        class="fixed left-1/2 top-1/2 z-50 w-full max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl bg-gray-900 border border-gray-700 p-6 shadow-2xl focus:outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95"
      >
        <DialogTitle class="text-white text-lg font-medium mb-1">写作模型配置</DialogTitle>
        <DialogDescription class="text-gray-400 text-sm mb-4">
          选服务商一键填好，或自定义 OpenAI 兼容端点。B 站 SESSDATA 可选（高清画质用）。
        </DialogDescription>

        <!-- 预置快捷 -->
        <div class="flex flex-wrap gap-2 mb-4">
          <button
            v-for="(p, i) in PROVIDER_PRESETS"
            :key="p.label"
            type="button"
            @click="applyPreset(i)"
            class="px-2.5 py-1 text-xs rounded-md border border-gray-700 text-gray-300 hover:border-blue-500 hover:text-blue-400 transition-colors"
          >{{ p.label }}</button>
        </div>

        <div class="flex flex-col gap-4">
          <label class="flex flex-col gap-1.5">
            <span class="text-xs font-semibold text-gray-300 uppercase tracking-wider">Provider</span>
            <select
              v-model="provider"
              class="w-full bg-gray-950 border border-gray-700 rounded-md px-3 py-2 text-sm text-gray-200 focus:outline-none focus:ring-1 focus:ring-blue-500"
            >
              <option value="anthropic">Claude 原生 (Anthropic)</option>
              <option value="openai-compat">OpenAI 兼容</option>
            </select>
          </label>

          <label v-if="provider === 'openai-compat'" class="flex flex-col gap-1.5">
            <span class="text-xs font-semibold text-gray-300 uppercase tracking-wider">Base URL</span>
            <input
              v-model="baseURL"
              type="text"
              placeholder="https://api.deepseek.com/v1"
              class="w-full bg-gray-950 border border-gray-700 rounded-md px-3 py-2 text-sm text-gray-200 font-mono focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </label>

          <label class="flex flex-col gap-1.5">
            <span class="text-xs font-semibold text-gray-300 uppercase tracking-wider">Model</span>
            <input
              v-model="model"
              type="text"
              placeholder="如 deepseek-chat / gpt-4o / claude-sonnet-4-6"
              class="w-full bg-gray-950 border border-gray-700 rounded-md px-3 py-2 text-sm text-gray-200 font-mono focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </label>

          <label class="flex flex-col gap-1.5">
            <span class="text-xs font-semibold text-gray-300 uppercase tracking-wider">API Key</span>
            <div class="flex gap-2">
              <input
                v-model="apiKey"
                type="password"
                :disabled="pendingClearApiKey"
                :placeholder="pendingClearApiKey ? '保存后将清除' : hasApiKey ? '已配置（留空保持不变）' : 'sk-...'"
                class="flex-1 bg-gray-950 border border-gray-700 rounded-md px-3 py-2 text-sm text-gray-200 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-50"
              />
              <button
                v-if="hasApiKey && !pendingClearApiKey"
                type="button"
                @click="pendingClearApiKey = true"
                class="px-3 py-2 text-sm rounded-md border border-gray-700 text-gray-400 hover:border-red-500 hover:text-red-400 transition-colors whitespace-nowrap"
              >清除</button>
              <button
                v-if="pendingClearApiKey"
                type="button"
                @click="pendingClearApiKey = false"
                class="px-3 py-2 text-sm rounded-md border border-gray-700 text-gray-400 hover:text-gray-200 transition-colors whitespace-nowrap"
              >撤销</button>
            </div>
          </label>

          <label class="flex flex-col gap-1.5">
            <span class="text-xs font-semibold text-gray-300 uppercase tracking-wider">
              B 站 SESSDATA <span class="text-gray-500 normal-case font-normal">(可选)</span>
            </span>
            <div class="flex gap-2">
              <input
                v-model="sessdata"
                type="text"
                :disabled="pendingClearSessdata"
                :placeholder="pendingClearSessdata ? '保存后将清除' : hasSessdata ? '已配置（留空保持不变）' : 'SESSDATA...'"
                class="flex-1 bg-gray-950 border border-gray-700 rounded-md px-3 py-2 text-sm text-gray-200 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-50"
              />
              <button
                v-if="hasSessdata && !pendingClearSessdata"
                type="button"
                @click="pendingClearSessdata = true"
                class="px-3 py-2 text-sm rounded-md border border-gray-700 text-gray-400 hover:border-red-500 hover:text-red-400 transition-colors whitespace-nowrap"
              >清除</button>
              <button
                v-if="pendingClearSessdata"
                type="button"
                @click="pendingClearSessdata = false"
                class="px-3 py-2 text-sm rounded-md border border-gray-700 text-gray-400 hover:text-gray-200 transition-colors whitespace-nowrap"
              >撤销</button>
            </div>
          </label>

          <!-- 云 OCR（可选）：复用上方写作 provider/key/baseURL，仅视觉模型不同。
               留空则仅用本地 OCR（mac Vision）；非 mac 或本地不可用时用此模型做云端识别。 -->
          <div class="pt-4 border-t border-gray-800 flex flex-col gap-1.5">
            <span class="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-1">云 OCR（可选）</span>
            <label class="flex flex-col gap-1.5">
              <span class="text-xs font-semibold text-gray-300 uppercase tracking-wider">OCR 视觉模型</span>
              <input
                v-model="ocrModel"
                type="text"
                placeholder="如 qwen-vl-max"
                class="w-full bg-gray-950 border border-gray-700 rounded-md px-3 py-2 text-sm text-gray-200 font-mono placeholder:text-gray-600 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <p class="text-xs text-gray-500 leading-relaxed mt-0.5">
                留空：仅用本地 OCR（mac 用 Apple Vision）；填入视觉模型名（如 qwen-vl-max / gpt-4o / glm-4v），则在本地 OCR 不可用时复用上方 API Key 做云端识别。
              </p>
            </label>
          </div>

          <!-- P2.1 应用更新入口：检查/下载/安装更新包并重启生效，状态机封装于子组件。 -->
          <UpdaterSection />
        </div>

        <p
          v-if="errorMsg"
          class="mt-4 text-sm text-red-400 bg-red-950/30 border border-red-900/50 rounded-lg px-4 py-2.5 break-words"
        >{{ errorMsg }}</p>

        <div class="mt-6 flex items-center justify-between gap-3">
          <button
            type="button"
            @click="onOpenLogDir"
            class="text-xs text-gray-500 hover:text-gray-300 transition-colors"
          >打开日志目录</button>
          <div class="flex gap-3">
            <DialogClose as-child>
              <button class="px-4 py-2 text-sm font-medium text-gray-300 hover:text-white hover:bg-gray-800 rounded-md transition-colors">
                取消
              </button>
            </DialogClose>
            <button
              @click="save"
              class="px-4 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition-colors"
            >
              保存并继续
            </button>
          </div>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
