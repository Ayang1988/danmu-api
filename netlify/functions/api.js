// danmu-api v4 - Netlify Function version
// 目标：像 LogVar 弹幕API（SeqCrafter/danmu_api，DanDanPlay v2 协议）那样
// 实时更新 —— 搜剧/匹配现去上游查，弹幕每次现取、不缓存弹幕，只缓存搜剧结果。
// 自己写的代理逻辑，没有下载/复制 LogVar 项目原代码。
//
// ── 速度第一的设计（硬要求） ──────────────────────────────────────────
// 1. 多源并行：所有上游同时发请求，绝不串行等。搜剧、弹幕、匹配都一样。
// 2. 单源超时短：每个上游 2500ms 拿不到就放弃（AbortController），
//    总预算 3000ms，到点就用手里已有的结果返回，绝不等慢的上游。
// 3. 先返回最快的：弹幕取到第一个非空上游结果后，只再等 300ms
//    “宽限期”让第二个源赶上合并，到了就立即返回，不等其余慢源。
// 4. 搜剧结果内存缓存 5 分钟（Map，key=归一化关键词），命中即 0ms 返回；
//    弹幕绝不缓存（Cache-Control: no-store），每次都现取。
// 5. 一次取全：弹幕单次请求取全量（默认上限 800 条，可用 ?limit= 调，
//    最大 2000 条），不分页、不分段，避免多次往返。
// 6. 返回体尽量小：弹幕只保留 {time,text,color,mode,date}，
//    搜剧只保留 {animeId,title,year,type,episodes}，番剧剧集列表上限 200 集
//    （只给总数 episodesTotal，不把 1000 集全塞进返回体）。
// 7. 失败即回落，不重试、不排队：上游 403/412/超时/空结果都立刻回落到
//    内置样例，并在返回里如实标注 source / upstreamOk / latencyMs。
//
// ── 上游调研结论（2026-12-08，见文件末尾注释） ────────────────────────
// A. DanDanPlay 官方 api.dandanplay.net：需 AppId+AppSecret 做 HMAC 签名，
//    无凭证时实测 403。代码里只有配了 DANDANPLAY_APPID/SECRET 才调它，
//    签名算法未验证（见 searchDandanPlay 注释），失败即回落。
// B. Bilibili 公开接口（无需登录/密钥，但无官方文档、云 IP 易 412）：
//    - GET https://api.bilibili.com/x/web-interface/view?bvid=BV… → cid
//      （需浏览器 UA + Referer；实测文本抓取曾返回 {"code":-404}，
//      说明该接口对爬虫/云 IP 不稳定，在 Netlify 运行时未验证，
//      只能当“尽力而为”的上游，失败即回落。）
//    - GET https://comment.bilibili.com/{cid}.xml → deflate 压缩的 XML，
//      p="time,mode,fontsize,color,timestamp,pool,hash,dmid"；
//      备用 GET https://api.bilibili.com/x/v1/dm/list.so?oid={cid}。
//    - Bilibili 关键词搜索需 WBI 签名（w_rid/wts），无密钥做不了，
//      所以 v3 不用 Bilibili 做搜剧，只用它做“已知 cid/bvid → 弹幕”。
// C. Bangumi（https://api.bgm.tv/search/subject/{kw}?type=2）：公开、
//    无需密钥，可做动漫搜剧元数据；Jikan（https://api.jikan.moe/v4/anime?q=）：
//    公开、无需密钥，限流约 3 次/秒。两者都只有动漫，没有国产剧，
//    所以国产剧仍靠内置样例回落。
// D. 可选聚合上游 UPSTREAM_DANMU_API：用户已有的 5 个弹幕接口里
//    1/3/5 是 LogVar 部署，本身就是 DanDanPlay 兼容聚合器。
//    默认不配、不用；只有用户在 Netlify 环境变量里填了自己信任的
//    一个聚合地址，才并行调它。绝不硬编码那 5 个地址。
// E. 爱优腾芒等平台：均需各自的搜索/弹幕签名或 Cookie，无公开免钥匙
//    端点，v3 不直接调，留给可选聚合上游。
//
// 环境变量（全部可选，不配也能跑，全部回落到内置样例）：
//   DANDANPLAY_APPID / DANDANPLAY_APPSECRET / UPSTREAM_DANMU_API
//
// ── 接口（与 v1/v2 保持不变，只加标注字段和可选参数） ────────────────
// GET  /health
// GET  /api/v2/search/anime?keyword= / ?animeTitle=
// GET  /api/v2/search/episodes?keyword=
// GET  /api/v2/bangumi/:id
// GET  /api/v2/comment/:id?format=json|xml&limit=&bvid=&cid=&url=
// GET  /api/v2/comment?bvid=&cid=
// POST /api/v2/comment        （新弹幕：内存 + 尽量写 Netlify Blobs）
// POST /api/v2/match         {fileName,fileHash,fileSize,videoDuration,matchMode,keyword}
// 每个 JSON 返回都带 source / upstreamOk / latencyMs（comment 还带 fetchedAt）。

const ANIMES = [
  { animeId: 1, title: "雪地红裙", year: 2026, type: "anime", episodes: 1, image: "" },
  { animeId: 2, title: "北京的雪", year: 2026, type: "anime", episodes: 1, image: "" },
  { animeId: 3, title: "庆余年", year: 2024, type: "tv", episodes: 36, image: "" },
  { animeId: 4, title: "繁花", year: 2023, type: "tv", episodes: 30, image: "" },
  { animeId: 5, title: "漫长的季节", year: 2023, type: "tv", episodes: 12, image: "" },
  { animeId: 6, title: "狂飙", year: 2023, type: "tv", episodes: 39, image: "" },
  { animeId: 7, title: "三体", year: 2023, type: "tv", episodes: 30, image: "" },
  { animeId: 8, title: "甄嬛传", year: 2011, type: "tv", episodes: 76, image: "" },
  { animeId: 9, title: "火影忍者", year: 2002, type: "tv", episodes: 220, image: "" },
  { animeId: 10, title: "名侦探柯南", year: 1996, type: "tv", episodes: 1000, image: "" },
];
const DANMAKU = {
  "1": [
    { time: 1.2, text: "哇，北京的雪好美呀～", color: 16777215, mode: 1, date: 1765094400 },
    { time: 3.5, text: "红裙太绝了", color: 16711680, mode: 1, date: 1765094401 },
    { time: 7.0, text: "蓝色美瞳好好看", color: 65535, mode: 1, date: 1765094402 },
    { time: 9.0, text: "一镜到底牛", color: 16777215, mode: 4, date: 1765094403 },
  ],
  "2": [
    { time: 0.5, text: "初雪！", color: 16777215, mode: 1, date: 1765094400 },
    { time: 5.0, text: "雪还在落", color: 16777215, mode: 1, date: 1765094401 },
  ],
  "3": [
    { time: 2.0, text: "范闲来了", color: 16777215, mode: 1, date: 1765094400 },
    { time: 8.0, text: "这集好好看", color: 16777215, mode: 1, date: 1765094401 },
  ],
  "4": [
    { time: 1.0, text: "宝总好帅", color: 16777215, mode: 1, date: 1765094400 },
    { time: 6.0, text: "上海滩", color: 16777215, mode: 1, date: 1765094401 },
  ],
  "5": [{ time: 3.0, text: "王响", color: 16777215, mode: 1, date: 1765094400 }],
  "6": [
    { time: 1.5, text: "高启强", color: 16777215, mode: 1, date: 1765094400 },
    { time: 7.5, text: "安欣", color: 16777215, mode: 1, date: 1765094401 },
  ],
  "7": [{ time: 2.5, text: "三体人", color: 16777215, mode: 1, date: 1765094400 }],
  "8": [{ time: 4.0, text: "甄嬛", color: 16777215, mode: 1, date: 1765094400 }],
  "9": [{ time: 1.0, text: "鸣人", color: 16777215, mode: 1, date: 1765094400 }],
  "10": [{ time: 1.0, text: "柯南", color: 16777215, mode: 1, date: 1765094400 }],
};

// ── 速度常量 ──────────────────────────────────────────────────────────
const UPSTREAM_TIMEOUT_MS = 2500; // 单个上游超时：2.5s 就放弃
const TOTAL_BUDGET_MS = 3000; // 单次请求总预算：3s 到点就返回已有结果
const GRACE_MS = 300; // 弹幕首个非空上游到达后，再等 300ms 合并第二源
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000; // 搜剧内存缓存 5 分钟
const DANMU_DEFAULT_LIMIT = 800;
const DANMU_MAX_LIMIT = 2000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const NO_CACHE = { "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0", "Pragma": "no-cache", "Expires": "0" };
// 搜剧可以缓存：服务端内存 5 分钟，客户端/CDN 只给 60 秒，避免旧数据太久。
const SEARCH_CACHE_HEADERS = { "Cache-Control": "public, max-age=60, s-maxage=300" };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

// 带超时的 fetch：超时即 Abort，绝不让一个慢上游拖住整次请求。
async function fetchTimeout(url, opts = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: c.signal });
  } finally { clearTimeout(t); }
}
async function fetchJson(url, opts = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const r = await fetchTimeout(url, opts, timeoutMs);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
async function fetchText(url, opts = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const r = await fetchTimeout(url, opts, timeoutMs);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

// ── 搜剧内存缓存：只缓存搜剧结果，弹幕绝不进这个缓存 ────────────────
const searchCache = new Map(); // key -> { at, data }
function cacheGet(key) {
  const e = searchCache.get(key);
  if (!e) return null;
  if (now() - e.at > SEARCH_CACHE_TTL_MS) { searchCache.delete(key); return null; }
  return e.data;
}
function cacheSet(key, data) {
  if (searchCache.size > 200) searchCache.clear(); // 防内存无限涨
  searchCache.set(key, { at: now(), data });
}
function normKw(s) { return String(s || "").trim().toLowerCase(); }
function slimAnime(a) {
  return { animeId: a.animeId, title: a.title, year: a.year, type: a.type, episodes: a.episodes };
}

// ── 本地样例（0ms，永远可用） ─────────────────────────────────────────
function localSearch(kw) {
  const k = normKw(kw);
  const list = k ? ANIMES.filter((a) => a.title.toLowerCase().includes(k)) : ANIMES;
  return list.map(slimAnime);
}
function localMatch(kw) {
  const k = normKw(kw);
  if (!k) return ANIMES[0];
  return ANIMES.find((a) => a.title.toLowerCase().includes(k) || k.includes(a.title.toLowerCase())) || null;
}

// ── 上游搜剧：并行，单个 2.5s，总预算 3s ─────────────────────────────
async function searchBangumi(kw) {
  const j = await fetchJson(`https://api.bgm.tv/search/subject/${encodeURIComponent(kw)}?type=2&responseGroup=small&max_results=10`, { headers: { "User-Agent": UA, Accept: "application/json" } });
  const list = Array.isArray(j?.list) ? j.list : [];
  return list.slice(0, 10).map((s) => ({
    animeId: 1000000 + Number(s.id || 0),
    title: s.name_cn || s.name || "",
    year: s.air_date ? Number(String(s.air_date).slice(0, 4)) || 0 : 0,
    type: "anime", episodes: Number(s.eps || 0) || 0, source: "bangumi",
  })).filter((a) => a.title);
}
async function searchJikan(kw) {
  const j = await fetchJson(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(kw)}&limit=10&order_by=members&sort=desc`, { headers: { "User-Agent": UA, Accept: "application/json" } });
  const list = Array.isArray(j?.data) ? j.data : [];
  return list.slice(0, 10).map((s) => ({
    animeId: 2000000 + Number(s.mal_id || 0),
    title: s.title_english || s.title || "",
    year: s.year || (s.aired?.from ? Number(String(s.aired.from).slice(0, 4)) : 0) || 0,
    type: "anime", episodes: Number(s.episodes || 0) || 0, source: "jikan",
  })).filter((a) => a.title);
}
async function searchDandanPlay(kw) {
  // 未验证的尽力而为：官方需 AppId+AppSecret 的 HMAC 签名，无凭证时
  // 直接跳过（0ms），不浪费一次网络往返；有凭证仍可能 401/403，失败即回落。
  const appId = process.env.DANDANPLAY_APPID, secret = process.env.DANDANPLAY_APPSECRET;
  if (!appId || !secret) return [];
  const ts = Math.floor(now() / 1000);
  // 签名算法未在官方公开文档中确认，此处为常见形式，仅作尝试：
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${appId}${ts}${secret}`));
  const sign = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const j = await fetchJson(`https://api.dandanplay.net/api/v2/search/anime?keyword=${encodeURIComponent(kw)}`, {
    headers: { "User-Agent": UA, Accept: "application/json", "X-AppId": appId, "X-Timestamp": String(ts), "X-Sign": sign },
  });
  const list = Array.isArray(j?.animes) ? j.animes : [];
  return list.slice(0, 10).map((s) => ({
    animeId: Number(s.animeId || 0), title: s.animeTitle || s.title || "",
    year: Number(s.year || 0) || 0, type: s.type || "anime",
    episodes: Number(s.episodeCount || 0) || 0, source: "dandanplay",
  })).filter((a) => a.title && a.animeId);
}
async function searchAggregator(kw) {
  const base = (process.env.UPSTREAM_DANMU_API || "").replace(/\/$/, "");
  if (!base) return []; // 默认不配、不用，0ms 跳过
  const j = await fetchJson(`${base}/api/v2/search/anime?keyword=${encodeURIComponent(kw)}`, { headers: { "User-Agent": UA, Accept: "application/json" } });
  const list = Array.isArray(j?.data) ? j.data : (Array.isArray(j?.animes) ? j.animes : []);
  return list.slice(0, 10).map((s) => ({
    animeId: Number(s.animeId || 0), title: s.title || s.animeTitle || "",
    year: Number(s.year || 0) || 0, type: s.type || "anime",
    episodes: Number(s.episodes || s.episodeCount || 0) || 0, source: "aggregator",
  })).filter((a) => a.title && a.animeId);
}

// 并行搜剧：先查 5 分钟内存缓存；未命中则全部上游同时发，
// 3s 总预算到点就用已到手的结果返回，本地样例永远参与合并兜底。
async function parallelSearch(kw) {
  const key = `anime:${normKw(kw)}`;
  const hit = cacheGet(key);
  if (hit) return { data: hit, cached: true, source: "cache", upstreamOk: true };
  const t0 = now();
  const collected = [];
  const jobs = [searchBangumi(kw), searchJikan(kw), searchDandanPlay(kw), searchAggregator(kw), searchBilibili(kw)];
  const all = Promise.all(jobs.map((p) => p.then((r) => { if (r?.length) collected.push(...r); }).catch(() => {})));
  await Promise.race([all, sleep(TOTAL_BUDGET_MS)]);
  const seen = new Set();
  const merged = [];
  for (const a of [...localSearch(kw), ...collected]) {
    const k = a.title.toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k); merged.push(a);
  }
  const data = merged.slice(0, 20);
  const upstreamOk = collected.length > 0;
  cacheSet(key, data);
  return { data, cached: false, source: upstreamOk ? "upstream+local" : "local:sample", upstreamOk, latencyMs: now() - t0 };
}

// ── Bilibili 弹幕：已知 cid/bvid 才可用，搜剧不用它（搜索需 WBI 签名） ──
function parseBiliXml(xml) {
  const out = [];
  if (!xml || typeof xml !== "string") return out;
  const re = /<d\s+p="([^"]*)">([\s\S]*?)<\/d>/g;
  let m;
  while ((m = re.exec(xml)) && out.length < DANMU_MAX_LIMIT) {
    const p = m[1].split(",");
    const text = m[2].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').trim();
    if (!text) continue;
    out.push({ time: Number(p[0] || 0), text, color: Number(p[3] || 16777215), mode: Number(p[1] || 1), date: Number(p[4] || 0) });
  }
  return out;
}
async function biliCidFromBvid(bvid) {
  const j = await fetchJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
    headers: { "User-Agent": UA, Referer: "https://www.bilibili.com", Accept: "application/json" },
  });
  if (j?.code !== 0) throw new Error(`bilibili view code ${j?.code}`);
  const cid = j?.data?.cid;
  if (!cid) throw new Error("no cid");
  return String(cid);
}
async function biliDanmakuByCid(cid) {
  // 主：comment.bilibili.com/{cid}.xml（deflate，fetch 会自动解压）；
  // 备：api.bilibili.com/x/v1/dm/list.so?oid={cid}。两个都 2.5s 超时。
  try {
    const xml = await fetchText(`https://comment.bilibili.com/${cid}.xml`, {
      headers: { "User-Agent": UA, Referer: "https://www.bilibili.com" },
    });
    const items = parseBiliXml(xml);
    if (items.length) return items;
  } catch {}
  const xml2 = await fetchText(`https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(cid)}`, {
    headers: { "User-Agent": UA, Referer: "https://www.bilibili.com" },
  });
  return parseBiliXml(xml2);
}
async function aggregatorDanmaku(commentId) {
  const base = (process.env.UPSTREAM_DANMU_API || "").replace(/\/$/, "");
  if (!base) return [];
  const j = await fetchJson(`${base}/api/v2/comment/${encodeURIComponent(commentId)}?format=json`, { headers: { "User-Agent": UA, Accept: "application/json" } });
  const list = Array.isArray(j?.data) ? j.data : (Array.isArray(j?.comments) ? j.comments : []);
  return list.map((c) => {
    if (typeof c?.p === "string") { const p = c.p.split(","); return { time: Number(p[0] || 0), text: String(c.m || ""), color: Number(p[2] || 16777215), mode: Number(p[1] || 1), date: Number(p[4] || 0) }; }
    return { time: Number(c?.time || 0), text: String(c?.text || c?.m || ""), color: Number(c?.color ?? 16777215), mode: Number(c?.mode || 1), date: Number(c?.date || 0) };
  }).filter((d) => d.text);
}

// ── 本地已发弹幕：内存 + Netlify Blobs（尽力而为，失败回落内存） ──────
async function loadExtra(commentId) {
  try {
    const { getStore } = await import("@netlify/blobs");
    const raw = await getStore("danmu").get(`comment-${commentId}`, { type: "json" });
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}
async function saveExtra(commentId, items) {
  try {
    const { getStore } = await import("@netlify/blobs");
    await getStore("danmu").setJSON(`comment-${commentId}`, items);
  } catch {}
}
async function localDanmaku(commentId) {
  const base = DANMAKU[commentId] || [];
  const extra = await Promise.race([loadExtra(commentId), sleep(800).then(() => [])]);
  const merged = [...base];
  for (const it of extra) if (!merged.some((m) => m.time === it.time && m.text === it.text)) merged.push(it);
  merged.sort((a, b) => a.time - b.time);
  return merged;
}
function mergeDanmaku(lists) {
  const seen = new Set(), out = [];
  for (const list of lists) for (const d of list || []) {
    if (!d?.text) continue;
    const k = `${d.time}|${d.text}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ time: Number(d.time || 0), text: String(d.text), color: Number(d.color ?? 16777215), mode: Number(d.mode || 1), date: Number(d.date || 0) });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}
function cap(items, limit) { return items.slice(0, Math.max(1, Math.min(DANMU_MAX_LIMIT, limit || DANMU_DEFAULT_LIMIT))); }

// 弹幕快取：本地先行（≤800ms），上游并行；首个非空上游 +300ms 宽限期
// 即返回；总预算 3s 到点即返回手头结果。绝不串行等慢源。
async function fetchCommentFast({ commentId, bvid, cid, url, limit }) {
  const t0 = now();
  const local = await localDanmaku(commentId);
  const collected = []; // {source, items}
  let finished = false;
  let resolveFn;
  const done = new Promise((r) => { resolveFn = r; });
  const totalTimer = setTimeout(() => { if (!finished) { finished = true; resolveFn(); } }, Math.max(0, TOTAL_BUDGET_MS - (now() - t0)));
  let graceTimer = null;
  const onResult = (source, items) => {
    if (finished || !items?.length) return;
    collected.push({ source, items });
    if (!graceTimer) graceTimer = setTimeout(() => { clearTimeout(totalTimer); if (!finished) { finished = true; resolveFn(); } }, GRACE_MS);
  };
  const jobs = [];
  if (cid) jobs.push(biliDanmakuByCid(String(cid)).then((items) => onResult("bilibili", items)).catch(() => {}));
  if (bvid) jobs.push(biliCidFromBvid(String(bvid)).then((c) => biliDanmakuByCid(c)).then((items) => onResult("bilibili", items)).catch(() => {}));
  if (url) { const m = String(url).match(/BV[0-9A-Za-z]+/); if (m) jobs.push(biliCidFromBvid(m[0]).then((c) => biliDanmakuByCid(c)).then((items) => onResult("bilibili", items)).catch(() => {})); }
  jobs.push(aggregatorDanmaku(commentId).then((items) => onResult("aggregator", items)).catch(() => {}));
  // DanDanPlay 的 comment 也走同一并行池（有凭证才发，无凭证 0ms 跳过）
  jobs.push((async () => {
    if (!process.env.DANDANPLAY_APPID || !process.env.DANDANPLAY_APPSECRET) return [];
    const j = await fetchJson(`https://api.dandanplay.net/api/v2/comment/${encodeURIComponent(commentId)}?withRelated=true&chConvert=1`, { headers: { "User-Agent": UA, Accept: "application/json" } });
    const list = Array.isArray(j?.comments) ? j.comments : [];
    return list.map((c) => { const p = String(c.p || "").split(","); return { time: Number(p[0] || 0), text: String(c.m || ""), color: Number(p[2] || 16777215), mode: Number(p[1] || 1), date: Number(p[4] || 0) }; }).filter((d) => d.text);
  })().then((items) => onResult("dandanplay", items)).catch(() => {}));
  Promise.allSettled(jobs).then(() => { clearTimeout(totalTimer); if (graceTimer) clearTimeout(graceTimer); if (!finished) { finished = true; resolveFn(); } });
  await done;
  const upstreamItems = mergeDanmaku(collected.map((c) => c.items));
  const upstreamSources = [...new Set(collected.map((c) => c.source))];
  const data = cap(mergeDanmaku([upstreamItems, local]), limit);
  return {
    data, count: data.length,
    source: upstreamItems.length ? `upstream:${upstreamSources.join("+")}+local` : "local:sample",
    upstreamOk: upstreamItems.length > 0,
    latencyMs: now() - t0, fetchedAt: now(),
  };
}

function json(obj, status = 200, extraHeaders = NO_CACHE) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", ...extraHeaders } });
}
function toXml(items) {
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let s = '<?xml version="1.0" encoding="UTF-8"?><i>';
  for (const d of items) s += `<d p="${d.time},${d.mode},25,${d.color},${d.date},0,0,0">${esc(d.text)}</d>`;
  return s + "</i>";
}
function episodesFor(a, capN = 200) {
  const list = [];
  const n = Math.min(a.episodes, capN);
  for (let i = 1; i <= n; i++) list.push({ episodeId: a.animeId * 1000 + i, animeId: a.animeId, title: a.title, episodeTitle: `第${i}集`, episode: i, commentId: String(a.animeId) });
  return list;
}
function parseFileName(fileName) {
  let raw = String(fileName || "").split("/").pop();
  const atPlatform = raw.match(/@([a-z]+)\s*$/i);
  const platform = atPlatform ? atPlatform[1].toLowerCase() : "";
  if (atPlatform) raw = raw.slice(0, atPlatform.index).trim();
  const noExt = raw.replace(/\.[^.]+$/, "");
  const m = noExt.match(/[Ss](\d{1,2})[Ee](\d{1,3})|第(\d{1,3})[集話话]/);
  const episode = m ? Number(m[2] || m[3] || 1) : 1;
  const season = m?.[1] ? Number(m[1]) : 1;
  let ep2 = episode, titleBase = noExt;
  if (!m) { const m2 = noExt.match(/[_\.-](\d{1,3})$/); if (m2) { ep2 = Number(m2[1]); titleBase = noExt.slice(0, m2.index); } }
  const title = titleBase.replace(/\[.*?\]|\(.*?\)/g, " ").replace(/[Ss]\d+[Ee]\d+|第\d+[集話话]/g, " ").replace(/\b(19|20)\d{2}\b/g, " ").replace(/\b(2160p|1080p|720p|480p|4k|web|dl|h265|h264|x265|x264|hevc|ddp|aac|flac|hdr|dv|bluray|remux|25fps|60fps)\b/gi, " ").replace(/\b\d+(\.\d+)?\b/g, " ").replace(/[._-]+/g, " ").trim();
  return { title, season, episode: ep2, platform };
}


// ── v4 新增（对照 huangxd-/danmu_api 功能清单自研实现，未复制其代码） ──
// 日志环形缓冲（/api/logs）
const LOG_RING = [];
function logLine(level, msg) {
  LOG_RING.push(`[${new Date().toISOString()}] ${level}: ${msg}`);
  if (LOG_RING.length > 500) LOG_RING.splice(0, LOG_RING.length - 500);
}
// Bilibili WBI 签名搜索（公开算法）：补上 v3 缺的中文内容搜剧
const WBI_MIXIN = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
let wbiKeys = { at: 0, img: "", sub: "" };
async function getWbiKeys() {
  if (wbiKeys.img && now() - wbiKeys.at < 3600000) return wbiKeys;
  const j = await fetchJson("https://api.bilibili.com/x/web-interface/nav", { headers: { "User-Agent": UA, Referer: "https://www.bilibili.com" } });
  const img = String(j?.data?.wbi_img?.img_url || "").split("/").pop().split(".")[0];
  const sub = String(j?.data?.wbi_img?.sub_url || "").split("/").pop().split(".")[0];
  if (img && sub) wbiKeys = { at: now(), img, sub };
  return wbiKeys;
}
async function searchBilibili(kw) {
  const { img, sub } = await getWbiKeys();
  if (!img) return [];
  const mixin = WBI_MIXIN.map((i) => (img + sub)[i]).join("").slice(0, 32);
  const params = { keyword: kw, search_type: "media_bangumi", page: "1", wts: String(Math.floor(now() / 1000)) };
  const query = Object.keys(params).sort().map((k) => `${k}=${encodeURIComponent(params[k])}`).join("&");
  const { createHash } = await import("node:crypto");
  const wrid = createHash("md5").update(query + mixin).digest("hex");
  const j = await fetchJson(`https://api.bilibili.com/x/web-interface/wbi/search/type?${query}&w_rid=${wrid}`, { headers: { "User-Agent": UA, Referer: "https://www.bilibili.com" } });
  const list = Array.isArray(j?.data?.result) ? j.data.result : [];
  return list.slice(0, 10).map((s) => ({
    animeId: 3000000 + Number(s.season_id || s.media_id || 0),
    title: String(s.title || "").replace(/<[^>]+>/g, ""),
    year: 0, type: "anime", episodes: Number(s.ep_size || 0) || 0, source: "bilibili",
  })).filter((a) => a.title && a.animeId > 3000000);
}
// 弹幕后处理：时间偏移 / 顶底转滚动 / 颜色转白 / 等间隔采样
function postProcess(items, q) {
  let out = items.map((d) => ({ ...d }));
  const offset = Number(q.get("offset") || 0);
  if (offset) out = out.map((d) => ({ ...d, time: Math.max(0, d.time + offset) }));
  if (q.get("convertTopBottom") === "true" || process.env.CONVERT_TOP_BOTTOM_TO_SCROLL === "true")
    out = out.map((d) => ({ ...d, mode: d.mode === 5 || d.mode === 4 ? 1 : d.mode }));
  if (q.get("color") === "white" || process.env.CONVERT_COLOR === "white")
    out = out.map((d) => ({ ...d, color: 16777215 }));
  const limit = Number(q.get("limit") || 0);
  if (limit > 0 && out.length > limit) {
    const step = out.length / limit, sampled = [];
    for (let i = 0; i < limit; i++) sampled.push(out[Math.floor(i * step)]);
    out = sampled;
  }
  return out;
}
// 多格式输出：ass / artplayer / dplayer / ddplay / vod
function toAss(items) {
  const esc = (s) => String(s).replace(/\{/g, "(").replace(/\}/g, ")").replace(/\n/g, " ");
  const fmt = (t) => { const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = (t % 60).toFixed(2).padStart(5, "0"); return `${h}:${String(m).padStart(2, "0")}:${s}`; };
  let s = "[Script Info]\nTitle: danmu\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Danmu,Microsoft YaHei,48,&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,7,10,10,10,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n";
  items.forEach((d, i) => {
    const lane = i % 12, y = 40 + lane * 56;
    const color = "&H" + (d.color & 0xffffff).toString(16).padStart(6, "0").toUpperCase().replace(/(..)(..)(..)/, "$3$2$1");
    const move = d.mode === 5 || d.mode === 4 ? `\\pos(960,${y})` : `\\move(2000,${y},-400,${y})`;
    s += `Dialogue: 0,${fmt(d.time)},${fmt(d.time + 8)},Danmu,,0,0,0,,{${move}\\c${color}}${esc(d.text)}\n`;
  });
  return s;
}
function formatResponse(items, format, meta) {
  const f = (format || process.env.DANMU_OUTPUT_FORMAT || "json").toLowerCase();
  if (f === "xml" || f === "bili.xml") return new Response(toXml(items), { headers: { "Content-Type": "application/xml; charset=utf-8", "Access-Control-Allow-Origin": "*", ...NO_CACHE } });
  if (f === "ass") return new Response(toAss(items), { headers: { "Content-Type": "text/x-ssa; charset=utf-8", "Access-Control-Allow-Origin": "*", ...NO_CACHE } });
  if (f === "artplayer.json") return json({ code: 0, data: items.map((d) => ({ text: d.text, time: d.time, color: "#" + (d.color & 0xffffff).toString(16).padStart(6, "0"), mode: d.mode === 5 ? 1 : d.mode === 4 ? 2 : 0 })) });
  if (f === "dplayer.json") return json({ code: 0, data: items.map((d) => [d.time, d.mode === 5 ? 1 : d.mode === 4 ? 2 : 0, d.color, "", d.text]) });
  if (f === "vod.json") return json({ code: 0, danmuku: items.map((d) => ({ time: d.time, text: d.text, color: d.color, mode: d.mode })) });
  return null; // json/ddplay 走原双格式
}
// 收藏（Netlify Blobs 持久化，失败回落内存）
const favMem = new Map();
async function favLoad() {
  try { const { getStore } = await import("@netlify/blobs"); const raw = await getStore("danmu").get("favorites", { type: "json" }); if (Array.isArray(raw)) return raw; } catch {}
  return [...favMem.values()];
}
async function favSave(list) {
  favMem.clear(); for (const f of list) favMem.set(f.keyword, f);
  try { const { getStore } = await import("@netlify/blobs"); await getStore("danmu").setJSON("favorites", list); } catch {}
}
// 本地弹幕库（上传 XML/JSON 文本，Blobs 持久化）
const localMem = new Map();
async function localLoad() {
  try { const { getStore } = await import("@netlify/blobs"); const raw = await getStore("danmu").get("local-danmu", { type: "json" }); if (Array.isArray(raw)) return raw; } catch {}
  return [...localMem.values()];
}
async function localSave(list) {
  localMem.clear(); for (const r of list) localMem.set(r.resourceKey, r);
  try { const { getStore } = await import("@netlify/blobs"); await getStore("danmu").setJSON("local-danmu", list); } catch {}
}
function parseUploadedDanmu(text) {
  const t = String(text || "").trim();
  if (t.startsWith("<")) return parseBiliXml(t);
  try { const j = JSON.parse(t); const list = Array.isArray(j) ? j : (j.data || j.comments || []);
    return list.map((c) => typeof c?.p === "string" ? { time: Number(c.p.split(",")[0] || 0), text: String(c.m || ""), color: Number(c.p.split(",")[2] || 16777215), mode: Number(c.p.split(",")[1] || 1), date: 0 } : { time: Number(c?.time || 0), text: String(c?.text || ""), color: Number(c?.color ?? 16777215), mode: Number(c?.mode || 1), date: 0 }).filter((d) => d.text);
  } catch { return []; }
}

export default async (request) => {
  const t0 = now();
  const url = new URL(request.url);
  let path = url.pathname;
  const envToken = process.env.TOKEN || "";
  if (envToken && path.startsWith("/" + envToken + "/")) path = path.slice(envToken.length + 1);
  logLine("info", `${request.method} ${path}`);
  const method = request.method;
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  if (path === "/") {
    const accept = request.headers.get("accept") || "";
    if (accept.includes("text/html")) {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>danmu-api-simple v4</title></head><body><h1>danmu-api-simple v4</h1><p>Base URL: https://danmu-api-ayang.netlify.app</p><p>速度：搜剧内存缓存 5 分钟；弹幕每次现取、单源超时 2.5s、总预算 3s、不缓存。</p><ul><li>GET /health</li><li>GET /api/v2/search/anime?keyword=</li><li>GET /api/v2/search/episodes?keyword=</li><li>GET /api/v2/bangumi/:id</li><li>GET /api/v2/comment/:id?format=json|xml&amp;limit=&amp;bvid=&amp;cid=</li><li>POST /api/v2/match</li><li>POST /api/v2/comment</li></ul></body></html>`;
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", ...cors, ...NO_CACHE } });
    }
    return json({ ok: true, name: "danmu-api-simple", version: "4.0.0", source: "local:sample", upstreamOk: false, latencyMs: now() - t0 });
  }
  if (path === "/health") {
    return json({
      ok: true, name: "danmu-api-simple", version: "4.0.0",
      upstreams: {
        dandanplay: Boolean(process.env.DANDANPLAY_APPID && process.env.DANDANPLAY_APPSECRET),
        bilibili: true, bangumi: true, jikan: true,
        aggregator: Boolean(process.env.UPSTREAM_DANMU_API),
      },
      cache: { searchTtlMs: SEARCH_CACHE_TTL_MS, entries: searchCache.size },
      timeouts: { perUpstreamMs: UPSTREAM_TIMEOUT_MS, totalMs: TOTAL_BUDGET_MS, graceMs: GRACE_MS },
      source: "local:sample", upstreamOk: false, latencyMs: now() - t0,
    });
  }

  if (path === "/api/v2/search/anime") {
    const kw = url.searchParams.get("keyword") || url.searchParams.get("animeTitle") || "";
    const r = await parallelSearch(kw);
    // 双格式：弹弹play 官方用 success/animes，简化版用 code/data，两套都给，播放器检测哪套都能过。
    const animes = r.data.map((a) => ({ animeId: a.animeId, animeTitle: a.title, title: a.title, year: a.year, type: a.type, typeDescription: a.type, imageUrl: "", episodeCount: a.episodes }));
    return json({ success: true, errorCode: 0, errorMessage: "", code: 0, animes, data: r.data, cached: r.cached, source: r.source, upstreamOk: r.upstreamOk, latencyMs: r.latencyMs ?? now() - t0 }, 200, SEARCH_CACHE_HEADERS);
  }
  if (path === "/api/v2/search/episodes") {
    const kw = url.searchParams.get("keyword") || "";
    const r = await parallelSearch(kw);
    const data = r.data.map((a) => ({ animeId: a.animeId, title: a.title, episode: 1, episodeId: a.animeId * 1000 + 1, commentId: String(a.animeId) }));
    const animes = r.data.map((a) => ({ animeId: a.animeId, animeTitle: a.title, title: a.title, episodes: [{ episodeId: a.animeId * 1000 + 1, episodeTitle: "第1集", episodeNumber: 1, commentId: String(a.animeId) }] }));
    return json({ success: true, errorCode: 0, errorMessage: "", hasMore: false, code: 0, animes, data, cached: r.cached, source: r.source, upstreamOk: r.upstreamOk, latencyMs: r.latencyMs ?? now() - t0 }, 200, SEARCH_CACHE_HEADERS);
  }
  if (path.startsWith("/api/v2/bangumi/")) {
    const id = path.split("/").pop();
    const a = ANIMES.find((x) => String(x.animeId) === id);
    if (a) {
      const eps = episodesFor(a);
      return json({ success: true, errorCode: 0, errorMessage: "", code: 0, animeId: a.animeId, animeTitle: a.title, title: a.title, year: a.year, type: a.type, episodesTotal: a.episodes, episodes: eps.map((e) => ({ episodeId: e.episodeId, episodeTitle: e.episodeTitle, episodeNumber: e.episode, commentId: e.commentId })), data: { ...slimAnime(a), episodesTotal: a.episodes, episodes: eps }, source: "local:sample", upstreamOk: false, latencyMs: now() - t0 }, 200, SEARCH_CACHE_HEADERS);
    }
    // 非内置 id：只试 Bangumi 主体接口（2.5s），失败即 404，不拖时间。
    try {
      const bgmId = Number(id) - 1000000;
      if (bgmId > 0) {
        const s = await fetchJson(`https://api.bgm.tv/subject/${bgmId}`, { headers: { "User-Agent": UA, Accept: "application/json" } });
        if (s?.id) return json({ code: 0, data: { animeId: Number(id), title: s.name_cn || s.name, year: s.air_date ? Number(String(s.air_date).slice(0, 4)) : 0, type: "anime", episodes: Number(s.eps || 0) || 0, episodesTotal: Number(s.eps || 0) || 0, episodes: [] }, source: "upstream:bangumi", upstreamOk: true, latencyMs: now() - t0 }, 200, SEARCH_CACHE_HEADERS);
      }
    } catch {}
    return json({ code: 404, message: "anime not found", source: "local:sample", upstreamOk: false, latencyMs: now() - t0 }, 404);
  }
  if (path.startsWith("/api/v2/comment/")) {
    const id = path.split("/").pop();
    const limit = Number(url.searchParams.get("limit") || DANMU_DEFAULT_LIMIT);
    const r = await fetchCommentFast({
      commentId: id,
      bvid: url.searchParams.get("bvid") || "",
      cid: url.searchParams.get("cid") || "",
      url: url.searchParams.get("url") || "",
      limit,
    });
    const processed = postProcess(r.data, url.searchParams);
    const fmtResp = formatResponse(processed, url.searchParams.get("format"), r);
    if (fmtResp) return fmtResp;
    r.data = processed; r.count = processed.length;
    // 双格式：弹弹play 官方用 count/comments[{cid,p,m}]，简化版用 code/data，两套都给。
    const comments = r.data.map((d, i) => ({ cid: Math.floor(d.time * 1000) + i + 1, p: `${d.time},${d.mode},${d.color},0`, m: d.text }));
    const dur = url.searchParams.get("duration") === "true" ? { videoDuration: r.data.length ? Math.ceil(Math.max(...r.data.map((d) => d.time))) : 0 } : {};
    const seg = url.searchParams.get("segmentflag") === "true" ? { segments: [{ segmentId: id, startTime: 0, endTime: dur.videoDuration || 0 }] } : {};
    return json({ success: true, errorCode: 0, errorMessage: "", count: r.count, comments, code: 0, commentId: id, data: r.data, ...dur, ...seg, source: r.source, upstreamOk: r.upstreamOk, latencyMs: r.latencyMs, fetchedAt: r.fetchedAt });
  }
  if (path === "/api/v2/comment") {
    if (method === "POST") {
      const data = await request.json().catch(() => ({}));
      const commentId = String(data.commentId || "1");
      const item = { time: Number(data.time || 0), text: String(data.text || ""), color: Number(data.color ?? 16777215), mode: Number(data.mode || 1), date: Number(data.date || Math.floor(now() / 1000)) };
      if (!item.text) return json({ code: 400, message: "text required" }, 400);
      (DANMAKU[commentId] = DANMAKU[commentId] || []).push(item);
      DANMAKU[commentId].sort((a, b) => a.time - b.time);
      const extra = await loadExtra(commentId);
      extra.push(item);
      await saveExtra(commentId, extra);
      return json({ code: 0, message: "ok", data: item, source: "local:posted", upstreamOk: false, latencyMs: now() - t0, updatedAt: now() });
    }
    const r = await fetchCommentFast({ commentId: "1", bvid: url.searchParams.get("bvid") || "", cid: url.searchParams.get("cid") || "", url: url.searchParams.get("url") || "", limit: Number(url.searchParams.get("limit") || DANMU_DEFAULT_LIMIT) });
    const comments = r.data.map((d, i) => ({ cid: Math.floor(d.time * 1000) + i + 1, p: `${d.time},${d.mode},${d.color},0`, m: d.text }));
    return json({ success: true, errorCode: 0, errorMessage: "", count: r.count, comments, code: 0, commentId: "1", data: r.data, source: r.source, upstreamOk: r.upstreamOk, latencyMs: r.latencyMs, fetchedAt: r.fetchedAt });
  }
  if (path === "/api/v2/match" && method === "POST") {
    const data = await request.json().catch(() => ({}));
    const { title, season, episode } = parseFileName(String(data.fileName || data.keyword || ""));
    const kw = title || String(data.keyword || "");
    const r = await parallelSearch(kw);
    const a = r.data[0] ? { animeId: r.data[0].animeId, title: r.data[0].title, type: r.data[0].type || "tv", episodes: r.data[0].episodes || 1 } : null;
    if (!a) return json({ success: true, errorCode: 0, errorMessage: "", code: 0, isMatched: false, matches: [], source: r.source, upstreamOk: r.upstreamOk, latencyMs: r.latencyMs ?? now() - t0 });
    const ep = Math.max(1, episode || 1);
    return json({
      success: true, errorCode: 0, errorMessage: "", code: 0, isMatched: true,
      matches: [{ episodeId: a.animeId * 1000 + ep, animeId: a.animeId, animeTitle: a.title, episodeTitle: `第${ep}集`, type: a.type, typeDescription: a.type, shift: 0, imageUrl: "", season, episode: ep, commentId: String(a.animeId) }],
      source: r.source, upstreamOk: r.upstreamOk, latencyMs: r.latencyMs ?? now() - t0,
    });
  }

  if (path === "/api/logs") return json({ code: 0, data: LOG_RING.slice(-500) });
  if (path === "/api/cache/animes") return json({ code: 0, data: [...searchCache.keys()] });
  if (path === "/api/v2/segmentcomment" && method === "POST") {
    const data = await request.json().catch(() => ({}));
    const segId = String(data.segmentId || data.commentId || "1");
    const r = await fetchCommentFast({ commentId: segId, bvid: "", cid: "", url: "", limit: DANMU_DEFAULT_LIMIT });
    const processed = postProcess(r.data, url.searchParams);
    const fmtResp = formatResponse(processed, url.searchParams.get("format"), r);
    if (fmtResp) return fmtResp;
    const comments = processed.map((d, i) => ({ cid: Math.floor(d.time * 1000) + i + 1, p: `${d.time},${d.mode},${d.color},0`, m: d.text }));
    return json({ success: true, errorCode: 0, errorMessage: "", count: processed.length, comments, code: 0, data: processed, source: r.source, upstreamOk: r.upstreamOk, latencyMs: r.latencyMs });
  }
  if (path === "/api/v2/fongmi/danmaku" || path === "/danmaku" || path === "/danmaku/api/v2/fongmi/danmaku") {
    let name = url.searchParams.get("name") || "", episode = Number(url.searchParams.get("episode") || 1);
    if (method === "POST") { const d = await request.json().catch(() => ({})); name = d.name || name; episode = Number(d.episode || episode); }
    const r = await parallelSearch(name);
    const a = r.data[0];
    const cr = await fetchCommentFast({ commentId: a ? String(a.animeId) : "1", bvid: "", cid: "", url: "", limit: DANMU_DEFAULT_LIMIT });
    const processed = postProcess(cr.data, url.searchParams);
    const fmtResp = formatResponse(processed, url.searchParams.get("format") || "json", cr);
    if (fmtResp) return fmtResp;
    const comments = processed.map((d, i) => ({ cid: Math.floor(d.time * 1000) + i + 1, p: `${d.time},${d.mode},${d.color},0`, m: d.text }));
    return json({ success: true, errorCode: 0, errorMessage: "", count: processed.length, comments, code: 0, data: processed, animeTitle: a?.title || name, episode, source: cr.source, upstreamOk: cr.upstreamOk, latencyMs: cr.latencyMs });
  }
  if (path.startsWith("/api/v2/favorite/")) {
    const action = path.split("/").pop();
    let list = await favLoad();
    if (action === "list") return json({ code: 0, favoriteSupported: true, data: list.map((f) => ({ keyword: f.keyword, source: f.source, totalEpisodes: f.results?.[0]?.episodes || 0, imageUrl: "", favoriteTime: f.favoriteTime, refreshTime: f.refreshTime })) });
    const data = await request.json().catch(() => ({}));
    const keyword = String(data.keyword || parseFileName(data.fileName || "").title || "").trim();
    if (!keyword) return json({ code: 400, message: "keyword required" }, 400);
    if (action === "add" || action === "refresh") {
      searchCache.delete(`anime:${normKw(keyword)}`);
      const r = await parallelSearch(keyword);
      const nowMs = now();
      const exist = list.find((f) => f.keyword === keyword);
      const entry = { keyword, source: r.source, results: r.data, favoriteTime: exist?.favoriteTime || nowMs, refreshTime: nowMs };
      list = [...list.filter((f) => f.keyword !== keyword), entry];
      await favSave(list);
      return json({ code: 0, message: "ok", data: { keyword, count: r.data.length } });
    }
    if (action === "remove") { list = list.filter((f) => f.keyword !== keyword); await favSave(list); return json({ code: 0, message: "ok" }); }
    if (action === "schedule") return json({ code: 501, message: "schedule only on Node/Docker deployment" }, 501);
  }
  if (path === "/api/v2/local-danmu/upload" && method === "POST") {
    const ct = request.headers.get("content-type") || "";
    let title = url.searchParams.get("title") || "", text = "";
    if (ct.includes("application/json")) { const d = await request.json().catch(() => ({})); title = d.title || title; text = d.content || ""; }
    else text = await request.text().catch(() => "");
    const items = parseUploadedDanmu(text);
    if (!title || !items.length) return json({ code: 400, message: "title and danmu content required" }, 400);
    const resourceKey = "local-" + Buffer.from(title).toString("base64url").slice(0, 24);
    let list = await localLoad();
    list = [...list.filter((r) => r.resourceKey !== resourceKey), { resourceKey, title, count: items.length, items, uploadTime: now() }];
    await localSave(list);
    return json({ code: 0, message: "ok", data: { resourceKey, title, count: items.length } });
  }
  if (path === "/api/v2/local-danmu/list") {
    const list = await localLoad();
    return json({ code: 0, data: list.map((r) => ({ resourceKey: r.resourceKey, title: r.title, count: r.count, uploadTime: r.uploadTime })) });
  }
  if (path.startsWith("/api/v2/local-danmu/")) {
    const key = decodeURIComponent(path.split("/").pop());
    let list = await localLoad();
    const found = list.find((r) => r.resourceKey === key);
    if (method === "DELETE") { list = list.filter((r) => r.resourceKey !== key); await localSave(list); return json({ code: 0, message: "ok" }); }
    if (!found) return json({ code: 404, message: "not found" }, 404);
    if (url.searchParams.get("format")) { const fr = formatResponse(found.items, url.searchParams.get("format"), {}); if (fr) return fr; }
    return json({ code: 0, data: { resourceKey: found.resourceKey, title: found.title, count: found.count, items: found.items } });
  }
  return json({ code: 404, message: "not found", source: "local:sample", upstreamOk: false, latencyMs: now() - t0 }, 404);
};

export const config = { path: ["/", "/health", "/api/v2/*", "/api/logs", "/api/cache/*", "/danmaku", "/danmaku/*"] };
