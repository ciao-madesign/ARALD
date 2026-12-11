import { describe, expect, it } from "vitest";
import { loraAirtimeS } from "../../node/src/lora-airtime.js";
import { loraTimeOnAir } from "../../tools/scenario-model/model.js";
import { COMPACT_FRAME_TRACK_BYTES } from "../../node/src/transports/compact-frame.js";
import { TrackFlags, TRACK_BATTERY_UNKNOWN, type PositionTrackPoint } from "../../node/src/position-track.js";
import {
  FAST_MODE_WARNINGS,
  HOUR_MS,
  TRACKER_MAX_DURATION_MS,
  TRACKER_SOS_DURATION_MS,
  TrackerRunner,
  TrackerSession,
  type PositionSource,
} from "../../node/src/tracker-session.js";

const clock = (start = 1_800_000_000_000) => {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
};
const A_SF7 = loraAirtimeS(COMPACT_FRAME_TRACK_BYTES, 7);
const A_SF12 = loraAirtimeS(COMPACT_FRAME_TRACK_BYTES, 12);
const mk = (c: ReturnType<typeof clock>, extra: Record<string, unknown> = {}) =>
  new TrackerSession({ now: c.now, airtimeS: A_SF7, dutyCycle: 0.01, ...extra });

describe("loraAirtimeS", () => {
  it("matches the scenario-model formula on a grid (the two copies must not drift)", () => {
    for (const sf of [7, 8, 9, 10, 11, 12] as const) for (const bytes of [1, 20, 41, 100, 222]) expect(loraAirtimeS(bytes, sf)).toBeCloseTo(loraTimeOnAir(bytes, sf), 12);
  });
});

describe("TrackerSession — consent and duration", () => {
  it("requires a valid duration", () => {
    const s = mk(clock());
    expect(s.start({ durationMs: 0 })).toEqual({ ok: false, reason: "invalid-duration" });
    expect(s.start({ durationMs: NaN })).toEqual({ ok: false, reason: "invalid-duration" });
    expect(s.start({ durationMs: TRACKER_MAX_DURATION_MS + 1 })).toEqual({ ok: false, reason: "invalid-duration" });
    expect(s.start({ durationMs: 1000 })).toEqual({ ok: false, reason: "invalid-duration" });
    expect(s.isActive).toBe(false);
  });
  it("starts, announces it, refuses a second start, and stops by itself at the horizon", () => {
    const c = clock();
    const s = mk(c);
    expect(s.start({ durationMs: 2 * HOUR_MS })).toEqual({ ok: true });
    expect(s.drainNotices()).toEqual([{ kind: "started", endsAt: c.now() + 2 * HOUR_MS, fastMode: false, sos: false }]);
    expect(s.start({ durationMs: HOUR_MS })).toEqual({ ok: false, reason: "already-active" });
    c.advance(2 * HOUR_MS);
    expect(s.tick()).toEqual({ action: "stopped", reason: "expired" });
    expect(s.drainNotices()).toEqual([{ kind: "stopped", reason: "expired" }]);
    expect(s.isActive).toBe(false);
    expect(s.tick()).toEqual({ action: "idle" });
  });
  it("manual stop is announced and idempotent", () => {
    const s = mk(clock());
    s.start({ durationMs: HOUR_MS });
    s.drainNotices();
    s.stop();
    s.stop();
    expect(s.drainNotices()).toEqual([{ kind: "stopped", reason: "manual" }]);
  });
  it("a SOS starts a normal-frequency session with the SOS flag, never the fast mode", () => {
    const c = clock();
    const s = mk(c);
    s.startFromSos();
    expect(s.isActive && !s.isFastMode).toBe(true);
    expect(s.endsAtMs).toBe(c.now() + TRACKER_SOS_DURATION_MS);
    expect(s.tick()).toEqual({ action: "send", flags: TrackFlags.SOS });
  });
  it("a SOS during an active session raises the flag and says so, once", () => {
    const s = mk(clock());
    s.start({ durationMs: HOUR_MS });
    s.drainNotices();
    s.startFromSos();
    s.startFromSos();
    expect(s.drainNotices()).toEqual([{ kind: "sos-joined" }]);
    expect(s.flags & TrackFlags.SOS).toBe(TrackFlags.SOS);
  });
  it("rejects invalid construction", () => {
    expect(() => new TrackerSession({ airtimeS: 0, dutyCycle: 0.01 })).toThrow();
    expect(() => new TrackerSession({ airtimeS: 1, dutyCycle: 0 })).toThrow();
    expect(() => new TrackerSession({ airtimeS: 1, dutyCycle: 2 })).toThrow();
  });
});

describe("TrackerSession — frequency", () => {
  it("normal mode sends immediately, then every 5 minutes", () => {
    const c = clock();
    const s = mk(c);
    s.start({ durationMs: 2 * HOUR_MS });
    expect(s.tick()).toMatchObject({ action: "send" });
    s.markSent();
    c.advance(299_000);
    expect(s.tick()).toEqual({ action: "wait" });
    c.advance(1000);
    expect(s.tick()).toMatchObject({ action: "send" });
  });
  it("where the SF cannot sustain 5 minutes, the effective interval is longer and the user is told, once", () => {
    const c = clock();
    const s = mk(c, { airtimeS: A_SF12 });
    expect(s.effectiveIntervalMs).toBeGreaterThan(420_000); // ~428 s with a 50% SOS reserve
    s.start({ durationMs: 2 * HOUR_MS });
    s.drainNotices();
    s.tick();
    s.markSent();
    c.advance(310_000);
    expect(s.tick()).toEqual({ action: "wait" });
    s.tick();
    const notes = s.drainNotices().filter((n) => n.kind === "interval-limited");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ requestedMs: 300_000 });
  });
  it("fast mode needs the warning acknowledged, then runs at the fast interval", () => {
    const c = clock();
    const s = mk(c);
    expect(FAST_MODE_WARNINGS.length).toBeGreaterThan(0);
    expect(s.start({ durationMs: HOUR_MS, fastMode: true })).toEqual({ ok: false, reason: "fast-mode-not-acknowledged" });
    expect(s.start({ durationMs: HOUR_MS, fastMode: true, acknowledgedFastModeWarnings: false })).toEqual({ ok: false, reason: "fast-mode-not-acknowledged" });
    expect(s.start({ durationMs: HOUR_MS, fastMode: true, acknowledgedFastModeWarnings: true })).toEqual({ ok: true });
    expect(s.isFastMode).toBe(true);
    expect(s.flags & TrackFlags.FAST_MODE).toBe(TrackFlags.FAST_MODE);
    s.tick();
    s.markSent();
    c.advance(59_000);
    expect(s.tick()).toEqual({ action: "wait" });
    c.advance(1000);
    expect(s.tick()).toMatchObject({ action: "send", flags: TrackFlags.FAST_MODE });
  });
  it("fast mode at a high SF is limited to the sustainable interval, with a notice", () => {
    const s = mk(clock(), { airtimeS: A_SF12 });
    s.start({ durationMs: HOUR_MS, fastMode: true, acknowledgedFastModeWarnings: true });
    s.drainNotices();
    s.tick();
    const n = s.drainNotices().find((x) => x.kind === "interval-limited");
    expect(n).toMatchObject({ requestedMs: 60_000 });
    expect((n as { effectiveMs: number }).effectiveMs).toBeGreaterThan(400_000);
  });
});

describe("TrackerSession — duty-cycle budget and SOS reserve", () => {
  it("never lets the tracker spend the SOS reserve: sends stop at the cap", () => {
    const c = clock();
    const s = mk(c, { airtimeS: A_SF12, normalIntervalMs: 1000, sosReserve: 0.5 }); // cap = 0.01*3600*0.5 = 18 s
    s.start({ durationMs: 12 * HOUR_MS });
    let sent = 0;
    for (let i = 0; i < 100; i++) {
      c.advance(500_000);
      c.advance(-500_000 + 430_000); // keep beyond the steady-state minimum interval
      if (s.tick().action === "send") {
        s.markSent();
        sent++;
      }
      if (c.now() > 1_800_000_000_000 + HOUR_MS - 1) break;
    }
    expect(sent * A_SF12).toBeLessThanOrEqual(18 + 1e-9);
    expect(sent).toBeGreaterThan(0);
  });
  it("airtime spent elsewhere (SOS, forwarding) reduces the tracker's room", () => {
    const c = clock();
    const s = mk(c, { airtimeS: 1, dutyCycle: 0.01, normalIntervalMs: 1000, sosReserve: 0.5 }); // cap 18 s
    s.start({ durationMs: HOUR_MS });
    s.recordOtherAirtime(17.5); // dentro la riserva SOS: la quota del tracker non si riduce (niente doppio conteggio)
    expect(s.tick()).toMatchObject({ action: "send" });
    s.recordOtherAirtime(36); // oltre il limite legale complessivo: il tracker cede
    expect(s.tick()).toEqual({ action: "wait" });
  });
  it("in fast mode an exhausted budget falls back to normal frequency and says so — never silently", () => {
    const c = clock();
    const s = mk(c, { airtimeS: 1, dutyCycle: 0.01, sosReserve: 0.5 });
    s.start({ durationMs: HOUR_MS, fastMode: true, acknowledgedFastModeWarnings: true });
    s.drainNotices();
    s.recordOtherAirtime(36);
    expect(s.tick()).toEqual({ action: "wait" });
    expect(s.isFastMode).toBe(false);
    expect(s.drainNotices()).toContainEqual({ kind: "fast-mode-suspended" });
    expect(s.flags & TrackFlags.FAST_MODE).toBe(0);
  });
  it("spent airtime leaves the window after an hour", () => {
    const c = clock();
    const s = mk(c, { airtimeS: 1, normalIntervalMs: 1000 });
    s.start({ durationMs: 12 * HOUR_MS });
    s.recordOtherAirtime(36);
    expect(s.tick()).toEqual({ action: "wait" });
    c.advance(HOUR_MS + 61_000);
    expect(s.tick()).toMatchObject({ action: "send" });
  });
  it("no duty-cycle limit (dutyCycle 1) means no budget wall", () => {
    const s = mk(clock(), { airtimeS: 1, dutyCycle: 1 });
    s.start({ durationMs: HOUR_MS });
    s.recordOtherAirtime(1e6);
    expect(s.tick()).toMatchObject({ action: "send" });
  });
});

describe("TrackerRunner", () => {
  const fresh = (c: ReturnType<typeof clock>) => async () => ({ lat: 46.5, lon: 11.3, timestamp: c.now() - 1000 });
  const setup = (c: ReturnType<typeof clock>, source: PositionSource, extra: Record<string, unknown> = {}) => {
    const session = mk(c, extra.session as object | undefined);
    const sent: PositionTrackPoint[] = [];
    const runner = new TrackerRunner({
      session,
      source,
      publish: async (p) => {
        sent.push(p);
      },
      now: c.now,
      ...(extra.runner as object | undefined),
    });
    session.start({ durationMs: 6 * HOUR_MS });
    return { session, sent, runner };
  };

  it("publishes the position with the session's flags and an unknown battery by default", async () => {
    const c = clock();
    const { sent, runner, session } = setup(c, { getPosition: fresh(c) });
    session.startFromSos();
    expect(await runner.tick()).toMatchObject({ action: "send" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ lat: 46.5, lon: 11.3, batteryPercent: TRACK_BATTERY_UNKNOWN, flags: TrackFlags.SOS });
    expect(await runner.tick()).toEqual({ action: "wait" }); // sent, now waiting for the interval
  });

  it("when the position source is lost the tracker stops, signals it, and does not restart by itself", async () => {
    const c = clock();
    const { session, runner, sent } = setup(c, { getPosition: async () => undefined });
    session.drainNotices();
    expect(await runner.tick()).toEqual({ action: "stopped", reason: "position-source-lost" });
    expect(session.isActive).toBe(false);
    expect(session.drainNotices()).toEqual([{ kind: "stopped", reason: "position-source-lost" }]);
    c.advance(10 * 60_000);
    expect(await runner.tick()).toEqual({ action: "idle" });
    expect(sent).toHaveLength(0);
  });

  it("a throwing source and a stale position both count as lost", async () => {
    const c = clock();
    expect((await setup(c, { getPosition: async () => { throw new Error("ble down"); } }).runner.tick()).action).toBe("stopped");
    const c2 = clock();
    const stale = setup(c2, { getPosition: async () => ({ lat: 1, lon: 2, timestamp: c2.now() - 10 * 60_000 }) });
    expect((await stale.runner.tick()).action).toBe("stopped");
  });

  it("a non-finite position is never published", async () => {
    const c = clock();
    const { runner, sent } = setup(c, { getPosition: async () => ({ lat: NaN, lon: 1, timestamp: c.now() }) });
    expect((await runner.tick()).action).toBe("stopped");
    expect(sent).toHaveLength(0);
  });

  it("lostAfterFailures tolerates transient misses and resets on success", async () => {
    const c = clock();
    let calls = 0;
    const { runner, session } = setup(c, {
      getPosition: async () => (++calls === 1 ? undefined : { lat: 1, lon: 2, timestamp: c.now() }),
    }, { runner: { lostAfterFailures: 2 } });
    expect(await runner.tick()).toEqual({ action: "wait" });
    expect(session.isActive).toBe(true);
    expect((await runner.tick()).action).toBe("send");
  });

  it("a failed transmission is neither 'source lost' nor spent airtime", async () => {
    const c = clock();
    const session = mk(c);
    session.start({ durationMs: HOUR_MS });
    let attempts = 0;
    const runner = new TrackerRunner({
      session,
      source: { getPosition: fresh(c) },
      publish: async () => {
        if (++attempts === 1) throw new Error("queue full");
      },
      now: c.now,
    });
    expect(await runner.tick()).toEqual({ action: "wait" });
    expect(session.isActive).toBe(true);
    expect((await runner.tick()).action).toBe("send"); // immediately retried: lastSentAt never advanced
  });

  it("never runs two overlapping ticks", async () => {
    const c = clock();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    const { runner } = setup(c, {
      getPosition: async () => {
        reads++;
        await gate;
        return { lat: 1, lon: 2, timestamp: c.now() };
      },
    });
    const first = runner.tick();
    const second = await runner.tick();
    expect(second).toEqual({ action: "wait" });
    release();
    await first;
    expect(reads).toBe(1);
  });

  it("reports the battery only when it is a valid percentage", async () => {
    const c = clock();
    const session = mk(c);
    session.start({ durationMs: HOUR_MS });
    const sent: PositionTrackPoint[] = [];
    const runner = new TrackerRunner({ session, source: { getPosition: fresh(c) }, publish: async (p) => void sent.push(p), getBatteryPercent: () => 250, now: c.now });
    await runner.tick();
    expect(sent[0].batteryPercent).toBe(TRACK_BATTERY_UNKNOWN);
  });
});

describe("review regressions", () => {
  const fresh = (c: ReturnType<typeof clock>) => async () => ({ lat: 46.5, lon: 11.3, timestamp: c.now() - 1000 });
  const build = (c: ReturnType<typeof clock>, source: PositionSource, publish: (p: PositionTrackPoint) => Promise<unknown>, runnerExtra: object = {}) => {
    const session = mk(c);
    const runner = new TrackerRunner({ session, source, publish, now: c.now, ...runnerExtra });
    return { session, runner };
  };

  it("a position source that never answers times out and counts as lost (no permanent block)", async () => {
    const c = clock();
    const { session, runner } = build(c, { getPosition: () => new Promise(() => {}) }, async () => 1, { sourceTimeoutMs: 20 });
    session.start({ durationMs: HOUR_MS });
    expect(await runner.tick()).toEqual({ action: "stopped", reason: "position-source-lost" });
    expect(session.isActive).toBe(false);
  });
  it("a stop during the position read means nothing is published", async () => {
    const c = clock();
    let published = 0;
    let release!: () => void;
    const source: PositionSource = { getPosition: () => new Promise((r) => (release = () => r({ lat: 46, lon: 11, timestamp: c.now() }))) };
    const { session, runner } = build(c, source, async () => {
      published++;
      return 1;
    });
    session.start({ durationMs: HOUR_MS });
    const pending = runner.tick();
    session.stop("manual");
    release();
    expect((await pending).action).toBe("idle");
    expect(published).toBe(0);
  });
  it("an SOS arriving during the read is included in the frame flags", async () => {
    const c = clock();
    const sent: PositionTrackPoint[] = [];
    let release!: () => void;
    const source: PositionSource = { getPosition: () => new Promise((r) => (release = () => r({ lat: 46, lon: 11, timestamp: c.now() }))) };
    const { session, runner } = build(c, source, async (p) => {
      sent.push(p);
      return 1;
    });
    session.start({ durationMs: HOUR_MS });
    const pending = runner.tick();
    session.startFromSos();
    release();
    await pending;
    expect(sent[0].flags & TrackFlags.SOS).toBe(TrackFlags.SOS);
  });
  it("a publish that reached zero transports is a failure: no markSent, one send-failing notice", async () => {
    const c = clock();
    const { session, runner } = build(c, { getPosition: fresh(c) }, async () => 0);
    session.start({ durationMs: HOUR_MS });
    session.drainNotices();
    expect(await runner.tick()).toEqual({ action: "wait" });
    expect(await runner.tick()).toEqual({ action: "wait" });
    expect(session.drainNotices().filter((n) => n.kind === "send-failing")).toHaveLength(1);
    expect(session.tick()).toMatchObject({ action: "send" }); // nessun airtime addebitato né lastSentAt
  });
  it("a publish that throws is a failure too, and out-of-range coordinates count as a bad reading", async () => {
    const c = clock();
    const a = build(c, { getPosition: fresh(c) }, async () => {
      throw new Error("no key");
    });
    a.session.start({ durationMs: HOUR_MS });
    a.session.drainNotices();
    expect(await a.runner.tick()).toEqual({ action: "wait" });
    expect(a.session.drainNotices()).toContainEqual({ kind: "send-failing" });
    const b = build(c, { getPosition: async () => ({ lat: 123, lon: 11, timestamp: c.now() }) }, async () => 1);
    b.session.start({ durationMs: HOUR_MS });
    expect(await b.runner.tick()).toEqual({ action: "stopped", reason: "position-source-lost" });
  });
  it("a future-dated position is a bad reading (not clamped silently)", async () => {
    const c = clock();
    const { session, runner } = build(c, { getPosition: async () => ({ lat: 46, lon: 11, timestamp: c.now() + 10 * 60_000 }) }, async () => 1);
    session.start({ durationMs: HOUR_MS });
    expect(await runner.tick()).toEqual({ action: "stopped", reason: "position-source-lost" });
  });
  it("normal mode warns once when the budget is exhausted", () => {
    const c = clock();
    const s = mk(c, { airtimeS: 1, normalIntervalMs: 1000 });
    s.start({ durationMs: 2 * HOUR_MS });
    s.drainNotices();
    s.recordOtherAirtime(36);
    s.tick();
    s.tick();
    expect(s.drainNotices().filter((n) => n.kind === "budget-exhausted")).toHaveLength(1);
  });
  it("refuses to start when a single frame never fits the tracker's quota", () => {
    const s = new TrackerSession({ now: clock().now, airtimeS: A_SF12, dutyCycle: 0.001 });
    expect(s.isSustainable).toBe(false);
    expect(s.start({ durationMs: HOUR_MS })).toEqual({ ok: false, reason: "unsustainable" });
  });
  it("an SOS while active extends the session and forces an immediate send", () => {
    const c = clock();
    const s = mk(c);
    s.start({ durationMs: 2 * HOUR_MS });
    s.markSent();
    c.advance(1000);
    expect(s.tick()).toEqual({ action: "wait" });
    c.advance(5 * 60_000);
    s.startFromSos();
    expect(s.endsAtMs).toBeGreaterThanOrEqual(c.now() + TRACKER_SOS_DURATION_MS);
    c.advance(-5 * 60_000 + 1);
    expect(s.tick()).toMatchObject({ action: "send", flags: expect.any(Number) });
  });
  it("hostile giant 'other airtime' is clamped to one window, not a permanent lock", () => {
    const c = clock();
    const s = mk(c, { airtimeS: 1, normalIntervalMs: 1000 });
    s.start({ durationMs: 12 * HOUR_MS });
    s.recordOtherAirtime(1e12);
    expect(s.tick()).toEqual({ action: "wait" });
    c.advance(HOUR_MS + 61_000);
    expect(s.tick()).toMatchObject({ action: "send" });
  });
  it("an expired but unticked session is replaced with an 'expired' notice; NaN intervals fall back to defaults", () => {
    const c = clock();
    const s = new TrackerSession({ now: c.now, airtimeS: A_SF7, dutyCycle: 0.01, normalIntervalMs: NaN, fastIntervalMs: NaN });
    s.start({ durationMs: 60_000 });
    s.drainNotices();
    c.advance(61_000);
    expect(s.start({ durationMs: HOUR_MS })).toEqual({ ok: true });
    expect(s.drainNotices()[0]).toEqual({ kind: "stopped", reason: "expired" });
    expect(s.effectiveIntervalMs).toBe(300_000);
  });
  it("radioAirtimeIncludesOwn: the legal cap is checked on the recorded total only, own frames not added twice", () => {
    const c = clock();
    const s = mk(c, { airtimeS: 1, normalIntervalMs: 1000, radioAirtimeIncludesOwn: true }); // limite legale 36 s
    s.start({ durationMs: 12 * HOUR_MS });
    s.recordOtherAirtime(35); // totale reale, tracker compreso
    s.tick();
    s.markSent(); // addebito proprio (quota): non si somma al totale reale
    c.advance(250_000);
    expect(s.tick()).toMatchObject({ action: "send" }); // 35 + 1 = 36
    const t = mk(clock(), { airtimeS: 1, normalIntervalMs: 1000 }); // default: altrui + proprio
    t.start({ durationMs: 12 * HOUR_MS });
    t.recordOtherAirtime(35);
    t.tick();
    t.markSent();
    expect(t.tick()).toEqual({ action: "wait" });
  });
});
