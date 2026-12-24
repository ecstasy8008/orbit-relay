// Alt relay (2026-12-25): DO-free stand-in for orbit-do while the
// Cloudflare Durable Objects free-tier daily quota is exhausted.
// Node stdlib only (manual RFC6455 server). Same wire protocol:
//  sender WS  /relay/ingest/ws   (X-Agent-Token header)
//  viewer WS  /relay/ws          (binary records in, JSON input out)
//  viewer     /relay/viewer      (same page as DO version)
//  health     /relay/health
//  owner      POST /relay/owner  (X-Agent-Token)
// Record: [u32be len][u8 type][u8 flags][u32be seq][u64be ts][payload]
// Input to sender: {"events":[...]} text frames (owner/neutral/
// request_keyframe/pad events), identical to DO deliverInput.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import { VIEWER_PAGE } from "./viewer_page.js";

const PORT = Number(process.env.PORT || process.env.RELAY_PORT || 18791);
const HOST = process.env.RELAY_HOST || "0.0.0.0";
let TOKEN = process.env.RELAY_AGENT_TOKEN || "";
const TOKEN_SHA256 = "56c07e61688c1a2dca7fcd57cc5601d09859f5f563f235485adf6c58a176f7b6";
function tokenOk(v) {
  if (!v) return false;
  if (TOKEN) return v === TOKEN;
  return crypto.createHash("sha256").update(v).digest("hex") === TOKEN_SHA256;
}

let sender = null;            // ws conn
let senderLastAt = 0, senderSessions = 0;
let h264Seq = 0, audioSeq = 0, inputReceived = 0;
let owner = null, ownerLastAt = 0; // null | "browser" | "chiaki"
const viewers = new Set();
let lastKfReqAt = 0;

// ---- minimal RFC6455 ----
function wsAccept(req, socket) {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return null; }
  const accept = crypto.createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
    `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  const conn = { socket, buf: Buffer.alloc(0), frag: [], fragOp: 0,
                 alive: true, awaitingKeyframe: true, ackVseq: null,
                 onmessage: null, onclose: null };
  socket.on("data", (d) => {
    conn.buf = conn.buf.length ? Buffer.concat([conn.buf, d]) : d;
    for (;;) {
      const f = parseFrame(conn);
      if (!f) break;
      if (f.op === 8) { try { socket.end(); } catch {} cleanup(); return; }
      if (f.op === 9) { sendFrame(conn, 10, f.payload); continue; }
      if (f.op === 10) continue;
      if (f.op === 0) { conn.frag.push(f.payload); }
      else { conn.frag = [f.payload]; conn.fragOp = f.op; }
      if (f.fin) {
        const msg = Buffer.concat(conn.frag); conn.frag = [];
        if (conn.onmessage) conn.onmessage(conn.fragOp, msg);
      }
    }
  });
  const cleanup = () => {
    if (!conn.alive) return; conn.alive = false;
    if (conn.onclose) conn.onclose();
  };
  socket.on("close", cleanup); socket.on("error", cleanup);
  return conn;
}
function parseFrame(conn) {
  const b = conn.buf;
  if (b.length < 2) return null;
  const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f;
  const masked = (b[1] & 0x80) !== 0;
  let len = b[1] & 0x7f, off = 2;
  if (len === 126) { if (b.length < off + 2) return null;
    len = b.readUInt16BE(off); off += 2; }
  else if (len === 127) { if (b.length < off + 8) return null;
    len = Number(b.readBigUInt64BE(off)); off += 8; }
  if (len > 8 * 1024 * 1024) { conn.socket.destroy(); return null; }
  let mask = null;
  if (masked) { if (b.length < off + 4) return null;
    mask = b.subarray(off, off + 4); off += 4; }
  if (b.length < off + len) return null;
  let payload = Buffer.from(b.subarray(off, off + len));
  if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  conn.buf = b.subarray(off + len);
  return { fin, op, payload };
}
function sendFrame(conn, op, payload) {
  if (!conn.alive) return false;
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.from([0x80 | op, len]); }
  else if (len < 65536) { head = Buffer.alloc(4);
    head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2); }
  try { conn.socket.write(Buffer.concat([head, payload])); return true; }
  catch { return false; }
}
const sendText = (c, s) => sendFrame(c, 1, Buffer.from(s));
const sendBin = (c, buf) => sendFrame(c, 2, buf);

// ---- relay logic ----
function deliver(events) {
  if (!events.length || !sender) return;
  for (const e of events)
    if (e.received_ts === undefined) e.received_ts = Date.now();
  sendText(sender, JSON.stringify({ events }));
}
function setOwner(next) {
  if (owner === next) { ownerLastAt = Date.now(); return; }
  owner = next; ownerLastAt = Date.now();
  deliver([{ type: "neutral" }, { type: "owner", owner: next }]);
}
function requestKeyframe() {
  const now = Date.now();
  if (now - lastKfReqAt < 1000) return;
  lastKfReqAt = now;
  deliver([{ type: "request_keyframe" }]);
}
function onSenderRecord(buf) {
  senderLastAt = Date.now();
  if (buf.length < 18) return;
  const type = buf[4], flags = buf[5];
  // sender encodes seq=0; relay assigns monotonic seq (DO parity)
  let seq;
  if (type === 1) seq = ++h264Seq;
  else if (type === 2) seq = ++audioSeq;
  else return; // keepalive
  buf.writeUInt32BE(seq >>> 0, 6);
  const keyframe = type === 1 && (flags & 1) !== 0;
  for (const v of viewers) {
    const buffered = v.socket.writableLength;
    if (type === 1) {
      if (v.awaitingKeyframe && !keyframe) continue;
      if (!keyframe && buffered > 256 * 1024) {
        v.awaitingKeyframe = true; requestKeyframe(); continue;
      }
      if (!keyframe && v.ackVseq !== null && seq - v.ackVseq > 30) {
        v.awaitingKeyframe = true; requestKeyframe(); continue;
      }
      if (buffered > 2 * 1024 * 1024) { v.socket.destroy(); continue; }
      if (keyframe) v.awaitingKeyframe = false;
    } else if (buffered > 1024 * 1024) continue;
    sendBin(v, buf);
  }
}
function onViewerText(v, text) {
  let ev; try { ev = JSON.parse(text); } catch { return; }
  if (!ev || typeof ev !== "object") return;
  if (ev.type === "heartbeat") {
    if (typeof ev.vseq === "number" && ev.vseq > 0) v.ackVseq = ev.vseq;
    // keep an already-claimed browser session alive while its page
    // is open; heartbeat alone never steals from physical/chiaki
    if (owner === "browser") ownerLastAt = Date.now();
    return;
  }
  if (ev.type === "request_keyframe") { requestKeyframe(); return; }
  if (ev.type === "owner_claim") { setOwner("browser"); return; }
  // real pad input: claim unless chiaki active within 1.5s
  if (owner === "chiaki" && Date.now() - ownerLastAt <= 1500) return;
  if (owner !== "browser") setOwner("browser"); else ownerLastAt = Date.now();
  inputReceived++;
  deliver([ev]);
}
// Owner stability: while a viewer page is open, browser ownership
// is sticky (heartbeat refreshes it) -- idle release caused virtual
// pad connect/disconnect notification flapping on PS5. Release only
// 30s after the last viewer disconnects, or on explicit chiaki/
// release claim. Physical priority resumes once viewer is gone.
let viewerGoneAt = 0;
setInterval(() => {
  if (owner === "browser" && !viewers.size) {
    if (!viewerGoneAt) viewerGoneAt = Date.now();
    else if (Date.now() - viewerGoneAt > 30000) { viewerGoneAt = 0; setOwner(null); }
  } else viewerGoneAt = 0;
  if (owner === "chiaki" && Date.now() - ownerLastAt > 10000) setOwner(null);
}, 500).unref();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (code, obj) => { res.writeHead(code,
    { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (url.pathname === "/" ) { res.writeHead(302,
    { location: "/relay/viewer?ws=1" }); return res.end(); }
  if (url.pathname === "/relay/viewer" || url.pathname === "/relay/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store" }); return res.end(VIEWER_PAGE);
  }
  if (url.pathname === "/relay/health") return json(200, {
    ok: true, relay: "alt-node", h264_seq: h264Seq, audio_seq: audioSeq,
    viewers: viewers.size, sender_connected: !!sender,
    sender_state: sender && Date.now() - senderLastAt < 2500 ? "live" : "idle",
    sender_sessions: senderSessions, input_owner: owner,
    input_received: inputReceived });
  if (url.pathname === "/relay/owner" && req.method === "POST") {
    if (!tokenOk(req.headers["x-agent-token"])) return json(403, { ok: false });
    let body = ""; req.on("data", (d) => body += d);
    req.on("end", () => { try {
      const b = JSON.parse(body || "{}");
      if (b.action === "release") setOwner(null);
      else if (b.owner === "chiaki" || b.owner === "browser") setOwner(b.owner);
    } catch {} json(200, { ok: true, input_owner: owner }); });
    return;
  }
  json(404, { ok: false });
});
server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/relay/ingest/ws") {
    if (!tokenOk(req.headers["x-agent-token"])) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); return socket.destroy();
    }
    const conn = wsAccept(req, socket); if (!conn) return;
    if (sender && sender !== conn) sender.socket.destroy();
    sender = conn; senderSessions++; senderLastAt = Date.now();
    for (const v of viewers) v.awaitingKeyframe = true;
    deliver([{ type: "owner", owner }]);
    lastKfReqAt = 0; requestKeyframe();
    conn.onmessage = (op, msg) => { if (op === 2) onSenderRecord(msg); };
    conn.onclose = () => { if (sender === conn) sender = null; };
  } else if (url.pathname === "/relay/ws") {
    const conn = wsAccept(req, socket); if (!conn) return;
    viewers.add(conn);
    requestKeyframe();
    conn.onmessage = (op, msg) => {
      if (op === 1) onViewerText(conn, msg.toString("utf8")); };
    conn.onclose = () => { viewers.delete(conn);
      /* no immediate release: WS reconnects must not flap the pad;
         the 30s grace timer above releases if viewer stays gone */ };
  } else socket.destroy();
});
server.listen(PORT, HOST, () =>
  console.log(`alt-relay listening ${HOST}:${PORT}`));
