process.env.SKYWAY_APP_ID = "test-app-id";
process.env.SKYWAY_SECRET_KEY = "test-secret";
const { issueToken, roomName, server } = await import("./server.mjs");
import crypto from "node:crypto";
import assert from "node:assert";

const t = issueToken("viewer", 1766620800);
assert(t && t.room.startsWith("orbit-ps5-p2p-") && t.member.startsWith("viewer-"));
const [h, b, s] = t.token.split(".");
assert.equal(s, crypto.createHmac("sha256", "test-secret").update(`${h}.${b}`).digest("base64url"));
const payload = JSON.parse(Buffer.from(b, "base64url"));
assert.equal(payload.version, 3);
assert.equal(payload.scope.appId, "test-app-id");
assert.equal(payload.scope.turn.enabled, true);
assert.equal(payload.scope.rooms[0].sfu.enabled, true);
assert(!JSON.stringify(payload).includes("test-secret"));
assert.match(roomName(new Date("2026-12-25T00:00:00Z")), /^orbit-ps5-p2p-\d{8}$/);

await new Promise(r => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const health = await (await fetch(base + "/skyway/health")).json();
assert.deepEqual([health.ok, health.configured], [true, true]);
const tok = await (await fetch(base + "/skyway/token?role=publisher")).json();
assert(tok.ok && tok.member.startsWith("ps5-"));
for (const p of ["/", "/publisher"]) {
  const html = await (await fetch(base + p)).text();
  assert(html.includes("skyway_room-2.5.2.js"), p);
}
server.close();
console.log("ALL PASS");
