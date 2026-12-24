// SkyWay SFU viewer/token server for ORBIT PS5 browser relay.
// Node stdlib only. Secret stays server-side (env), never sent to browser.
// Env: SKYWAY_APP_ID, SKYWAY_SECRET_KEY (or SKYWAY_SECRET), PORT
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 18792);
const APP_ID = process.env.SKYWAY_APP_ID || "";
const SECRET = process.env.SKYWAY_SECRET_KEY || process.env.SKYWAY_SECRET || "";
// P2P room (2026-12-25): single viewer, so skip the SFU hop entirely
// (Chiaki is one direct session). New prefix: yesterday's SFU room of
// the same name cannot be reused as P2P.
const ROOM_PREFIX = process.env.SKYWAY_ROOM_PREFIX || "orbit-ps5-p2p";

export function roomName(now = new Date()) {
  // Room expires 7 days after creation; date-stamped name avoids stale rooms.
  const jst = new Date(now.getTime() + 9 * 3600e3);
  const d = jst.toISOString().slice(0, 10).replaceAll("-", "");
  return `${ROOM_PREFIX}-${d}`;
}
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

export function issueToken(role, nowSec = Math.floor(Date.now() / 1000), roomOverride = null) {
  if (!APP_ID || !SECRET) return null;
  const member = `${role}-${crypto.randomBytes(3).toString("hex")}`;
  const room = roomOverride || roomName(new Date(nowSec * 1000));
  const payload = {
    jti: crypto.randomUUID(), iat: nowSec, exp: nowSec + (role === "ps5" ? 43200 : 3600), version: 3,
    scope: {
      appId: APP_ID,
      turn: { enabled: true },
      analytics: { enabled: false },
      rooms: [{
        name: room, methods: ["create"],
        member: { name: member, methods: ["publish", "subscribe", "updateMetadata"] },
        sfu: { enabled: true, maxSubscribersLimit: 4 },
      }],
    },
  };
  const head = b64u({ alg: "HS256", typ: "JWT" });
  const body = b64u(payload);
  const sig = crypto.createHmac("sha256", SECRET).update(`${head}.${body}`).digest("base64url");
  return { token: `${head}.${body}.${sig}`, room, member, expiresAt: payload.exp };
}

import { SkyWayBridge, tokenOk } from "./bridge.mjs";
export const bridge = new SkyWayBridge({ issueToken });
const pages = { "/": "viewer.html", "/viewer": "viewer.html", "/publisher": "publisher.html" };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (code, obj) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(obj));
  };
  if (url.pathname === "/skyway/health" || url.pathname === "/relay/health")
    return json(200, { ok: true, configured: !!(APP_ID && SECRET),
      room: bridge.skyway?.roomName || roomName(), bridge: bridge.health() });
  if (url.pathname === "/skyway/log" || url.pathname === "/relay/log") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store" });
    return res.end(bridge.logText(
      Math.min(2000, Number(url.searchParams.get("n")) || 500)));
  }
  if (url.pathname === "/skyway/log.json")
    return json(200, { ok: true, health: bridge.health(),
      events: bridge.eventLog.slice(-500) });
  if (url.pathname === "/relay/ps5log" && req.method === "POST") {
    // PS5 sender/agent log upload (token-gated): lines are kept in the
    // same ring so PS5-side log survives PS5 power loss.
    if (!tokenOk(req.headers["x-agent-token"]))
      return json(403, { ok: false });
    const chunks = []; let size = 0;
    req.on("data", (c) => { size += c.length; if (size <= 262144) chunks.push(c); });
    req.on("end", () => {
      const lines = Buffer.concat(chunks).toString()
        .split(/\r?\n/).filter(Boolean).slice(-200);
      for (const l of lines) bridge.addLog("ps5-upload", l);
      json(200, { ok: true, stored: lines.length });
    });
    req.on("error", () => json(400, { ok: false }));
    return;
  }
  if (url.pathname === "/relay/ingest/batch" && req.method === "POST") {
    if (!tokenOk(req.headers["x-agent-token"]))
      return json(403, { ok: false });
    const chunks = [];
    let size = 0;
    req.on("data", (c) => { size += c.length; if (size <= 8_000_000) chunks.push(c); });
    req.on("end", () => json(200, bridge.ingestBatch(Buffer.concat(chunks))));
    req.on("error", () => json(400, { ok: false }));
    return;
  }
  if (url.pathname === "/relay/input" && req.method === "POST") {
    // Viewer input fallback when its WS is down (single event JSON).
    const chunks = []; let size = 0;
    req.on("data", (c) => { size += c.length; if (size <= 65536) chunks.push(c); });
    req.on("end", () => {
      bridge.onViewerData(Buffer.concat(chunks).toString());
      json(200, { ok: true });
    });
    req.on("error", () => json(400, { ok: false }));
    return;
  }
  if (url.pathname === "/skyway/token") {
    const role = url.searchParams.get("role") === "publisher" ? "ps5" : "viewer";
    const t = issueToken(role, Math.floor(Date.now() / 1000),
      role === "viewer" ? bridge.skyway?.roomName : null);
    if (!t) return json(503, { ok: false, error: "SKYWAY_APP_ID / SKYWAY_SECRET_KEY not set" });
    return json(200, { ok: true, ...t });
  }
  const file = pages[url.pathname];
  if (file) {
    try {
      const html = fs.readFileSync(path.join(dir, file));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(html);
    } catch { return json(500, { ok: false, error: "page missing" }); }
  }
  json(404, { ok: false });
});
bridge.attach(server);
if (import.meta.url === `file://${process.argv[1]}`)
  server.listen(PORT, "0.0.0.0", () => console.log(`skyway viewer+bridge :${PORT} configured=${!!(APP_ID && SECRET)} room=${roomName()}`));
export { server };
