export const REQUIREMENT_SYSTEM = `你是一个精准的写作需求分析器。请将用户用自然语言输入的文章生成要求，严格抽取并归一为以下 4 个字段的 JSON：
- taskType（任务类型，默认「深度访谈对话整理」）
- style（输出风格，默认「专业克制、高信息密度、忠于原意」）
- audience（目标受众，默认「科技与商业领域专业读者」）
- constraints（具体约束条件数组，如字数范围、视角、强调重点、禁止项等；若无则为空数组）

规则：只抽取用户明确表达或强暗示的要求，不要编造未提及的限制；任何要求都不能取消文章按二级标题（##）分章节的结构。`;

export const REQUIREMENT_SCHEMA = {
  type: "object",
  properties: {
    taskType: { type: "string" },
    style: { type: "string" },
    audience: { type: "string" },
    constraints: { type: "array", items: { type: "string" } },
  },
  required: ["taskType", "style", "audience", "constraints"],
};

export function requirementPrompt(userRequirement: string): string {
  return `用户原始要求：\n${userRequirement}`;
}
