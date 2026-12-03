import { z } from "zod";

export interface Env {
  GEMINI_API_KEY: string;
  GEMINI_MODEL?: string;
  WEBSHARE_PROXY_URLS?: string; // 逗号分隔: http://user:pass@host:port,...
  SESSIONS?: KVNamespace;
  ASSETS: Fetcher;
}

export const GenerateRequestSchema = z.object({
  url: z.string().url("请输入有效的 YouTube 链接"),
  userRequirement: z.string().max(1000).optional().default(""),
});

export const GenerateFromTextSchema = z.object({
  text: z.string().min(1, "请粘贴字幕或文稿").max(200000),
  userRequirement: z.string().max(1000).optional().default(""),
});

export const ParsedRequirementSchema = z.object({
  taskType: z.string(), // 如：深度访谈对话整理 / 投资人研报 / 核心观点提炼
  style: z.string(), // 如：专业克制、高信息密度 / 通俗易懂
  audience: z.string(), // 如：科技与商业专业读者 / 行业初学者
  constraints: z.array(z.string()), // 如：字数限制、视角、必须包含或排除项
});
export type ParsedRequirement = z.infer<typeof ParsedRequirementSchema>;

export const Summary5W1HSchema = z.object({
  who: z.string().min(1),
  what: z.string().min(1),
  when: z.string().min(1),
  where: z.string().min(1),
  why: z.string().min(1),
  how: z.string().min(1),
});
export type Summary5W1H = z.infer<typeof Summary5W1HSchema>;

export type TranscriptSource = "direct" | "proxy" | "fallback" | "pasted" | "gemini_video";

export interface ChapterRecord {
  id: string; // 确定性 ID: "ch-1", "ch-2", ...
  index: number; // 1-based
  title: string; // H2 标题纯文本
  content: string; // 该章节完整 Markdown 内容（不含 H2 行本身）
}

export interface SessionRecord {
  sessionId: string;
  createdAt: string;
  videoId: string;
  videoTitle: string;
  channelName: string;
  transcriptSource: TranscriptSource;
  userRequirement: string;
  parsedRequirement: ParsedRequirement | null;
  articleMarkdown: string;
  chapters: ChapterRecord[];
  summaries: Record<string, Summary5W1H>; // key 为 chapterId
}
