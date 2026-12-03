import { z } from "zod";

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

export class GeminiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export interface GeminiClientOptions {
  apiKey: string;
  model?: string;
}

function modelName(opts: GeminiClientOptions): string {
  return opts.model ?? "gemini-2.5-flash";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 直调 Gemini REST API；对 429/503 做指数退避重试（最多 retries 次）。 */
async function fetchWithBackoff(
  url: string,
  body: string,
  apiKey: string,
  retries = 2,
): Promise<Response> {
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body,
    });
    if ((res.status !== 429 && res.status !== 503) || attempt >= retries) break;
    await sleep(1000 * 2 ** attempt);
  }
  return res;
}

function extractText(data: unknown): string {
  const candidates = (data as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  })?.candidates;
  return candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
}

/**
 * 结构化 JSON 生成：responseMimeType=application/json + responseSchema，
 * 返回前做 Zod 严格校验。
 */
export async function generateJSON<T>(
  opts: GeminiClientOptions,
  prompt: string,
  responseSchema: Record<string, unknown>,
  zodSchema: z.ZodType<T>,
  systemInstruction?: string,
): Promise<T> {
  const url = `${BASE}/${modelName(opts)}:generateContent`;
  const body = JSON.stringify({
    ...(systemInstruction ? { systemInstruction: { parts: [{ text: systemInstruction }] } } : {}),
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: "application/json", responseSchema },
  });
  const res = await fetchWithBackoff(url, body, opts.apiKey);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new GeminiError(`Gemini HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);
  }
  const text = extractText(await res.json());
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GeminiError(`Gemini returned non-JSON: ${text.slice(0, 200)}`);
  }
  const result = zodSchema.safeParse(parsed);
  if (!result.success) {
    throw new GeminiError(`Zod validation failed: ${result.error.message}`);
  }
  return result.data;
}

async function* parseSSE(res: Response): AsyncGenerator<string> {
  if (!res.body) throw new GeminiError("no response body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") return;
      try {
        const text = extractText(JSON.parse(payload));
        if (text) yield text;
      } catch {
        // 忽略无法解析的 SSE 行
      }
    }
  }
}

async function streamGenerate(opts: GeminiClientOptions, body: unknown): Promise<Response> {
  const url = `${BASE}/${modelName(opts)}:streamGenerateContent?alt=sse`;
  const res = await fetchWithBackoff(url, JSON.stringify(body), opts.apiKey);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new GeminiError(`Gemini HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);
  }
  return res;
}

/** 流式 Markdown 生成：文本输入，:streamGenerateContent?alt=sse，逐块产出 text。 */
export async function* streamMarkdown(
  opts: GeminiClientOptions,
  systemInstruction: string,
  userPrompt: string,
): AsyncGenerator<string> {
  const res = await streamGenerate(opts, {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: { maxOutputTokens: 32768 },
  });
  yield* parseSSE(res);
}

/** 流式 Markdown 生成：Gemini 原生视频直读（fileData.fileUri + mediaResolution 控制 token）。 */
export async function* streamMarkdownFromVideo(
  opts: GeminiClientOptions,
  systemInstruction: string,
  videoUrl: string,
  userPrompt: string,
): AsyncGenerator<string> {
  const res = await streamGenerate(opts, {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents: [
      { role: "user", parts: [{ fileData: { fileUri: videoUrl } }, { text: userPrompt }] },
    ],
    generationConfig: { maxOutputTokens: 32768, mediaResolution: "MEDIA_RESOLUTION_LOW" },
  });
  yield* parseSSE(res);
}
