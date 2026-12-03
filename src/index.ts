import { Hono } from "hono";
import { parseVideoId, fetchTranscript, TranscriptError } from "./services/youtube";
import { generateJSON, streamMarkdown, streamMarkdownFromVideo, GeminiError } from "./services/gemini";
import { SessionStore, extractChapters } from "./services/session";
import { REQUIREMENT_SYSTEM, REQUIREMENT_SCHEMA, requirementPrompt } from "./prompts/requirement";
import { buildArticleSystemInstruction, buildArticleUserPrompt } from "./prompts/article";
import { SUMMARY5W1H_SYSTEM, SUMMARY5W1H_SCHEMA, buildSummaryUserPrompt } from "./prompts/summary5w1h";
import {
  GenerateRequestSchema,
  GenerateFromTextSchema,
  ParsedRequirementSchema,
  Summary5W1HSchema,
  type Env,
  type ParsedRequirement,
  type SessionRecord,
  type ChapterRecord,
  type TranscriptSource,
} from "./types";

const app = new Hono<{ Bindings: Env }>();

function clientOpts(env: Env) {
  return { apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL };
}

// 全局上下文分层：全文 ≤ 18000 字直接附全文；否则附大纲 + 前后相邻章节。
function buildGlobalContext(session: SessionRecord, chapter: ChapterRecord): string {
  const full = session.articleMarkdown;
  if (full.length <= 18000) return full;
  const outline = session.chapters.map((ch) => `- ${ch.title}`).join("\n");
  const idx = chapter.index - 1;
  const adjacent = session.chapters
    .slice(Math.max(0, idx - 1), Math.min(session.chapters.length, idx + 2))
    .map((ch) => `## ${ch.title}\n${ch.content}`)
    .join("\n\n");
  return `全文大纲：\n${outline}\n\n前后相邻章节：\n${adjacent}`;
}

// 共享的流式文章生成编排
async function streamArticle(
  env: Env,
  executionCtx: { waitUntil: (promise: Promise<unknown>) => void } | undefined,
  input: {
    sessionId: string;
    videoId: string;
    videoTitle: string;
    channelName: string;
    source: TranscriptSource;
    transcript: string;
    userRequirement: string;
    videoUrl?: string;
  },
): Promise<Response> {
  const store = new SessionStore(env.SESSIONS);
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      try {
        // 自然语言要求结构化解析
        let parsedRequirement: ParsedRequirement | null = null;
        if (input.userRequirement.trim().length > 0) {
          parsedRequirement = await generateJSON(
            clientOpts(env),
            requirementPrompt(input.userRequirement),
            REQUIREMENT_SCHEMA,
            ParsedRequirementSchema,
            REQUIREMENT_SYSTEM,
          );
        }

        send("session", {
          sessionId: input.sessionId,
          videoTitle: input.videoTitle,
          channelName: input.channelName,
          transcriptSource: input.source,
          parsedRequirement,
        });

        const system = buildArticleSystemInstruction(parsedRequirement);
        const userPrompt = input.videoUrl
          ? `请直接观看并理解该 YouTube 视频（${input.videoUrl}）的完整内容，生成一篇排版精良的中文深度文章：去口语、保密度、均匀覆盖全片、完整收尾；每个 ## 章节标题与 ### 小节标题都必须是完整、有信息量的中文短句（6–18 字），准确概括核心观点或议题，禁止碎片化短词或截断。`
          : buildArticleUserPrompt(
              { title: input.videoTitle, channel: input.channelName },
              input.transcript,
            );
        const gen = input.videoUrl
          ? streamMarkdownFromVideo(clientOpts(env), system, input.videoUrl, userPrompt)
          : streamMarkdown(clientOpts(env), system, userPrompt);
        let fullMarkdown = "";
        for await (const delta of gen) {
          fullMarkdown += delta;
          send("delta", { text: delta });
        }

        const chapters = extractChapters(fullMarkdown);
        const session: SessionRecord = {
          sessionId: input.sessionId,
          createdAt: new Date().toISOString(),
          videoId: input.videoId,
          videoTitle: input.videoTitle,
          channelName: input.channelName,
          transcriptSource: input.source,
          userRequirement: input.userRequirement,
          parsedRequirement,
          articleMarkdown: fullMarkdown,
          chapters,
          summaries: {},
        };
        if (executionCtx) executionCtx.waitUntil(store.save(session));
        else await store.save(session);

        send("done", { sessionId: input.sessionId, chapters: chapters.map((ch) => ({ id: ch.id, title: ch.title })) });
        controller.close();
      } catch (e) {
        let code = e instanceof TranscriptError ? e.code : "GENERATE_FAILED";
        let msg = e instanceof Error ? e.message : String(e);
        if (input.videoUrl && e instanceof GeminiError && (e.status === 400 || e.status === 403 || e.status === 404)) {
          // 视频直读上游错误（无效/私密/不支持）：结构化日志保留原始详情，UI 转译为友好提示
          console.warn(`[gemini-video] upstream ${e.status}`, e.message.slice(0, 500));
          code = "video_unavailable";
          msg = "无法访问该视频（链接可能无效、视频为私密或暂不支持直读），请检查链接或使用下方「粘贴字幕/文稿」继续生成";
        }
        send("error", { code, message: msg });
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

app.get("/api/health", (c) =>
  c.json({
    ok: true,
    hasGeminiKey: Boolean(c.env.GEMINI_API_KEY),
    hasProxy: Boolean(c.env.WEBSHARE_PROXY_URLS),
    hasKV: Boolean(c.env.SESSIONS),
  }),
);

// 主文章生成：SSE 流式（YouTube 链接）
app.post("/api/generate", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = GenerateRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "invalid request", details: parsed.error.message }, 400);
  }
  const { url, userRequirement } = parsed.data;
  const videoId = parseVideoId(url);
  if (!videoId) return c.json({ error: "请输入有效的 YouTube 链接" }, 400);

  const sessionId = crypto.randomUUID();

  try {
    const r = await fetchTranscript(videoId, { WEBSHARE_PROXY_URLS: c.env.WEBSHARE_PROXY_URLS });
    return streamArticle(c.env, c.executionCtx, {
      sessionId,
      videoId,
      videoTitle: r.metadata.videoTitle,
      channelName: r.metadata.channelName,
      source: r.source,
      transcript: r.transcript,
      userRequirement,
    });
  } catch (e) {
    // Tier 4：Gemini 原生视频直读兜底（绕过字幕提取风控）
    if (e instanceof TranscriptError && e.code === "edge_blocked") {
      const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
      return streamArticle(c.env, c.executionCtx, {
        sessionId,
        videoId,
        videoTitle: `YouTube 视频 ${videoId}`,
        channelName: "",
        source: "gemini_video",
        transcript: "",
        videoUrl,
        userRequirement,
      });
    }
    const code = e instanceof TranscriptError ? e.code : "GENERATE_FAILED";
    const msg = e instanceof Error ? e.message : String(e);
    return c.json({ code, message: msg }, 502);
  }
});

// 粘贴字幕/文稿直接生成（任意情况下兜底）
app.post("/api/generate-from-text", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = GenerateFromTextSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "invalid request", details: parsed.error.message }, 400);
  }
  const { text, userRequirement } = parsed.data;

  return streamArticle(c.env, c.executionCtx, {
    sessionId: crypto.randomUUID(),
    videoId: "",
    videoTitle: "用户粘贴的字幕/文稿",
    channelName: "",
    source: "pasted",
    transcript: text,
    userRequirement,
  });
});

// 章节级 5W1H：请求体必须为空，服务端从 KV 读上下文
app.post("/api/sessions/:sessionId/chapters/:chapterId/5w1h", async (c) => {
  const { sessionId, chapterId } = c.req.param();
  const store = new SessionStore(c.env.SESSIONS);

  const session = await store.load(sessionId);
  if (!session) return c.json({ error: "会话已过期，请重新生成" }, 404);

  const chapter = session.chapters.find((ch) => ch.id === chapterId);
  if (!chapter) return c.json({ error: "章节不存在" }, 404);

  const cached = session.summaries[chapterId];
  if (cached) return c.json({ chapterId, cached: true, summary: cached });

  try {
    const summary = await generateJSON(
      clientOpts(c.env),
      buildSummaryUserPrompt({
        videoTitle: session.videoTitle,
        channelName: session.channelName,
        globalContext: buildGlobalContext(session, chapter),
        chapterTitle: chapter.title,
        chapterContent: chapter.content,
      }),
      SUMMARY5W1H_SCHEMA,
      Summary5W1HSchema,
      SUMMARY5W1H_SYSTEM,
    );

    session.summaries[chapterId] = summary;
    await store.save(session);

    return c.json({ chapterId, cached: false, summary });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return c.json({ error: msg }, 502);
  }
});

// 静态资源（public/）+ 404 兜底
app.get("*", async (c) => {
  const asset = await c.env.ASSETS.fetch(c.req.raw);
  if (asset.status < 400) return asset;
  return c.notFound();
});

export default app;
