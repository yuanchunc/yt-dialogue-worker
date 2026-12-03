import type { TranscriptSource } from "../types";

export interface TranscriptCue {
  start: number; // 秒
  dur: number; // 秒
  text: string;
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/**
 * 解析常见 YouTube URL 形状为 11 位 videoId，非法输入返回 null。
 * 支持: watch?v=、youtu.be/、/shorts/、/embed/、/live/，以及裸 11 位 id。
 */
export function parseVideoId(url: string): string | null {
  if (typeof url !== "string" || url.trim() === "") return null;
  const trimmed = url.trim();

  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return validId(trimmed);
  }

  const host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");

  if (host === "youtu.be") {
    const id = u.pathname.split("/").filter(Boolean)[0] ?? "";
    return validId(id);
  }

  if (host === "youtube.com" || host.endsWith(".youtube.com")) {
    if (u.pathname === "/watch") {
      return validId(u.searchParams.get("v") ?? "");
    }
    const m = /\/(shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/.exec(u.pathname);
    if (m) return validId(m[2]);
  }

  return validId(trimmed);
}

function validId(id: string): string | null {
  return VIDEO_ID_RE.test(id) ? id : null;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** 解码 HTML 实体（数字、十六进制、常见命名实体），用于字幕文本清洗。 */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#(\d+);/g, (m, d: string) => {
      const code = Number(d);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (m, h: string) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    })
    .replace(/&([a-zA-Z]+);/g, (m, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

/** 解析传统 XML 字幕（`<text start="..." dur="...">...</text>`）。 */
export function parseTranscriptXML(xml: string): TranscriptCue[] {
  const cues: TranscriptCue[] = [];
  const re = /<text\b([^>]*)>([\s\S]*?)<\/text\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1] ?? "";
    const start = parseFloat(extractAttr(attrs, "start") ?? "");
    const dur = parseFloat(extractAttr(attrs, "dur") ?? "");
    const text = decodeHtmlEntities(m[2] ?? "").trim();
    if (!Number.isNaN(start)) {
      cues.push({ start, dur: Number.isNaN(dur) ? 0 : dur, text });
    }
  }
  return cues;
}

interface Json3Event {
  tStartMs?: number;
  dDurationMs?: number;
  segs?: Array<{ utf8?: string }>;
}

/** 解析 YouTube json3 字幕（`{ "events": [{ tStartMs, dDurationMs, segs: [{ utf8 }] }] }`）。 */
export function parseTranscriptJSON3(raw: string): TranscriptCue[] {
  let events: Json3Event[];
  try {
    const data: unknown = JSON.parse(raw);
    events = Array.isArray(data)
      ? (data as Json3Event[])
      : (((data as { events?: Json3Event[] }).events) ?? []);
  } catch {
    return [];
  }
  return events
    .map((e) => ({
      start: (e?.tStartMs ?? 0) / 1000,
      dur: (e?.dDurationMs ?? 0) / 1000,
      text: decodeHtmlEntities((e?.segs ?? []).map((s) => s?.utf8 ?? "").join("")).trim(),
    }))
    .filter((c) => c.text.length > 0);
}

function extractAttr(attrs: string, name: string): string | null {
  const m = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, "i").exec(attrs);
  return m ? (m[1] ?? null) : null;
}

const NOISE_RE = /\s*\[[^\]]*\]\s*/g;
const DUP_WORD_RE = /(\p{L}+)(?:\s+\1)+/giu;

/** 单条字幕文本清洗：去除 [Music]/[Applause] 等噪声、压缩空白、合并相邻重复词。 */
export function cleanCueText(text: string): string {
  return text
    .replace(NOISE_RE, " ")
    .replace(/\s+/g, " ")
    .replace(DUP_WORD_RE, "$1")
    .trim();
}

const WINDOW_SECONDS = 30;

/**
 * 清洗并按 30 秒级时间窗合并为自然段落，输出格式：
 * `[MM:SS] 段落文本`（段落间以空行分隔），显著降低 token 消耗并提升长视频连贯性。
 */
export function cleanAndMergeTranscript(cues: TranscriptCue[]): string {
  const cleaned = cues
    .map((c) => ({ start: c.start, dur: c.dur, text: cleanCueText(c.text) }))
    .filter((c) => c.text.length > 0)
    .sort((a, b) => a.start - b.start);

  const paragraphs: string[] = [];
  let buffer: TranscriptCue[] = [];
  let windowStart = 0;

  const flush = () => {
    if (buffer.length === 0) return;
    paragraphs.push(`[${formatTimestamp(windowStart)}] ${buffer.map((c) => c.text).join(" ")}`);
    buffer = [];
  };

  for (const cue of cleaned) {
    if (buffer.length === 0) {
      windowStart = cue.start;
      buffer.push(cue);
      continue;
    }
    const span = cue.start + cue.dur - windowStart;
    buffer.push(cue);
    if (span >= WINDOW_SECONDS) flush();
  }
  flush();

  return paragraphs.join("\n\n");
}

function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mm = Math.floor(total / 60);
  const ss = total % 60;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Phase 2：三级降级字幕拉取（直连 → 代理 → 硬编码兜底）
// ---------------------------------------------------------------------------

export interface YouTubeMetadata {
  videoId: string;
  videoTitle: string;
  channelName: string;
}

export interface TranscriptResult {
  metadata: YouTubeMetadata;
  transcript: string;
  source: TranscriptSource;
}

export interface CaptionTrack {
  baseUrl?: string;
  languageCode?: string;
  name?: string | { simpleText?: string };
  kind?: string;
}

interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
}

interface FetchLikeResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

type Fetcher = (url: string, init: FetchInit) => Promise<FetchLikeResponse>;

// YouTube 公共 INNERTUBE key（非机密：YouTube 网页客户端内置的公开常量，无任何特权访问）
const INNERTUBE_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const INNERTUBE_URL = `https://www.youtube.com/youtubei/v1/player?key=${INNERTUBE_KEY}&prettyPrint=false`;
const WEB_CLIENT_VERSION = "2.20241219.01.00";
const ANDROID_CLIENT_VERSION = "19.09.37";
const ANDROID_UA = "com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip";
const WATCH_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const FALLBACK_VIDEO_ID = "xRh2sVcNXQ8";

/** 逗号分隔的代理 URL 字符串 → 数组。 */
export function parseProxyUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 轨道优先级：手动中文 > 手动英文 > 自动英文(asr) > 首个可用。 */
export function pickCaptionTrack(tracks: CaptionTrack[]): CaptionTrack | null {
  if (tracks.length === 0) return null;
  const manual = tracks.filter((t) => t.kind !== "asr");
  const pool = manual.length > 0 ? manual : tracks;

  const zh = pool.find((t) => ["zh-Hans", "zh-CN", "zh-TW", "zh"].includes(t.languageCode ?? ""));
  if (zh) return zh;

  const enManual = pool.find((t) => (t.languageCode ?? "").toLowerCase().startsWith("en"));
  if (enManual) return enManual;

  const enAsr = tracks.find(
    (t) => (t.languageCode ?? "").toLowerCase().startsWith("en") && t.kind === "asr",
  );
  if (enAsr) return enAsr;

  return tracks[0] ?? null;
}

function innerTubeBody(videoId: string): string {
  return JSON.stringify({
    context: {
      client: { clientName: "WEB", clientVersion: WEB_CLIENT_VERSION, hl: "en" },
    },
    videoId,
  });
}

interface PlayerData {
  videoDetails?: { title?: string; author?: string };
  captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: CaptionTrack[] } };
}

async function fetchInnerTube(videoId: string, fetcher: Fetcher): Promise<PlayerData> {
  const res = await fetcher(INNERTUBE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: innerTubeBody(videoId),
  });
  if (!res.ok) throw new TranscriptError(`InnerTube HTTP ${res.status}`, "blocked");
  return (await res.json()) as PlayerData;
}

/** ANDROID 客户端上下文（配合 userAgent），经 forward 代理模式绕过 #6903。 */
async function fetchInnerTubeAndroid(videoId: string, fetcher: Fetcher): Promise<PlayerData> {
  const res = await fetcher(INNERTUBE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      context: {
        client: {
          clientName: "ANDROID",
          clientVersion: ANDROID_CLIENT_VERSION,
          androidSdkVersion: 30,
          userAgent: ANDROID_UA,
          hl: "en",
        },
      },
      videoId,
    }),
  });
  if (!res.ok) throw new TranscriptError(`InnerTube ANDROID HTTP ${res.status}`, "blocked");
  return (await res.json()) as PlayerData;
}

function parseYtInitialPlayerResponse(html: string): PlayerData | null {
  const m = /ytInitialPlayerResponse\s*=\s*(\{[\s\S]*?\});/.exec(html);
  if (!m) return null;
  try {
    return JSON.parse(m[1]) as PlayerData;
  } catch {
    return null;
  }
}

async function fetchWatchPagePlayer(videoId: string, fetcher: Fetcher): Promise<PlayerData | null> {
  const res = await fetcher(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
    method: "GET",
    headers: { "User-Agent": WATCH_UA, "Accept-Language": "en-US,en;q=0.9" },
  });
  if (!res.ok) return null;
  return parseYtInitialPlayerResponse(await res.text());
}

export type TranscriptErrorCode = "no_captions" | "edge_blocked" | "blocked";

export class TranscriptError extends Error {
  code: TranscriptErrorCode;
  constructor(message: string, code: TranscriptErrorCode = "blocked") {
    super(message);
    this.code = code;
  }
}

function hasCaptions(p: PlayerData): boolean {
  return (p.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []).length > 0;
}

function extractInnerTubeApiKey(html: string): string | null {
  const m = /"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/.exec(html);
  return m ? (m[1] ?? null) : null;
}

function extractEmbedClientVersion(html: string): string | null {
  const m = /"INNERTUBE_CONTEXT_CLIENT_VERSION"\s*:\s*"([^"]+)"/.exec(html);
  return m ? (m[1] ?? null) : null;
}

/** embed 页兜底：提取 INNERTUBE_API_KEY + TVHTML5_SIMPLY_EMBEDDED_PLAYER 客户端（边缘更不易被风控）。 */
async function fetchEmbedPlayer(videoId: string, fetcher: Fetcher): Promise<PlayerData | null> {
  try {
    const embedRes = await fetcher(`https://www.youtube.com/embed/${videoId}`, {
      method: "GET",
      headers: { "User-Agent": WATCH_UA },
    });
    if (!embedRes.ok) return null;
    const html = await embedRes.text();
    const key = extractInnerTubeApiKey(html);
    if (!key) return null;
    const clientVersion = extractEmbedClientVersion(html) ?? WEB_CLIENT_VERSION;
    const iurl = `https://www.youtube.com/youtubei/v1/player?key=${key}&prettyPrint=false`;
    const res = await fetcher(iurl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        context: { client: { clientName: "TVHTML5_SIMPLY_EMBEDDED_PLAYER", clientVersion, hl: "en" } },
        videoId,
      }),
    });
    if (!res.ok) return null;
    return (await res.json()) as PlayerData;
  } catch {
    return null;
  }
}

/** 元信息 + 字幕轨道：多策略依次尝试（InnerTube WEB → watch 页 → embed 页）。 */
async function fetchPlayerData(videoId: string, fetcher: Fetcher): Promise<PlayerData> {
  let web: PlayerData | null = null;
  try {
    web = await fetchInnerTube(videoId, fetcher);
    if (hasCaptions(web)) return web;
  } catch {
    web = null;
  }

  let android: PlayerData | null = null;
  try {
    android = await fetchInnerTubeAndroid(videoId, fetcher);
    if (hasCaptions(android)) return android;
  } catch {
    android = null;
  }

  const watch = await fetchWatchPagePlayer(videoId, fetcher);
  if (watch && hasCaptions(watch)) return watch;

  const embed = await fetchEmbedPlayer(videoId, fetcher);
  if (embed && hasCaptions(embed)) return embed;

  if (embed) return embed;
  if (watch) return watch;
  if (android) return android;
  if (web) return web;
  throw new TranscriptError(`无法获取视频 ${videoId} 的播放器数据（可能被风控拦截）`, "blocked");
}

async function fetchCaptionCues(baseUrl: string, fetcher: Fetcher): Promise<TranscriptCue[]> {
  const sep = baseUrl.includes("?") ? "&" : "?";
  const jsonUrl = `${baseUrl}${sep}fmt=json3`;
  try {
    const res = await fetcher(jsonUrl, { method: "GET", headers: {} });
    if (res.ok) {
      const cues = parseTranscriptJSON3(await res.text());
      if (cues.length > 0) return cues;
    }
  } catch {
    // 回退到 XML
  }
  const res = await fetcher(baseUrl, { method: "GET", headers: {} });
  if (!res.ok) throw new TranscriptError(`字幕请求 HTTP ${res.status}`, "blocked");
  return parseTranscriptXML(await res.text());
}

async function fetchViaFetcher(
  videoId: string,
  fetcher: Fetcher,
  source: TranscriptSource,
): Promise<TranscriptResult> {
  const player = await fetchPlayerData(videoId, fetcher);
  const title = player.videoDetails?.title ?? "";
  const channel = player.videoDetails?.author ?? "";
  const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  const track = pickCaptionTrack(tracks);
  if (!track?.baseUrl) {
    throw new TranscriptError(
      title ? "该视频没有可用的字幕轨道" : "未获取到有效视频信息（可能被风控拦截）",
      title ? "no_captions" : "blocked",
    );
  }
  const cues = await fetchCaptionCues(track.baseUrl, fetcher);
  if (cues.length === 0) throw new TranscriptError("字幕内容为空", "no_captions");
  return {
    metadata: { videoId, videoTitle: title, channelName: channel },
    transcript: cleanAndMergeTranscript(cues),
    source,
  };
}

const DIRECT_TIMEOUT_MS = 12000;

const directFetcher: Fetcher = (url, init) =>
  fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(DIRECT_TIMEOUT_MS),
  });

export interface TranscriptEnv {
  WEBSHARE_PROXY_URLS?: string;
}

/** 三级降级：Tier1 直连 → Tier2 代理 → Tier3 硬编码兜底（仅示例视频）。 */
export async function fetchTranscript(
  videoId: string,
  env: TranscriptEnv,
): Promise<TranscriptResult> {
  let directErr: unknown;
  try {
    return await fetchViaFetcher(videoId, directFetcher, "direct");
  } catch (e) {
    directErr = e;
  }

  const proxies = parseProxyUrls(env.WEBSHARE_PROXY_URLS);
  if (proxies.length > 0) {
    try {
      const { fetchWithProxies } = await import("./proxy-fetch");
      const proxyFetcher: Fetcher = (url, init) => fetchWithProxies(url, proxies, init);
      return await fetchViaFetcher(videoId, proxyFetcher, "proxy");
    } catch {
      // 继续尝试兜底
    }
  }

  if (videoId === FALLBACK_VIDEO_ID) {
    const fallback = await import("../data/fallback-transcript");
    return {
      metadata: {
        videoId,
        videoTitle: fallback.FALLBACK_TITLE,
        channelName: fallback.FALLBACK_CHANNEL,
      },
      transcript: fallback.FALLBACK_TRANSCRIPT,
      source: "fallback",
    };
  }

  if (directErr instanceof TranscriptError && directErr.code === "no_captions") {
    throw new TranscriptError(
      "该视频没有可用的字幕轨道，请换一个有字幕的视频或粘贴字幕文本",
      "no_captions",
    );
  }
  throw new TranscriptError(
    "YouTube 边缘风控拦截 + workerd #6903 代理隧道受限，无法自动提取字幕",
    "edge_blocked",
  );
}
