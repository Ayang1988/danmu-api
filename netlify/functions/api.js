// danmu-api v2.1 - Netlify Function version
// 参考播放器里那 5 个弹幕接口（其中 1、3、5 是同一个 LogVar 弹幕API，
// DanDanPlay v2 协议）：补全自动匹配、手动搜索、番剧详情、弹幕 JSON/XML，
// 根目录返回一个简单的说明页，方便播放器“检测”。
// 实时要求：所有接口都带 Cache-Control: no-store，播放器每次拉取都是最新；
// POST 的新弹幕先写内存，再尽量写 Netlify Blobs 持久化，GET 时合并 Blobs
// 里的新弹幕，失败时自动回落到内存，不影响接口可用。示例数据仍为内置样例。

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
  "5": [
    { time: 3.0, text: "王响", color: 16777215, mode: 1, date: 1765094400 },
  ],
  "6": [
    { time: 1.5, text: "高启强", color: 16777215, mode: 1, date: 1765094400 },
    { time: 7.5, text: "安欣", color: 16777215, mode: 1, date: 1765094401 },
  ],
  "7": [
    { time: 2.5, text: "三体人", color: 16777215, mode: 1, date: 1765094400 },
  ],
  "8": [
    { time: 4.0, text: "甄嬛", color: 16777215, mode: 1, date: 1765094400 },
  ],
  "9": [
    { time: 1.0, text: "鸣人", color: 16777215, mode: 1, date: 1765094400 },
  ],
  "10": [
    { time: 1.0, text: "柯南", color: 16777215, mode: 1, date: 1765094400 },
  ],
};

const NO_CACHE = { "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0", "Pragma": "no-cache", "Expires": "0" };

async function loadExtra(commentId) {
  try {
    const { getStore } = await import("@netlify/blobs");
    const store = getStore("danmu");
    const raw = await store.get(`comment-${commentId}`, { type: "json" });
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}
async function saveExtra(commentId, items) {
  try {
    const { getStore } = await import("@netlify/blobs");
    const store = getStore("danmu");
    await store.setJSON(`comment-${commentId}`, items);
  } catch {}
}
async function allDanmaku(commentId) {
  const base = DANMAKU[commentId] || [];
  const extra = await loadExtra(commentId);
  const merged = [...base];
  for (const it of extra) if (!merged.some(m => m.time === it.time && m.text === it.text)) merged.push(it);
  merged.sort((a, b) => a.time - b.time);
  return merged;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", ...NO_CACHE } });
}
function toXml(items) {
  let s = '<?xml version="1.0" encoding="UTF-8"?><i>';
  for (const d of items) s += `<d p="${d.time},${d.mode},25,${d.color},${d.date},0,0,0">${d.text}</d>`;
  return s + '</i>';
}
function episodesFor(a) {
  const list = [];
  for (let i = 1; i <= a.episodes; i++) list.push({ episodeId: a.animeId * 1000 + i, animeId: a.animeId, title: a.title, episodeTitle: `第${i}集`, episode: i, commentId: String(a.animeId) });
  return list;
}
function matchByKeyword(kw) {
  const k = (kw || "").toLowerCase();
  if (!k) return ANIMES[0];
  return ANIMES.find(a => a.title.toLowerCase().includes(k) || k.includes(a.title.toLowerCase())) || null;
}

export default async (request) => {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  if (path === "/") {
    const accept = request.headers.get("accept") || "";
    if (accept.includes("text/html")) {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>danmu-api-simple</title></head><body><h1>danmu-api-simple</h1><p>Base URL: https://danmu-api-ayang.netlify.app</p><ul><li>GET /health</li><li>GET /api/v2/search/anime?keyword=</li><li>GET /api/v2/search/episodes?keyword=</li><li>GET /api/v2/bangumi/:id</li><li>GET /api/v2/comment/:id?format=json|xml</li><li>POST /api/v2/match</li><li>POST /api/v2/comment</li></ul><p>参考 DanDanPlay v2 / LogVar 弹幕API 协议，内置样例数据。</p></body></html>`;
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", ...cors, ...NO_CACHE } });
    }
    return json({ ok: true, name: "danmu-api-simple", version: "2.1.0" });
  }
  if (path === "/health") return json({ ok: true, name: "danmu-api-simple", version: "2.1.0" });

  if (path === "/api/v2/search/anime") {
    const kw = url.searchParams.get("keyword") || url.searchParams.get("animeTitle") || "";
    const results = kw ? ANIMES.filter(a => a.title.toLowerCase().includes(kw.toLowerCase())) : ANIMES;
    return json({ code: 0, data: results });
  }
  if (path === "/api/v2/search/episodes") {
    const kw = url.searchParams.get("keyword") || "";
    const results = ANIMES.filter(a => !kw || a.title.toLowerCase().includes(kw.toLowerCase()))
      .map(a => ({ animeId: a.animeId, title: a.title, episode: 1, episodeId: a.animeId * 1000 + 1, commentId: String(a.animeId) }));
    return json({ code: 0, data: results });
  }
  if (path.startsWith("/api/v2/bangumi/")) {
    const id = path.split("/").pop();
    const a = ANIMES.find(x => String(x.animeId) === id);
    if (!a) return json({ code: 404, message: "anime not found" }, 404);
    return json({ code: 0, data: { ...a, episodes: episodesFor(a) } });
  }
  if (path.startsWith("/api/v2/comment/")) {
    const id = path.split("/").pop();
    const items = await allDanmaku(id);
    if (url.searchParams.get("format") === "xml") return new Response(toXml(items), { headers: { "Content-Type": "application/xml; charset=utf-8", "Access-Control-Allow-Origin": "*", ...NO_CACHE } });
    return json({ code: 0, commentId: id, data: items, count: items.length, updatedAt: Date.now() });
  }
  if (path === "/api/v2/comment") {
    if (method === "POST") {
      const data = await request.json().catch(() => ({}));
      const commentId = String(data.commentId || "1");
      const item = { time: Number(data.time || 0), text: String(data.text || ""), color: Number(data.color ?? 16777215), mode: Number(data.mode || 1), date: Number(data.date || Math.floor(Date.now() / 1000)) };
      (DANMAKU[commentId] = DANMAKU[commentId] || []).push(item);
      DANMAKU[commentId].sort((a, b) => a.time - b.time);
      const extra = await loadExtra(commentId);
      extra.push(item);
      await saveExtra(commentId, extra);
      return json({ code: 0, message: "ok", data: item, updatedAt: Date.now() });
    }
    const items = await allDanmaku("1");
    return json({ code: 0, commentId: "1", data: items, count: items.length, updatedAt: Date.now() });
  }
  if (path === "/api/v2/match" && method === "POST") {
    const data = await request.json().catch(() => ({}));
    const fileName = String(data.fileName || data.keyword || "");
    const kw = fileName.replace(/\.[^.]+$/, "").replace(/[\[\]()._-]/g, " ");
    const a = matchByKeyword(kw) || matchByKeyword(String(data.keyword || ""));
    if (!a) return json({ code: 0, isMatched: false, matches: [] });
    const ep = 1;
    return json({ code: 0, isMatched: true, matches: [{ episodeId: a.animeId * 1000 + ep, animeId: a.animeId, animeTitle: a.title, episodeTitle: `第${ep}集`, type: a.type, episode: ep, commentId: String(a.animeId) }] });
  }
  return json({ code: 404, message: "not found" }, 404);
};

export const config = { path: ["/", "/health", "/api/v2/*"] };
