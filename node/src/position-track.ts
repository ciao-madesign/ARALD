import { createCipheriv, createDecipheriv } from "node:crypto";
import { BoundedFifoMap } from "./bounded-map.js";

/**
 * Tracker Mode (`docs/beacon.md`, "Tracker Mode — specifica"): compact, group-key-authenticated
 * position frames. Pure codec + local store, **no wiring into `NomadNode` yet** — how a frame
 * travels on the wire (JSON `Packet` vs a compact radio frame) is an open decision, see
 * `docs/next-steps.md`.
 *
 * Wire layout (33 bytes, fixed):
 *
 *   header (11, authenticated, also the AEAD nonce): version(1) | senderTag(6) | counter(4, BE)
 *   ciphertext (14): lat int32 BE (1e-7 deg) | lon int32 BE (1e-7 deg) | timestamp uint32 BE (s)
 *                    | battery uint8 (0-100, 255 unknown) | flags uint8
 *   tag (8): AES-256-CCM authentication tag
 *
 * **Why CCM and not GCM**: a GCM tag truncated to 64 bits has explicit usage restrictions
 * (NIST SP 800-38D) — CCM defines 8-byte tags natively (NIST SP 800-38C), and Node supports it.
 *
 * **Authenticity is group-level only** (explicit decision, `docs/beacon.md` decision 1): anyone
 * holding the group key can produce a valid frame for any `senderTag`, including a huge
 * `counter` that locks the real sender out of this store. An outsider without the key can do
 * neither. The public SOS stays Ed25519-signed and is not this module's concern.
 */

export const TRACK_VERSION = 1;
const SENDER_TAG_BYTES = 6;
const HEADER_BYTES = 1 + SENDER_TAG_BYTES + 4;
const PLAINTEXT_BYTES = 14;
const TAG_BYTES = 8;
const NONCE_BYTES = 13; // CCM maximum: header (11) zero-padded — the header is unique per (senderTag, counter)
export const TRACK_FRAME_BYTES = HEADER_BYTES + PLAINTEXT_BYTES + TAG_BYTES;
export const TRACK_KEY_BYTES = 32;
export const TRACK_BATTERY_UNKNOWN = 255;
const COORD_SCALE = 1e7;

/** Bit flags carried in the frame. Unknown bits are rejected on decode (never silently ignored). */
export const TrackFlags = { SOS: 0b01, FAST_MODE: 0b10 } as const;
const KNOWN_FLAGS_MASK = TrackFlags.SOS | TrackFlags.FAST_MODE;

export interface PositionTrackPoint {
  lat: number;
  lon: number;
  /** Milliseconds since epoch (transmitted with 1-second resolution). */
  timestamp: number;
  /** 0-100, or `TRACK_BATTERY_UNKNOWN`. */
  batteryPercent: number;
  flags: number;
}

export interface DecodedTrackFrame {
  /** First 6 bytes of the sender's node id (hex, 12 chars) — a group-level claim, see file header. */
  senderTag: string;
  counter: number;
  point: PositionTrackPoint;
}

/** The compact sender tag derived from a full node id (hex public key). */
export function senderTagFromNodeId(nodeId: string): string {
  if (!/^[0-9a-f]+$/i.test(nodeId) || nodeId.length < SENDER_TAG_BYTES * 2) {
    throw new Error("position-track: nodeId must be hex with at least 12 characters");
  }
  return nodeId.slice(0, SENDER_TAG_BYTES * 2).toLowerCase();
}

function assertKey(key: Buffer): void {
  if (key.length !== TRACK_KEY_BYTES) throw new Error("position-track: key must be exactly 32 bytes");
}

function validPoint(p: PositionTrackPoint): boolean {
  return (
    Number.isFinite(p.lat) && p.lat >= -90 && p.lat <= 90 &&
    Number.isFinite(p.lon) && p.lon >= -180 && p.lon <= 180 &&
    Number.isFinite(p.timestamp) && p.timestamp >= 0 && Math.floor(p.timestamp / 1000) <= 0xffffffff &&
    Number.isInteger(p.batteryPercent) &&
    ((p.batteryPercent >= 0 && p.batteryPercent <= 100) || p.batteryPercent === TRACK_BATTERY_UNKNOWN) &&
    Number.isInteger(p.flags) && p.flags >= 0 && (p.flags & ~KNOWN_FLAGS_MASK) === 0
  );
}

/**
 * Next counter for a sender: strictly greater than `previous`, and never below the current
 * Unix time in seconds. The clock floor means a sender that **lost its persisted counter**
 * (reboot, reinstall) still moves past anything it sent before, as long as its clock is sane.
 *
 * **Counter uniqueness is a confidentiality requirement, not only a liveness one**: the counter
 * is half of the CCM nonce, and CCM is CTR-based — reusing a (key, senderTag, counter) triple
 * leaks the XOR of the two plaintexts (positions). Persist the last counter anyway; this helper
 * is the safety net, not a substitute. Throws if the counter space (uint32) is exhausted.
 */
export function nextTrackCounter(previous: number | undefined, nowMs: number): number {
  const floor = Math.floor(nowMs / 1000);
  const next = Math.max(previous === undefined ? 0 : previous + 1, floor);
  if (!Number.isInteger(next) || next > 0xffffffff) throw new Error("position-track: counter space exhausted");
  return next;
}

/**
 * Encodes and encrypts one frame. `counter` MUST be strictly increasing per (key, senderTag)
 * and never reused — it is half of the AEAD nonce (see `nextTrackCounter()` for why reuse
 * leaks positions, not just breaks ordering). The caller (the Card firmware / phone app) is
 * responsible for persisting it across restarts.
 */
export function encodeTrackFrame(options: { key: Buffer; senderTag: string; counter: number; point: PositionTrackPoint }): Buffer {
  const { key, senderTag, counter, point } = options;
  assertKey(key);
  if (!/^[0-9a-f]{12}$/.test(senderTag)) throw new Error("position-track: senderTag must be 12 lowercase hex chars");
  if (!Number.isInteger(counter) || counter < 0 || counter > 0xffffffff) throw new Error("position-track: counter must be a uint32");
  if (!validPoint(point)) throw new Error("position-track: invalid point");

  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(TRACK_VERSION, 0);
  Buffer.from(senderTag, "hex").copy(header, 1);
  header.writeUInt32BE(counter, 1 + SENDER_TAG_BYTES);

  const plain = Buffer.alloc(PLAINTEXT_BYTES);
  plain.writeInt32BE(Math.round(point.lat * COORD_SCALE), 0);
  plain.writeInt32BE(Math.round(point.lon * COORD_SCALE), 4);
  plain.writeUInt32BE(Math.floor(point.timestamp / 1000), 8);
  plain.writeUInt8(point.batteryPercent, 12);
  plain.writeUInt8(point.flags, 13);

  const nonce = Buffer.concat([header, Buffer.alloc(NONCE_BYTES - HEADER_BYTES)]);
  const cipher = createCipheriv("aes-256-ccm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(header, { plaintextLength: plain.length });
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([header, ciphertext, cipher.getAuthTag()]);
}

/**
 * Reads the *unauthenticated* header of a frame (version, sender tag, counter) without any key —
 * what a relay without the group key can see. Never trust the result for anything but cheap
 * dedup/rate-limit bookkeeping: only `decodeTrackFrame()` under the key authenticates it.
 */
export function peekTrackFrameHeader(frame: Buffer): { senderTag: string; counter: number } | undefined {
  if (frame.length !== TRACK_FRAME_BYTES || frame.readUInt8(0) !== TRACK_VERSION) return undefined;
  return { senderTag: frame.subarray(1, 1 + SENDER_TAG_BYTES).toString("hex"), counter: frame.readUInt32BE(1 + SENDER_TAG_BYTES) };
}

/**
 * Authenticates, decrypts and validates a frame. Returns `undefined` for **anything** that is
 * not exactly a valid frame under `key` (wrong length/version/tag, out-of-range values,
 * unknown flag bits) — never throws on hostile input, same posture as every network-fed parser
 * here (`CLAUDE.md`).
 */
export function decodeTrackFrame(frame: Buffer, key: Buffer): DecodedTrackFrame | undefined {
  if (!Buffer.isBuffer(frame) || frame.length !== TRACK_FRAME_BYTES) return undefined;
  if (!Buffer.isBuffer(key) || key.length !== TRACK_KEY_BYTES) return undefined;
  if (frame.readUInt8(0) !== TRACK_VERSION) return undefined;

  const header = frame.subarray(0, HEADER_BYTES);
  const ciphertext = frame.subarray(HEADER_BYTES, HEADER_BYTES + PLAINTEXT_BYTES);
  const tag = frame.subarray(HEADER_BYTES + PLAINTEXT_BYTES);

  let plain: Buffer;
  try {
    const nonce = Buffer.concat([header, Buffer.alloc(NONCE_BYTES - HEADER_BYTES)]);
    const decipher = createDecipheriv("aes-256-ccm", key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    decipher.setAAD(header, { plaintextLength: ciphertext.length });
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return undefined; // authentication failure (tampering / wrong key)
  }

  const point: PositionTrackPoint = {
    lat: plain.readInt32BE(0) / COORD_SCALE,
    lon: plain.readInt32BE(4) / COORD_SCALE,
    timestamp: plain.readUInt32BE(8) * 1000,
    batteryPercent: plain.readUInt8(12),
    flags: plain.readUInt8(13),
  };
  if (!validPoint(point)) return undefined;
  return {
    senderTag: header.subarray(1, 1 + SENDER_TAG_BYTES).toString("hex"),
    counter: header.readUInt32BE(1 + SENDER_TAG_BYTES),
    point,
  };
}

// ---------------------------------------------------------------------------------------------

export interface PositionTrackStoreOptions {
  /** Distinct senders whose points are kept at once (spec §57). */
  maxSenders?: number;
  /** Points kept per sender (default 288 = 24 h at one point per 5 min). */
  maxPointsPerSender?: number;
  /**
   * A point older than this (by its own timestamp) is rejected on arrival and lazily dropped on
   * access — this is also the **bound on the replay window**: a recorded frame cannot be
   * replayed once its own timestamp is older than this, whatever the stores remember.
   */
  maxAgeMs?: number;
  /**
   * Largest accepted clock lead of a frame over this node's clock (default 5 min). A frame
   * further in the future is **rejected**, not clamped: clamping would make a far-future
   * timestamp look fresh forever and defeat `maxAgeMs` as the replay bound.
   */
  maxFutureSkewMs?: number;
  /** Replay floors (`senderTag -> last accepted counter`) remembered, independent of the point history (default 4096). */
  maxCounterEntries?: number;
  /** Ranks a sender tag for eviction (higher = evicted later), same convention as every bounded map here. */
  trustRank?: (senderTag: string) => number;
  /** Injectable clock for tests. */
  now?: () => number;
}

export type TrackIngestResult =
  | { accepted: true; senderTag: string; point: PositionTrackPoint }
  | { accepted: false; reason: "invalid" | "replay" | "stale" | "future" };

const DEFAULT_MAX_SENDERS = 256;
const DEFAULT_MAX_POINTS = 288;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_MAX_COUNTER_ENTRIES = 4096;

/** A usable positive integer option, else the default — never NaN/negative/zero silently disabling a bound. */
function boundOption(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/**
 * Local, bounded track history per sender, fed by authenticated frames. Unlike
 * `LocationRegistry` (single latest position by explicit decision) this *does* accumulate —
 * Tracker Mode is consent-gated and time-boxed at the source (`docs/beacon.md` decision 3), and
 * the history expires lazily here with the same horizon (`maxAgeMs`).
 *
 * **Anti-replay state is separate from the history**: the replay floor (`lastCounter`) lives in
 * its own bounded map, so neither a point-history eviction nor lazy expiry of the last point
 * reopens a replay. Two independent guards bound what remains: the floor map's own size, and
 * `maxAgeMs` on the frame's timestamp (a replay older than that is rejected whatever is
 * remembered). Same accepted limit as `SeenCache`: a floor evicted *and* a frame still inside
 * `maxAgeMs` can be replayed once.
 */
export class PositionTrackStore {
  private readonly tracks: BoundedFifoMap<string, PositionTrackPoint[]>;
  private readonly floors: BoundedFifoMap<string, number>;
  /** Local reception time of the last accepted frame per sender — the *receiver's* clock, unlike the point's own (sender-clock) timestamp. */
  private readonly heard: BoundedFifoMap<string, number>;
  private readonly maxPoints: number;
  private readonly maxAgeMs: number;
  private readonly maxFutureSkewMs: number;
  private readonly now: () => number;

  constructor(options: PositionTrackStoreOptions = {}) {
    this.maxPoints = boundOption(options.maxPointsPerSender, DEFAULT_MAX_POINTS);
    this.maxAgeMs = options.maxAgeMs !== undefined && Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0 ? options.maxAgeMs : DEFAULT_MAX_AGE_MS;
    this.maxFutureSkewMs = options.maxFutureSkewMs !== undefined && Number.isFinite(options.maxFutureSkewMs) && options.maxFutureSkewMs >= 0 ? options.maxFutureSkewMs : DEFAULT_MAX_FUTURE_SKEW_MS;
    this.now = options.now ?? Date.now;
    const trustRank = options.trustRank;
    const evictionScore = trustRank ? (senderTag: string) => trustRank(senderTag) : undefined;
    this.tracks = new BoundedFifoMap({ maxSize: boundOption(options.maxSenders, DEFAULT_MAX_SENDERS), evictionScore });
    this.floors = new BoundedFifoMap({ maxSize: boundOption(options.maxCounterEntries, DEFAULT_MAX_COUNTER_ENTRIES), evictionScore });
    this.heard = new BoundedFifoMap({ maxSize: boundOption(options.maxSenders, DEFAULT_MAX_SENDERS), evictionScore });
  }

  /** Decodes `frame` under `key` and, if valid, fresh, in-window and not a replay, adds it to that sender's track. */
  ingest(frame: Buffer, key: Buffer): TrackIngestResult {
    const decoded = decodeTrackFrame(frame, key);
    if (!decoded) return { accepted: false, reason: "invalid" };

    const now = this.now();
    const { senderTag, counter } = decoded;
    const timestamp = decoded.point.timestamp;
    if (timestamp - now > this.maxFutureSkewMs) return { accepted: false, reason: "future" };
    if (now - timestamp > this.maxAgeMs) return { accepted: false, reason: "stale" };

    const floor = this.floors.get(senderTag);
    if (floor !== undefined && counter <= floor) return { accepted: false, reason: "replay" };

    // Only a fully accepted frame advances the floor (a rejected one must never lock a sender out).
    // Delete-then-set refreshes insertion order so an active sender is evicted last.
    this.floors.delete(senderTag);
    this.floors.set(senderTag, counter);

    const point: PositionTrackPoint = { ...decoded.point, timestamp: Math.min(timestamp, now) };
    const points = this.tracks.get(senderTag) ?? [];
    points.push(point);
    points.sort((a, b) => a.timestamp - b.timestamp); // time-ordered history, newest last, whatever the counter order
    while (points.length > this.maxPoints) points.shift();
    this.tracks.delete(senderTag);
    this.tracks.set(senderTag, points);
    this.heard.delete(senderTag);
    this.heard.set(senderTag, now);
    return { accepted: true, senderTag, point: { ...point } };
  }

  private pruned(senderTag: string): PositionTrackPoint[] | undefined {
    const points = this.tracks.get(senderTag);
    if (!points) return undefined;
    const cutoff = this.now() - this.maxAgeMs;
    const kept = points.filter((p) => p.timestamp >= cutoff);
    if (kept.length === 0) {
      this.tracks.delete(senderTag); // history only: the replay floor in `floors` is deliberately kept
      return undefined;
    }
    if (kept.length !== points.length) this.tracks.set(senderTag, kept);
    return kept;
  }

  /** The non-expired points for `senderTag`, oldest first (copies — mutating them never touches the store). */
  getTrack(senderTag: string): PositionTrackPoint[] {
    return (this.pruned(senderTag) ?? []).map((p) => ({ ...p }));
  }

  /** The newest (by time) non-expired point for `senderTag`, with how long ago it was seen ("visto X minuti fa"). */
  getLatest(senderTag: string): { point: PositionTrackPoint; ageMs: number } | undefined {
    const points = this.pruned(senderTag);
    const point = points?.[points.length - 1];
    return point ? { point: { ...point }, ageMs: Math.max(0, this.now() - point.timestamp) } : undefined;
  }

  /** How long ago (local clock) the last accepted frame from `senderTag` arrived — what "visto X minuti fa" should mean; immune to a wrong clock on the tracker. */
  getHeardAgeMs(senderTag: string): number | undefined {
    const at = this.heard.get(senderTag);
    return at === undefined ? undefined : Math.max(0, this.now() - at);
  }

  /** Every sender tag with at least one non-expired point (expired ones are dropped as part of this call). */
  senders(): string[] {
    return [...this.tracks.keys()].filter((tag) => this.pruned(tag) !== undefined);
  }
}
