# yt-dialogue-worker

将带字幕的 YouTube 视频流式转化为排版精良的中文深度对话文章，并支持自然语言自定义要求与章节级 `[5W1H]` 结构化总结。部署于 Cloudflare Workers，零 Node.js 不兼容依赖。

## 在线演示与快速启动

- **公网演示**：<https://yt-dialogue-worker.qxchen0601.workers.dev>
- **本地启动**：
  ```bash
  npm install
  npx wrangler dev          # http://localhost:8787
  ```
- **环境变量**（本地写入 `.dev.vars`，线上用 `wrangler secret put`）：
  | 变量 | 必填 | 说明 |
  |---|---|---|
  | `GEMINI_API_KEY` | ✅ | Google AI Studio 免费 Key |
  | `GEMINI_MODEL` | ❌ | 默认 `gemini-2.5-flash`（已写入 `wrangler.jsonc` vars） |
  | `WEBSHARE_PROXY_URLS` | ❌ | 逗号分隔的代理 `http://user:pass@host:port,...` |
- **测试 / 类型检查**：`npm test`、`npm run typecheck`
- **部署**：`npx wrangler deploy`

## 系统架构概览

```
┌───────────────────────────────────────────────────────────────┐
│                    Cloudflare Edge Worker                       │
│                                                                │
│  public/ (Static Assets: index.html / styles.css / app.js)      │
│  src/index.ts (Hono 路由: /api/generate / 5w1h / health)        │
│      │                        │                        │        │
│      ▼                        ▼                        ▼        │
│  src/services/youtube     src/services/gemini      src/services/session
│  多级字幕降级               REST SSE + JSON Schema   Cloudflare KV
└──────┬─────────────────────────┬─────────────────────────┬──────┘
       │                         │                         │
       ▼                         ▼                         ▼
  YouTube 字幕                Gemini API              KV Namespace
  (直连→代理→兜底→粘贴)      (streamGenerateContent)   SESSIONS
```

## 五个必答模块

### 1. 如何获取和处理 YouTube 字幕

采用**多级降级 + 客户端/代理多策略**，保证边缘可用：

1. **Tier 1 直连（多客户端）**：依次尝试 InnerTube WEB 客户端、ANDROID 客户端（配合 `com.google.android.youtube/19.09.37` userAgent）、watch 页 `ytInitialPlayerResponse`、embed 页 `INNERTUBE_API_KEY` + `TVHTML5_SIMPLY_EMBEDDED_PLAYER` 四种直连策略，任一首命即可拿到 `captionTracks`。
2. **Tier 2 代理（双模式）**：若直连被 429/验证码拦截且配置了 `WEBSHARE_PROXY_URLS`，用 `cloudflare:sockets` 尝试两种隧道：① 绝对 URI forward 代理（明文连代理、由代理端代为完成 HTTPS，可绕过 workerd #6903 的 `startTls` SNI 缺陷）；② CONNECT + `startTls()` 隧道。随机起点轮换最多 3 个代理。
3. **Tier 3 兜底**：示例视频 `xRh2sVcNXQ8` 内置清洗字幕，保证演示永远可用。
4. **终极兜底（粘贴文稿）**：任何视频/任何网络环境都可用 `POST /api/generate-from-text` 粘贴字幕/SRT/纯文本直接生成，完整走通「生成 + 5W1H」流程。

**为何用 `cloudflare:sockets`**：Workers 原生 `fetch` 不支持自定义 HTTP 代理；只有底层 TCP socket 能实现 CONNECT 隧道或绝对 URI forward 代理。轨道优先级：手动中文 > 手动英文 > 自动英文(asr) > 首个可用。字幕经 HTML 实体解码、`[Music]` 噪声去除、相邻重复词合并，再按 30–45 秒时间窗合并为 `[MM:SS] 段落`，显著降低 token 消耗、提升长视频连贯性。

### 2. 如何调用 Gemini 并实现流式输出

- **直调 REST 而非 SDK**：原生 `fetch` 调 `:streamGenerateContent?alt=sse`，Key 走 `x-goog-api-key` 头（不拼 URL，防日志泄露），避免重型 SDK 体积膨胀。
- **流式透传 + 归集**：用 `ReadableStream` 把 `session` / `delta` / `done` 事件以 SSE 实时推给前端；同时本地累加全文，供流结束后确定性切章。
- **`ctx.waitUntil()` 可靠落盘**：流结束后用 `waitUntil(sessionStore.save(...))` 保证 KV 写入完成，不阻塞流关闭。
- **429/503 指数退避**：结构化与流式请求均对限流做最多 2 次退避重试。

### 3. 如何根据用户生成要求影响输出结果

不做简单字符串拼接，而是**按需触发的四维意图结构化解析**：仅当用户输入非空时，用 Gemini JSON Schema 把自然语言归一为 `{ taskType, style, audience, constraints }`，零空白开销。解析结果作为「最高优先级内容策略」注入 System Prompt **决定输出体裁与风格**（如「投资人备忘录」→ 研报体、「要点提炼」→ bullet points），且**与底层 `##` 章节结构契约解耦**——无论体裁如何变化，都必须输出 `# 主标题` + 多个 `##` 章节，保证 5W1H 锚点永不被破坏。

### 4. 如何实现章节级 5W1H 总结

- **零前端回传协议**：`POST /api/sessions/:sessionId/chapters/:chapterId/5w1h` 请求体为空，服务端从 KV 读会话上下文（整篇全局背景 + 目标章节原文），前端永不重传整篇文章——这是本项目的关键考点。
- **上下文分层**：全文 ≤ 18000 字直接附全文；否则附全局大纲 + 前后相邻章节，实现跨章节指代消解。
- **强约束 + 校验 + 缓存**：Gemini JSON Schema 严格返回 6 字段，经 Zod 校验，命中缓存直接返回 `cached: true`。

### 5. 主要工程取舍和亮点

- **为何选 KV 而非内存 / Durable Objects / D1**：Workers 无状态约束下，KV 以最低复杂度满足「服务端上下文持久化」；D1 引入 SQL 成本、DO 引入按对象计费，均超出本题所需。本地开发无 KV 时降级为内存 `Map` 并告警。
- **刻意克制、避免过度设计**：未引入前端框架（原生 HTML/CSS/ESM）、未上向量库或 Agent 循环，聚焦首字延迟（TTFT）与代码可读性；核心逻辑（URL 解析、字幕清洗、切章、Schema）全部纯函数可单测（Vitest 23 例）。
- **已知平台约束（如实记录）**：
  - **YouTube 对数据中心 IP 反爬**：Cloudflare 与 Webshare 的数据中心 IP 在「字幕相关端点」（InnerTube/timedtext）会拿到空的 `videoDetails`/`captionTracks` 或 429，即使主站可达（如 `/generate_204` 返回 204）。
  - **workerd #6903 已被 forward 代理绕过**：`startTls({ expectedServerHostname })` 在生产边缘被忽略、不发送 SNI 导致 CONNECT 隧道失败；新增的绝对 URI forward 代理模式已在边缘验证可用（example.com 200 / youtube 204），成功绕过该缺陷，但受限于上一条的 YouTube IP 反爬。故提供「粘贴文稿」终极兜底，保证任何环境下都能跑通完整生成 + 5W1H 流程。
- **面向生产级的演进路径**：超长视频 Map-Reduce / Context Caching、无字幕视频 ASR 兜底、5W1H 事实幻觉离线 Eval 集、多模型路由与可观测性。
