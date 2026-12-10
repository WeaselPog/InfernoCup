// Inferno Cup live relay.
// The bracket app POSTs the published bracket to /live/publish (with the secret PUBLISH_KEY).
// Website visitors connect to /live/ws and get every change right away.
// Everything else is served from the static site files.
import { DurableObject } from "cloudflare:workers";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Pick-Token",
  "Access-Control-Max-Age": "86400",
};
const MAX_BODY = 8 * 1024 * 1024; // 8 MB
const CHUNK = 60 * 1024; // stored in small pieces (well under the per-value limit)
const WS_MAX = 900 * 1024; // bigger states are fetched instead of pushed

function same(a, b) {
  // constant-time compare for the publish key
  if (typeof a !== "string" || typeof b !== "string") return false;
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/live/")) return env.ASSETS.fetch(req);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === "/live/img") {
      // Rank icon passthrough so the app can save draft pictures (fixed host and path only).
      const t = Number(url.searchParams.get("t"));
      if (!Number.isInteger(t) || t < 3 || t > 27) return new Response("bad tier", { status: 400, headers: CORS });
      const r = await fetch(`https://media.valorant-api.com/competitivetiers/03621f52-342b-cf4e-4f86-9350a49c6d04/${t}/smallicon.png`, { cf: { cacheTtl: 86400, cacheEverything: true } });
      if (!r.ok) return new Response("not found", { status: 502, headers: CORS });
      return new Response(r.body, { headers: { ...CORS, "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
    }
    const stub = env.LIVE.get(env.LIVE.idFromName("main"));

    if (url.pathname === "/live/publish") {
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });
      const auth = req.headers.get("Authorization") || "";
      const key = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!env.PUBLISH_KEY) return new Response("The site has no PUBLISH_KEY secret yet", { status: 503, headers: CORS });
      if (!same(key, env.PUBLISH_KEY)) return new Response("Wrong publish key", { status: 401, headers: CORS });
      const len = +(req.headers.get("Content-Length") || 0);
      if (len > MAX_BODY) return new Response("Too big", { status: 413, headers: CORS });
      const body = await req.text();
      if (body.length > MAX_BODY) return new Response("Too big", { status: 413, headers: CORS });
      try { JSON.parse(body); } catch { return new Response("Not JSON", { status: 400, headers: CORS }); }
      const v = await stub.publish(body);
      return new Response(JSON.stringify({ ok: true, v }), { headers: { ...CORS, "Content-Type": "application/json" } });
    }

    if (url.pathname === "/live/state") {
      const s = await stub.state();
      if (!s) return new Response("{}", { status: 404, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
      return new Response(s.body, { headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store", "X-Live-Version": String(s.v) } });
    }

    if (url.pathname.startsWith("/live/picks/") || url.pathname === "/live/pickfeed") {
      const pk = env.PICKS.get(env.PICKS.idFromName("main"));
      if (url.pathname === "/live/pickfeed" || url.pathname === "/live/picks/admin") {
        const auth = req.headers.get("Authorization") || "";
        const key = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        if (!env.PUBLISH_KEY || !same(key, env.PUBLISH_KEY)) return new Response("Wrong publish key", { status: 401, headers: CORS });
      }
      if (req.method === "POST" && +(req.headers.get("Content-Length") || 0) > 512 * 1024) return new Response("Too big", { status: 413, headers: CORS });
      return pk.fetch(req);
    }

    if (url.pathname === "/live/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426, headers: CORS });
      return stub.fetch(req);
    }
    return new Response("Not found", { status: 404, headers: CORS });
  },
};

export class Live extends DurableObject {
  async publish(body) {
    const old = (await this.ctx.storage.get("n")) || 0;
    const n = Math.ceil(body.length / CHUNK);
    const v = ((await this.ctx.storage.get("v")) || 0) + 1;
    const put = { n, v };
    for (let i = 0; i < n; i++) put["c" + i] = body.slice(i * CHUNK, (i + 1) * CHUNK);
    await this.ctx.storage.put(put);
    if (old > n) await this.ctx.storage.delete(Array.from({ length: old - n }, (_, i) => "c" + (n + i)));
    const msg = body.length <= WS_MAX ? JSON.stringify({ v, data: body }) : JSON.stringify({ v });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); } catch {}
    }
    return v;
  }

  async state() {
    const n = await this.ctx.storage.get("n");
    if (!n) return null;
    const keys = Array.from({ length: n }, (_, i) => "c" + i);
    const parts = await this.ctx.storage.get(keys);
    return { v: (await this.ctx.storage.get("v")) || 0, body: keys.map((k) => parts.get(k) || "").join("") };
  }

  async fetch(req) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const s = await this.state();
    if (s) {
      server.send(s.body.length <= WS_MAX ? JSON.stringify({ v: s.v, data: s.body }) : JSON.stringify({ v: s.v }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, msg) {
    // visitors only listen; answer pings so connections stay healthy
    if (msg === "ping") {
      try { ws.send("pong"); } catch {}
    }
  }

  async webSocketClose(ws, code) {
    try { ws.close(code, "bye"); } catch {}
  }
}

// ---------- Pick'ems ----------
const J = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
const cleanName = (n) => String(n || "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 20);
async function sha(t) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const rid = (n) => { const a = crypto.getRandomValues(new Uint8Array(n)); return [...a].map((x) => x.toString(16).padStart(2, "0")).join(""); };

export class Picks extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS users (uid TEXT PRIMARY KEY, ev TEXT, name TEXT, lname TEXT, th TEXT, at INTEGER)");
    this.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_ev_lname ON users(ev, lname)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS picks (uid TEXT, k TEXT, t INTEGER, sc TEXT, at INTEGER, PRIMARY KEY (uid, k))");
  }
  async feed() { return (await this.ctx.storage.get("feed")) || { on: false, ev: "", m: {} }; }
  async auth(uid, token) {
    const r = [...this.sql.exec("SELECT uid, ev, name, th FROM users WHERE uid = ?", String(uid || ""))][0];
    if (!r || !token || r.th !== (await sha(String(token)))) return null;
    return r;
  }
  locked(m, now) { return !m || m.lock || m.w != null || (m.at && now >= m.at); }
  board(f) {
    const users = [...this.sql.exec("SELECT uid, name FROM users WHERE ev = ?", f.ev)];
    const pts = new Map(users.map((u) => [u.uid, { name: u.name, pts: 0, win: 0, exact: 0, n: 0 }]));
    for (const p of this.sql.exec("SELECT p.uid, p.k, p.t, p.sc FROM picks p JOIN users u ON u.uid = p.uid WHERE u.ev = ?", f.ev)) {
      const m = f.m[p.k], u = pts.get(p.uid);
      if (!m || !u || m.w == null) continue;
      u.n++;
      if (p.t === m.w) { u.pts++; u.win++; if (m.bo > 1 && m.sc && p.sc && p.sc === m.sc) { u.pts++; u.exact++; } }
    }
    return [...pts.values()].sort((a, b) => b.pts - a.pts || b.exact - a.exact || a.name.localeCompare(b.name));
  }
  async fetch(req) {
    const url = new URL(req.url), now = Date.now();
    let body = {};
    if (req.method === "POST") { try { body = await req.json(); } catch { return J({ error: "Bad request" }, 400); } }
    const f = await this.feed();

    if (url.pathname === "/live/pickfeed") {
      const m = {};
      for (const [k, v] of Object.entries(body.m || {})) {
        if (Object.keys(m).length > 500) break;
        m[String(k).slice(0, 40)] = { t: [v.t[0] | 0, v.t[1] | 0], bo: [1, 3, 5].includes(+v.bo) ? +v.bo : 1, at: +v.at || 0, lock: !!v.lock, w: v.w == null ? null : v.w | 0, sc: typeof v.sc === "string" ? v.sc.slice(0, 7) : "" };
      }
      await this.ctx.storage.put("feed", { on: !!body.on, ev: String(body.ev || "").slice(0, 40), m });
      return J({ ok: true });
    }

    if (url.pathname === "/live/picks/admin") {
      if (body.action === "remove") {
        const u = [...this.sql.exec("SELECT uid FROM users WHERE ev = ? AND lname = ?", f.ev, cleanName(body.name).toLowerCase())][0];
        if (u) { this.sql.exec("DELETE FROM picks WHERE uid = ?", u.uid); this.sql.exec("DELETE FROM users WHERE uid = ?", u.uid); }
        return J({ ok: !!u });
      }
      return J({ error: "Unknown action" }, 400);
    }

    if (url.pathname === "/live/picks/board") {
      const out = { on: f.on, ev: f.ev, now, open: Object.fromEntries(Object.entries(f.m).map(([k, m]) => [k, !this.locked(m, now)])), board: f.on ? this.board(f) : [] };
      const uid = url.searchParams.get("uid"), token = req.headers.get("X-Pick-Token");
      if (uid) {
        const u = await this.auth(uid, token);
        if (u && u.ev === f.ev) {
          out.me = { name: u.name, picks: Object.fromEntries([...this.sql.exec("SELECT k, t, sc FROM picks WHERE uid = ?", u.uid)].map((p) => [p.k, { t: p.t, sc: p.sc }])) };
        } else out.me = null;
      }
      return J(out);
    }

    if (!f.on) return J({ error: "Pick'ems are closed right now." }, 403);

    if (url.pathname === "/live/picks/join") {
      const name = cleanName(body.name);
      if (name.length < 2) return J({ error: "Pick a name with at least 2 letters." }, 400);
      const n = [...this.sql.exec("SELECT COUNT(*) AS c FROM users WHERE ev = ?", f.ev)][0].c;
      if (n >= 5000) return J({ error: "Pick'ems are full." }, 403);
      if ([...this.sql.exec("SELECT 1 FROM users WHERE ev = ? AND lname = ?", f.ev, name.toLowerCase())].length) return J({ error: "That name is taken. Try another one." }, 409);
      const uid = rid(8), token = rid(16);
      this.sql.exec("INSERT INTO users (uid, ev, name, lname, th, at) VALUES (?, ?, ?, ?, ?, ?)", uid, f.ev, name, name.toLowerCase(), await sha(token), now);
      return J({ uid, token, name });
    }

    if (url.pathname === "/live/picks/pick") {
      const u = await this.auth(body.uid, body.token);
      if (!u || u.ev !== f.ev) return J({ error: "Join again to make picks." }, 401);
      const k = String(body.k || ""), m = f.m[k];
      if (!m) return J({ error: "That match isn't open for picks." }, 404);
      if (this.locked(m, now)) return J({ error: "Picks for this match are locked." }, 409);
      if (body.t == null) { this.sql.exec("DELETE FROM picks WHERE uid = ? AND k = ?", u.uid, k); return J({ ok: true }); }
      const t = body.t | 0;
      if (t !== m.t[0] && t !== m.t[1]) return J({ error: "Pick one of the two teams." }, 400);
      let sc = "";
      if (m.bo > 1 && typeof body.sc === "string") {
        const need = (m.bo + 1) / 2, mm = /^(\d)-(\d)$/.exec(body.sc);
        if (mm && +mm[1] === need && +mm[2] < need) sc = body.sc;
      }
      this.sql.exec("INSERT OR REPLACE INTO picks (uid, k, t, sc, at) VALUES (?, ?, ?, ?, ?)", u.uid, k, t, sc, now);
      return J({ ok: true });
    }
    return J({ error: "Not found" }, 404);
  }
}
