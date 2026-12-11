import { describe, expect, it } from "vitest";
import { createCipheriv, randomBytes } from "node:crypto";
import {
  PositionTrackStore,
  TRACK_BATTERY_UNKNOWN,
  TRACK_FRAME_BYTES,
  TrackFlags,
  decodeTrackFrame,
  encodeTrackFrame,
  nextTrackCounter,
  senderTagFromNodeId,
  type PositionTrackPoint,
} from "../../node/src/position-track.js";
import { MessageType, Priority, createPacket, encodePacket } from "../../node/src/packet.js";

const KEY = Buffer.alloc(32, 7);
const TAG = "aabbccddeeff";
const NOW = 1_800_000_000_000;

function point(overrides: Partial<PositionTrackPoint> = {}): PositionTrackPoint {
  return { lat: 46.5, lon: 11.35, timestamp: NOW, batteryPercent: 80, flags: 0, ...overrides };
}
function frame(counter: number, p: PositionTrackPoint = point()): Buffer {
  return encodeTrackFrame({ key: KEY, senderTag: TAG, counter, point: p });
}

describe("position-track codec", () => {
  it("round-trips a point in exactly 33 bytes", () => {
    const f = frame(5, point({ flags: TrackFlags.SOS | TrackFlags.FAST_MODE, batteryPercent: TRACK_BATTERY_UNKNOWN }));
    expect(f.length).toBe(TRACK_FRAME_BYTES);
    expect(TRACK_FRAME_BYTES).toBe(33);
    const d = decodeTrackFrame(f, KEY)!;
    expect(d.senderTag).toBe(TAG);
    expect(d.counter).toBe(5);
    expect(d.point.lat).toBeCloseTo(46.5, 6);
    expect(d.point.lon).toBeCloseTo(11.35, 6);
    expect(d.point.timestamp).toBe(NOW);
    expect(d.point.flags).toBe(3);
    expect(d.point.batteryPercent).toBe(TRACK_BATTERY_UNKNOWN);
  });

  it("handles coordinate extremes and negatives", () => {
    for (const [lat, lon] of [[-90, -180], [90, 180], [-33.8688, 151.2093], [0, 0]]) {
      const d = decodeTrackFrame(frame(1, point({ lat, lon })), KEY)!;
      expect(d.point.lat).toBeCloseTo(lat, 6);
      expect(d.point.lon).toBeCloseTo(lon, 6);
    }
  });

  it("rejects a frame with any single flipped byte (header, ciphertext or tag)", () => {
    const f = frame(9);
    for (let i = 0; i < f.length; i++) {
      const tampered = Buffer.from(f);
      tampered[i] ^= 0x01;
      expect(decodeTrackFrame(tampered, KEY), `byte ${i}`).toBeUndefined();
    }
  });

  it("rejects a wrong key, wrong lengths and a non-Buffer", () => {
    const f = frame(1);
    expect(decodeTrackFrame(f, Buffer.alloc(32, 8))).toBeUndefined();
    expect(decodeTrackFrame(f, Buffer.alloc(16, 7))).toBeUndefined();
    expect(decodeTrackFrame(f.subarray(0, 32), KEY)).toBeUndefined();
    expect(decodeTrackFrame(Buffer.concat([f, Buffer.from([0])]), KEY)).toBeUndefined();
    expect(decodeTrackFrame(Buffer.alloc(0), KEY)).toBeUndefined();
    expect(decodeTrackFrame("nope" as unknown as Buffer, KEY)).toBeUndefined();
  });

  it("never throws on random garbage of the right length, including garbage that passes the version check", () => {
    for (let i = 0; i < 500; i++) {
      const garbage = randomBytes(TRACK_FRAME_BYTES);
      if (i % 2 === 0) garbage[0] = 1; // reach the CCM path, not just the version-byte check
      expect(decodeTrackFrame(garbage, KEY)).toBeUndefined();
    }
  });

  it("rejects an authenticated frame whose plaintext is out of range (valid key, hostile content)", () => {
    // Build a frame the way a key holder could: genuine CCM under KEY, but with a forged plaintext.
    const forge = (mutate: (plain: Buffer) => void): Buffer => {
      const header = Buffer.alloc(11);
      header.writeUInt8(1, 0);
      Buffer.from(TAG, "hex").copy(header, 1);
      header.writeUInt32BE(77, 7);
      const plain = Buffer.alloc(14);
      plain.writeInt32BE(Math.round(46.5 * 1e7), 0);
      plain.writeInt32BE(Math.round(11.35 * 1e7), 4);
      plain.writeUInt32BE(Math.floor(NOW / 1000), 8);
      plain.writeUInt8(80, 12);
      mutate(plain);
      const nonce = Buffer.concat([header, Buffer.alloc(2)]);
      const c = createCipheriv("aes-256-ccm", KEY, nonce, { authTagLength: 8 });
      c.setAAD(header, { plaintextLength: plain.length });
      const ct = Buffer.concat([c.update(plain), c.final()]);
      return Buffer.concat([header, ct, c.getAuthTag()]);
    };
    expect(decodeTrackFrame(forge(() => {}), KEY)).toBeDefined(); // the forging helper itself is sound
    expect(decodeTrackFrame(forge((b) => b.writeInt32BE(Math.round(91 * 1e7), 0)), KEY)).toBeUndefined(); // lat > 90
    expect(decodeTrackFrame(forge((b) => b.writeInt32BE(Math.round(181 * 1e7), 4)), KEY)).toBeUndefined(); // lon > 180
    expect(decodeTrackFrame(forge((b) => b.writeUInt8(150, 12)), KEY)).toBeUndefined(); // battery
    expect(decodeTrackFrame(forge((b) => b.writeUInt8(0b100, 13)), KEY)).toBeUndefined(); // unknown flag
  });

  it("nextTrackCounter is strictly increasing and never below the clock (a lost counter cannot reuse a nonce)", () => {
    const t = 1_800_000_000_000;
    expect(nextTrackCounter(undefined, t)).toBe(1_800_000_000);
    expect(nextTrackCounter(1_800_000_000, t)).toBe(1_800_000_001); // two frames in the same second
    expect(nextTrackCounter(5, t)).toBe(1_800_000_000); // persisted counter lost/old: clock floor wins
    expect(() => nextTrackCounter(0xffffffff, t)).toThrow();
  });

  it("uses a distinct ciphertext per counter (nonce is never reused)", () => {
    const a = frame(1).subarray(11, 25);
    const b = frame(2).subarray(11, 25);
    expect(a.equals(b)).toBe(false);
  });

  it("refuses to encode invalid input", () => {
    const enc = (o: Partial<{ senderTag: string; counter: number; point: PositionTrackPoint; key: Buffer }>) =>
      encodeTrackFrame({ key: KEY, senderTag: TAG, counter: 1, point: point(), ...o });
    expect(() => enc({ key: Buffer.alloc(8) })).toThrow();
    expect(() => enc({ senderTag: "zz" })).toThrow();
    expect(() => enc({ counter: -1 })).toThrow();
    expect(() => enc({ counter: 2 ** 32 })).toThrow();
    expect(() => enc({ point: point({ lat: 91 }) })).toThrow();
    expect(() => enc({ point: point({ lon: Number.NaN }) })).toThrow();
    expect(() => enc({ point: point({ batteryPercent: 101 }) })).toThrow();
    expect(() => enc({ point: point({ flags: 0b100 }) })).toThrow(); // unknown flag bit
  });

  it("derives the sender tag from a node id", () => {
    expect(senderTagFromNodeId("AABBCCDDEEFF00112233")).toBe("aabbccddeeff");
    expect(() => senderTagFromNodeId("abc")).toThrow();
    expect(() => senderTagFromNodeId("not-hex-at-all!")).toThrow();
  });

  it("documents the reason a compact radio frame is needed: the JSON Packet envelope alone exceeds the 200-byte LoRa MTU", () => {
    const packet = createPacket({
      type: MessageType.DATA,
      source: "a".repeat(64),
      priority: Priority.MESSAGING,
      payload: { t: frame(1).toString("base64") },
    });
    expect(Buffer.byteLength(encodePacket(packet))).toBeGreaterThan(200);
  });
});

describe("PositionTrackStore", () => {
  const store = (extra: ConstructorParameters<typeof PositionTrackStore>[0] = {}, clock = { t: NOW }) => ({
    s: new PositionTrackStore({ now: () => clock.t, ...extra }),
    clock,
  });
  const frameFor = (tag: string, counter: number, p: PositionTrackPoint = point()) =>
    encodeTrackFrame({ key: KEY, senderTag: tag, counter, point: p });

  it("accumulates a track and reports the latest with its age", () => {
    const { s, clock } = store();
    expect(s.ingest(frame(1, point({ timestamp: NOW - 600_000 })), KEY).accepted).toBe(true);
    expect(s.ingest(frame(2, point({ timestamp: NOW - 300_000, lat: 46.6 })), KEY).accepted).toBe(true);
    expect(s.getTrack(TAG)).toHaveLength(2);
    const latest = s.getLatest(TAG)!;
    expect(latest.point.lat).toBeCloseTo(46.6, 6);
    expect(latest.ageMs).toBe(300_000);
    clock.t += 60_000;
    expect(s.getLatest(TAG)!.ageMs).toBe(360_000);
    expect(s.senders()).toEqual([TAG]);
  });

  it("rejects a replayed or out-of-order counter and keeps the track intact", () => {
    const { s } = store();
    const f2 = frame(2);
    expect(s.ingest(f2, KEY).accepted).toBe(true);
    expect(s.ingest(f2, KEY)).toEqual({ accepted: false, reason: "replay" });
    expect(s.ingest(frame(1), KEY)).toEqual({ accepted: false, reason: "replay" });
    expect(s.getTrack(TAG)).toHaveLength(1);
  });

  it("rejects invalid frames, wrong-key frames and stale points", () => {
    const { s } = store({ maxAgeMs: 3_600_000 });
    expect(s.ingest(Buffer.alloc(5), KEY)).toEqual({ accepted: false, reason: "invalid" });
    expect(s.ingest(frame(1), Buffer.alloc(32, 1))).toEqual({ accepted: false, reason: "invalid" });
    expect(s.ingest(frame(2, point({ timestamp: NOW - 7_200_000 })), KEY)).toEqual({ accepted: false, reason: "stale" });
    expect(s.senders()).toEqual([]);
  });

  it("stale boundary: exactly maxAgeMs is accepted, one second more is not", () => {
    const { s } = store({ maxAgeMs: 3_600_000 });
    expect(s.ingest(frame(1, point({ timestamp: NOW - 3_600_000 })), KEY).accepted).toBe(true);
    expect(s.ingest(frame(2, point({ timestamp: NOW - 3_601_000 })), KEY)).toEqual({ accepted: false, reason: "stale" });
  });

  it("rejects (does not clamp) a far-future timestamp, so it can never be replayed as 'fresh' later", () => {
    const { s, clock } = store();
    const future = frame(7, point({ timestamp: NOW + 30 * 86_400_000 }));
    expect(s.ingest(future, KEY)).toEqual({ accepted: false, reason: "future" });
    expect(s.senders()).toEqual([]);
    // Once real time catches up and then passes the frame's own timestamp by more than maxAgeMs, a
    // recorded copy is dead even for a store that remembers nothing about this sender.
    clock.t += 32 * 86_400_000;
    expect(s.ingest(future, KEY)).toEqual({ accepted: false, reason: "stale" });
    expect(new PositionTrackStore({ now: () => clock.t }).ingest(future, KEY)).toEqual({ accepted: false, reason: "stale" });
  });

  it("tolerates small clock skew and clamps the stored timestamp to now", () => {
    const { s } = store();
    const r = s.ingest(frame(1, point({ timestamp: NOW + 60_000 })), KEY);
    expect(r.accepted && r.point.timestamp).toBe(NOW);
    expect(s.getLatest(TAG)!.ageMs).toBe(0);
  });

  it("keeps the replay floor after the points expire (history expiry must not reopen a replay)", () => {
    const { s, clock } = store({ maxAgeMs: 1_000_000 });
    const f = frame(5, point({ timestamp: NOW }));
    expect(s.ingest(f, KEY).accepted).toBe(true);
    clock.t += 2_000_000;
    expect(s.senders()).toEqual([]); // history gone
    expect(s.ingest(f, KEY).accepted).toBe(false); // replay still rejected (stale or replay, never accepted)
    expect(s.ingest(frame(5, point({ timestamp: clock.t })), KEY)).toEqual({ accepted: false, reason: "replay" }); // floor survived
    expect(s.ingest(frame(6, point({ timestamp: clock.t })), KEY).accepted).toBe(true);
  });

  it("keeps the replay floor when the sender's track is evicted by newer senders", () => {
    const { s } = store({ maxSenders: 1 });
    const f = frame(9);
    expect(s.ingest(f, KEY).accepted).toBe(true);
    expect(s.ingest(frameFor("000000000001", 1), KEY).accepted).toBe(true); // evicts TAG's history
    expect(s.getTrack(TAG)).toEqual([]);
    expect(s.ingest(f, KEY)).toEqual({ accepted: false, reason: "replay" });
  });

  it("rejected frames never advance the floor (a stale/future high-counter frame cannot lock a sender out)", () => {
    const { s } = store({ maxAgeMs: 3_600_000 });
    expect(s.ingest(frame(0xffffffff, point({ timestamp: NOW - 7_200_000 })), KEY).accepted).toBe(false); // stale
    expect(s.ingest(frame(0xfffffffe, point({ timestamp: NOW + 86_400_000 })), KEY).accepted).toBe(false); // future
    expect(s.ingest(frame(1), KEY).accepted).toBe(true);
  });

  it("accepts counter 0 as a first frame; a key holder using counter 0xffffffff locks the sender out (documented limit)", () => {
    const { s } = store();
    expect(s.ingest(frame(0), KEY).accepted).toBe(true);
    expect(s.ingest(frame(0xffffffff), KEY).accepted).toBe(true);
    expect(s.ingest(frame(1), KEY)).toEqual({ accepted: false, reason: "replay" });
  });

  it("keeps the history time-ordered and reports the newest point by time, not by counter", () => {
    const { s } = store();
    s.ingest(frame(1, point({ timestamp: NOW - 100_000, lat: 10 })), KEY);
    s.ingest(frame(2, point({ timestamp: NOW - 500_000, lat: 20 })), KEY); // higher counter, older timestamp
    const track = s.getTrack(TAG);
    expect(track.map((p) => p.lat)).toEqual([20, 10].map((v) => expect.closeTo(v, 6)));
    expect(s.getLatest(TAG)!.point.lat).toBeCloseTo(10, 6);
  });

  it("expires points lazily and forgets an emptied sender's history", () => {
    const { s, clock } = store({ maxAgeMs: 1_000_000 });
    s.ingest(frame(1), KEY);
    clock.t += 500_000;
    expect(s.getTrack(TAG)).toHaveLength(1);
    clock.t += 600_000;
    expect(s.getTrack(TAG)).toEqual([]);
    expect(s.getLatest(TAG)).toBeUndefined();
    expect(s.senders()).toEqual([]);
  });

  it("bounds points per sender, keeping the newest", () => {
    const { s } = store({ maxPointsPerSender: 3 });
    for (let c = 1; c <= 5; c++) s.ingest(frame(c, point({ timestamp: NOW - (10 - c) * 1000, lat: 40 + c })), KEY);
    const track = s.getTrack(TAG);
    expect(track).toHaveLength(3);
    expect(track[0].lat).toBeCloseTo(43, 6);
    expect(track[2].lat).toBeCloseTo(45, 6);
  });

  it("bounds distinct senders; the most recently active survives, the idle oldest is evicted", () => {
    const { s } = store({ maxSenders: 2 });
    const A = "00000000000a", B = "00000000000b", C = "00000000000c";
    s.ingest(frameFor(A, 1), KEY);
    s.ingest(frameFor(B, 1), KEY);
    s.ingest(frameFor(A, 2), KEY); // A is active again → B is now the idle one
    s.ingest(frameFor(C, 1), KEY);
    expect(s.senders().sort()).toEqual([A, C]);
  });

  it("respects trustRank when evicting senders", () => {
    const { s } = store({ maxSenders: 2, trustRank: (tag) => (tag === "00000000000a" ? 5 : 0) });
    s.ingest(frameFor("00000000000a", 1), KEY);
    s.ingest(frameFor("00000000000b", 1), KEY);
    s.ingest(frameFor("00000000000c", 1), KEY);
    expect(s.senders()).toContain("00000000000a");
    expect(s.senders()).toHaveLength(2);
  });

  it("keeps different senders independent (same counter is fine across senders)", () => {
    const { s } = store();
    const other = "112233445566";
    expect(s.ingest(frame(1), KEY).accepted).toBe(true);
    expect(s.ingest(frameFor(other, 1), KEY).accepted).toBe(true);
    expect(s.senders().sort()).toEqual([other, TAG].sort());
  });

  it("returns copies: mutating a returned point never corrupts the store", () => {
    const { s } = store();
    const r = s.ingest(frame(1), KEY);
    if (r.accepted) r.point.lat = 0;
    s.getLatest(TAG)!.point.timestamp = 0;
    s.getTrack(TAG)[0].lon = 0;
    const latest = s.getLatest(TAG)!;
    expect(latest.point.lat).toBeCloseTo(46.5, 6);
    expect(latest.point.lon).toBeCloseTo(11.35, 6);
    expect(latest.point.timestamp).toBe(NOW);
  });

  it("sanitizes nonsensical bounds instead of silently disabling them", () => {
    const { s } = store({ maxSenders: 0, maxPointsPerSender: Number.NaN, maxAgeMs: Number.NaN, maxCounterEntries: -3 });
    expect(s.ingest(frame(1), KEY).accepted).toBe(true);
    expect(s.senders()).toEqual([TAG]); // maxSenders: 0 fell back to the default, not "store nothing but report accepted"
    for (let c = 2; c < 400; c++) s.ingest(frame(c), KEY);
    expect(s.getTrack(TAG).length).toBeLessThanOrEqual(288); // NaN did not remove the per-sender bound
  });
});

describe("PositionTrackStore.getHeardAgeMs", () => {
  it("measures reception time on the local clock, independent of the point's own timestamp", () => {
    let t = 1_000_000_000_000;
    const store = new PositionTrackStore({ now: () => t });
    const key = Buffer.alloc(32, 1);
    const frame = encodeTrackFrame({ key, senderTag: "aabbccddeeff", counter: 1, point: { lat: 1, lon: 2, timestamp: t - 3_600_000, batteryPercent: 50, flags: 0 } });
    expect(store.getHeardAgeMs("aabbccddeeff")).toBeUndefined();
    expect(store.ingest(frame, key).accepted).toBe(true);
    t += 90_000;
    expect(store.getHeardAgeMs("aabbccddeeff")).toBe(90_000);
    expect(store.getLatest("aabbccddeeff")!.ageMs).toBe(3_600_000 + 90_000);
  });
  it("a rejected frame never refreshes it", () => {
    let t = 1_000_000_000_000;
    const store = new PositionTrackStore({ now: () => t });
    const key = Buffer.alloc(32, 1);
    const frame = encodeTrackFrame({ key, senderTag: "aabbccddeeff", counter: 5, point: { lat: 1, lon: 2, timestamp: t, batteryPercent: 50, flags: 0 } });
    store.ingest(frame, key);
    t += 60_000;
    expect(store.ingest(frame, key)).toEqual({ accepted: false, reason: "replay" });
    expect(store.getHeardAgeMs("aabbccddeeff")).toBe(60_000);
  });
});
