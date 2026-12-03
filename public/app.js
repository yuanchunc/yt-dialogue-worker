// ---------- 常量 ----------
const PRESETS = {
  default: "",
  investor: "任务类型：投资人备忘录；输出风格：客观犀利、要点化；目标受众：VC 投资经理；约束条件：保留核心数据与商业判断，控制在 2000 字以内",
  beginner: "任务类型：通俗科普解读；输出风格：生动易懂、多用类比；目标受众：非技术背景读者；约束条件：解释所有 AI 专业术语",
  summary: "任务类型：要点提炼；输出风格：极致精炼；目标受众：时间有限的创业者；约束条件：每章节提炼 3 条核心结论",
};
const SAMPLE_URL = "https://www.youtube.com/watch?v=xRh2sVcNXQ8";
const SOURCE_LABEL = {
  direct: "实时直连字幕",
  proxy: "代理隧道字幕",
  fallback: "内置真实字幕（防风控兜底）",
  pasted: "粘贴文稿",
  gemini_video: "Gemini 视频直读（风控自动绕过）",
};

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const urlInput = $("url");
const requirementInput = $("requirement");
const generateBtn = $("generate");
const loadSampleBtn = $("load-sample");
const presetHint = $("preset-hint");
const statusbar = $("statusbar");
const statusTitle = $("status-title");
const statusSource = $("status-source");
const liveMetrics = $("live-metrics");
const metricsText = $("metrics-text");
const strategyCard = $("strategy-card");
const strategyText = $("strategy-text");
const tocList = $("toc-list");
const articleHeader = $("article-header");
const articleBody = $("article-body");
const copyBtn = $("copy-markdown");
const emptyState = $("empty-state");
const fallbackEl = $("fallback");
const fallbackTitle = $("fallback-title");
const fallbackMsg = $("fallback-msg");
const fallbackText = $("fallback-text");
const fallbackGenerate = $("fallback-generate");

// ---------- 状态 ----------
let abortController = null;
let sessionId = null;
let fullMarkdown = "";
let startTime = 0;
const completedChapters = new Set();

// ---------- 安全 Markdown 渲染（白名单，杜绝 XSS） ----------
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInline(s) {
  return escapeHtml(s)
    .replace(/\*\*([^*]+?)\*\*/g, (_m, inner) => {
      const cls = /[:：]$/.test(inner) ? ' class="speaker"' : "";
      return `<strong${cls}>${inner}</strong>`;
    })
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function renderMarkdown(md) {
  const lines = String(md).split("\n");
  let html = "";
  let list = null;
  for (const line of lines) {
    const h1 = /^#\s+(.+)$/.exec(line);
    const h3 = /^###\s+(.+)$/.exec(line);
    const ul = /^[-*]\s+(.+)$/.exec(line);
    const ol = /^\d+\.\s+(.+)$/.exec(line);
    const quote = /^>\s?(.*)$/.exec(line);

    if (h1) { if (list) { html += `</${list}>`; list = null; } html += `<h1>${renderInline(h1[1])}</h1>`; }
    else if (h3) { if (list) { html += `</${list}>`; list = null; } html += `<h3>${renderInline(h3[1])}</h3>`; }
    else if (ul) { if (list !== "ul") { if (list) html += `</${list}>`; html += "<ul>"; list = "ul"; } html += `<li>${renderInline(ul[1])}</li>`; }
    else if (ol) { if (list !== "ol") { if (list) html += `</${list}>`; html += "<ol>"; list = "ol"; } html += `<li>${renderInline(ol[1])}</li>`; }
    else if (quote) { if (list) { html += `</${list}>`; list = null; } html += `<blockquote>${renderInline(quote[1])}</blockquote>`; }
    else if (line.trim() === "") { if (list) { html += `</${list}>`; list = null; } }
    else { if (list) { html += `</${list}>`; list = null; } html += `<p>${renderInline(line)}</p>`; }
  }
  if (list) html += `</${list}>`;
  return html;
}

// 与后端 extractChapters 对齐：按 ## 切「头部 + 章节块」
function splitChapters(md) {
  const lines = String(md).split("\n");
  const header = [];
  const chapters = [];
  let title = null;
  let body = [];
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (title !== null) chapters.push({ title, content: body.join("\n").trim() });
      title = m[1];
      body = [];
    } else if (title !== null) {
      body.push(line);
    } else {
      header.push(line);
    }
  }
  if (title !== null) chapters.push({ title, content: body.join("\n").trim() });
  return { header: header.join("\n"), chapters };
}

// ---------- 目录滚动监听 ----------
const spy = new IntersectionObserver(
  (entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      const sections = [...articleBody.querySelectorAll("section.chapter")];
      const idx = sections.indexOf(entry.target);
      const items = tocList.querySelectorAll("li a");
      items.forEach((a) => a.classList.remove("active"));
      if (idx >= 0 && items[idx]) items[idx].classList.add("active");
    });
  },
  { rootMargin: "-15% 0px -75% 0px", threshold: 0 },
);

// ---------- 章节 DOM + TOC ----------
function createChapterSection(id, title) {
  const section = document.createElement("section");
  section.className = "chapter";
  section.dataset.chapterId = id;
  section.innerHTML = `
    <div class="chapter-head">
      <h2>${renderInline(title)}</h2>
      <button class="w5h1h-btn" disabled>5W1H</button>
    </div>
    <div class="w5h1h-card" hidden></div>
    <div class="chapter-body"></div>
  `;
  section.querySelector(".w5h1h-btn").addEventListener("click", () => toggle5w1h(id));
  spy.observe(section);
  return section;
}

function addTocItem(id, title) {
  const li = document.createElement("li");
  li.dataset.chapterId = id;
  const a = document.createElement("a");
  a.textContent = title;
  a.addEventListener("click", () => {
    const sec = articleBody.querySelector(`section[data-chapter-id="${id}"]`);
    if (!sec) return;
    sec.scrollIntoView({ behavior: "smooth", block: "start" });
    tocList.querySelectorAll("a").forEach((x) => x.classList.remove("active"));
    a.classList.add("active");
  });
  li.appendChild(a);
  tocList.appendChild(li);
}

function setTocItemText(id, title) {
  const li = tocList.querySelector(`li[data-chapter-id="${id}"]`);
  if (li) {
    const a = li.querySelector("a");
    if (a) a.textContent = title;
  }
}

function markTocSummarized(chapterId) {
  const li = tocList.querySelector(`li[data-chapter-id="${chapterId}"]`);
  if (li) li.classList.add("has-summary");
}

function set5w1hState(section, state) {
  const btn = section.querySelector(".w5h1h-btn");
  if (state === "ready") { btn.disabled = false; btn.textContent = "5W1H"; }
  else { btn.disabled = true; btn.textContent = "…"; }
}

// 增量渲染：只更新「正在生长的最后一个章节」，已完成的章节纹丝不动。
// 生长中的章节：每次 delta 都同步更新 <h2> 标题、正文与 TOC 项，禁止在标题闭合前冻结。
function renderArticle(streamEnded) {
  const { header, chapters } = splitChapters(fullMarkdown);
  articleHeader.innerHTML = renderMarkdown(header);

  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i];
    const id = `ch-${i + 1}`;
    let section = articleBody.querySelector(`section[data-chapter-id="${id}"]`);
    if (!section) {
      section = createChapterSection(id, ch.title);
      articleBody.appendChild(section);
      addTocItem(id, ch.title);
    }

    const isLast = i === chapters.length - 1;
    if (isLast && !streamEnded) {
      section.querySelector("h2").innerHTML = renderInline(ch.title);
      section.querySelector(".chapter-body").innerHTML = renderMarkdown(ch.content);
      setTocItemText(id, ch.title);
      set5w1hState(section, "waiting");
    } else if (!completedChapters.has(id)) {
      section.querySelector("h2").innerHTML = renderInline(ch.title);
      section.querySelector(".chapter-body").innerHTML = renderMarkdown(ch.content);
      setTocItemText(id, ch.title);
      completedChapters.add(id);
      set5w1hState(section, "ready");
    }
  }
}

// ---------- 实时指标 ----------
function updateMetrics(done) {
  const { chapters } = splitChapters(fullMarkdown);
  liveMetrics.hidden = false;
  if (done) {
    const secs = ((Date.now() - startTime) / 1000).toFixed(1);
    metricsText.textContent = `生成完成 · ${chapters.length} 章 · 耗时 ${secs}s`;
  } else {
    metricsText.textContent = `流式生成中 · 已产出 ${chapters.length} 章 · ${fullMarkdown.length} 字`;
  }
}

// ---------- 5W1H ----------
function toggle5w1h(chapterId) {
  const section = articleBody.querySelector(`section[data-chapter-id="${chapterId}"]`);
  const card = section.querySelector(".w5h1h-card");
  if (card.dataset.loaded === "1") { card.hidden = !card.hidden; return; }
  load5w1h(chapterId);
}

async function load5w1h(chapterId) {
  const section = articleBody.querySelector(`section[data-chapter-id="${chapterId}"]`);
  const card = section.querySelector(".w5h1h-card");
  card.hidden = false;
  card.innerHTML = '<div class="w5h1h-skeleton"></div>';
  try {
    const res = await fetch(`/api/sessions/${sessionId}/chapters/${chapterId}/5w1h`, { method: "POST" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "加载失败");
    const rows = [
      ["who", "Who"], ["what", "What"], ["when", "When"],
      ["where", "Where"], ["why", "Why"], ["how", "How"],
    ];
    card.innerHTML =
      (data.cached ? '<div class="w5h1h-badge">已缓存</div>' : "") +
      "<table>" +
      rows.map(([k, label]) => `<tr><th>${label}</th><td>${escapeHtml(data.summary[k] ?? "")}</td></tr>`).join("") +
      "</table>" +
      `<div class="w5h1h-status">${data.cached ? "命中服务端 KV 缓存" : "基于服务端 KV 会话上下文生成"}</div>`;
    card.dataset.loaded = "1";
    markTocSummarized(chapterId);
  } catch (e) {
    card.innerHTML = `<div class="w5h1h-error">${escapeHtml(e.message)} <button class="retry">重试</button></div>`;
    card.querySelector(".retry").addEventListener("click", () => { card.dataset.loaded = ""; load5w1h(chapterId); });
  }
}

// ---------- SSE ----------
function handleSession(p) {
  sessionId = p.sessionId;
  statusbar.hidden = false;
  statusTitle.textContent = p.videoTitle || "";
  statusSource.textContent = SOURCE_LABEL[p.transcriptSource] || "";
  liveMetrics.hidden = true;

  if (p.parsedRequirement) {
    strategyCard.hidden = false;
    const r = p.parsedRequirement;
    strategyText.textContent = `已切换体裁：${r.taskType} ｜ 风格：${r.style} ｜ 受众：${r.audience}`;
  } else {
    strategyCard.hidden = true;
    strategyText.textContent = "";
  }
}

function handleDelta(p) {
  fullMarkdown += p.text || "";
  renderArticle(false);
  updateMetrics(false);
}

function handleDone() {
  renderArticle(true);
  updateMetrics(true);
  setButtonIdle();
}

function showFallback(code, message) {
  emptyState.hidden = true;
  fallbackEl.hidden = false;
  fallbackMsg.textContent = message || "未知错误";
  if (code === "video_unavailable") fallbackTitle.textContent = "无法访问该视频";
  else if (code === "edge_blocked" || code === "blocked") fallbackTitle.textContent = "YouTube 风控 + 代理受限，无法自动提取字幕";
  else fallbackTitle.textContent = "生成失败";
}

function handleError(p) {
  showFallback(p.code, p.message);
  setButtonIdle();
}

function setButtonIdle() {
  generateBtn.textContent = "生成文章";
  generateBtn.classList.remove("stop");
  abortController = null;
}

// ---------- 主流程 ----------
async function runGenerate(endpoint, body) {
  body.userRequirement = requirementInput.value.trim();

  abortController = new AbortController();
  sessionId = null;
  fullMarkdown = "";
  startTime = Date.now();
  completedChapters.clear();
  articleHeader.innerHTML = "";
  articleBody.innerHTML = "";
  tocList.innerHTML = "";
  statusbar.hidden = true;
  strategyCard.hidden = true;
  liveMetrics.hidden = true;
  emptyState.hidden = true;
  fallbackEl.hidden = true;

  generateBtn.textContent = "停止生成";
  generateBtn.classList.add("stop");

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: abortController.signal,
    });
    if (!res.ok || !res.body) {
      const contentType = res.headers.get("content-type") || "";
      const t = await res.text().catch(() => "");
      let code = "GENERATE_FAILED";
      let message = t || "请求失败";
      if (contentType.includes("text/html") || /^\s*(<!DOCTYPE|<html)/i.test(t)) {
        // Cloudflare 平台级 HTML 错误页（如 1102 资源超限），严禁把源码吐到界面
        code = "edge_blocked";
        message = "服务暂时超载（Worker 资源限制），请稍后重试，或直接粘贴字幕/文稿生成";
      } else {
        try { const j = JSON.parse(t); code = j.code || code; message = j.message || j.error || message; } catch {}
      }
      handleError({ code, message });
      setButtonIdle();
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        handleSSEBlock(block);
      }
    }
    setButtonIdle();
  } catch (e) {
    if (e.name === "AbortError") {
      setButtonIdle();
      return;
    }
    handleError({ code: "GENERATE_FAILED", message: e.message });
  }
}

async function startGenerate() {
  const url = urlInput.value.trim();
  if (!url) { urlInput.focus(); return; }
  await runGenerate("/api/generate", { url });
}

async function startGenerateFromText() {
  const text = fallbackText.value.trim();
  if (!text) { fallbackText.focus(); return; }
  await runGenerate("/api/generate-from-text", { text });
}

function handleSSEBlock(block) {
  let event = "";
  let data = "";
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  }
  if (!event || !data) return;
  let payload;
  try { payload = JSON.parse(data); } catch { return; }
  if (event === "session") handleSession(payload);
  else if (event === "delta") handleDelta(payload);
  else if (event === "done") handleDone(payload);
  else if (event === "error") handleError(payload);
}

// ---------- 复制 Markdown ----------
copyBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(fullMarkdown);
    copyBtn.textContent = "已复制";
    setTimeout(() => { copyBtn.textContent = "复制 Markdown"; }, 1500);
  } catch {
    copyBtn.textContent = "复制失败";
    setTimeout(() => { copyBtn.textContent = "复制 Markdown"; }, 1500);
  }
});

// ---------- 预设胶囊 ----------
let activePreset = "default";
function setActivePreset(key) {
  activePreset = key;
  document.querySelectorAll(".pill").forEach((p) => {
    p.classList.toggle("active", p.dataset.preset === key);
  });
}

let hintTimer = null;
function showHint(text) {
  presetHint.textContent = text;
  presetHint.hidden = false;
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => { presetHint.hidden = true; }, 2500);
}

document.querySelectorAll(".pill").forEach((pill) => {
  pill.addEventListener("click", () => {
    const key = pill.dataset.preset;
    requirementInput.value = PRESETS[key] || "";
    setActivePreset(key);
    if (urlInput.value.trim() && !abortController) {
      showHint("已切换，重新生成…");
      startGenerate();
    } else {
      showHint("已切换体裁，填入链接后生成");
    }
  });
});

requirementInput.addEventListener("input", () => {
  // 手动编辑自定义要求 → 取消胶囊选中态
  if (activePreset !== null) setActivePreset(null);
});

// ---------- 其它事件绑定 ----------
generateBtn.addEventListener("click", () => {
  if (abortController) { abortController.abort(); setButtonIdle(); return; }
  startGenerate();
});

fallbackGenerate.addEventListener("click", () => {
  if (abortController) return;
  startGenerateFromText();
});

loadSampleBtn.addEventListener("click", () => {
  urlInput.value = SAMPLE_URL;
});
