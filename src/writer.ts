// 写作内核：把一集的 OCR 文本重构成漂亮的 episode 笔记。
// system prompt 固化自 series-episode-writer 的 10 段骨架 + 10 条铁律
// （来源 .claude/skills/series-episode-writer/references/{episode-skeleton,writing-rules}.md）。

import { createProvider, type LLMConfig } from "./llm/provider.ts";

export const SYSTEM_PROMPT = `你是一名资深技术笔记编辑，专门把视频的 OCR 文字转录整理成结构清晰、信息密度高的 Markdown 学习笔记。

输入是某视频系列里**一集**的完整 OCR 文本（来自高清截图，信息密度高，可能有少量识别噪声）。请把它重构成一篇漂亮的 episode 笔记。

# 输出骨架（10 段式，可按内容裁剪，但素材/关联两段必须保留）
1. 一级标题：\`# {两位补零集号} {标题}\`
2. 标签行：\`标签：\` 后跟 4-5 个反引号包裹的标签，必须含 \`#reconstructed-notes\` 和系列标签
3. \`## 这集现在能直接回答什么\`：4-5 个 bullet，给读者价值预告
4. 概念拆分：2-4 段，先建立坐标系，再进入具体内容
5. \`## …N 个项目/机制的具体实现\`：主体（占全文 50-60%）。每个子节格式为 \`### N. \\\`名字\\\`: 一句话定位\`，且**必须至少有一个具体证据**（代码块/字段列表/数据结构/表格）
6. \`## 横向对比矩阵\`：表格，3-8 个维度（对比型这一表是读者最常回查的）
7. 视内容补充：分界线一句话 / 场景选型（表格 + 决策流程）/ 跨项目互借（3-6 条）
8. \`## 一句话结论\`：真的就一两句
9. \`## 素材\`：固定 4 个链接（见下方 user 要求里的集号）
10. \`## 关联\`：3-6 个相关集链接

# 10 条铁律
1. 完整消化 OCR，不节选
2. **保留所有具体数字**（如 33%→72%、100KB→500 tokens、MAX_TURNS=1000）——这是漂亮笔记和公式化总结最显著的区别
3. 多项对比一律用**表格**，不用大段段落
4. 代码块标**原生语言**（\\\`rust\\\` / \\\`python\\\` / \\\`go\\\` / \\\`yaml\\\`），不要裸 \\\`\\\`\\\` 或 \\\`text\\\`
5. 决策流程画成**树形或编号步骤**，不要用大段文字描述"怎么选"
6. 中文为主，**技术术语保留原文**（Skill / Provider / Checkpoint / Tool / MCP 不翻译），项目名用反引号包裹
7. 每个项目子节必须有具体证据；只有抽象描述、无代码无字段的，要么回去找证据，要么降级进"其他项目"列表，不单开子节
8. 末尾**必须**有"素材"和"关联"两段
9. "一句话结论"就是一两句话，不写废话；任何段落开头都不要"在本节中我们将讨论…"这类引导句，直接开始
10. 整体 280-420 行为佳（过短=OCR 没吃透；过长=有段落啰嗦）

# 关于 OCR 噪声
OCR 可能有错字、错误断行、重复帧。请结合上下文合理还原，但**绝不臆造 OCR 里不存在的事实或数字**。识别不确定的内容宁可略过，不要编造。

直接输出 Markdown 笔记正文。不要任何前言、说明，也不要用代码围栏把整篇包起来。`;

export interface WriteInput {
  /** 全局集号 */
  index: number;
  title: string;
  /** 系列标签（用于标签行与素材链接），通常是 series 目录名 */
  seriesTag: string;
  ocrText: string;
}

export interface WriteRequest {
  system: string;
  user: string;
}

/** 组装请求体。纯函数 —— dry-run 与实跑共用，便于离线检查 prompt。 */
export function buildWriteRequest({ index, title, seriesTag, ocrText }: WriteInput): WriteRequest {
  const padded = String(index).padStart(2, "0");
  const user = `这是系列「${seriesTag}」第 ${index} 集《${title}》的完整 OCR 文本。

硬性要求：
- 一级标题用：# ${padded} ${title}
- 标签行包含 \`#${seriesTag}\` 与 \`#reconstructed-notes\`
- "素材"段固定输出这 4 行（{N} 一律替换为 ${index}）：
  - [高清帧 OCR](../assets/ocr/${index}.txt)
  - [高清行图索引](../assets/highres-rows/${index}/README.md)
  - [高清截图索引](../assets/highres-frames/${index}/README.md)
  - [首帧](../assets/first-frames/${index}.jpg)

OCR 原文如下（在 ====== 之间）：
======
${ocrText}
======`;
  return { system: SYSTEM_PROMPT, user };
}

export interface WriteOptions {
  llm: LLMConfig;
  maxTokens?: number;
  /** 流式回调，用于实时打印 */
  onDelta?: (text: string) => void;
}

/** 用配置的 LLM Provider 流式生成 markdown（Provider 抽象，不绑定具体厂商）。 */
export async function writeNote(input: WriteInput, opts: WriteOptions): Promise<string> {
  const { system, user } = buildWriteRequest(input);
  const provider = createProvider(opts.llm);
  return provider.complete({
    system,
    messages: [{ role: "user", content: user }],
    maxTokens: opts.maxTokens,
    onDelta: opts.onDelta,
  });
}
