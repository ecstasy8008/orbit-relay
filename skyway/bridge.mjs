// PS5 SkyWay publisher bridge (2026-12-25)
// PS5 sender (WS, H.264 Annex B AU + IMA-ADPCM audio records, same wire
// protocol as alt_relay/relay.mjs) -> SkyWay SFU (WebRTC) publisher.
// Viewer input arrives on SkyWay DataStream and is forwarded to the sender
// as {"events":[...]} text frames, identical to the WS relay.
//
// Stack: werift polyfill + official @skyway-sdk/room in Node (unofficial,
// per werift author's SkyWay Advent Calendar 2026 article). H.264 is
// packetized passthrough (no transcode); audio ADPCM -> PCM -> Opus.
//
// Auth: sender ingest requires X-Agent-Token (env RELAY_AGENT_TOKEN or the
// pinned SHA-256 of the existing sender token, same as orbit-relay repo).
import crypto from "node:crypto";
import { createRequire } from "node:module";

const TOKEN_SHA256 =
  "56c07e61688c1a2dca7fcd57cc5601d09859f5f563f235485adf6c58a176f7b6";
export function tokenOk(v) {
  if (!v) return false;
  if (process.env.RELAY_AGENT_TOKEN) return v === process.env.RELAY_AGENT_TOKEN;
  return crypto.createHash("sha256").update(v).digest("hex") === TOKEN_SHA256;
}

// ---- IMA-ADPCM stereo block decode (twin of sender_core.c) ----
// Block: [predL s16le][idxL u8][0][predR s16le][idxR u8][0] + 960B nibbles
// (high=L, low=R), 960 frames = 20ms @48kHz.
const STEP = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3326,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
const IDX = [-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8];
export function decodeAdpcmBlock(block) {
  if (block.length < 8 + 960) return null;
  const pred = [block.readInt16LE(0), block.readInt16LE(4)];
  const index = [block[2], block[6]];
  if (index[0] > 88 || index[1] > 88) return null;
  const pcm = Buffer.alloc(960 * 4);
  for (let i = 0; i < 960; i++) {
    const byte = block[8 + i];
    for (let ch = 0; ch < 2; ch++) {
      const nib = ch === 0 ? byte >> 4 : byte & 15;
      const step = STEP[index[ch]];
      let diff = step >> 3;
      if (nib & 4) diff += step;
      if (nib & 2) diff += step >> 1;
      if (nib & 1) diff += step >> 2;
      pred[ch] += nib & 8 ? -diff : diff;
      pred[ch] = Math.max(-32768, Math.min(32767, pred[ch]));
      index[ch] = Math.max(0, Math.min(88, index[ch] + IDX[nib]));
      pcm.writeInt16LE(pred[ch], (i * 2 + ch) * 2);
    }
  }
  return pcm;
}

// ---- minimal RFC6455 server (same as alt_relay) ----
function wsAccept(req, socket) {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return null; }
  const accept = crypto.createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
    `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  const conn = { socket, buf: Buffer.alloc(0), frag: [], fragOp: 0,
                 alive: true, onmessage: null, onclose: null };
  socket.on("data", (d) => {
    conn.buf = conn.buf.length ? Buffer.concat([conn.buf, d]) : d;
    for (;;) {
      const f = parseFrame(conn);
      if (!f) break;
      if (f.op === 8) { try { socket.end(); } catch {} cleanup(); return; }
      if (f.op === 9) { sendFrame(conn, 10, f.payload); continue; }
      if (f.op === 10) continue;
      if (f.op === 0) conn.frag.push(f.payload);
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

export class SkyWayBridge {
  constructor({ issueToken, log = console.log }) {
    this.issueToken = issueToken;
    // PS5 event log ring (2026-12-25 user request): kept on the bridge
    // (Render) so it survives PS5 power loss and can be checked anytime
    // at /skyway/log. All bridge log lines + periodic stats snapshots +
    // sender connect/disconnect/silence are recorded with JST stamps.
    this.eventLog = [];
    this.log = (...a) => { const m = a.join(" "); log(m); this.addLog("bridge", m); };
    this.sender = null;
    this.senderLastAt = 0;
    this.stats = { videoAu: 0, videoDropped: 0, audioBlocks: 0,
      rtpPackets: 0, inputEvents: 0, keyframeRequests: 0, pli: 0,
      staleDropped: 0, batchRecords: 0, batchSpanMs: 0, pacerDropped: 0,
      audioPeak: 0, audioSilentBlocks: 0, inputLegMs: null, inputLegMaxMs: 0,
      viewerJitterMs: null, viewerFreeze: 0, viewerLost: 0,
      viewerRttMs: null, viewerFps: null, supersededViewers: 0,
      viewerJbTargetMs: null, viewerJbMinMs: null,
      viewerAudioJbMs: null, viewerDecodeMs: null,
      viewerNetRttMs: null, playoutExtVideo: null,
      playoutExtAudio: null, videoBytes: 0, keyframeBytesMax: 0,
      auBytesMax: 0 };
    this.inputConns = new Set(); // live viewer input sockets (newest wins)
    this.paceQueue = []; // {packet, due} RTP pacer (burst smoothing)
    this.paceNextDue = 0;
    this.paceTimer = null;
    this.owner = null;
    this.ownerLastAt = 0;
    this.lastKfReqAt = 0;
    this.awaitingKeyframe = true;
    this.spsPps = null; // Annex B SPS+PPS cache
    this.skyway = null; // {context, room, me, videoTrack, audioTrack, data}
    this.joining = null;
    this.packetizer = null;
    this.opus = null;
    this.audioTs = 0;
    this.audioSeq = 0;
    this.videoTsBase = null;
    this.senderMode = null; // "ws" | "batch"
    this.pendingEvents = []; // input piggyback for batch mode
    this.joinError = null;
    this.joinStage = null;
    this.joinAttempts = 0;
    this.nextJoinAt = 0; // backoff gate: video AUs must not storm join
    this.audioPublished = false;
    this.audioError = null;
    this.dataPublished = false;
    // Playout-delay RTP extension (2026-12-25): log showed viewer JB
    // ratcheting 71->178->226ms while jitterBufferTarget=0 -- that hint
    // is a floor, it cannot pull a grown buffer down. The sender-side
    // playout-delay extension (min=max=0) is the authoritative override
    // Chrome obeys. Negotiated extension IDs are discovered from the
    // actual peer connections the SkyWay SDK creates.
    this._pcs = [];
    this.playoutIds = { video: null, audio: null };
    this._playoutRefreshAt = 0;
  }

  addLog(kind, msg) {
    const jst = new Date(Date.now() + 9 * 3600e3).toISOString()
      .replace("T", " ").slice(0, 19);
    this.eventLog.push({ at: Date.now(), jst, kind,
      msg: String(msg).slice(0, 500) });
    if (this.eventLog.length > 2000)
      this.eventLog.splice(0, this.eventLog.length - 2000);
  }
  logText(limit = 500) {
    const head = [
      "# ORBIT PS5 log (SkyWay bridge, Render) JST",
      `# sender_connected=${!!this.sender} mode=${this.senderMode} ` +
        `skyway_joined=${!!this.skyway} viewers=${this.viewers || 0}`,
      `# last_sender_at=${this.senderLastAt
        ? new Date(this.senderLastAt + 9 * 3600e3).toISOString()
            .replace("T", " ").slice(0, 19) + " JST" : "never"}` +
        ` silent_sec=${this.senderLastAt
          ? Math.round((Date.now() - this.senderLastAt) / 1000) : "-"}`,
      "# stats " + JSON.stringify(this.stats),
    ];
    return head.concat(this.eventLog.slice(-limit)
      .map((e) => `${e.jst} JST [${e.kind}] ${e.msg}`)).join("\n") + "\n";
  }
  health() {
    return {
      sender_connected: !!this.sender,
      sender_state: this.sender && Date.now() - this.senderLastAt < 2500
        ? "live" : "idle",
      skyway_joined: !!this.skyway,
      join_error: this.joinError,
      join_stage: this.joinStage,
      join_attempts: this.joinAttempts,
      audio_published: this.audioPublished,
      audio_error: this.audioError,
      data_published: this.dataPublished,
      sender_mode: this.senderMode,
      input_owner: this.owner,
      viewers: this.viewers || 0,
      log_events: this.eventLog.length,
      last_sender_at: this.senderLastAt || null,
      sender_silent_sec: this.senderLastAt
        ? Math.round((Date.now() - this.senderLastAt) / 1000) : null,
      ...this.stats,
    };
  }

  deliver(events) {
    if (!events.length) return;
    for (const e of events)
      if (e.received_ts === undefined) e.received_ts = Date.now();
    if (this.sender && this.senderMode === "ws")
      sendFrame(this.sender, 1, Buffer.from(JSON.stringify({ events })));
    else {
      this.pendingEvents.push(...events);
      if (this.pendingEvents.length > 512)
        this.pendingEvents.splice(0, this.pendingEvents.length - 512);
    }
  }

  // POST /relay/ingest/batch fallback (sender https variants):
  // body = concatenated records [u32 payloadLen][14B hdr][payload].
  // Returns piggybacked input events for the sender mailbox.
  ingestBatch(buf) {
    this.senderMode = "batch";
    this.senderLastAt = Date.now();
    if (!this.skyway && !this.joining)
      this.ensureSkyWay().catch((e) =>
        this.log("[bridge] SkyWay join failed: " + e.message));
    // Parse the whole batch first. In batch mode the sender's writer
    // blocks on each POST (Singapore RTT), so AUs queue on the PS5 and
    // arrive here as a burst spanning hundreds of ms. Forwarding the
    // whole burst makes the viewer play old frames late (slideshow +
    // growing latency). Drop records older than the newest video AU
    // minus 400ms and resync from a fresh IDR instead: latest frame
    // wins over every frame late.
    const recs = [];
    let off = 0, n = 0, maxVideoTs = 0, minVideoTs = Infinity;
    while (off + 18 <= buf.length) {
      const len = buf.readUInt32BE(off);
      if (len > 4_000_000 || off + 18 + len > buf.length) break;
      const rec = buf.subarray(off, off + 18 + len);
      recs.push(rec);
      if (rec[4] === 1) {
        const ts = Number(rec.readBigUInt64BE(10));
        if (ts > maxVideoTs) maxVideoTs = ts;
        if (ts > 0 && ts < minVideoTs) minVideoTs = ts;
      }
      off += 18 + len; n++;
    }
    this.stats.batchRecords = n;
    this.stats.batchSpanMs = maxVideoTs && minVideoTs !== Infinity
      ? Math.round((maxVideoTs - minVideoTs) / 1000) : 0;
    const cutoff = maxVideoTs ? maxVideoTs - 400_000 : 0;
    const willDropStale = cutoff && recs.some((rec) =>
      rec[4] === 1 && Number(rec.readBigUInt64BE(10)) > 0 &&
      Number(rec.readBigUInt64BE(10)) < cutoff &&
      !(rec[5] & 1));
    if (willDropStale) {
      // Mid-GOP cut: kept P-frames would reference dropped frames.
      // Drop to a fresh IDR (sender honors request_keyframe ~300ms)
      // instead of forwarding a broken, late GOP.
      this.awaitingKeyframe = true;
      this.requestKeyframe();
    }
    for (const rec of recs) {
      const ts = Number(rec.readBigUInt64BE(10));
      if (cutoff && ts > 0 && ts < cutoff) {
        this.stats.staleDropped++;
        if (rec[4] === 1) this.stats.videoDropped++;
        continue;
      }
      this.onRecord(rec);
    }
    const events = this.pendingEvents.splice(0);
    return { ok: true, records: n, events };
  }
  setOwner(next) {
    if (this.owner === next) { this.ownerLastAt = Date.now(); return; }
    this.owner = next; this.ownerLastAt = Date.now();
    this.deliver([{ type: "neutral" }, { type: "owner", owner: next }]);
  }
  requestKeyframe(force = false) {
    const now = Date.now();
    if (!force && now - this.lastKfReqAt < 300) return;
    this.lastKfReqAt = now;
    this.stats.keyframeRequests++;
    this.deliver([{ type: "request_keyframe" }]);
  }

  attach(httpServer) {
    httpServer.on("upgrade", (req, socket) => {
      const url = new URL(req.url, "http://x");
      if (url.pathname === "/relay/input/ws") {
        // Viewer input channel. SFU rooms prohibit DataStream publish, so
        // input cannot ride SkyWay; it comes here instead (URL-only viewer
        // policy, same as the WS relay). No token: browsers cannot set
        // headers on WebSocket, and the viewer page itself is the gate.
        const conn = wsAccept(req, socket); if (!conn) return;
        // Single-session enforcement (Chiaki knowhow, 2026-12-25): one
        // Remote Play session, one stream. Health showed viewers=2
        // again during the latency test -- the viewer's localStorage
        // guard cannot run in a background/throttled tab, so each extra
        // tab kept subscribing another 15Mbps SFU copy and congested
        // the phone link. Newest input socket wins server-side: older
        // viewers are told to stop (leave SkyWay, drop media) and their
        // input is ignored from here on.
        // Session-aware (2026-12-25 disconnect fix): a transient input
        // WS drop makes the SAME tab reconnect 1s later while its old
        // socket is still half-open here. Superseding that old socket
        // sent "superseded" to the live tab, which left SkyWay and
        // showed PS5映像が切れました — the repeated disconnect. Same
        // session = silent replace, never a supersede notice.
        const session = url.searchParams.get("session") || "";
        conn.session = session;
        let superseded = 0;
        for (const old of this.inputConns) {
          if (session && old.session === session) {
            old.superseded = true; // input ignored, no notice
            try { old.socket.destroy(); } catch {}
            this.inputConns.delete(old);
            continue;
          }
          old.superseded = true;
          superseded++;
          this.stats.supersededViewers++;
          sendFrame(old, 1, Buffer.from(JSON.stringify(
            { type: "superseded" })));
          setTimeout(() => { try { old.socket.destroy(); } catch {} }, 150)
            .unref?.();
        }
        if (superseded)
          this.addLog("bridge",
            `superseded ${superseded} older viewer(s); single session`);
        this.inputConns.add(conn);
        this.viewers = this.inputConns.size;
        this.requestKeyframe(true);
        conn.onmessage = (op, msg) => {
          if (op === 1) this.onViewerData(msg.toString(), conn);
        };
        conn.onclose = () => {
          this.inputConns.delete(conn);
          this.viewers = this.inputConns.size;
          if (!this.viewers) { // last viewer gone: no ghost input
            this.deliver([{ type: "neutral" }]);
            if (this.owner === "browser") this.setOwner(null);
          }
        };
        return;
      }
      if (url.pathname !== "/relay/ingest/ws") return; // not ours
      if (!tokenOk(req.headers["x-agent-token"])) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); return socket.destroy();
      }
      const conn = wsAccept(req, socket); if (!conn) return;
      if (this.sender && this.sender !== conn) this.sender.socket.destroy();
      this.sender = conn;
      this.senderMode = "ws";
      this.senderLastAt = Date.now();
      this.awaitingKeyframe = true;
      this.videoTsBase = null;
      this.log("[bridge] PS5 sender connected");
      this.deliver([{ type: "owner", owner: this.owner }]);
      this.ensureSkyWay(true).catch(() => {});
      this.requestKeyframe(true);
      conn.onmessage = (op, msg) => { if (op === 2) this.onRecord(msg); };
      conn.onclose = () => {
        if (this.sender === conn) {
          this.sender = null;
          this.log("[bridge] PS5 sender disconnected");
        }
      };
    });
    // owner idle release -> physical controller priority (same as WS relay)
    setInterval(() => {
      if (this.owner && Date.now() - this.ownerLastAt > 3000)
        this.setOwner(null);
    }, 500).unref();
    // 10s stats snapshot while sender live; silence alarm once per gap
    // (PS5 power loss shows as disconnect + growing silent_sec in log).
    this._snap = null; this._silenceLogged = false;
    setInterval(() => {
      const silent = this.senderLastAt
        ? Date.now() - this.senderLastAt : Infinity;
      if (silent < 2500) {
        this._silenceLogged = false;
        const st = this.stats;
        if (this._snap) {
          const d = (k) => st[k] - (this._snap[k] || 0);
          this.addLog("ps5", `live mode=${this.senderMode} ` +
            `videoAu+${d("videoAu")} dropped+${d("videoDropped")} ` +
            `mbps=${(d("videoBytes") * 8 / 1e7).toFixed(1)} ` +
            `auMax=${st.auBytesMax} kfMax=${st.keyframeBytesMax} ` +
            `audio+${d("audioBlocks")} audioPeak=${st.audioPeak} ` +
            `rtp+${d("rtpPackets")} input+${d("inputEvents")} ` +
            `viewers=${this.viewers || 0} owner=${this.owner} ` +
            `viewerJB=${st.viewerJitterMs}ms jbTgt=${st.viewerJbTargetMs}ms ` +
            `jbMin=${st.viewerJbMinMs}ms audioJB=${st.viewerAudioJbMs}ms ` +
            `decode=${st.viewerDecodeMs}ms netRTT=${st.viewerNetRttMs}ms ` +
            `playoutExt=v${st.playoutExtVideo}/a${st.playoutExtAudio} ` +
            `viewerRTT=${st.viewerRttMs}ms ` +
            `viewerFps=${st.viewerFps} freeze=${st.viewerFreeze} ` +
            `lost=${st.viewerLost}`);
        }
        this._snap = { ...st };
      } else if (this.senderLastAt && !this._silenceLogged &&
                 silent > 10000) {
        this._silenceLogged = true; this._snap = null;
        this.addLog("ps5", `SENDER SILENT ${Math.round(silent / 1000)}s ` +
          `(last mode=${this.senderMode}; PS5 power/Jailbreak/sender down?) ` +
          `stats=${JSON.stringify(this.stats)}`);
      }
    }, 10000).unref();
    this.addLog("bridge", "bridge started, log at /skyway/log");
  }

  // Detailed SkyWay error: SDK errors nest name/info/error chains; the
  // top message alone ("internal") is useless for diagnosis.
  static errDetail(e) {
    const parts = [];
    let cur = e, depth = 0;
    while (cur && depth++ < 6) {
      const name = cur.name && cur.name !== "Error" ? cur.name : null;
      const detail = cur.info?.detail || cur.detail || null;
      const msg = cur.message && cur.message !== name ? cur.message : null;
      const seg = [name, detail, msg].filter(Boolean).join(": ");
      if (seg && !parts.includes(seg)) parts.push(seg);
      // Room publish wraps the inner SkyWayError as `info`, not `error`.
      cur = cur.error || cur.cause ||
        (cur.info && typeof cur.info === "object" && cur.info !== cur &&
         (cur.info.info || cur.info.error) ? cur.info : null);
    }
    return (parts.join(" <- ") || String(e)).slice(0, 400);
  }

  async ensureSkyWay(force = false) {
    if (this.skyway) return this.skyway;
    if (this.joining) return this.joining;
    if (!force && Date.now() < this.nextJoinAt)
      throw new Error("join backoff until " + new Date(this.nextJoinAt).toISOString());
    this.joinAttempts++;
    const stage = (name) => { this.joinStage = name; };
    let context = null, me = null;
    this.joining = (async () => {
      const t = this.issueToken("ps5");
      if (!t) throw new Error("SkyWay not configured");
      // Polyfill must be installed before SkyWay SDK module loads.
      stage("polyfill");
      const { installPolyfill } = await import("werift/polyfill");
      const { useOPUS, useH264, MediaStreamTrack, H264Packetizer,
        RtpPacket, RtpHeader, PictureLossIndication, FullIntraRequest,
        RTCRtpHeaderExtensionParameters } =
        await import("werift");
      const playoutExt = () => new RTCRtpHeaderExtensionParameters({
        uri: "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay" });
      try {
        installPolyfill({
          mediaRegister: [],
          peerConnectionConfig: {
            codecs: {
              audio: [useOPUS({ parameters: "minptime=10;useinbandfec=1;stereo=1" })],
              video: [useH264()],
            },
            headerExtensions: {
              audio: [playoutExt()],
              video: [playoutExt()],
            },
          },
        });
      } catch (e) { /* already installed on rejoin */ }
      // Record every PC the SDK creates so the negotiated playout-delay
      // extension ID can be read from sender parameters / SDP.
      try {
        const Orig = globalThis.RTCPeerConnection;
        if (Orig && !Orig.__orbitWrapped) {
          const pcs = this._pcs;
          class Wrapped extends Orig {
            constructor(...a) { super(...a); pcs.push(this); }
          }
          Wrapped.__orbitWrapped = true;
          globalThis.RTCPeerConnection = Wrapped;
        }
      } catch (e) { /* extension stamping falls back to undiscovered */ }
      this._werift = { MediaStreamTrack, H264Packetizer, RtpPacket, RtpHeader };
      const { SkyWayContext, SkyWayRoom, SkyWayStreamFactory,
        LocalVideoStream, LocalAudioStream } =
        await import("@skyway-sdk/room");
      stage("context");
      context = await SkyWayContext.Create(t.token,
        { log: { level: "disable" } });
      stage("room");
      // P2P, not SFU: one viewer only (single-session guard), so the
      // SFU hop and its forwarding queue are pure added latency, and
      // the playout-delay extension negotiates end-to-end.
      const room = await SkyWayRoom.FindOrCreate(context,
        { type: "p2p", name: t.room });
      stage("join");
      me = await room.join({ name: t.member,
        preventAutoLeaveOnBeforeUnload: true });
      const videoTrack = new MediaStreamTrack({ kind: "video" });
      const audioTrack = new MediaStreamTrack({ kind: "audio" });
      videoTrack.onReceiveRtcp.subscribe((pkt) => {
        if (pkt instanceof PictureLossIndication ||
            pkt instanceof FullIntraRequest ||
            pkt?.constructor?.name === "PictureLossIndication" ||
            pkt?.constructor?.name === "FullIntraRequest") {
          this.stats.pli++;
          this.awaitingKeyframe = true;
          this.requestKeyframe();
        }
      });
      stage("publish-video");
      const videoPub = await me.publish(new LocalVideoStream(videoTrack), {
        codecCapabilities: [{ mimeType: "video/h264" }],
        encodings: [{ maxBitrate: 15_000_000, maxFramerate: 60 }],
        metadata: JSON.stringify({ type: "ps5", source: "orbit-bridge" }),
      });
      videoPub.onSubscribed?.add(() => {
        this.log("[bridge] video subscribed (P2P)");
        this.requestKeyframe(true);
        setTimeout(() => this.refreshPlayoutIds(), 500).unref?.();
      });
      // Audio/data publish failures must not kill the video join: publish
      // them non-fatally and retry audio in the background.
      this.audioPublished = false; this.audioError = null;
      const publishAudio = async () => {
        await me.publish(new LocalAudioStream(audioTrack), {
          codecCapabilities: [{ mimeType: "audio/opus" }],
        });
        this.audioPublished = true; this.audioError = null;
        this.log("[bridge] SkyWay audio published");
      };
      stage("publish-audio");
      try { await publishAudio(); }
      catch (e) {
        this.audioError = SkyWayBridge.errDetail(e);
        this.log("[bridge] audio publish failed (video continues): " +
          this.audioError);
        let tries = 0;
        const retry = setInterval(() => {
          if (this.audioPublished || !this.skyway || ++tries > 12)
            return clearInterval(retry);
          publishAudio().catch((err) =>
            this.audioError = SkyWayBridge.errDetail(err));
        }, 5000);
        retry.unref?.();
      }
      const subscribeData = async (pub) => {
        if (pub.publisher.id === me.id || pub.contentType !== "data") return;
        const { stream } = await me.subscribe(pub.id);
        stream.onData.add((d) => this.onViewerData(d));
        this.requestKeyframe(true);
      };
      for (const pub of room.publications)
        subscribeData(pub).catch((e) => this.log("[bridge] sub " + e.message));
      room.onStreamPublished.add((e) =>
        subscribeData(e.publication).catch((err) =>
          this.log("[bridge] sub " + err.message)));
      room.onStreamUnpublished.add(() => {
        // viewer left: neutralize so no ghost input remains
        this.deliver([{ type: "neutral" }]);
      });
      this.packetizer = new H264Packetizer(
        { maxPayloadSize: 1200, payloadType: 96, ssrc: 0x50533556 });
      const require = createRequire(import.meta.url);
      const OpusScript = require("opusscript");
      // Chiaki/RP audio is low-delay Opus; AUDIO mode adds lookahead.
      this.opus = new OpusScript(48000, 2,
        OpusScript.Application.RESTRICTED_LOWDELAY);
      try { this.opus.setBitrate(128000); } catch {}
      this.skyway = { context, room, me, videoTrack, audioTrack,
        roomName: t.room };
      stage("joined");
      this.log(`[bridge] SkyWay joined room=${t.room} member=${t.member}` +
        ` audio=${this.audioPublished}`);
      this.requestKeyframe(true);
      return this.skyway;
    })();
    try {
      const r = await this.joining;
      this.joinError = null;
      this.nextJoinAt = 0;
      this.joinAttempts = 0;
      return r;
    } catch (e) {
      this.joinError = `[${this.joinStage}] ` + SkyWayBridge.errDetail(e);
      // Exponential backoff 3s -> 60s; sender reconnect forces a retry.
      const wait = Math.min(60_000, 3000 * 2 ** Math.min(5, this.joinAttempts - 1));
      this.nextJoinAt = Date.now() + wait;
      this.log(`[bridge] SkyWay join failed stage=${this.joinStage} ` +
        `attempt=${this.joinAttempts} retryIn=${wait}ms: ${this.joinError}`);
      // Clean up partial join so zombie members/publications cannot poison
      // the next attempt.
      try { await me?.leave(); } catch {}
      try { context?.dispose?.(); } catch {}
      throw e;
    } finally { this.joining = null; }
  }

  // Discover negotiated playout-delay extension IDs from sender
  // parameters, falling back to extmap lines in local/remote SDP.
  refreshPlayoutIds() {
    const URI = "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay";
    for (const pc of this._pcs) {
      try {
        for (const sender of pc.getSenders?.() || []) {
          const kind = sender.track?.kind;
          if (kind !== "video" && kind !== "audio") continue;
          const ext = sender.getParameters?.().headerExtensions
            ?.find((e) => e.uri === URI);
          if (ext?.id) this.playoutIds[kind] = ext.id;
        }
        for (const desc of [pc.localDescription, pc.remoteDescription]) {
          const sdp = desc?.sdp;
          if (!sdp) continue;
          let kind = null;
          for (const line of sdp.split(/\r?\n/)) {
            const m = line.match(/^m=(audio|video)\b/);
            if (m) kind = m[1];
            const x = line.match(/^a=extmap:(\d+)(?:\/\S+)?\s+(\S+)/);
            if (x && kind && x[2] === URI)
              this.playoutIds[kind] = Number(x[1]);
          }
        }
      } catch (e) { /* PC may be closed */ }
    }
    if (this.stats.playoutExtVideo !== this.playoutIds.video ||
        this.stats.playoutExtAudio !== this.playoutIds.audio) {
      this.stats.playoutExtVideo = this.playoutIds.video;
      this.stats.playoutExtAudio = this.playoutIds.audio;
      this.log(`[bridge] playout-delay ext ids video=${this.playoutIds.video} ` +
        `audio=${this.playoutIds.audio}`);
    }
  }

  // Stamp min=max=0 (3 zero bytes, 10ms units) on an RTP packet.
  stampPlayout(packet, kind) {
    if (!this.playoutIds[kind] &&
        Date.now() - this._playoutRefreshAt > 1000) {
      this._playoutRefreshAt = Date.now();
      this.refreshPlayoutIds();
    }
    const id = this.playoutIds[kind];
    if (!id || !packet?.header) return;
    packet.header.extensions = (packet.header.extensions || [])
      .filter((e) => e.id !== id);
    packet.header.extensions.push({ id, payload: Buffer.alloc(3) });
  }

  onViewerData(d, conn = null) {
    let ev;
    try { ev = JSON.parse(typeof d === "string" ? d : d.toString()); }
    catch { return; }
    const events = Array.isArray(ev?.events) ? ev.events : [ev];
    for (const e of events) {
      if (!e || typeof e !== "object") continue;
      if (conn?.superseded) continue; // stale tab: no ghost input
      if (e.type === "viewer_stats") {
        const num = (v) => Number.isFinite(v) ? Math.round(v) : null;
        this.stats.viewerJitterMs = num(e.jitterMs);
        this.stats.viewerRttMs = num(e.rttMs);
        this.stats.viewerFps = num(e.fps);
        this.stats.viewerFreeze = num(e.freeze) ?? this.stats.viewerFreeze;
        this.stats.viewerLost = num(e.lost) ?? this.stats.viewerLost;
        this.stats.viewerJbTargetMs = num(e.jbTargetMs);
        this.stats.viewerJbMinMs = num(e.jbMinMs);
        this.stats.viewerAudioJbMs = num(e.audioJbMs);
        this.stats.viewerDecodeMs = num(e.decodeMs);
        this.stats.viewerNetRttMs = num(e.netRttMs);
        continue;
      }
      if (e.type === "ping") {
        // Input-path RTT probe: viewer stamps ts, we echo instantly.
        // This leg (viewer<->bridge) is half the input path; the
        // bridge<->PS5 leg is the same Singapore hop in reverse.
        if (conn) sendFrame(conn, 1, Buffer.from(JSON.stringify(
          { type: "pong", ts: e.ts, bridge_ts: Date.now() })));
        continue;
      }
      if (e.type === "heartbeat") {
        if (this.owner === "browser") this.ownerLastAt = Date.now();
        continue;
      }
      if (e.type === "request_keyframe") { this.requestKeyframe(); continue; }
      if (this.owner !== "browser") this.setOwner("browser");
      else this.ownerLastAt = Date.now();
      // viewer->bridge leg from viewer ts (phone/server clocks are both
      // NTP-synced; treat as estimate). Bridge->PS5 is the same hop back.
      if (e.ts) { const leg = Date.now() - e.ts;
        if (leg >= 0 && leg < 5000) {
          this.stats.inputLegMs = this.stats.inputLegMs === null ? leg
            : Math.round(this.stats.inputLegMs * 0.8 + leg * 0.2);
          if (leg > this.stats.inputLegMaxMs) this.stats.inputLegMaxMs = leg;
        } }
      this.stats.inputEvents++;
      this.deliver([e]);
    }
  }

  onRecord(buf) {
    this.senderLastAt = Date.now();
    if (buf.length < 18) return;
    const type = buf[4], flags = buf[5];
    const tsUs = Number(buf.readBigUInt64BE(10));
    const payload = buf.subarray(18);
    if (type === 1) this.onVideo(payload, (flags & 1) !== 0, tsUs);
    // flags bit1 = raw Opus packet (chiaki_local sender, native RP
    // audio). Passthrough to RTP: no ADPCM decode / Opus re-encode,
    // which was pure added latency vs Chiaki itself.
    else if (type === 2 && (flags & 2)) this.onAudioOpus(payload);
    else if (type === 2) this.onAudio(payload);
  }

  onVideo(au, keyframe, tsUs) {
    this.stats.videoAu++;
    this.stats.videoBytes += au.length;
    if (au.length > this.stats.auBytesMax) this.stats.auBytesMax = au.length;
    if (keyframe && au.length > this.stats.keyframeBytesMax)
      this.stats.keyframeBytesMax = au.length;
    // Cache SPS/PPS (NAL 7/8) for IDR completion.
    const nals = splitAnnexB(au);
    const sps = nals.filter((n) => (n[0] & 31) === 7);
    const pps = nals.filter((n) => (n[0] & 31) === 8);
    if (sps.length && pps.length)
      this.spsPps = Buffer.concat([...sps, ...pps].map(
        (n) => Buffer.concat([Buffer.from([0, 0, 0, 1]), n])));
    if (!this.skyway || !this.packetizer) {
      if (!this.joining) this.ensureSkyWay().catch(() => {});
      this.stats.videoDropped++;
      return;
    }
    if (this.awaitingKeyframe && !keyframe) {
      this.stats.videoDropped++;
      return;
    }
    let data = au;
    if (keyframe && this.spsPps && !(sps.length && pps.length))
      data = Buffer.concat([this.spsPps, au]);
    if (keyframe) this.awaitingKeyframe = false;
    // RTP timestamp synthesis (slideshow fix, 2026-12-25): sender ts is
    // stamped at batch_append, i.e. AFTER the AU queue. In batch mode
    // the writer blocks on each POST, the queue builds, then ~a dozen
    // AUs are appended within a few ms -- their sender timestamps are
    // compressed to near-identical, so the viewer's jitter buffer
    // drops/plays them as a burst then starves until the next batch:
    // slideshow. Synthesize a monotonic 60fps RTP clock instead, with
    // catch-up compression when the virtual clock runs >120ms ahead
    // of arrival (bounded latency, no GOP break), and rebase after a
    // >120ms arrival gap so a stall does not add permanent delay.
    const now = Date.now();
    // Never carry schedule debt: if the virtual clock is more than one
    // frame ahead of arrival, rebase to arrival instead of compressing
    // gradually (debt is playout delay the viewer reproduces).
    if (!this.nextVideoTs || now - (this.lastVideoArrival || 0) > 80 ||
        this.nextVideoTs / 90 - now > 17)
      this.nextVideoTs = Math.floor(now * 90);
    const ts = this.nextVideoTs >>> 0;
    const aheadMs = this.nextVideoTs / 90 - now;
    // Extreme-latency catch-up (2026-12-25, Chiaki knowhow): never let
    // the virtual clock sit ahead of arrival -- ahead time is playout
    // delay the viewer will faithfully reproduce. Compress from >8ms.
    this.nextVideoTs += aheadMs > 50 ? 250 : aheadMs > 25 ? 750
      : aheadMs > 8 ? 1100 : 1500;
    this.lastVideoArrival = now;
    let packets;
    try { packets = this.packetizer.packetize(data, ts, { isKeyframe: keyframe }); }
    catch (e) { this.stats.videoDropped++; return; }
    this.pacePackets(packets, keyframe);
  }

  // RTP pacer: batch bursts must not hit the SFU as one instant
  // mega-burst (loss -> PLI -> freeze). Spread packets at ~96Mbps
  // (Chiaki knowhow 2026-12-25: RP sends immediately over UDP+FEC and
  // never queues old frames; 48Mbps still delayed the last packet of
  // a normal frame ~5ms and a keyframe ~33ms). Drop a whole AU only
  // if the queue would delay it >80ms, then resync from an IDR.
  pacePackets(packets, keyframe = false) {
    const now = Date.now();
    let bytes = 0;
    for (const p of packets) bytes += p.payload?.length || 1200;
    // FPS collapse fix (2026-12-25 07:32, log-measured): pacing at
    // 20Mbps serialized each GTA keyframe (~500KB) over ~200ms;
    // every following P-frame then exceeded the 50ms queue cap, was
    // dropped, and set awaitingKeyframe, gating ALL P-frames until
    // the next IDR. Log: dropped ~590/600 AUs per 10s, viewer fps
    // 1-5. A pacer must never gate the GOP. Pace fast (96Mbps,
    // Chiaki-style immediate send), cap queue delay at 100ms by
    // discarding queued deltas only, keep forwarding new AUs even
    // after a drop (brief artifact until IDR beats 1fps), and
    // request an IDR to resync.
    if (keyframe && this.paceQueue.length) {
      this.stats.pacerDropped += this.paceQueue.length;
      this.paceQueue = [];
      this.paceNextDue = now;
    }
    let startDue = Math.max(now, this.paceNextDue || 0);
    if (!keyframe && startDue - now > 100) {
      this.stats.pacerDropped += this.paceQueue.length;
      this.paceQueue = [];
      this.paceNextDue = now;
      startDue = now;
      this.requestKeyframe();
    }
    // 24Mbps, not 96 (2026-12-25 log-measured): at 96Mbps each AU hit
    // the Singapore->phone path as an instant burst; viewer lost
    // ~10% of packets (lost+1100/10s), fps 1-24, freeze 30, audio JB
    // 1.4s, while the stream itself averages only ~6Mbps (peak 9.4).
    // Burst loss, not sustained bandwidth. 24Mbps is >2.5x the peak
    // stream rate, so the queue drains between frames; a 272KB
    // keyframe serializes in ~91ms and the 100ms cap above discards
    // queued deltas (never gates the GOP) if it ever backs up.
    const spanMs = Math.max(1, bytes * 8 / 24_000);
    packets.forEach((p, i) => {
      this.stampPlayout(p, "video");
      this.paceQueue.push({ p, due: startDue + spanMs * i / packets.length });
    });
    this.paceNextDue = startDue + spanMs;
    if (!this.paceTimer) {
      this.paceTimer = setInterval(() => {
        const t = Date.now();
        while (this.paceQueue.length && this.paceQueue[0].due <= t) {
          const { p } = this.paceQueue.shift();
          if (this.skyway) {
            this.skyway.videoTrack.writeRtp(p);
            this.stats.rtpPackets++;
          }
        }
        if (!this.paceQueue.length) {
          clearInterval(this.paceTimer); this.paceTimer = null;
        }
      }, 2);
      this.paceTimer.unref?.();
    }
  }

  onAudioOpus(packet) {
    this.stats.audioBlocks++;
    this.stats.audioMode = "opus-passthrough";
    if (!this.skyway || packet.length < 1 || packet.length > 1275) return;
    const { RtpPacket, RtpHeader } = this._werift;
    const header = new RtpHeader({
      version: 2, padding: false, extension: false, marker: false,
      payloadType: 111, sequenceNumber: this.audioSeq++ & 0xffff,
      timestamp: this.audioTs >>> 0, ssrc: 0x50533541,
    });
    // RP/Chiaki opus frame = 480 samples (10ms @48kHz).
    this.audioTs = (this.audioTs + 480) >>> 0;
    const rtp = new RtpPacket(header, Buffer.from(packet));
    this.stampPlayout(rtp, "audio");
    this.skyway.audioTrack.writeRtp(rtp);
    this.stats.audioRtp = (this.stats.audioRtp || 0) + 1;
  }

  onAudio(block) {
    this.stats.audioMode = "adpcm";
    this.stats.audioBlocks++;
    if (!this.skyway || !this.opus) return;
    const pcm = decodeAdpcmBlock(block);
    if (!pcm) return;
    // Level log: distinguishes silent capture (PS5 audio routed to the
    // Bluetooth speaker / muted) from viewer-side playback failure.
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 2) {
      const v = Math.abs(pcm.readInt16LE(i));
      if (v > peak) peak = v;
    }
    this.stats.audioPeak = Math.max(peak,
      Math.round((this.stats.audioPeak || 0) * 0.95));
    if (peak < 32) this.stats.audioSilentBlocks++;
    let opus;
    try { opus = this.opus.encode(pcm, 960); } catch { return; }
    const { RtpPacket, RtpHeader } = this._werift;
    const header = new RtpHeader({
      version: 2, padding: false, extension: false, marker: false,
      payloadType: 111, sequenceNumber: this.audioSeq++ & 0xffff,
      timestamp: this.audioTs >>> 0, ssrc: 0x50533541,
    });
    this.audioTs = (this.audioTs + 960) >>> 0;
    const packet = new RtpPacket(header, Buffer.from(opus));
    this.stampPlayout(packet, "audio");
    this.skyway.audioTrack.writeRtp(packet);
    this.stats.audioRtp = (this.stats.audioRtp || 0) + 1;
  }
}

export function splitAnnexB(buf) {
  const nals = [];
  let start = -1;
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 &&
        (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) {
      const scLen = buf[i + 2] === 1 ? 3 : 4;
      if (start >= 0 && i > start) nals.push(buf.subarray(start, i));
      start = i + scLen;
      i += scLen - 1;
    }
  }
  if (start >= 0 && start < buf.length) nals.push(buf.subarray(start));
  return nals.filter((n) => n.length > 0);
}
