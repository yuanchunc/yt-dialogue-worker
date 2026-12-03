import { connect } from "cloudflare:sockets";

export interface ProxyFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface ProxyResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

const CRLF = "\r\n";
const CRLFCRLF_BYTES = new Uint8Array([13, 10, 13, 10]);
const CRLF_BYTES = new Uint8Array([13, 10]);
const DEFAULT_TIMEOUT_MS = 12000;
const USER_AGENT = "Mozilla/5.0 (compatible; yt-dialogue-worker/1.0)";

/**
 * 基于 cloudflare:sockets + startTls() 的 HTTPS CONNECT 代理隧道。
 * 多代理时按随机起点轮换，最多尝试 3 个代理。
 */
export async function fetchWithProxies(
  targetUrl: string,
  proxyUrls: string[],
  init: ProxyFetchInit = {},
): Promise<ProxyResponse> {
  if (proxyUrls.length === 0) throw new Error("no proxies configured");
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const start = Math.floor(Math.random() * proxyUrls.length);
  const attempts = Math.min(3, proxyUrls.length);
  let lastErr: unknown = null;

  // 模式1：绝对 URI forward 代理（由代理端代为完成 HTTPS，绕过 workerd #6903 的 startTls 限制）
  for (let i = 0; i < attempts; i++) {
    const proxyUrl = proxyUrls[(start + i) % proxyUrls.length];
    try {
      return await withTimeout(proxyFetchForward(targetUrl, proxyUrl, init), timeoutMs);
    } catch (e) {
      lastErr = e;
    }
  }
  // 模式2：CONNECT + startTls（本地 miniflare 可用）
  for (let i = 0; i < attempts; i++) {
    const proxyUrl = proxyUrls[(start + i) % proxyUrls.length];
    try {
      return await withTimeout(proxyFetch(targetUrl, proxyUrl, init), timeoutMs);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("all proxies failed");
}

export async function proxyFetch(
  targetUrl: string,
  proxyUrl: string,
  init: ProxyFetchInit = {},
): Promise<ProxyResponse> {
  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const targetHost = target.hostname;
  const targetPort = target.port ? Number(target.port) : 443;
  const proxyHost = proxy.hostname;
  const proxyPort = proxy.port ? Number(proxy.port) : 80;
  const auth = proxy.username
    ? btoa(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`)
    : null;

  const socket = connect(
    { hostname: proxyHost, port: proxyPort },
    { secureTransport: "starttls", allowHalfOpen: false },
  );

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  await socket.opened;
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();

  // 1) 明文发送 CONNECT 握手
  const connectReq = [
    `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
    `Host: ${targetHost}:${targetPort}`,
    ...(auth ? [`Proxy-Authorization: Basic ${auth}`] : []),
    "Proxy-Connection: Keep-Alive",
    "",
    "",
  ].join(CRLF);
  await writer.write(encoder.encode(connectReq));

  // 2) 读取 CONNECT 响应头直到 \r\n\r\n，校验状态行含 200
  const connectHeader = await readHeaderBlock(reader);
  const statusLine = connectHeader.split(CRLF)[0] ?? "";
  if (!/\s200\b/.test(statusLine)) {
    writer.releaseLock();
    reader.releaseLock();
    socket.close();
    throw new Error(`proxy CONNECT failed: ${statusLine || "(empty)"}`);
  }

  // 3) 关键：startTls() 之前必须先释放读写锁
  reader.releaseLock();
  writer.releaseLock();

  // 4) 升级为 TLS，原 socket 失效，须从 secureSocket 重建 reader/writer。
  //    必须传入 expectedServerHostname，否则 SNI/证书校验目标缺失。
  const secureSocket = socket.startTls({ expectedServerHostname: targetHost });
  await secureSocket.opened;
  const secureWriter = secureSocket.writable.getWriter();
  const secureReader = secureSocket.readable.getReader();

  // 5) 通过 TLS 隧道发送目标 HTTP/1.1 请求
  const method = init.method ?? "GET";
  const path = target.pathname + target.search;
  const requestLines = [
    `${method} ${path} HTTP/1.1`,
    `Host: ${targetHost}`,
    "Connection: close",
    "Accept-Encoding: gzip, identity",
    `User-Agent: ${USER_AGENT}`,
    ...(init.headers ? Object.entries(init.headers).map(([k, v]) => `${k}: ${v}`) : []),
  ];
  if (init.body != null) {
    requestLines.push(`Content-Length: ${encoder.encode(init.body).byteLength}`);
  }
  const request = [...requestLines, "", ""].join(CRLF);
  await secureWriter.write(encoder.encode(request));
  if (init.body != null) {
    await secureWriter.write(encoder.encode(init.body));
  }

  // 6) 读取完整响应（含 chunked / gzip 处理）
  const { status, headers, body } = await readHttpResponse(secureReader);

  secureWriter.releaseLock();
  secureReader.releaseLock();
  secureSocket.close();

  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    body,
    text: () => Promise.resolve(decoder.decode(body)),
    json: () => Promise.resolve(JSON.parse(decoder.decode(body))),
  };
}

/** 绝对 URI forward 代理：明文连代理，由代理端代为完成 HTTPS（无需 startTls）。 */
export async function proxyFetchForward(
  targetUrl: string,
  proxyUrl: string,
  init: ProxyFetchInit = {},
): Promise<ProxyResponse> {
  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const proxyHost = proxy.hostname;
  const proxyPort = proxy.port ? Number(proxy.port) : 80;
  const auth = proxy.username
    ? btoa(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`)
    : null;

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const socket = connect(
    { hostname: proxyHost, port: proxyPort },
    { secureTransport: "off", allowHalfOpen: false },
  );
  await socket.opened;
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();

  const method = init.method ?? "GET";
  const requestLines = [
    `${method} ${targetUrl} HTTP/1.1`,
    `Host: ${target.hostname}`,
    "Connection: close",
    "Accept-Encoding: gzip, identity",
    `User-Agent: ${USER_AGENT}`,
    ...(auth ? [`Proxy-Authorization: Basic ${auth}`] : []),
    ...(init.headers ? Object.entries(init.headers).map(([k, v]) => `${k}: ${v}`) : []),
  ];
  if (init.body != null) {
    requestLines.push(`Content-Length: ${encoder.encode(init.body).byteLength}`);
  }
  const request = [...requestLines, "", ""].join(CRLF);
  await writer.write(encoder.encode(request));
  if (init.body != null) {
    await writer.write(encoder.encode(init.body));
  }

  const { status, headers, body } = await readHttpResponse(reader);
  writer.releaseLock();
  reader.releaseLock();
  socket.close();

  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    body,
    text: () => Promise.resolve(decoder.decode(body)),
    json: () => Promise.resolve(JSON.parse(decoder.decode(body))),
  };
}

async function readHeaderBlock(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  let buffer: Uint8Array = new Uint8Array(0);
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength) buffer = concatBytes(buffer, value);
    const idx = findBytes(buffer, CRLFCRLF_BYTES);
    if (idx >= 0) return new TextDecoder().decode(buffer.slice(0, idx));
  }
  throw new Error("CONNECT response incomplete");
}

async function readHttpResponse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }> {
  let buffer: Uint8Array = new Uint8Array(0);
  let headerEnd = -1;
  while (headerEnd < 0) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength) buffer = concatBytes(buffer, value);
    headerEnd = findBytes(buffer, CRLFCRLF_BYTES);
  }
  if (headerEnd < 0) throw new Error("HTTP response header incomplete");

  const headerText = new TextDecoder().decode(buffer.slice(0, headerEnd));
  const lines = headerText.split("\r\n");
  const status = parseInt((lines[0] ?? "").split(" ")[1] ?? "0", 10) || 0;
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    if (k) headers[k] = headers[k] ? `${headers[k]}, ${v}` : v;
  }

  let body: Uint8Array = buffer.slice(headerEnd + 4);
  const te = (headers["transfer-encoding"] ?? "").toLowerCase();
  const contentLength = parseInt(headers["content-length"] ?? "0", 10);

  if (te.includes("chunked")) {
    body = dechunk(await readRemaining(reader, body));
  } else if (!Number.isNaN(contentLength) && contentLength > 0) {
    body = await readExactly(reader, body, contentLength);
  } else {
    body = await readRemaining(reader, body);
  }

  if ((headers["content-encoding"] ?? "").toLowerCase().includes("gzip")) {
    body = await gunzip(body);
  }

  return { status, headers, body };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`proxy request timeout after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function findBytes(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i <= haystack.byteLength - needle.byteLength; i++) {
    for (let j = 0; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

async function readRemaining(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  initial: Uint8Array,
): Promise<Uint8Array> {
  let acc = initial;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength) acc = concatBytes(acc, value);
  }
  return acc;
}

async function readExactly(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  initial: Uint8Array,
  n: number,
): Promise<Uint8Array> {
  let acc = initial;
  while (acc.byteLength < n) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength) acc = concatBytes(acc, value);
  }
  return acc.byteLength >= n ? acc.slice(0, n) : acc;
}

function dechunk(data: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [];
  let offset = 0;
  while (offset < data.byteLength) {
    const lineEnd = findBytes(data.subarray(offset), CRLF_BYTES);
    if (lineEnd < 0) break;
    const sizeLine = new TextDecoder().decode(data.subarray(offset, offset + lineEnd)).trim();
    const size = parseInt(sizeLine.split(";")[0] ?? "0", 16);
    if (Number.isNaN(size)) break;
    offset += lineEnd + 2;
    if (size === 0) break;
    if (offset + size > data.byteLength) break;
    out.push(data.slice(offset, offset + size));
    offset += size + 2; // 跳过数据 + 尾部 CRLF
  }
  return concatAll(out);
}

function concatAll(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
