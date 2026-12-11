import { TRACK_FRAME_BYTES } from "../position-track.js";

/**
 * Compact radio frame (Tracker Mode, `docs/beacon.md` decision 7, "A"): a fixed-size frame that
 * travels beside the JSON `Packet` fragments on the same LoRa link, without the JSON envelope
 * (which would turn 33 bytes into 258 — two radio frames).
 *
 * Layout = the 8-byte radio header shape shared by both LoRa drivers, with its `total` field
 * (bytes 6-7, a uint16 BE) set to 0 — a value never valid for a real fragment (`FragmentReassembler`
 * rejects `total <= 0`), so an older driver that doesn't know this frame drops it as malformed
 * instead of misparsing it:
 *   [0] kind (1 = position track)  [1] ttl (hop limit)  [2..5] reserved, must be 0  [6..7] 0x0000
 * followed by the payload (a 33-byte track frame, already authenticated under the group key —
 * this header is NOT: a relay can't verify it, see `track-relay.ts`).
 */
export const COMPACT_FRAME_HEADER_BYTES = 8;
export const COMPACT_KIND_TRACK = 1;
export const COMPACT_FRAME_TRACK_BYTES = COMPACT_FRAME_HEADER_BYTES + TRACK_FRAME_BYTES;
/** Upper bound for the hop limit a sender may request; receivers clamp to their own policy anyway. */
export const COMPACT_MAX_TTL = 8;

export function isCompactFrame(frame: Buffer): boolean {
  return frame.length >= COMPACT_FRAME_HEADER_BYTES && frame.readUInt16BE(6) === 0;
}

export function encodeCompactTrackFrame(trackFrame: Buffer, ttl: number): Buffer {
  if (trackFrame.length !== TRACK_FRAME_BYTES) throw new Error(`compact frame: track frame must be ${TRACK_FRAME_BYTES} bytes`);
  if (!Number.isInteger(ttl) || ttl < 0 || ttl > COMPACT_MAX_TTL) throw new Error(`compact frame: ttl must be an integer 0-${COMPACT_MAX_TTL}`);
  const header = Buffer.alloc(COMPACT_FRAME_HEADER_BYTES);
  header.writeUInt8(COMPACT_KIND_TRACK, 0);
  header.writeUInt8(ttl, 1);
  return Buffer.concat([header, trackFrame]);
}

/** Strict decode: anything not exactly a well-formed compact track frame yields `undefined` (never throws). */
export function decodeCompactTrackFrame(frame: Buffer): { trackFrame: Buffer; ttl: number } | undefined {
  if (frame.length !== COMPACT_FRAME_TRACK_BYTES || !isCompactFrame(frame)) return undefined;
  if (frame.readUInt8(0) !== COMPACT_KIND_TRACK) return undefined;
  if (frame.readUInt32BE(2) !== 0) return undefined;
  const ttl = frame.readUInt8(1);
  if (ttl > COMPACT_MAX_TTL) return undefined;
  return { trackFrame: Buffer.from(frame.subarray(COMPACT_FRAME_HEADER_BYTES)), ttl };
}
