// Inferno Cup live relay.
// The bracket app POSTs the published bracket to /live/publish (with the secret PUBLISH_KEY).
// Website visitors connect to /live/ws and get every change right away.
// Everything else is served from the static site files.
import { DurableObject } from "cloudflare:workers";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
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
