import type { ChapterRecord, SessionRecord } from "../types";

/**
 * 确定性解析：把生成的 Markdown 按二级标题（`## `）切成章节。
 * 每个章节获得稳定 id `ch-1` / `ch-2` / ...，作为 5W1H 的锚点。
 * content 不包含 `## ` 标题行本身；`# ` 主标题与首个 `## ` 之前的引言不纳入任何章节。
 */
export function extractChapters(markdown: string): ChapterRecord[] {
  const lines = markdown.split("\n");
  const chapters: ChapterRecord[] = [];
  let title: string | null = null;
  let body: string[] = [];

  const flush = () => {
    if (title === null) return;
    const index = chapters.length + 1;
    chapters.push({
      id: `ch-${index}`,
      index,
      title: stripMarkdown(title),
      content: body.join("\n").trim(),
    });
    title = null;
    body = [];
  };

  for (const line of lines) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      flush();
      title = match[1];
    } else if (title !== null) {
      body.push(line);
    }
  }
  flush();
  return chapters;
}

function stripMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/`(.+?)`/g, "$1")
    .trim();
}

const KEY_PREFIX = "session:";
const SESSION_TTL_SECONDS = 60 * 60 * 24; // 24 小时

/** KV 会话读写；本地未配置 KV 时降级为内存 Map（仅本地开发）。 */
export class SessionStore {
  private memory = new Map<string, SessionRecord>();

  constructor(private kv: KVNamespace | undefined) {
    if (!kv) console.warn("[session] KV 未配置，降级为内存 Map（仅本地开发）");
  }

  async save(session: SessionRecord): Promise<void> {
    if (this.kv) {
      await this.kv.put(KEY_PREFIX + session.sessionId, JSON.stringify(session), {
        expirationTtl: SESSION_TTL_SECONDS,
      });
    } else {
      this.memory.set(session.sessionId, session);
    }
  }

  async load(sessionId: string): Promise<SessionRecord | null> {
    if (this.kv) {
      const raw = await this.kv.get(KEY_PREFIX + sessionId);
      if (!raw) return null;
      try {
        return JSON.parse(raw) as SessionRecord;
      } catch {
        return null;
      }
    }
    return this.memory.get(sessionId) ?? null;
  }
}
