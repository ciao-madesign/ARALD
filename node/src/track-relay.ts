import { BoundedFifoMap } from "./bounded-map.js";

export interface TrackRelayLimiterOptions {
  /** Minimum gap between two forwarded frames of the same sender tag. Default 30 s. */
  minIntervalPerTagMs?: number;
  /** Global forwarding budget: at most `budgetFrames` forwards per `budgetWindowMs`. Default 6 per 60 s. */
  budgetFrames?: number;
  budgetWindowMs?: number;
  /** Largest counter increase accepted versus the last forwarded one for the tag. Default 100000 (~28 h of clock-derived counter). */
  maxCounterJump?: number;
  /** Per-tag state older than this (no forward for that long) is forgotten, so a stale or poisoned floor cannot last forever. Default 1 h. */
  idleTtlMs?: number;
  /** A counter is derived from the sender's clock (`nextTrackCounter()`), so one more than this many seconds ahead of the relay's own clock is implausible and not forwarded. Default 600. Skipped while the relay's clock is clearly unset (before 2024). */
  maxCounterAheadS?: number;
  /** Bound on remembered tags. Default 1024. */
  maxTags?: number;
  now?: () => number;
}

export type TrackRelayDecision = { forward: true } | { forward: false; reason: "duplicate" | "too-soon" | "counter-jump" | "implausible" | "budget" };

/** Before this (ms since epoch, early 2024) the relay clock is assumed unset (no RTC) and the plausibility check is skipped. */
const CLOCK_SANE_MS = 1_704_067_200_000;

function pos(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/**
 * Forwarding guard for compact track frames a relay cannot authenticate (it lacks the group key,
 * `docs/beacon.md` decision 7). The tag/counter it reads are *unauthenticated*: this limiter exists
 * to bound the airtime an attacker can make a relay spend, not to prove anything about a frame.
 *  - dedup: a counter ≤ the last forwarded one for that tag is dropped (covers echoes of our own forward);
 *  - per-tag minimum interval: a spoofed tag can't make us forward more than 1 frame/tag/interval;
 *  - counter-jump heuristic: a wildly larger counter would otherwise raise the floor and lock the real sender out
 *    of forwarding (the first frame of an unseen tag is accepted — nothing to compare it with);
 *  - global budget: a fixed cap on forwards per window whatever the tags, so rotating tags can't exceed it either
 *    (and it is separate from, and must never eat into, the SOS airtime reserve).
 * All state is bounded (`BoundedFifoMap`, spec §57).
 */
export class TrackRelayLimiter {
  private readonly last: BoundedFifoMap<string, { counter: number; at: number }>;
  private readonly minIntervalMs: number;
  private readonly budgetFrames: number;
  private readonly budgetWindowMs: number;
  private readonly maxJump: number;
  private readonly idleTtlMs: number;
  private readonly maxAheadS: number;
  private readonly now: () => number;
  private readonly forwardTimes: number[] = [];

  constructor(options: TrackRelayLimiterOptions = {}) {
    this.minIntervalMs = pos(options.minIntervalPerTagMs, 30_000);
    this.budgetFrames = pos(options.budgetFrames, 6);
    this.budgetWindowMs = pos(options.budgetWindowMs, 60_000);
    this.maxJump = pos(options.maxCounterJump, 100_000);
    this.idleTtlMs = pos(options.idleTtlMs, 3_600_000);
    this.maxAheadS = pos(options.maxCounterAheadS, 600);
    this.now = options.now ?? Date.now;
    this.last = new BoundedFifoMap({ maxSize: pos(options.maxTags, 1024) });
  }

  /** Records a frame this node itself originated (or already handled) so an echo of it is dropped as a duplicate, without spending forwarding budget. */
  noteSeen(senderTag: string, counter: number): void {
    const prev = this.last.get(senderTag);
    if (prev && prev.counter >= counter) return;
    this.last.delete(senderTag);
    this.last.set(senderTag, { counter, at: this.now() });
  }

  /** Decides and, if it says forward, records the forward (so call it once per received frame). */
  consider(senderTag: string, counter: number): TrackRelayDecision {
    const now = this.now();
    let prev = this.last.get(senderTag);
    if (prev && now - prev.at >= this.idleTtlMs) {
      this.last.delete(senderTag); // idle too long: forget it, never keep a floor forever
      prev = undefined;
    }
    // The counter is clock-derived, so a counter far ahead of our own clock cannot be genuine — and
    // accepting it would raise the floor and lock the real sender out (first frame included).
    if (now > CLOCK_SANE_MS && counter > Math.floor(now / 1000) + this.maxAheadS) return { forward: false, reason: "implausible" };
    if (prev) {
      if (counter <= prev.counter) return { forward: false, reason: "duplicate" };
      // The allowed jump grows with the time since the last forward (counter ≈ seconds), so a tracker idle for days is not locked out.
      const allowedJump = this.maxJump + Math.floor((now - prev.at) / 1000);
      if (counter - prev.counter > allowedJump) return { forward: false, reason: "counter-jump" };
      if (now - prev.at < this.minIntervalMs) return { forward: false, reason: "too-soon" };
    }
    while (this.forwardTimes.length > 0 && now - this.forwardTimes[0] >= this.budgetWindowMs) this.forwardTimes.shift();
    if (this.forwardTimes.length >= this.budgetFrames) return { forward: false, reason: "budget" };

    this.forwardTimes.push(now);
    this.last.delete(senderTag);
    this.last.set(senderTag, { counter, at: now });
    return { forward: true };
  }
}
