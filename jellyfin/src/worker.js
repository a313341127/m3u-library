// 秦哥影视 · Jellyfin 兼容后端 (Cloudflare Workers)
// 让途播等 Jellyfin 客户端连上后显示海报墙 + 按地区分类 + 播放。
// 数据来自主库 Pages 上预生成的 JSON（运行时 fetch + 边缘缓存，不依赖 D1/KV）。
// 播放采用「服务端代取」模式：途播只跟本 Worker 通信，由 Cloudflare 边缘节点去拉
// 外部视频源（含海外源）并流式转发，手机裸网也能播放，不直连外部域名。
//
// 实时增量层（0 部署同步）：每轮采集新增影片先写入 Cloudflare 原生 KV（命名空间绑定为
// KV_DELTA），本 Worker 运行时读取并与静态基库合并——基库优先（含全量线路），
// 基库没有的（本轮新增、尚未进静态库）走 KV 增量，实现新片实时可见、无需等 Pages 构建。

// 统一库清单（五分类：电影/剧集/综艺/动漫/直播），含每类分页/索引/搜索文件名。
// 不再整体加载 movies.json（旧版仅电影 1.2 万条、视图按地区），改为按需读分页文件，
// 全库 23 万+ 条目也能在 128MiB 内存墙内服务，影视墙按分类展示。
const MANIFEST_URL = "https://production.qinjin.pages.dev/api/all.json?v=20261212";
const PAGES_BASE = "https://production.qinjin.pages.dev/api/";
let MANIFEST = null;
const IDX = {};               // cat -> 有序 id 数组（getById 二分定位用）
const PAGE_CACHE = new Map(); // "cat|p|tp" -> movies[]（LRU）
const SEARCH_CACHE = { cat: null, txt: null }; // 只留最近 1 个搜索索引（省内存）
const PAGE_CACHE_MAX = 30;
// 五分类视图（顺序 = 途播/APTV 影视墙展示顺序）
const CATALOGS = [
  ["movie", "电影"],
  ["tv", "剧集"],
  ["variety", "综艺"],
  ["anime", "动漫"],
  ["live", "直播"],
];
// 条目 id 前缀 -> 分类（all.json 生成规则：m_/l_/t_/v_/a_）
const PREFIX2CAT = { m: "movie", l: "live", t: "tv", v: "variety", a: "anime" };
// 境外域名中转清单（体检产出，部署在 Pages 上）。这些域名解析到境外 IP，
// 国内手机/车机直连不上；其 m3u8 分片必须走本 Worker 的 /proxy 才能播。
const PROXY_HOSTS_URL = "https://production.qinjin.pages.dev/proxy_hosts.json";
let PROXY_HOSTS = null;

// 加载需中转的境外域名集合（边缘缓存 1h）。失败时返回空集（退化为直连，不影响正常播放）。
async function loadProxyHosts(ctx) {
  if (PROXY_HOSTS) return PROXY_HOSTS;
  try {
    const cache = caches.default;
    let res = await cache.match(PROXY_HOSTS_URL);
    if (!res) {
      res = await fetch(PROXY_HOSTS_URL, { cf: { cacheTtl: 3600 } });
      if (!res.ok) throw new Error("proxy_hosts " + res.status);
      const cached = new Response(res.body, res);
      cached.headers.set("Cache-Control", "max-age=3600");
      if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(PROXY_HOSTS_URL, cached.clone()));
    }
    const j = await res.json();
    PROXY_HOSTS = new Set((j.hosts || []).map((h) => h.toLowerCase()));
  } catch (_) {
    PROXY_HOSTS = new Set();
  }
  return PROXY_HOSTS;
}

function isOverseasHost(url, hosts) {
  if (!hosts || !hosts.size) return false;
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    const hp = u.host.toLowerCase(); // 含端口，匹配清单里的 "ip:port" 项
    for (const x of hosts) {
      if (h === x || h.endsWith("." + x) || hp === x) return true;
    }
    return false;
  } catch (_) { return false; }
}

// 增量层内存安全上限：仅加载最近若干轮、最多若干条，避免逼近 Worker 128MiB 内存墙。
// （KV 侧由 sync_delta_kv.py 控制 16 轮保留 + 6h 部署闸门 --clear；Worker 侧只取窗口内最新增量）
const DELTA_MAX_ROUNDS = 6;
const DELTA_MAX_ITEMS = 6000;

let DELTA = null; // { byId: Map<id, movie>, list: [movie] }（增量，新→旧）

// ===== 统一库按需加载层 =====
// manifest（all.json）很小（~35KB），边缘缓存 1h；idx / 分页 / 搜索索引全部按需拉取。
function manifestVersion(mf) {
  return (mf && mf.updated) ? String(mf.updated).replace(/\D/g, "").slice(0, 14) : "0";
}

async function loadManifest(ctx) {
  if (MANIFEST) return MANIFEST;
  const cache = caches.default;
  let res = await cache.match(MANIFEST_URL);
  if (!res) {
    res = await fetch(MANIFEST_URL, { cf: { cacheTtl: 3600 } });
    if (!res.ok) throw new Error("manifest fetch " + res.status);
    const text = await res.text();
    const cached = new Response(text, { headers: { "Cache-Control": "max-age=3600" } });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(MANIFEST_URL, cached));
    MANIFEST = JSON.parse(text);
  } else {
    MANIFEST = await res.json();
  }
  return MANIFEST;
}

// 分类 id 索引：Map(id -> 位置)。注意 idx 的 id 是热度序不是字典序，
// 不能二分（与 output/_worker.js 同一实现）。
async function loadIdx(cat, ctx) {
  if (IDX[cat]) return IDX[cat];
  const mf = await loadManifest(ctx);
  const entry = (mf.cats && mf.cats[cat]) || null;
  if (!entry || !entry.idx) return null;
  const res = await fetch(PAGES_BASE + entry.idx + "?v=" + manifestVersion(mf), { cf: { cacheTtl: 21600 } });
  if (!res.ok) return null;
  const j = await res.json();
  IDX[cat] = {
    pos: new Map(j.ids.map((id, i) => [id, i])),
    pageSize: j.pageSize || (entry.pageSize || 300),
  };
  return IDX[cat];
}

// 读一个分页文件（tp=途播可播分页用于浏览；全量分页用于按 id 定位）。模块内 LRU。
async function loadPage(cat, p, tp, ctx) {
  const key = cat + "|" + p + "|" + (tp ? 1 : 0);
  const hit = PAGE_CACHE.get(key);
  if (hit) { PAGE_CACHE.delete(key); PAGE_CACHE.set(key, hit); return hit; }
  const mf = await loadManifest(ctx);
  const entry = (mf.cats && mf.cats[cat]) || null;
  const list = tp ? (entry && entry.tpPageFiles) : (entry && entry.pageFiles);
  if (!list || p < 0 || p >= list.length) return [];
  const res = await fetch(PAGES_BASE + list[p] + "?v=" + manifestVersion(mf), { cf: { cacheTtl: 3600 } });
  if (!res.ok) return [];
  const j = await res.json();
  const movies = (j && j.movies) || [];
  if (PAGE_CACHE.size >= PAGE_CACHE_MAX) {
    PAGE_CACHE.delete(PAGE_CACHE.keys().next().value);
  }
  PAGE_CACHE.set(key, movies);
  return movies;
}

// 拉增量（KV_DELTA）：读 manifest → 倒序取最近若干轮的分片 → 拼成 byId + 列表
async function loadDelta(env) {
  if (DELTA) return DELTA;
  const ns = env && env.KV_DELTA;
  const empty = { byId: new Map(), list: [] };
  if (!ns) { DELTA = empty; return DELTA; }
  try {
    const mfTxt = await ns.get("delta:manifest");
    let mf = null;
    try { mf = JSON.parse(mfTxt); } catch (_) {}
    if (!mf || !Array.isArray(mf.rounds) || !mf.rounds.length) { DELTA = empty; return DELTA; }
    const byId = new Map();
    const list = [];
    const seen = new Set();
    // 取最近 DELTA_MAX_ROUNDS 轮，倒序（新→旧）
    const rounds = mf.rounds.slice(-DELTA_MAX_ROUNDS).reverse();
    for (const r of rounds) {
      if (list.length >= DELTA_MAX_ITEMS) break;
      for (const k of (r.movieKeys || [])) {
        const t = await ns.get(k);
        if (!t) continue;
        let o; try { o = JSON.parse(t); } catch (_) { continue; }
        if (!o || !Array.isArray(o.movies)) continue;
        for (const m of o.movies) {
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          byId.set(m.id, m);
          list.push(m);
          if (list.length >= DELTA_MAX_ITEMS) break;
        }
        if (list.length >= DELTA_MAX_ITEMS) break;
      }
    }
    DELTA = { byId, list };
  } catch (_) {
    DELTA = empty;
  }
  return DELTA;
}

// 增量优先（最新线路），基库按 id 前缀定位分类 → idx 二分 → 全量分页还原。
// 全库 23 万+ 条目都走这条路（不再有整体加载的基库 map）。
async function getById(id, delta, ctx) {
  if (delta && delta.byId.has(id)) return delta.byId.get(id);
  const cat = PREFIX2CAT[(id || " ")[0]];
  if (!cat) return null;
  let idx;
  try { idx = await loadIdx(cat, ctx); } catch (_) { return null; }
  if (!idx || !idx.pos) return null;
  const pos = idx.pos.get(id);
  if (pos === undefined) return null;
  const p = Math.floor(pos / idx.pageSize);
  const movies = await loadPage(cat, p, false, ctx);
  return movies.find((x) => x.id === id) || null;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      // 与 output/_worker.js 对齐：Jellyfin API 响应禁客户端缓存——
      // 无缓存头时 iOS NSURLCache 会启发式缓存，陈旧 PlaybackInfo
      // 会让通用客户端点播放直接本地判死、不发请求。
      "cache-control": "no-store",
    },
  });
}

function systemInfo() {
  return {
    ServerName: "秦哥影视",
    Version: "10.8.13",
    ProductName: "Jellyfin",
    ProductVersion: "10.8.13",
    Id: "c0a8f7e2-1b3c-4d5e-9f0a-2b6c4d8e1f02",
    OperatingSystem: "CloudflareWorkers",
    ServerId: "c0a8f7e2-1b3c-4d5e-9f0a-2b6c4d8e1f02",
    StartupWizardCompleted: true,
    LocalAddress: null,
  };
}

function userObject() {
  return {
    Id: "f1a2b3c4-d5e6-4f7a-8b9c-0d1e2f3a4b5c",
    Name: "tubo",
    ServerId: "c0a8f7e2-1b3c-4d5e-9f0a-2b6c4d8e1f02",
    HasPassword: false,
    IsAdministrator: false,
  };
}

function toDto(m) {
  return {
    Id: m.id,
    Name: m.name,
    Type: "Movie",
    MediaType: "Video",
    ProductionYear: m.year || null,
    Overview: m.overview || "",
    ImageTags: { Primary: "cover" },
    ServerId: "c0a8f7e2-1b3c-4d5e-9f0a-2b6c4d8e1f02",
    SortName: m.sort || m.name,
    OfficialRating: m.quality || "",
    CommunityRating: m.score || 0,
    RunTimeTicks: 0,
  };
}

// 五分类视图（电影/剧集/综艺/动漫/直播）。旧的 view_ 地区视图不再返回；
// 客户端缓存的旧 ParentId 在 itemsList 里一律回落到电影分类。
async function views(ctx) {
  let mf = null;
  try { mf = await loadManifest(ctx); } catch (_) {}
  const cats = (mf && mf.cats) || {};
  const items = CATALOGS.map(([cat, label]) => ({
    Id: "cat_" + cat,
    Name: label,
    Type: "CollectionFolder",
    CollectionType: "movies",
    ChildCount: (cats[cat] && cats[cat].tpCount) || 0,
    ImageTags: {},
    ServerId: "c0a8f7e2-1b3c-4d5e-9f0a-2b6c4d8e1f02",
  }));
  return { Items: items, TotalRecordCount: items.length };
}

// 分类列表：按需读「途播可播」分页（生成期预排序+预过滤），单次请求只拉 1~2 个分页文件。
// 增量条目排最前；StartIndex/Limit 按位置直接换算分页，TotalRecordCount = 增量 + tpCount。
async function itemsList(url, delta, ctx) {
  const searchTerm = (url.searchParams.get("searchTerm") || "").trim();
  if (searchTerm) return searchItems(searchTerm, delta, ctx);
  const parentId = url.searchParams.get("ParentId") || "";
  let cat = null;
  if (parentId.startsWith("cat_") && CATALOGS.some(([k]) => k === parentId.slice(4))) {
    cat = parentId.slice(4);
  }
  if (!cat) cat = "movie"; // 无 ParentId / 旧 view_* 一律回落电影分类

  const mf = await loadManifest(ctx);
  const entry = (mf.cats && mf.cats[cat]) || {};
  const ps = entry.pageSize || 300;
  const tpCount = entry.tpCount || 0;
  const deltaItems = delta
    ? delta.list.filter((m) => PREFIX2CAT[(m.id || " ")[0]] === cat)
    : [];

  const start = Math.max(0, parseInt(url.searchParams.get("StartIndex") || "0", 10) || 0);
  const limit = Math.max(1, Math.min(parseInt(url.searchParams.get("Limit") || "60", 10) || 60, 300));
  const out = [];
  const needPages = new Map(); // p -> [页内偏移,...]（Map 保持插入序，跨页天然保序）
  for (let pos = start; pos < start + limit; pos++) {
    if (pos < deltaItems.length) { out.push(deltaItems[pos]); continue; }
    const b = pos - deltaItems.length;
    if (b >= tpCount) break;
    const p = Math.floor(b / ps);
    if (!needPages.has(p)) needPages.set(p, []);
    needPages.get(p).push(b - p * ps);
  }
  for (const [p, offs] of needPages) {
    const movies = await loadPage(cat, p, true, ctx);
    for (const o of offs) if (movies[o]) out.push(movies[o]);
  }
  return { Items: out.map(toDto), TotalRecordCount: deltaItems.length + tpCount };
}

// 搜索：生成期索引 search_{cat}.txt（每行 id\tyear\tname\tlow），纯文本扫描。
// 单次调用 = 清单 + ≤5 个索引文本 + ≤40 个分页还原，控制在 Worker 子请求上限内。
const SEARCH_MAX_HITS = 200;
const SEARCH_MAX_RESOLVE = 40;
async function searchItems(term, delta, ctx) {
  const q = term.toLowerCase();
  const mf = await loadManifest(ctx);
  const cats = (mf && mf.cats) || {};
  const hitIds = [];
  for (const [cat] of CATALOGS) {
    const fname = cats[cat] && cats[cat].search;
    if (!fname) continue;
    let txt = null;
    if (SEARCH_CACHE.cat === cat && SEARCH_CACHE.txt) {
      txt = SEARCH_CACHE.txt;
    } else {
      try {
        const res = await fetch(PAGES_BASE + fname + "?v=" + manifestVersion(mf), { cf: { cacheTtl: 21600 } });
        if (!res.ok) continue;
        txt = await res.text();
        SEARCH_CACHE.cat = cat;
        SEARCH_CACHE.txt = txt;
      } catch (_) { continue; }
    }
    for (const line of txt.split("\n")) {
      const t1 = line.indexOf("\t");
      if (t1 <= 0) continue;
      const tLast = line.lastIndexOf("\t");
      const id = line.slice(0, t1);
      const low = tLast > t1 ? line.slice(tLast + 1) : "";
      if (low.indexOf(q) >= 0) {
        hitIds.push(id);
        if (hitIds.length >= SEARCH_MAX_HITS) break;
      }
    }
    if (hitIds.length >= SEARCH_MAX_HITS) break;
  }
  const out = [];
  for (const id of hitIds) {
    if (out.length >= SEARCH_MAX_RESOLVE) break;
    const m = await getById(id, delta, ctx);
    if (m) out.push(toDto(m));
  }
  return { Items: out, TotalRecordCount: out.length };
}

// 海报：Worker 流式代取外部图床（不缓冲，避开 Workers 资源限制），
// Referer 用请求方域名动态生成，避免换域名后防盗链失效。
async function imagePrimary(delta, ctx, id, origin) {
  const m = await getById(id, delta, ctx);
  if (!m || !m.cover) return new Response("no cover", { status: 404 });
  try {
    // cover 可能是相对路径（直播台标 /covers/live/...，托管在 Pages 站点上），
    // fetch() 只接受绝对 URL，相对路径会抛 Invalid URL → 502 → 客户端封面全空白。
    // 相对路径一律落到 Pages 站点根（PAGES_BASE 同源）取图。
    let coverUrl = m.cover;
    if (coverUrl.startsWith("/")) {
      coverUrl = new URL(PAGES_BASE).origin + coverUrl;
    }
    const upstream = await fetch(coverUrl, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0",
        "Referer": origin + "/",
      },
    });
    if (!upstream.ok) return new Response("upstream error", { status: 502 });
    const headers = new Headers(upstream.headers);
    headers.set("Access-Control-Allow-Origin", "*");
    headers.delete("content-length");
    const ext = (m.cover.split("?")[0].split(".").pop() || "").toLowerCase();
    const MAP = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };
    const ctype = upstream.headers.get("content-type") || MAP[ext] || "image/jpeg";
    headers.set("Content-Type", ctype);
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  } catch (e) {
    return new Response("fetch failed: " + e, { status: 502 });
  }
}

// ===== 播放代理（核心：手机只跟 Worker 通信，边缘节点代取外部源）=====
// 把 m3u8 文本里的所有外部 URL（ts 分片 / key / 子 m3u8）改写成走本 Worker 的 /proxy
function rewriteM3u8(text, base, origin) {
  let baseUrl;
  try { baseUrl = new URL(base); } catch (_) { baseUrl = null; }
  return text.split("\n").map((line) => {
    if (line.startsWith("#")) {
      // 处理 KEY/MEDIA 等里面的 URI="..."
      return line.replace(/URI="([^"]+)"/g, (mt, u) => {
        try {
          const abs = baseUrl ? new URL(u, baseUrl).href : u;
          if (typeof abs === "string" && abs.startsWith("http"))
            return `URI="${origin}/proxy?u=${encodeURIComponent(abs)}"`;
          return mt;
        } catch (_) { return mt; }
      });
    }
    const t = line.trim();
    if (!t) return line;
    let abs;
    try { abs = baseUrl ? new URL(t, baseUrl).href : t; } catch (_) { return line; }
    if (typeof abs === "string" && abs.startsWith("http")) {
      return `${origin}/proxy?u=${encodeURIComponent(abs)}`;
    }
    return line;
  }).join("\n");
}

function m3u8Response(text) {
  return new Response(text, {
    status: 200,
    headers: {
      "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    },
  });
}

function corsHeaders(upstreamHeaders) {
  const h = new Headers(upstreamHeaders);
  h.set("Access-Control-Allow-Origin", "*");
  h.delete("content-length");
  h.delete("content-encoding");
  return h;
}

// 代取一个外部 URL：m3u8(含无 content-type 的) 改写后返回，其余流式转发（mp4/ts/key 等）
async function pipeOrRewrite(upstream, target, origin) {
  const ct = (upstream.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("mpegurl") || ct.includes("vnd.apple") || ct.includes("x-mpegurl")) {
    const text = await upstream.text();
    return m3u8Response(rewriteM3u8(text, target, origin));
  }
  // 无 content-type 时，用 tee 探测前几个字节是否为 #EXTM3U，避免破坏原流
  if (upstream.body) {
    const [peekStream, passStream] = upstream.body.tee();
    const reader = peekStream.getReader();
    let isM3u8 = false;
    try {
      const { value } = await reader.read();
      if (value) {
        const head = new TextDecoder().decode(value.slice(0, 32));
        if (head.includes("#EXTM3U")) isM3u8 = true;
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    if (isM3u8) {
      const full = await new Response(passStream).text();
      return m3u8Response(rewriteM3u8(full, target, origin));
    }
    return new Response(passStream, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: corsHeaders(upstream.headers),
    });
  }
  // 无 body（理论不会到这）：原样返回
  return new Response(null, { status: upstream.status });
}

// 从解析播放页 HTML 中抽取真实视频直链（覆盖 bfvvs/ukubf5/ffzy/xgplay 等常见格式）
function extractVideoUrl(html, pageUrl) {
  const patterns = [
    /(?:const|var|let|window\.)[A-Za-z_]*vid[A-Za-z_]*\s*=\s*["']([^"']+)["']/i,
    /(?:const|var|let|window\.)[A-Za-z_]*url[A-Za-z_]*\s*=\s*["']([^"']+\.m3u8[^"']*)["']/i,
    /player\.src\(["']([^"']+)["']\)/i,
    /["']url["']\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i,
    /(?:src|file)\s*=\s*["']([^"']+\.m3u8[^"']*)["']/i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m && m[1]) {
      try { return new URL(m[1], pageUrl).href; } catch (_) { return m[1]; }
    }
  }
  // 兜底：网页里出现的任意 .m3u8 直链
  const m = html.match(/https?:\/\/[^\s"'<>`]+?\.m3u8[^\s"'<>`]*/);
  return m ? m[0] : null;
}

async function proxyFetch(target, origin, depth = 0) {
  if (depth > 3) return new Response("parse too deep", { status: 502 });
  try {
    // Referer 兜底值与任何自有域名无关（实际会被 target 的 origin 覆盖）
    let referer = "https://www.google.com/";
    try { referer = new URL(target).origin + "/"; } catch (_) {}
    const upstream = await fetch(target, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0",
        "Referer": referer,
        "Accept": "*/*",
      },
    });
    if (!upstream.ok) return new Response("upstream " + upstream.status, { status: 502 });
    const ct = (upstream.headers.get("content-type") || "").toLowerCase();
    // 命中解析播放页(HTML)：抽取真实直链并递归代取
    if (ct.includes("text/html") || ct.includes("html")) {
      const html = await upstream.text();
      const real = extractVideoUrl(html, target);
      if (real) return proxyFetch(real, origin, depth + 1);
      return new Response("cannot parse play page", { status: 502 });
    }
    return pipeOrRewrite(upstream, target, origin);
  } catch (e) {
    return new Response("proxy error: " + e, { status: 502 });
  }
}

// ===== 客户端直连（2026-10-26 移植自 Pages worker：规避 worker 机房 IP 被源站封禁）=====
// 网页端 qinjin.pages.dev 早已用此机制——worker 仅取一次 m3u8 清单并改写，
// 分片交客户端大陆网络直连源站，手机/车机裸网也能流畅播放。
function redirect302(loc) {
  return new Response(null, {
    status: 302,
    headers: {
      "Location": loc,
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "private, max-age=60",
    },
  });
}

// 取源站 origin 作为 Referer 兜底（反盗链用）
function extractBaseReferer(target) {
  try { return new URL(target).origin + "/"; } catch (_) { return "https://qinjin.pages.dev/"; }
}

// 客户端直连版 m3u8 改写：分片(ts/mp4/aac)与嵌套播放列表改为“原始 CDN 绝对地址”，
// 交客户端大陆网络直连源站拉流；仅 EXT-X-KEY 解密密钥仍走 worker /proxy（带 Referer 保证解密）。
function clientDirectM3u8(text, base, origin) {
  let baseUrl;
  try { baseUrl = new URL(base); } catch (_) { baseUrl = null; }
  const rf = baseUrl ? encodeURIComponent(baseUrl.origin + "/") : "";
  return text.split("\n").map((line) => {
    if (line.startsWith("#")) {
      return line.replace(/URI="([^"]+)"/g, (mt, u) => {
        try {
          const abs = baseUrl ? new URL(u, baseUrl).href : u;
          if (typeof abs === "string" && abs.startsWith("http"))
            return `URI="${origin}/proxy?u=${encodeURIComponent(abs)}&rf=${rf}"`;
          return mt;
        } catch (_) { return mt; }
      });
    }
    const t = line.trim();
    if (!t) return line;
    try {
      const abs = baseUrl ? new URL(t, baseUrl).href : t;
      if (typeof abs === "string" && abs.startsWith("http")) return abs; // 原始 CDN 直连
      return line;
    } catch (_) { return line; }
  }).join("\n");
}

// 取一次 m3u8 清单文本（小文件，worker 取一次即可；分片由客户端直连）。
// 兼容分享/播放页：遇到 html 自动解析出内部 m3u8 再递归。
//
// 直播轮询缓存：直播客户端每 ~5s 重新拉一次清单（同一 stream URL）。不缓存的话
// 每次轮询都要 resolvePlayUrl + fetchM3u8Text（2~5 次上游请求），轮询延迟直接
// 变成播放卡顿。短 TTL 缓存：命中时零上游请求。对 VOD（播放列表静态）也无害。
const PLAYLIST_CACHE = new Map(); // url -> { text, ts }
const PLAYLIST_CACHE_TTL = 3000;

function playlistCacheGet(url) {
  const hit = PLAYLIST_CACHE.get(url);
  if (hit && Date.now() - hit.ts < PLAYLIST_CACHE_TTL) return hit.text;
  if (hit) PLAYLIST_CACHE.delete(url);
  return null;
}

function playlistCachePut(url, text) {
  if (PLAYLIST_CACHE.size > 200) PLAYLIST_CACHE.delete(PLAYLIST_CACHE.keys().next().value);
  PLAYLIST_CACHE.set(url, { text, ts: Date.now() });
}

async function fetchM3u8Text(target) {
  const cached = playlistCacheGet("m3u8|" + target);
  if (cached !== null) return cached;
  const ownRef = extractBaseReferer(target);
  const strategies = [
    { referer: ownRef },
    { referer: "" },
    { referer: "https://www.cc0cd.cc.cd/" },
    { referer: "https://tv.cc0cd.cc.cd/" },
  ];
  for (const s of strategies) {
    try {
      const init = {
        redirect: "follow",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          "Referer": s.referer,
          "Accept": "*/*",
        },
      };
      const r = await fetch(target, init);
      if (!r.ok) continue;
      const ct = (r.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html") || ct.includes("html")) {
        const html = await r.text();
        const real = extractVideoUrl(html, target);
        if (real) return await fetchM3u8Text(real);
        continue;
      }
      const text = await r.text();
      if (text.includes("#EXTM3U") || /\.(mp4|ts|flv)(\?|$)/i.test(target.split("?")[0])) {
        playlistCachePut("m3u8|" + target, text);
        return text;
      }
    } catch (_) { continue; }
  }
  return null;
}

function looksDomesticCdn(url) {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch (_) { return false; }
  return host.includes("lzcdn") || host.includes("liangzi") || host.includes("uvjtih")
    || host.includes("baofeng") || host.includes("fengbao") || host.includes("bfvvs")
    || host.includes("maotai") || host.includes("mtzy") || host.includes("vodcnd")
    || host.includes("wgslsw") || host.includes("qncdn") || host.includes("cdnd");
}

// 途播侧可见的源：本 Worker 数据每片仅单 url，直接返回（如需黑名单在此过滤）。
function tuboSources(m) {
  const srcs = (m.sources && m.sources.length)
    ? m.sources
    : (m.url ? [m.url] : []);
  return srcs;
}

// 仅解析出真实可播放地址：直链流直接返回；播放页/分享页则服务端解析出内部 m3u8/mp4 后返回。
// 仅做“解析”，不代理媒体——媒体交给客户端大陆网络直连（规避 worker 出口 IP 被分片 CDN 封禁）。
async function resolvePlayUrl(target, depth = 0) {
  if (!target || depth > 4) return null;
  try {
    const referer = extractBaseReferer(target);
    const upstream = await fetch(target, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Referer": referer,
        "Accept": "*/*",
      },
    });
    if (!upstream.ok) return null;
    const ct = (upstream.headers.get("content-type") || "").toLowerCase();
    const isStream = ct.includes("mpegurl") || ct.includes("vnd.apple") || ct.includes("x-mpegurl")
      || ct.includes("mp4") || /\.(m3u8|m3u|mp4|ts|flv)(\?|$)/i.test(target.split("?")[0]);
    if (isStream) return target;
    if (ct.includes("html") || ct.includes("text/plain")) {
      const text = await upstream.text();
      const real = extractVideoUrl(text, target);
      if (real) return await resolvePlayUrl(real, depth + 1);
    }
    return null;
  } catch (_) {
    return null;
  }
}

// /Videos/{id}/stream?src=N  → 解析真实直链后，302 交客户端大陆网络直连（不再机房 IP 代取）
async function streamProxy(delta, ctx, id, url) {
  const m = await getById(id, delta, ctx);
  if (!m) return new Response("not found", { status: 404 });
  const srcIdx = parseInt(url.searchParams.get("src") || "0", 10) || 0;
  const sourcesRaw = (m.sources && m.sources.length)
    ? m.sources
    : (m.url ? [m.url] : []);
  if (!sourcesRaw.length) return new Response("no source", { status: 404 });
  const tryIdx = Math.min(srcIdx, sourcesRaw.length - 1);
  const sources = tuboSources(m);
  if (!sources.length) return new Response("no source for tubo", { status: 404 });
  const order = [];
  for (let i = tryIdx; i < sources.length; i++) order.push(i);
  for (let i = 0; i < tryIdx; i++) order.push(i);

  const origin = url.origin;
  // 境外域名清单：境外源改走 /proxy 中转（分片经 CF 代取），解决国内"打不开"。
  const proxyHosts = await loadProxyHosts();
  for (const i of order) {
    // resolvePlayUrl 解析直链/分享页；解析失败则退回原始地址。
    // 解析结果短 TTL 缓存：直播轮询同一 source 反复解析是卡顿主因之一。
    const srcKey = "resolve|" + sources[i];
    let real = playlistCacheGet(srcKey);
    if (real === null) {
      real = (await resolvePlayUrl(sources[i])) || sources[i];
      playlistCachePut(srcKey, real);
    }
    // 单文件直链（mp4/ts/flv）：境外域名走 /proxy，其余 302 客户端直连最快
    if (/\.(mp4|ts|flv)(\?|$)/i.test(real.split("?")[0])) {
      if (isOverseasHost(real, proxyHosts))
        return new Response(null, { status: 302, headers: { "Location": origin + "/proxy?u=" + encodeURIComponent(real), "Access-Control-Allow-Origin": "*", "Cache-Control": "private, max-age=60" } });
      return redirect302(real);
    }
    // m3u8：worker 取一次清单；境外源用 rewriteM3u8（分片走 /proxy），
    // 其余保持客户端直连（省 CF 带宽、更流畅）。
    const text = await fetchM3u8Text(real);
    if (text && text.includes("#EXTM3U")) {
      const overseas = isOverseasHost(real, proxyHosts);
      return m3u8Response(overseas ? rewriteM3u8(text, real, origin) : clientDirectM3u8(text, real, origin));
    }
    // 该线路 worker 出口取不到清单（死链/过期分享页）：国内 CDN 直连通常能放 → 照旧 302；
    // 否则继续试下一条线路，全失败才兜底 302。
    if (looksDomesticCdn(real)) return redirect302(real);
  }
  // 所有线路 worker 出口都取不到清单 → 兜底 302 给客户端直连
  return redirect302(sources[tryIdx]);
}

function proxyRoute(url) {
  const u = url.searchParams.get("u");
  if (!u) return new Response("missing u", { status: 400 });
  return proxyFetch(u, url.origin);
}

// 与 output/_worker.js 的 makeStreams 保持同步：逐字段复刻真实 Jellyfin 响应，
// 部分通用客户端（carTV 等）用严格模型解码，缺字段 → 解码失败 → 秒败不发流请求。
function makeStreams() {
  return [
    {
      Type: "Video", Codec: "h264", IsVideo: true, IsDefault: true, IsExternal: false,
      Index: 0, Level: 40, BitRate: 2000000, BitDepth: 8, Width: 1920, Height: 1080,
      AspectRatio: "16:9", IsInterlaced: false, IsAVC: true, IsForced: false,
      IsHearingImpaired: false, IsTextSubtitleStream: false, SupportsExternalStream: false,
      VideoRange: "SDR", VideoRangeType: "SDR",
      Language: "und", DisplayTitle: "1080p H264", Title: "1080p H264",
    },
    {
      Type: "Audio", Codec: "aac", IsAudio: true, IsDefault: true, IsExternal: false,
      Index: 1, BitRate: 128000, Channels: 2, SampleRate: 44100, ChannelLayout: "stereo",
      IsForced: false, IsHearingImpaired: false, IsTextSubtitleStream: false,
      SupportsExternalStream: false, Language: "und",
      DisplayTitle: "Chinese - AAC - Stereo", Title: "Chinese",
    },
  ];
}

function playbackInfo(delta, ctx, id, origin) {
  return getById(id, delta, ctx).then((m) => _playbackInfo(m, id, origin));
}

async function _playbackInfo(m, id, origin) {
  if (!m) return json({ MediaSources: [] }, 404);
  const sources = (m.sources && m.sources.length)
    ? m.sources
    : (m.url ? [m.url] : []);
  if (!sources.length) return json({ MediaSources: [] }, 404);
  // ⚠️ PlaySessionId 必须是标准 UUID（部分客户端严格解析）；
  // 路径带 .mp4 后缀（部分客户端校验 URL 扩展名与 Container 一致）
  const sessionId = crypto.randomUUID();
  const mediaSources = sources.map((u, i) => {
    const path = origin + "/Videos/" + m.id + "/stream.mp4?src=" + i;
    // ⚠️ 与 output/_worker.js 同步：DirectStreamUrl/TranscodingUrl 用相对路径
    // （真实 Jellyfin/Emby 约定，客户端自己拼服务器地址；绝对 URL 会被拼接成
    // 垃圾 URL → 客户端本地解析失败、点播放秒败零请求）。
    const relPath = "/Videos/" + m.id + "/stream.mp4?src=" + i;
    return {
      Protocol: "Http",
      Id: m.id + "-" + i,
      Path: path,
      DirectStreamUrl: relPath,
      Type: "Default",
      // ⚠️ 与 output/_worker.js 保持同步：容器必须报 "mp4" 进通用客户端
      // 直连白名单（carTV 的 DeviceProfile 直连只认 mp4,m4v,mov），
      // 报 "m3u8" 会被能力匹配判死 → 点播放秒败且不发流请求。
      Container: "mp4",
      // ⚠️ 与 output/_worker.js 的 playbackInfo 保持同步：
      // IsRemote 必须为 true（Path 是 http URL），且必须给 TranscodingUrl 回退位，
      // 否则 carTV 等通用客户端播放方式协商失败 → 点播放秒败且不发流请求。
      IsRemote: true,
      SupportsDirectStream: true,
      SupportsDirectPlay: true,
      SupportsProbing: false,
      RequiresOpening: false,
      RequiresClosing: false,
      RequiresLooping: false,
      IsInfiniteStream: false,
      SupportsTranscoding: true,
      TranscodingUrl: "/Videos/" + m.id + "/master.m3u8?MediaSourceId=" + m.id + "-" + i + "&PlaySessionId=" + sessionId + "&VideoCodec=h264&AudioCodec=aac&TranscodingProtocol=hls&TranscodingContainer=ts&api_key=m3u-jellyfin-token",
      TranscodingSubProtocol: "hls",
      TranscodingContainer: "ts",
      DefaultAudioStreamIndex: 1,
      Name: i === 0 ? "主线路" : "线路" + (i + 1),
      Size: 0,
      Bitrate: 2000000,
      RunTimeTicks: 54000000000,
      MediaStreams: makeStreams(),
    };
  });
  return json({
    MediaSources: mediaSources,
    PlaySessionId: sessionId,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Emby 系客户端（如部分车机 App）所有请求带 /emby 前缀，统一剥掉
    let p = url.pathname;
    if (/^\/emby(\/|$)/i.test(p)) p = p.slice(5) || "/";
    try {
      const delta = await loadDelta(env);

      if (p === "/System/Info/Public" || p === "/System/Info")
        return json(systemInfo());
      if (p === "/System/Ping") return new Response("pong", { status: 200 });

      // ===== 通用客户端兼容层（carTV 等 Emby/Jellyfin 双协议 App 需要的周边端点）=====
      if (p === "/Branding/Configuration")
        return json({ SplashscreenEnabled: false, CustomCss: "" });
      if (p === "/System/Configuration") return json({});
      if (/^\/Sessions\/Playing/.test(p)) return new Response(null, { status: 204 });
      if (/^\/DisplayPreferences\//.test(p)) return json({});
      if (/\/Items\/Latest$/.test(p)) return json([]);
      if (/\/Items\/(Resume|ContinueWatching|NextUp)$/.test(p))
        return json({ Items: [], TotalRecordCount: 0 });
      if (/^\/Shows\/[^\/]+\/(Episodes|Seasons)/.test(p))
        return json({ Items: [], TotalRecordCount: 0 });

      if (p === "/proxy") return proxyRoute(url);

      if (p.endsWith("/Users/AuthenticateByName") && request.method === "POST") {
        let username = "tubo";
        try {
          const b = await request.json();
          username = b.Username || "tubo";
        } catch (_) {}
        return json({
          User: { Id: "f1a2b3c4-d5e6-4f7a-8b9c-0d1e2f3a4b5c", Name: username, ServerId: "c0a8f7e2-1b3c-4d5e-9f0a-2b6c4d8e1f02" },
          AccessToken: "m3u-jellyfin-token",
          SessionInfo: { UserId: "f1a2b3c4-d5e6-4f7a-8b9c-0d1e2f3a4b5c", UserName: username },
        });
      }

      if (p === "/Users/Me" || /^\/Users\/[^\/]+$/.test(p))
        return json(userObject());

      if (p.endsWith("/Views")) return json(await views(ctx));

      let m = p.match(/^\/Users\/[^\/]+\/Items\/([^\/]+)$/);
      if (m) { const it = await getById(m[1], delta, ctx); return json(it ? toDto(it) : {}); }
      m = p.match(/^\/Items\/([^\/]+)\/Images\/Primary/);
      if (m) return imagePrimary(delta, ctx, m[1], url.origin);
      m = p.match(/^\/Items\/([^\/]+)\/(Similar|Intros)/);
      if (m) return json({ Items: [], TotalRecordCount: 0 });
      m = p.match(/^\/Items\/([^\/]+)\/Download/);
      if (m) return streamProxy(delta, ctx, m[1], url);
      m = p.match(/^\/Items\/([^\/]+)\/PlaybackInfo/);
      if (m) return playbackInfo(delta, ctx, m[1], url.origin);
      // AutoOpenLiveStream=true 时部分客户端会调 LiveStreams/Open 打开流
      if (/^\/LiveStreams\/Open/i.test(p)) {
        const lsId = url.searchParams.get("Id") || url.searchParams.get("MediaSourceId") || "";
        return playbackInfo(delta, ctx, lsId.split("-")[0], url.origin);
      }
      // 播放：途播会请求 /Videos/{id}/stream（或带 src 参数切换线路）
      m = p.match(/^\/Videos\/([^\/]+)(\/stream)?/);
      if (m) return streamProxy(delta, ctx, m[1], url);
      m = p.match(/^\/Items\/([^\/]+)$/);
      if (m) {
        const it = await getById(m[1], delta, ctx);
        return it ? json(toDto(it)) : json({ error: "not found" }, 404);
      }

      if (p.endsWith("/Items")) return json(await itemsList(url, delta, ctx));

      return json({ error: "not found", path: p }, 404);
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  },
};
