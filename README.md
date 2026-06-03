# bili-notes-app

把 B 站视频转成结构化 Markdown 学习笔记的本地工具。**Phase 1：内核闭环（mac 优先）**。

> 由两个 Claude Code skill（`bilibili-series-notes` 产素材 + `series-episode-writer` 写笔记）产品化而来。本目录是自包含的独立子项目，未来可直接拆成独立仓库。

## 能做什么

输入一个 B 站视频（BV/URL）→ 下载 → 抽帧 → OCR → 用 Claude 按「10 段骨架 + 10 条铁律」写成一篇结构化笔记。

- **local-first**：下载 / 抽帧 / OCR 全在你本机跑
- **分层 OCR**：P1 用 macOS Apple Vision（质量最优）；跨平台后端是 P3
- **BYOK**：写作用你自己的 Claude API key，不经任何中间服务
- **断点续传**：每阶段产物落盘，中断后重跑自动跳过已完成阶段

## 前置

- macOS（P1 的抽帧 / OCR 依赖 swift + AVFoundation + Vision）
- Node ≥ 18、pnpm
- swiftc（编译 sidecar）
- Claude API key（仅写作环节需要）

## 安装

```bash
pnpm install
pnpm build:native   # 编译 mac sidecar 到 bin-native/
```

## 桌面应用（推荐）

```bash
pnpm install && pnpm -C ui install   # 依赖（根 + 前端）
pnpm build:native                     # 编译 mac swift sidecar（一次性）
pnpm desktop                          # 打包内核 + 启动桌面窗口（= bundle:core && tauri dev）
```

窗口中：粘贴 BV/链接 → 首次点开始自动弹设置填 Claude API Key（B 站 SESSDATA 可选）→ 实时看 4 阶段进度与写作流式输出 → 得到 note.md。

> 改动内核 TS 后需重新 `pnpm bundle:core`（或直接用 `pnpm desktop` 自动打包）——Rust 调的是打包后的 `dist/core.cjs`。

## 命令行用法

### 完整闭环：BV → Markdown

```bash
export ANTHROPIC_API_KEY=sk-ant-xxx          # 或用 --key 传入
pnpm cli BV1xxxxxxxxx --quality 720p
pnpm cli https://www.bilibili.com/video/BV1xxx --episodes 1,3-5   # 只要某几集
```

- 产物默认在 `out/<BV号>/`
- 高画质需登录：加 `--sessdata <你的SESSDATA>`；不填则自动降级低画质（对 OCR 足够）
- 没传 key 时跳过写作，只产素材；补 key 重跑会从写作阶段续上

### 写作回归：用现成 OCR 验证写作内核

```bash
pnpm cli --write-only ../notes/agent-system-series 2            # 实跑（需 key）
pnpm cli --write-only ../notes/agent-system-series 2 --dry-run  # 只看 prompt 组装，不调 API
```

### 选项

| 选项 | 说明 |
|---|---|
| `--episodes` | 集过滤：`6` / `1,3,6` / `2-4` / `1-3,5`（空 = 全部） |
| `--quality` | `max` / `1080p` / `720p`（默认） / `480p` |
| `--sessdata` | B 站 SESSDATA cookie（高画质用；也可设环境变量 `BILI_SESSDATA`） |
| `--provider` | `anthropic`（默认）或 `openai-compat` |
| `--base-url` | openai-compat 端点，如 `https://api.deepseek.com/v1` |
| `--key` | API key（或环境变量 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`） |
| `--model` | 如 `claude-sonnet-4-6` / `deepseek-chat` / `gpt-4o` |
| `--out` | 产物目录 |
| `--dry-run` | 仅 `--write-only`：打印 prompt，不调 API |

## 产物结构

```
out/<BV>/
├── job.json                    # 系列级 manifest
└── episodes/<NN>/
    ├── episode.json            # 集级 manifest（index 全局唯一 + stages 断点续传）
    ├── video.mp4
    ├── frames/t*.jpg
    ├── ocr.json                # 带 confidence/bbox 的结构化 OCR
    └── note.md                 # 最终笔记
```

## 当前状态与后续

- ✅ **P1**：mac 闭环内核（本目录）
- ⏭️ P2：Tauri 桌面 UI（输入 / 进度可视化 / 写作流式预览 / key + cookie 管理）
- ⏭️ P3：跨平台（ffmpeg 抽帧 + Tesseract/Paddle 本地 OCR 降级 + 可选云 OCR）
- ⏭️ P4：打包分发（安装包 / 自动更新）

## 已知限制（P1）

- 仅 macOS（swift sidecar）
- 高画质需自备 SESSDATA，否则降级
- 写作为单次调用，超长 OCR 暂不分段（P1 内单集长度足够）
