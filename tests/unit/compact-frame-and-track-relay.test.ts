import { describe, expect, it } from "vitest";
import { COMPACT_FRAME_TRACK_BYTES, COMPACT_MAX_TTL, decodeCompactTrackFrame, encodeCompactTrackFrame, isCompactFrame } from "../../node/src/transports/compact-frame.js";
import { TRACK_FRAME_BYTES, peekTrackFrameHeader } from "../../node/src/position-track.js";
import { TrackRelayLimiter } from "../../node/src/track-relay.js";

const track = Buffer.alloc(TRACK_FRAME_BYTES, 7);
track.writeUInt8(1, 0);

describe("compact radio frame", () => {
  it("round-trips and has the 41-byte size used by the airtime model", () => {
    const f = encodeCompactTrackFrame(track, 2);
    expect(f.length).toBe(COMPACT_FRAME_TRACK_BYTES);
    expect(COMPACT_FRAME_TRACK_BYTES).toBe(41);
    expect(isCompactFrame(f)).toBe(true);
    expect(decodeCompactTrackFrame(f)).toEqual({ trackFrame: track, ttl: 2 });
  });
  it("is never mistaken for a JSON fragment: total field is 0", () => {
    expect(encodeCompactTrackFrame(track, 1).readUInt16BE(6)).toBe(0);
  });
  it("rejects bad encode inputs", () => {
    expect(() => encodeCompactTrackFrame(Buffer.alloc(10), 1)).toThrow();
    expect(() => encodeCompactTrackFrame(track, -1)).toThrow();
    expect(() => encodeCompactTrackFrame(track, COMPACT_MAX_TTL + 1)).toThrow();
    expect(() => encodeCompactTrackFrame(track, 1.5)).toThrow();
  });
  it("strict decode: wrong length/kind/reserved/ttl yield undefined, never throw", () => {
    const good = encodeCompactTrackFrame(track, 1);
    expect(decodeCompactTrackFrame(good.subarray(0, 40))).toBeUndefined();
    expect(decodeCompactTrackFrame(Buffer.concat([good, Buffer.alloc(1)]))).toBeUndefined();
    const kind = Buffer.from(good); kind[0] = 9;
    expect(decodeCompactTrackFrame(kind)).toBeUndefined();
    const reserved = Buffer.from(good); reserved[3] = 1;
    expect(decodeCompactTrackFrame(reserved)).toBeUndefined();
    const ttl = Buffer.from(good); ttl[1] = 200;
    expect(decodeCompactTrackFrame(ttl)).toBeUndefined();
    const notCompact = Buffer.from(good); notCompact.writeUInt16BE(1, 6);
    expect(isCompactFrame(notCompact)).toBe(false);
    expect(decodeCompactTrackFrame(Buffer.alloc(0))).toBeUndefined();
  });
  it("peekTrackFrameHeader reads tag and counter without a key", () => {
    const f = Buffer.alloc(TRACK_FRAME_BYTES);
    f[0] = 1; Buffer.from("aabbccddeeff", "hex").copy(f, 1); f.writeUInt32BE(1234, 7);
    expect(peekTrackFrameHeader(f)).toEqual({ senderTag: "aabbccddeeff", counter: 1234 });
    f[0] = 2;
    expect(peekTrackFrameHeader(f)).toBeUndefined();
    expect(peekTrackFrameHeader(Buffer.alloc(5))).toBeUndefined();
  });
});

describe("TrackRelayLimiter", () => {
  const mk = (extra = {}) => {
    let t = 1_000_000;
    const limiter = new TrackRelayLimiter({ minIntervalPerTagMs: 1000, budgetFrames: 3, budgetWindowMs: 10_000, maxCounterJump: 100, ...extra, now: () => t });
    return { limiter, advance: (ms: number) => (t += ms) };
  };
  it("forwards a new frame, drops duplicates and older counters", () => {
    const { limiter, advance } = mk();
    expect(limiter.consider("a", 10).forward).toBe(true);
    advance(2000);
    expect(limiter.consider("a", 10)).toEqual({ forward: false, reason: "duplicate" });
    expect(limiter.consider("a", 9)).toEqual({ forward: false, reason: "duplicate" });
    expect(limiter.consider("a", 11).forward).toBe(true);
  });
  it("per-tag minimum interval", () => {
    const { limiter, advance } = mk();
    limiter.consider("a", 1);
    advance(500);
    expect(limiter.consider("a", 2)).toEqual({ forward: false, reason: "too-soon" });
    advance(600);
    expect(limiter.consider("a", 2).forward).toBe(true);
  });
  it("counter jump beyond the heuristic is not forwarded and does not raise the floor", () => {
    const { limiter, advance } = mk();
    limiter.consider("a", 1);
    advance(2000);
    expect(limiter.consider("a", 1_000_000)).toEqual({ forward: false, reason: "counter-jump" });
    expect(limiter.consider("a", 2).forward).toBe(true);
  });
  it("global budget caps forwards even with rotating tags, then recovers", () => {
    const { limiter, advance } = mk();
    for (let i = 0; i < 3; i++) expect(limiter.consider(`t${i}`, 1).forward).toBe(true);
    expect(limiter.consider("t9", 1)).toEqual({ forward: false, reason: "budget" });
    advance(10_001);
    expect(limiter.consider("t9", 1).forward).toBe(true);
  });
  it("noteSeen makes an echo of an own frame a duplicate without spending budget", () => {
    const { limiter } = mk({ budgetFrames: 1 });
    limiter.noteSeen("me", 5);
    expect(limiter.consider("me", 5)).toEqual({ forward: false, reason: "duplicate" });
    expect(limiter.consider("other", 1).forward).toBe(true);
  });
  it("remembered tags are bounded", () => {
    const { limiter, advance } = mk({ maxTags: 2, budgetFrames: 100 });
    limiter.consider("a", 1); limiter.consider("b", 1); limiter.consider("c", 1);
    advance(2000);
    // "a" was evicted: it is treated as new again instead of a duplicate
    expect(limiter.consider("a", 1).forward).toBe(true);
  });
  it("ignores invalid options", () => {
    const limiter = new TrackRelayLimiter({ budgetFrames: NaN, maxTags: -1, minIntervalPerTagMs: 0 });
    expect(limiter.consider("a", 1).forward).toBe(true);
  });
});

describe("TrackRelayLimiter — lockout resistance (review findings)", () => {
  const NOW = 1_800_000_000_000; // 2027, sane clock
  const mk = (extra = {}) => {
    let t = NOW;
    return { limiter: new TrackRelayLimiter({ minIntervalPerTagMs: 1000, maxCounterJump: 100, idleTtlMs: 3_600_000, maxCounterAheadS: 600, ...extra, now: () => t }), advance: (ms: number) => (t += ms) };
  };
  const nowS = NOW / 1000;
  it("a first frame with an implausibly large counter is not forwarded and cannot poison the floor", () => {
    const { limiter } = mk();
    expect(limiter.consider("a", 0xffffffff)).toEqual({ forward: false, reason: "implausible" });
    expect(limiter.consider("a", nowS).forward).toBe(true);
  });
  it("a counter slightly ahead of our clock is still accepted (clock skew)", () => {
    expect(mk().limiter.consider("a", nowS + 300).forward).toBe(true);
  });
  it("a tracker idle for days is not locked out by the jump limit or a stale floor", () => {
    const { limiter, advance } = mk();
    limiter.consider("a", nowS);
    advance(48 * 3600 * 1000);
    expect(limiter.consider("a", nowS + 48 * 3600).forward).toBe(true);
  });
  it("the allowed jump still bounds a sudden leap on an active tag", () => {
    const { limiter, advance } = mk();
    limiter.consider("a", nowS);
    advance(2000);
    expect(limiter.consider("a", nowS + 500)).toEqual({ forward: false, reason: "counter-jump" });
  });
  it("an idle-expired floor is forgotten", () => {
    const { limiter, advance } = mk();
    limiter.consider("a", nowS + 100);
    advance(3_600_001);
    expect(limiter.consider("a", nowS + 3700).forward).toBe(true);
  });
  it("skips the plausibility check while the relay clock is unset", () => {
    const limiter = new TrackRelayLimiter({ now: () => 5_000 });
    expect(limiter.consider("a", 1_800_000_000).forward).toBe(true);
  });
});
