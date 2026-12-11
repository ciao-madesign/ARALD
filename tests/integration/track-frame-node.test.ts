import { describe, expect, it } from "vitest";
import { NomadNode } from "../../node/src/node.js";
import { TrackFlags, encodeTrackFrame, senderTagFromNodeId, TRACK_FRAME_BYTES, type PositionTrackPoint } from "../../node/src/position-track.js";
import type { Transport } from "../../node/src/transport.js";

const KEY = Buffer.alloc(32, 9);
const OTHER_KEY = Buffer.alloc(32, 10);
const TAG = "aabbccddeeff";

/** Minimal in-test transport with the optional compact-frame methods; no real radio. */
class FakeTrackTransport implements Transport {
  readonly id: string;
  readonly sent: Array<{ frame: Buffer; ttl: number }> = [];
  private handler?: (frame: Buffer, ttl: number) => void;
  constructor(id = "fake-track") { this.id = id; }
  async start() {}
  async stop() {}
  async connect(): Promise<string> { throw new Error("n/a"); }
  async send() {}
  onPacket() {}
  onPeerConnected() {}
  onPeerDisconnected() {}
  async sendTrackFrame(frame: Buffer, ttl: number) { this.sent.push({ frame, ttl }); }
  onTrackFrame(handler: (frame: Buffer, ttl: number) => void) { this.handler = handler; }
  inject(frame: Buffer, ttl: number) { this.handler?.(frame, ttl); }
}

const point = (over: Partial<PositionTrackPoint> = {}): PositionTrackPoint => ({ lat: 46.5, lon: 11.3, timestamp: Date.now(), batteryPercent: 80, flags: 0, ...over });
const frame = (counter: number, key = KEY, tag = TAG) => encodeTrackFrame({ key, senderTag: tag, counter, point: point() });
const node = (extra: ConstructorParameters<typeof NomadNode>[0] = {}) => {
  const n = new NomadNode(extra);
  const t = new FakeTrackTransport();
  n.addTransport(t);
  return { n, t };
};
const NO_INTERVAL = { minIntervalPerTagMs: 1 };

describe("NomadNode compact track frames", () => {
  it("with the key: stores the point, emits track:received, forwards with ttl-1", () => {
    const { n, t } = node({ positionTrackKey: KEY });
    const events: unknown[] = [];
    n.on("track:received", (tag, p) => events.push([tag, p]));
    t.inject(frame(100), 2);
    expect(n.positionTracks.getTrack(TAG)).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].ttl).toBe(1);
  });

  it("with the key: a frame under another key is neither stored nor forwarded", () => {
    const { n, t } = node({ positionTrackKey: KEY });
    t.inject(frame(100, OTHER_KEY), 3);
    expect(n.positionTracks.senders()).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
  });

  it("with the key: a replayed counter is not forwarded twice", () => {
    const { t } = node({ positionTrackKey: KEY, trackRelay: NO_INTERVAL });
    const f = frame(100);
    t.inject(f, 3);
    t.inject(f, 3);
    expect(t.sent).toHaveLength(1);
  });

  it("without the key: forwards blindly and stores nothing", () => {
    const { n, t } = node();
    t.inject(frame(100), 3);
    expect(t.sent).toHaveLength(1);
    expect(n.positionTracks.senders()).toHaveLength(0);
  });

  it("ttl 0 is not forwarded; ttl is clamped to maxTrackHops (default 3)", () => {
    const { t } = node();
    t.inject(frame(1), 0);
    expect(t.sent).toHaveLength(0);
    t.inject(frame(2, KEY, "112233445566"), 8);
    expect(t.sent[0].ttl).toBe(2);
  });

  it("maxTrackHops 0 disables forwarding while still storing", () => {
    const { n, t } = node({ positionTrackKey: KEY, maxTrackHops: 0 });
    t.inject(frame(1), 5);
    expect(n.positionTracks.getTrack(TAG)).toHaveLength(1);
    expect(t.sent).toHaveLength(0);
  });

  it("a flood of frames with rotating tags cannot exceed the global forwarding budget", () => {
    const { t } = node({ trackRelay: { budgetFrames: 4, budgetWindowMs: 60_000 } });
    for (let i = 0; i < 200; i++) t.inject(frame(1, KEY, i.toString(16).padStart(12, "0")), 3);
    expect(t.sent).toHaveLength(4);
  });

  it("one spoofed tag cannot make a relay forward more than once per interval", () => {
    const { t } = node();
    for (let c = 1; c <= 50; c++) t.inject(frame(c), 3);
    expect(t.sent).toHaveLength(1);
  });

  it("a relay switched off does not forward", () => {
    const { t } = node({ relayPolicy: { mode: "off" } });
    t.inject(frame(1), 3);
    expect(t.sent).toHaveLength(0);
  });

  it("malformed frames of any size are ignored without throwing", () => {
    const { t } = node({ positionTrackKey: KEY });
    for (const len of [0, 1, 10, TRACK_FRAME_BYTES - 1, TRACK_FRAME_BYTES, TRACK_FRAME_BYTES + 1, 200]) {
      expect(() => t.inject(Buffer.alloc(len, 0xff), 3)).not.toThrow();
      expect(() => t.inject(Buffer.alloc(len, 0), 3)).not.toThrow();
    }
    expect(t.sent).toHaveLength(0);
  });

  it("rejects a positionTrackKey that is not 32 bytes", () => {
    expect(() => new NomadNode({ positionTrackKey: Buffer.alloc(16) })).toThrow(/32 bytes/);
  });

  it("publishPositionTrack broadcasts a decodable frame with strictly increasing counters and its echo is not forwarded", async () => {
    const { n, t } = node({ positionTrackKey: KEY });
    expect(await n.publishPositionTrack(point({ flags: TrackFlags.SOS }), 2)).toBe(1);
    await n.publishPositionTrack(point());
    expect(t.sent).toHaveLength(2);
    const tag = senderTagFromNodeId(n.nodeId);
    const peek = (f: Buffer) => f.readUInt32BE(7);
    expect(peek(t.sent[1].frame)).toBeGreaterThan(peek(t.sent[0].frame));
    expect(t.sent[0].frame.subarray(1, 7).toString("hex")).toBe(tag);
    t.sent.length = 0;
    t.inject(frame(1, KEY, tag), 3); // counter below own last: duplicate for the relay limiter
    expect(t.sent).toHaveLength(0);
  });

  it("publishPositionTrack requires a key", async () => {
    const { n } = node();
    await expect(n.publishPositionTrack(point())).rejects.toThrow(/positionTrackKey/);
  });

  it("a transport that fails to send does not break forwarding on the others or throw", async () => {
    const { n, t } = node({ positionTrackKey: KEY });
    const bad = new FakeTrackTransport("bad");
    bad.sendTrackFrame = async () => { throw new Error("queue full"); };
    n.addTransport(bad);
    expect(() => t.inject(frame(1), 3)).not.toThrow();
    expect(t.sent).toHaveLength(1);
    expect(await n.publishPositionTrack(point())).toBe(1);
  });

  it("publishPositionTrack rejects an invalid ttl without consuming a counter", async () => {
    const { n, t } = node({ positionTrackKey: KEY });
    await expect(n.publishPositionTrack(point(), 99)).rejects.toThrow(/ttl/);
    await expect(n.publishPositionTrack(point(), 1.5)).rejects.toThrow(/ttl/);
    expect(t.sent).toHaveLength(0);
  });

  it("a node with no transport able to send compact frames spends no forwarding budget", () => {
    const n = new NomadNode({ trackRelay: { budgetFrames: 1 } });
    const plain = new FakeTrackTransport("plain");
    (plain as { sendTrackFrame?: unknown }).sendTrackFrame = undefined;
    n.addTransport(plain);
    plain.inject(frame(1), 3);
    const t2 = new FakeTrackTransport("later");
    n.addTransport(t2);
    t2.inject(frame(2, KEY, "112233445566"), 3);
    expect(t2.sent).toHaveLength(1);
  });
});
