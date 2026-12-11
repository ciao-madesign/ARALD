import { afterEach, describe, expect, it } from "vitest";
import { NomadNode } from "../../node/src/node.js";
import { TRACK_BATTERY_UNKNOWN, TrackFlags, encodeTrackFrame } from "../../node/src/position-track.js";
import { WebUiServer } from "../../node/src/web-ui.js";

/** `GET /api/position-tracks` (`WebUiOptions.exposePositionTracks`, Tracker Mode tappa 4, `docs/beacon.md`). */
describe("WebUiServer position tracks endpoint", () => {
  const TOKEN = "K7XM-2QRT";
  const KEY = Buffer.alloc(32, 4);
  let node: NomadNode | undefined;
  let webUi: WebUiServer | undefined;

  afterEach(async () => {
    if (webUi) await webUi.stop();
    if (node) await node.stop();
    node = undefined;
    webUi = undefined;
  });

  const get = (headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) =>
    fetch(`http://127.0.0.1:${webUi!.port}/api/position-tracks`, { headers });

  const ingest = (tag: string, counter: number, over: Partial<{ lat: number; lon: number; timestamp: number; batteryPercent: number; flags: number }> = {}) =>
    node!.positionTracks.ingest(
      encodeTrackFrame({ key: KEY, senderTag: tag, counter, point: { lat: 46.5, lon: 11.3, timestamp: Date.now(), batteryPercent: 80, flags: 0, ...over } }),
      KEY,
    );

  it("constructing with exposePositionTracks but no networkPassword throws", () => {
    const n = new NomadNode();
    expect(() => new WebUiServer(n, { port: 0, exposePositionTracks: true })).toThrow(/networkPassword/);
  });

  it("404s when not exposed, even with a password and a key", async () => {
    node = new NomadNode({ positionTrackKey: KEY });
    webUi = new WebUiServer(node, { port: 0, allowServiceCalls: true, networkPassword: TOKEN });
    await webUi.start();
    expect((await get()).status).toBe(404);
  });

  it("requires the network password; empty list when nothing was received", async () => {
    node = new NomadNode({ positionTrackKey: KEY });
    webUi = new WebUiServer(node, { port: 0, exposePositionTracks: true, networkPassword: TOKEN });
    await webUi.start();
    expect((await get({})).status).toBe(401);
    expect((await get({ Authorization: "Bearer wrong" })).status).toBe(401);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("lists latest point, age, battery/flags and the path, most recently seen first", async () => {
    node = new NomadNode({ positionTrackKey: KEY });
    webUi = new WebUiServer(node, { port: 0, exposePositionTracks: true, networkPassword: TOKEN });
    await webUi.start();
    const now = Date.now();
    ingest("aabbccddeeff", 1, { timestamp: now - 600_000, lat: 46.0, lon: 11.0 });
    ingest("aabbccddeeff", 2, { timestamp: now - 300_000, lat: 46.1, lon: 11.1, flags: TrackFlags.FAST_MODE });
    await new Promise((r) => setTimeout(r, 15)); // distinct reception times: ordering follows "heard"
    ingest("112233445566", 1, { timestamp: now - 10_000, batteryPercent: TRACK_BATTERY_UNKNOWN, flags: TrackFlags.SOS });

    const body = await (await get()).json();
    expect(body.map((t: { senderTag: string }) => t.senderTag)).toEqual(["112233445566", "aabbccddeeff"]);
    const [fresh, older] = body;
    expect(fresh.latest.sos).toBe(true);
    expect(fresh.latest.batteryPercent).toBeNull();
    expect(fresh.latest.ageMs).toBeGreaterThanOrEqual(10_000);
    expect(older.latest).toMatchObject({ lat: 46.1, lon: 11.1, batteryPercent: 80, sos: false, fastMode: true });
    expect(older.latest.ageMs).toBeGreaterThanOrEqual(300_000);
    expect(older.points.map((p: { lat: number }) => p.lat)).toEqual([46.0, 46.1]);
    expect(Object.keys(older.points[0]).sort()).toEqual(["lat", "lon", "timestamp"]);
  });

  it("a node without positionTrackKey serves an empty list (frames it only relays are never stored)", async () => {
    node = new NomadNode();
    webUi = new WebUiServer(node, { port: 0, exposePositionTracks: true, networkPassword: TOKEN });
    await webUi.start();
    expect(await (await get()).json()).toEqual([]);
  });

  it("caps the points per track in the response but reports the full count", async () => {
    node = new NomadNode({ positionTrackKey: KEY });
    webUi = new WebUiServer(node, { port: 0, exposePositionTracks: true, networkPassword: TOKEN });
    await webUi.start();
    const now = Date.now();
    for (let i = 1; i <= 150; i++) ingest("aabbccddeeff", i, { timestamp: now - (151 - i) * 1000 });
    const [track] = await (await get()).json();
    expect(track.pointCount).toBe(150);
    expect(track.points).toHaveLength(100);
    expect(track.points[99].timestamp).toBeGreaterThan(track.points[0].timestamp); // newest 100, oldest first
  });

  it("'heard' age follows this node's clock, not the tracker's: a point stamped slightly in the future is still 'heard' now, and ordering uses reception", async () => {
    node = new NomadNode({ positionTrackKey: KEY });
    webUi = new WebUiServer(node, { port: 0, exposePositionTracks: true, networkPassword: TOKEN });
    await webUi.start();
    const now = Date.now();
    ingest("aabbccddeeff", 1, { timestamp: now - 3_600_000 }); // stale-looking timestamp but heard first...
    await new Promise((r) => setTimeout(r, 15));
    ingest("112233445566", 1, { timestamp: now - 7_200_000 }); // ...older timestamp, heard last
    const body = await (await get()).json();
    expect(body.map((t: { senderTag: string }) => t.senderTag)).toEqual(["112233445566", "aabbccddeeff"]);
    expect(body[0].heardAgeMs).toBeLessThan(5_000);
    expect(body[0].latest.ageMs).toBeGreaterThanOrEqual(7_200_000);
  });
});
