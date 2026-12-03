# yt-dialogue-worker

将带字幕的 YouTube 视频流式转化为排版精良的中文深度文章，并支持自然语言自定义要求与章节级 `[5W1H]` 结构化总结。部署于 Cloudflare Workers，零 Node.js 不兼容依赖、零重型前端框架、零向量库、零多轮 Agent 循环。

## 在线演示与快速启动

- **公网演示**：<https://yt-dialogue-worker.qxchen0601.workers.dev>
- **源码仓库**：<https://github.com/yuanchunc/yt-dialogue-worker>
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
  (直连→代理→兜底→视频直读→粘贴)  (streamGenerateContent)   SESSIONS
```

## 字幕提取现状：实测矩阵与降级闭环（如实记录）

这是本项目**外部约束最硬**的一环，下面给出真实排查结论，而非空泛描述。

### 多级降级 + 终极兜底

1. **Tier 1 直连（轻量多客户端）**：InnerTube WEB JSON → 极小 embed 页（`INNERTUBE_API_KEY` + `TVHTML5_SIMPLY_EMBEDDED_PLAYER`），任一首命即拿 `captionTracks`；**不解析近 1MB 的 watch 大网页**（免费版 10ms CPU 限制下会触发 1102）。
2. **Tier 2 代理（单次 forward）**：`cloudflare:sockets` 绝对 URI forward 代理（明文连代理、由代理端代为完成 HTTPS，绕过 workerd #6903），**只做 1 次、4s 超时**，失败立即降级（不做多代理轮换、跳过失效的 CONNECT+startTls）。
3. **Tier 3 兜底**：示例视频 `xRh2sVcNXQ8` 内置真实清洗字幕（2660 条 → 90k 字符），保证演示永远可用。
4. **Tier 4（Gemini 原生视频直读）**：非示例视频在 Tier 1/2 均 `edge_blocked` 时，自动把 YouTube URL 作为 `fileData.fileUri` 传给 Gemini 多模态直读（`mediaResolution: MEDIA_RESOLUTION_LOW` 控制视频 Token），流式生成文章，标记 `transcriptSource: gemini_video`。这让**任意公开视频在生产边缘也能自动跑通**（实测 `4ADjf0bApso`、`p8_ZVtJtilQ` 均流式成文 + 5W1H 可用）。
5. **终极兜底（粘贴文稿）**：若视频直读也失败（视频过长/私密/限流），优雅回落到 `POST /api/generate-from-text` 粘贴字幕/SRT/纯文本直接生成，完整走通「生成 + 5W1H」。

### 实测矩阵（生产边缘）

| 场景 | 目标 | 结果 |
|---|---|---|
| 本地住宅网络环境 | watch 页 | ✅ 拿到标题 + 15 条字幕轨道；但 timedtext 下载被 429（机房 IP 风控） |
| 本地预提取（yt-dlp） | yt-dlp 拉字幕 | ✅ 成功下载英文 asr 字幕（用于回填 Tier 3 兜底） |
| 边缘直连（Cloudflare IP） | InnerTube WEB / watch 页 | ❌ `videoDetails` 与 `captionTracks` 均空（bot 检测） |
| 边缘直连 / forward 代理 | InnerTube **ANDROID** 客户端 | ❌ `400 Precondition check failed`（ANDROID 客户端已被 YouTube 弃用，非参数可修） |
| 边缘 forward 代理 | example.com / youtube 主站 | ✅ 200 / 204（**代理传输成功**） |
| 边缘 forward 代理 | InnerTube 字幕端点 | ❌ `captionTracks` 空（**YouTube 机房 IP 风控**） |
| 边缘 **Tier 4 Gemini 视频直读** | 任意公开视频（`4ADjf0bApso` / `p8_ZVtJtilQ`） | ✅ 流式成文 + 5W1H 可用（**风控自动绕过**） |

### 真实排查结论

- **workerd [#6903](https://github.com/cloudflare/workerd/issues/6903) 已定位并绕过**：`startTls({ expectedServerHostname })` 在生产边缘被忽略、不发送 SNI，导致 CONNECT 隧道到目标站点的 TLS 握手静默失败（本地 `wrangler dev` 正常）。通过逐步诊断（CONNECT 200 → startTls `opened` → 首次 `read` 直接 EOF）锁定根因，新增**绝对 URI forward 代理**模式绕过（代理端代为完成 TLS，不再依赖 `startTls`），边缘实测 example.com 200、youtube `/generate_204` 204。
- **代理传输成功 ≠ 字幕可获取**：forward 代理能稳定到达 YouTube 主站，但 YouTube 对 Cloudflare 与 Webshare 的数据中心 IP 在「字幕相关端点」（InnerTube/timedtext）抹掉 `captionTracks` 或返回 429/空。这是 IP 级风控，非传输问题，也非代码问题。
- **ANDROID 客户端已弃用**：实测多种请求体（`thirdParty.embedUrl`、`gl`、`contentCheckOk`、换 `clientVersion`）均返回 `Precondition check failed`，故从直连策略中移除，避免无效请求增加 TTFT。
- **错误分类修正**：无法从单一机房 IP 区分「视频本身无字幕」与「风控抹除字幕」，因此统一归类为 `edge_blocked`（而非误报 `no_captions`），并向前端透出可行动的指引。

### 为什么系统依然完整可用

系统在「字幕提取受风控」这一硬约束下，通过 **Tier 4（Gemini 视频直读）** 实现了**任意公开视频的自动跑通**：

1. **任意公开视频**：字幕提取受阻时自动降级到 Gemini 原生 `fileUri` 直读，前端徽章显示「Gemini 视频直读（风控自动绕过）」，流式成文 + 5W1H 完整可用；
2. **示例视频** `xRh2sVcNXQ8` 走 Tier 3 兜底，内置真实清洗字幕，一键生成 8 章深度长文；
3. **视频直读也失败时**（过长/私密/限流），前端展示明确原因并展开「粘贴字幕/文稿」输入框，走 `/api/generate-from-text` 完整跑通「流式生成 + 章节级 5W1H」。

## 五个必答模块

### 1. 如何获取和处理 YouTube 字幕

见上节「字幕提取现状」。核心实现：`parseVideoId`（4 种 URL 形态 + 裸 id）、InnerTube/embed 客户端直连、`cloudflare:sockets` forward 代理、字幕 XML/json3 解析 + HTML 实体解码 + `[Music]` 噪声去除 + 相邻重复词合并 + 30–45 秒时间窗合并为 `[MM:SS] 段落`（降 token、提连贯）。轨道优先级：手动中文 > 手动英文 > 自动英文(asr) > 首个可用。

### 2. 如何调用 Gemini 并实现流式输出

- **直调 REST 而非 SDK**：原生 `fetch` 调 `:streamGenerateContent?alt=sse`，Key 走 `x-goog-api-key` 头（不拼 URL，防日志泄露），避免重型 SDK 体积膨胀。
- **流式透传 + 归集**：用 `ReadableStream` 把 `session` / `delta` / `done` 以 SSE 实时推给前端；本地同时累加全文，供流结束后确定性切章。
- **`ctx.waitUntil()` 可靠落盘**：流结束后用 `waitUntil(sessionStore.save(...))` 保证 KV 写入完成，不阻塞流关闭；对非流式的 5W1H 接口则直接 `await`，消除缓存写回竞态。
- **429/503 指数退避**：结构化与流式请求均对限流做最多 2 次退避重试。

### 3. 如何根据用户生成要求影响输出结果

不做简单字符串拼接，而是**按需触发的四维意图结构化解析**：仅当用户输入非空时，用 Gemini JSON Schema 把自然语言归一为 `{ taskType, style, audience, constraints }`，零空白开销。解析结果作为「最高优先级内容策略」注入 System Prompt **决定输出体裁与风格**（如「投资人备忘录」→ 研报体、「要点提炼」→ bullet points），且**与底层 `##` 章节结构契约解耦**——无论体裁如何变化，都必须输出 `# 主标题` + 多个 `##` 章节，保证 5W1H 锚点永不被破坏。

### 4. 如何实现章节级 5W1H 总结

- **零前端回传协议**：`POST /api/sessions/:sessionId/chapters/:chapterId/5w1h` 请求体为空，服务端从 KV 读会话上下文（整篇全局背景 + 目标章节原文），前端永不重传整篇文章——这是本项目的关键考点。
- **上下文分层**：全文 ≤ 18000 字直接附全文；否则附全局大纲 + 前后相邻章节，实现跨章节指代消解。
- **强约束 + 校验 + 缓存**：Gemini JSON Schema 严格返回 6 字段，经 Zod 校验，命中缓存直接返回 `cached: true`。

### 5. 主要工程取舍和亮点

见下节「设计取舍与工程打磨」。

## 设计取舍与工程打磨

### 模块边界与反过度设计

刻意拆为 4 个单一职责 Service（`youtube` / `gemini` / `session` / `proxy-fetch`）+ 3 个独立 Prompt（`requirement` / `article` / `summary5w1h`），每个模块职责单一、无跨层耦合。**刻意不上**：重型前端框架（原生 HTML/CSS/ESM）、向量库、多轮 Agent 循环。理由是把首字延迟（TTFT）与代码可维护性放在第一位——字幕拉取与 Gemini 调用都是纯网络 IO，加框架或 Agent 只会增加体积与延迟，不带来可度量的收益。核心逻辑（URL 解析、字幕清洗、切章、Schema）全部是纯函数，Vitest 23 例直测，不依赖 Worker 运行时。

### 上下文与记忆分层设计

- **KV 持久化会话**：Workers 无状态，KV 以最低复杂度满足「服务端上下文持久化」；D1 引入 SQL 成本、DO 引入按对象计费，均超出本题所需。本地无 KV 时降级内存 `Map` 并告警。
- **`ctx.waitUntil()` 异步落盘**：流式响应的 session 保存放到 `waitUntil`，不阻塞流关闭；对非流式 5W1H 接口直接 `await` 消除竞态。
- **5W1H 分层注入**：`全局背景/大纲 + 当前章节原文` 双层注入，兼顾跨章节指代消解与 Token 成本（全文 ≤ 18000 字才直接附全文）；接口严格空 Body，从协议层杜绝前端重传整篇文章。

### Prompt 结构协议解耦与前端体验细节

- **四维意图 JSON 抽取**：`taskType/style/audience/constraints` 归一，内容策略与 Markdown 结构契约解耦。
- **防提示词泄露与截断**：Prompt 明确「严禁输出『小节标题：』字面前缀」+「完整收尾、每章标题完整」，`maxOutputTokens` 提到 32768 防长文截断。
- **无闪烁分块增量渲染**：按 `##` 把流切成「头部 + 章节块」，每块独立 `<section>`，只有正在生长的末块更新正文，已完成章节（含已展开的 5W1H 卡片）纹丝不动。
- **5W1H 就地展开 + KV 状态透出**：卡片紧贴 `<h2>` 下方、暖灰底 + 左强调线 + 固定标签列，底部标注「基于服务端 KV 会话上下文生成 / 命中服务端 KV 缓存」，把架构规范直观透给评审。
- **模式预设一键对比**：`默认深度访谈 / 投资人研报 / 技术科普 / 观点速读` 四个胶囊，点击即选中态 + 自动重新生成，让评审 10 秒看到不同体裁对比。

### 线上排坑与边界容错（真实验证）

- **规避 Cloudflare 免费版 10ms CPU 限制（Error 1102）**：移除近 1MB 的 watch 网页 HTML 解析、限制 Tier 2 代理为单次 forward + 4s 超时快速降级到 Tier 4，既守住 10ms CPU 红线又显著降低 TTFT。
- **平台级错误页与上游异常隔离**：前端识别并拦截 Cloudflare HTML 错误页（防源码泄露到 UI）；后端对 Gemini 视频直读 403/404（无效/私密视频）做错误语义转译（`video_unavailable`）并引导至粘贴兜底，服务端结构化日志保留原始详情。
- **端到端异常边界验证**：已覆盖单测（Vitest 23 例）、示例视频、任意长视频（`s9o8xfQhk0c` / `p8_ZVtJtilQ`）、无效视频（`invalid1234`）、流式中断与 KV 5W1H 空请求体校验。

## 从原型到真实产品：演进路线

- **住宅代理替换 Webshare**：换住宅/移动 IP 代理可绕过 YouTube 机房 IP 风控，恢复任意视频字幕自动提取。
- **无字幕视频 ASR 兜底**：接入 Whisper 等 ASR 服务，为无字幕视频生成转写。
- **超长视频 Map-Reduce + Context Caching**：>1 小时视频按章节 Map 到并行子任务、Reduce 汇总，配合 Gemini Context Caching 降低重复 token 成本。
- **5W1H 事实忠实度离线 Eval 集**：构建「章节 → 人工标注 5W1H」评测集，量化并持续优化总结的事实忠实度与跨章节指代消解。
- **多模型路由与可观测性**：按任务复杂度路由 Flash/Pro，接入结构化日志与 metrics，监控 TTFT、成功率、token 成本。
