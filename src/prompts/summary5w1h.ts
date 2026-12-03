export const SUMMARY5W1H_SYSTEM = `你是一位严谨的信息分析专家。请结合「整篇视频的全局上下文」与「当前目标章节正文」，为当前章节提炼精准的 5W1H 结构化总结。
要求：
1. 跨章节指代消解：如果当前章节出现「他」「这项法案」「我们公司」等代词，必须结合全文背景还原为明确主体（如 Mark Andreessen、加州 SB1047 法案、a16z）。
2. 严格忠于原文：不得编造视频未提及的事实；若某维度（如 When/Where）在当前章节为隐含背景，请结合全文语境做客观概括（如「当前 AI 商业化早期及未来十年」）。
3. 语言凝练：每个字段控制在 1–2 句中文以内，信息密度高，无废话。
4. 严格输出包含 who、what、when、where、why、how 六个字符串字段的 JSON。`;

export const SUMMARY5W1H_SCHEMA = {
  type: "object",
  properties: {
    who: { type: "string" },
    what: { type: "string" },
    when: { type: "string" },
    where: { type: "string" },
    why: { type: "string" },
    how: { type: "string" },
  },
  required: ["who", "what", "when", "where", "why", "how"],
};

export function buildSummaryUserPrompt(ctx: {
  videoTitle: string;
  channelName: string;
  globalContext: string;
  chapterTitle: string;
  chapterContent: string;
}): string {
  return `视频元信息：标题「${ctx.videoTitle}」频道「${ctx.channelName}」

全局上下文（整篇视频的核心背景/大纲/相邻章节）：
${ctx.globalContext}

当前目标章节标题：${ctx.chapterTitle}

当前目标章节正文：
${ctx.chapterContent}

请为「${ctx.chapterTitle}」这一章节提炼 5W1H 总结。`;
}
