import type { ParsedRequirement } from "../types";

const DEFAULT_ROLE = "你是一位资深科技商业专栏主编（风格参考晚点 LatePost / 极客公园深度访谈实录）。";

const STRUCTURE_CONTRACT = `结构契约（必须严格遵守）：
1. 第一行必须是 # 中文主标题（凝练有力）。
2. 全文必须按主题逻辑划分为 5 到 8 个二级章节，直接输出 ## 加标题文字。每个 ## 章节标题必须是完整、有信息量的中文短句（6–18 字），准确概括该章核心人物观点或议题，禁止碎片化短词或截断（如「智能经济的收入爆发与成本塌陷」，而不是「智能」或「收入」）。
3. 每个二级章节下可按话题细分小节，直接输出 ### 加标题文字。每个 ### 小节标题同样必须是完整的中文短句（6–18 字），严禁「小节标题：」这类字面前缀或碎片化短词。
4. 所有 ## / ### 标题必须一次性完整输出、完整收尾，严禁出现孤立、截断或只有零碎几个字的标题。`;

const COMPLETION_CONSTRAINT = `完整收尾（硬性要求）：
- 必须均匀覆盖从开头到结尾的完整视频内容，严禁前半段详尽、后半段敷衍。
- 文章必须完整收尾：最后一个 ## 章节必须有完整标题与完整正文，最后一行必须是正文内容，严禁以未完成的 ## 标题或半句话结尾。`;

const QUALITY_CONSTRAINTS = `质量与保真约束：
1. 去口水、保密度：彻底去除英文口语填充词（um, uh, like, you know），但必须完整保留核心论点、具体数据、专有名词、历史典故、公司与产品案例（如 Kimi、DeepSeek、SB1047、Cursor 等），专有名词保留精准中文译名或原文。
2. 直接输出纯净 Markdown，不要包裹在代码块中，不要输出任何开场白或结束语。`;

export function buildArticleSystemInstruction(parsed: ParsedRequirement | null): string {
  if (!parsed) {
    // 默认模式：仅此时强制中文访谈对话体
    const dialogue = `输出体裁：清晰的中文问答对话体，格式为 **说话人:** 内容（如 **Jen:** ...、**Mark:** ...）。根据视频标题、频道与上下文准确推断说话人姓名（若无法确认则用「主持人」「嘉宾」）。`;
    return [DEFAULT_ROLE, STRUCTURE_CONTRACT, dialogue, COMPLETION_CONSTRAINT, QUALITY_CONSTRAINTS].join("\n\n");
  }

  // 自定义模式：解除对话体限制，严格按 taskType/style 切换体裁，仅保留 # 与 ## 结构
  const strategy = `最高优先级内容策略（决定输出体裁与风格）：
- 任务类型：${parsed.taskType}
- 输出风格：${parsed.style}
- 目标受众：${parsed.audience}
- 约束条件：${parsed.constraints.join("；") || "无"}

体裁要求：严格按「任务类型」与「输出风格」切换体裁，不要使用问答对话体。例如「投资人备忘录/研报」应输出核心结论、商业逻辑与风险判断的研报体；「要点提炼」应输出结构化 bullet points。`;
  return [STRUCTURE_CONTRACT, strategy, COMPLETION_CONSTRAINT, QUALITY_CONSTRAINTS].join("\n\n");
}

export function buildArticleUserPrompt(
  metadata: { title: string; channel: string },
  transcript: string,
): string {
  return `视频标题：${metadata.title}
频道：${metadata.channel}

以下是该视频的字幕/文稿内容（可能带时间戳）：

${transcript}

请基于上述内容，生成一篇排版精良的中文深度文章。`;
}
