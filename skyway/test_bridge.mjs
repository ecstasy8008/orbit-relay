// Bridge unit tests: ADPCM decode, Annex B split, H264 packetize,
// Opus encode, WS ingest auth + record intake (no SkyWay credentials).
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { decodeAdpcmBlock, splitAnnexB, tokenOk } from "./bridge.mjs";

// ADPCM: silence block (pred 0, index 0, nibbles 0) decodes near zero
const block = Buffer.alloc(968);
const pcm = decodeAdpcmBlock(block);
assert.equal(pcm.length, 960 * 4);
assert.ok(Math.abs(pcm.readInt16LE(0)) <= 1);
assert.equal(decodeAdpcmBlock(Buffer.alloc(10)), null);
console.log("adpcm ok");

// token auth: env override
process.env.RELAY_AGENT_TOKEN = "test-token";
assert.ok(tokenOk("test-token"));
assert.ok(!tokenOk("wrong"));
delete process.env.RELAY_AGENT_TOKEN;
console.log("token ok");

// H264 sample via ffmpeg -> Annex B AUs -> werift packetizer
execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i",
  "testsrc=size=1280x720:rate=60:duration=0.5",
  "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
  "-g", "30", "-f", "h264", "/tmp/skyway_test.h264"],
  { stdio: "ignore" });
const h264 = fs.readFileSync("/tmp/skyway_test.h264");
const nals = splitAnnexB(h264);
const types = nals.map((n) => n[0] & 31);
assert.ok(types.includes(7) && types.includes(8) && types.includes(5),
  "SPS/PPS/IDR present: " + types.slice(0, 8));
const { H264Packetizer } =
  await import("werift");
const packetizer = new H264Packetizer({ maxPayloadSize: 1200, payloadType: 96 });
let packets = 0, marker = 0;
for (const nal of nals.slice(0, 12)) {
  const au = Buffer.concat([Buffer.from([0, 0, 0, 1]), nal]);
  for (const p of packetizer.packetize(au, packets * 1500,
    { isKeyframe: (nal[0] & 31) === 5 })) {
    packets++;
    if (p.header.marker) marker++;
    assert.ok(p.payload.length <= 1200);
  }
}
assert.ok(packets > 10 && marker > 0);
console.log("h264 packetize ok packets=" + packets);

// Opus encode 20ms stereo
import { createRequire } from "node:module";
const OpusScript = createRequire(import.meta.url)("opusscript");
const opus = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
opus.setBitrate(128000);
const tone = Buffer.alloc(960 * 4);
for (let i = 0; i < 960; i++) {
  const v = Math.round(Math.sin(i / 10) * 10000);
  tone.writeInt16LE(v, i * 4); tone.writeInt16LE(v, i * 4 + 2);
}
const enc = opus.encode(tone, 960);
assert.ok(enc.length > 10 && enc.length < 1000);
console.log("opus ok bytes=" + enc.length);
console.log("ALL BRIDGE TESTS PASS");
process.exit(0);
