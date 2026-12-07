from flask import Flask, request, jsonify, Response

app = Flask(__name__)

ANIMES = [
    {"animeId": 1, "title": "雪地红裙", "year": 2026, "type": "anime", "episodes": 1, "image": ""},
    {"animeId": 2, "title": "北京的雪", "year": 2026, "type": "anime", "episodes": 1, "image": ""},
]

DANMAKU = {
    "1": [
        {"time": 1.2, "text": "哇，北京的雪好美呀～", "color": 16777215, "mode": 1, "date": 1765094400},
        {"time": 3.5, "text": "红裙太绝了", "color": 16711680, "mode": 1, "date": 1765094401},
        {"time": 7.0, "text": "蓝色美瞳好好看", "color": 65535, "mode": 1, "date": 1765094402},
        {"time": 9.0, "text": "一镜到底牛", "color": 16777215, "mode": 4, "date": 1765094403},
    ],
    "2": [
        {"time": 0.5, "text": "初雪！", "color": 16777215, "mode": 1, "date": 1765094400},
        {"time": 5.0, "text": "雪还在落", "color": 16777215, "mode": 1, "date": 1765094401},
    ],
}

@app.after_request
def cors(resp):
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    return resp

@app.route("/")
@app.route("/health")
def health():
    return jsonify({"ok": True, "name": "danmu-api-simple", "version": "1.0.0"})

@app.route("/api/v2/search/anime")
def search_anime():
    kw = request.args.get("keyword", "").lower()
    results = [a for a in ANIMES if kw in a["title"].lower()] if kw else ANIMES
    return jsonify({"code": 0, "data": results})

@app.route("/api/v2/search/episodes")
def search_episodes():
    kw = request.args.get("keyword", "").lower()
    results = []
    for a in ANIMES:
        if kw in a["title"].lower():
            results.append({"animeId": a["animeId"], "title": a["title"], "episode": 1, "commentId": str(a["animeId"])})
    return jsonify({"code": 0, "data": results})

@app.route("/api/v2/bangumi/<anime_id>")
def bangumi(anime_id):
    for a in ANIMES:
        if str(a["animeId"]) == anime_id:
            return jsonify({"code": 0, "data": a})
    return jsonify({"code": 404, "message": "anime not found"}), 404

@app.route("/api/v2/comment/<comment_id>")
def comment_by_id(comment_id):
    fmt = request.args.get("format", "json")
    items = DANMAKU.get(comment_id, [])
    if fmt == "xml":
        parts = ['<?xml version="1.0" encoding="UTF-8"?><i>']
        for d in items:
            parts.append(f'<d p="{d["time"]},{d["mode"]},25,{d["color"]},{d["date"]},0,0,0">{d["text"]}</d>')
        parts.append('</i>')
        return Response("".join(parts), mimetype="application/xml")
    return jsonify({"code": 0, "commentId": comment_id, "data": items, "count": len(items)})

@app.route("/api/v2/comment", methods=["GET", "POST"])
def comment():
    if request.method == "POST":
        data = request.get_json(silent=True) or {}
        comment_id = str(data.get("commentId", "1"))
        item = {
            "time": float(data.get("time", 0)),
            "text": str(data.get("text", "")),
            "color": int(data.get("color", 16777215)),
            "mode": int(data.get("mode", 1)),
            "date": int(data.get("date", 1765094400)),
        }
        DANMAKU.setdefault(comment_id, []).append(item)
        DANMAKU[comment_id].sort(key=lambda x: x["time"])
        return jsonify({"code": 0, "message": "ok", "data": item})
    return jsonify({"code": 0, "commentId": "1", "data": DANMAKU["1"], "count": len(DANMAKU["1"])})

@app.route("/api/v2/match", methods=["POST"])
def match():
    data = request.get_json(silent=True) or {}
    kw = str(data.get("keyword", "")).lower()
    for a in ANIMES:
        if kw and kw in a["title"].lower():
            return jsonify({"code": 0, "data": a})
    return jsonify({"code": 0, "data": ANIMES[0]})

# Vercel 入口
app = app
