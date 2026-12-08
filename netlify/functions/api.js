const ANIMES = [
  { animeId: 1, title: "雪地红裙", year: 2026, type: "anime", episodes: 1, image: "" },
  { animeId: 2, title: "北京的雪", year: 2026, type: "anime", episodes: 1, image: "" },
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
};
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" } });
}
function toXml(items) {
  let s = '<?xml version="1.0" encoding="UTF-8"?><i>';
  for (const d of items) s += `<d p="${d.time},${d.mode},25,${d.color},${d.date},0,0,0">${d.text}</d>`;
  return s + '</i>';
}

export const config = {
  path: ["/", "/health", "/api/v2/*"],
};

export default async (request) => {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" } });
  if (path === "/" || path === "/health") return json({ ok: true, name: "danmu-api-simple", version: "1.0.0" });
  if (path === "/api/v2/search/anime") {
    const kw = (url.searchParams.get("keyword") || "").toLowerCase();
    const results = kw ? ANIMES.filter(a => a.title.toLowerCase().includes(kw)) : ANIMES;
    return json({ code: 0, data: results });
  }
  if (path === "/api/v2/search/episodes") {
    const kw = (url.searchParams.get("keyword") || "").toLowerCase();
    const results = ANIMES.filter(a => a.title.toLowerCase().includes(kw)).map(a => ({ animeId: a.animeId, title: a.title, episode: 1, commentId: String(a.animeId) }));
    return json({ code: 0, data: results });
  }
  if (path.startsWith("/api/v2/bangumi/")) {
    const id = path.split("/").pop();
    const a = ANIMES.find(x => String(x.animeId) === id);
    return a ? json({ code: 0, data: a }) : json({ code: 404, message: "anime not found" }, 404);
  }
  if (path.startsWith("/api/v2/comment/")) {
    const id = path.split("/").pop();
    const items = DANMAKU[id] || [];
    if (url.searchParams.get("format") === "xml") return new Response(toXml(items), { headers: { "Content-Type": "application/xml; charset=utf-8", "Access-Control-Allow-Origin": "*" } });
    return json({ code: 0, commentId: id, data: items, count: items.length });
  }
  if (path === "/api/v2/comment") {
    if (method === "POST") {
      const data = await request.json().catch(() => ({}));
      const commentId = String(data.commentId || "1");
      const item = { time: Number(data.time || 0), text: String(data.text || ""), color: Number(data.color ?? 16777215), mode: Number(data.mode || 1), date: Number(data.date || 1765094400) };
      (DANMAKU[commentId] = DANMAKU[commentId] || []).push(item);
      DANMAKU[commentId].sort((a, b) => a.time - b.time);
      return json({ code: 0, message: "ok", data: item });
    }
    return json({ code: 0, commentId: "1", data: DANMAKU["1"], count: DANMAKU["1"].length });
  }
  if (path === "/api/v2/match" && method === "POST") {
    const data = await request.json().catch(() => ({}));
    const kw = String(data.keyword || "").toLowerCase();
    const a = ANIMES.find(x => kw && x.title.toLowerCase().includes(kw)) || ANIMES[0];
    return json({ code: 0, data: a });
  }
  return json({ code: 404, message: "not found" }, 404);
};
