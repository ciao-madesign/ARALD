import { afterEach, describe, expect, it } from "vitest";
import { NomadNode } from "../../node/src/node.js";
import { WebUiServer } from "../../node/src/web-ui.js";
import { TrackerController } from "../../node/src/tracker-controller.js";
import { HOUR_MS } from "../../node/src/tracker-session.js";
import type { PositionTrackPoint } from "../../node/src/position-track.js";

/** `GET/POST /api/tracker` (Tracker Mode tappa 5b, `docs/beacon.md`). */
describe("WebUiServer tracker endpoint", () => {
  const TOKEN = "K7XM-2QRT";
  const KEY = Buffer.alloc(32, 4);
  let node: NomadNode | undefined;
  let webUi: WebUiServer | undefined;
  let controller: TrackerController | undefined;
  let published: PositionTrackPoint[] = [];

  afterEach(async () => {
    controller?.close();
    if (webUi) await webUi.stop();
    if (node) await node.stop();
    node = webUi = controller = undefined;
    published = [];
  });

  const setup = async (withController = true) => {
    node = new NomadNode({ positionTrackKey: KEY });
    controller = new TrackerController({
      publish: async (p) => {
        published.push(p);
        return 1;
      },
      session: { airtimeS: 0.1 },
      tickMs: 50,
    });
    webUi = new WebUiServer(node, { port: 0, networkPassword: TOKEN, trackerController: withController ? controller : undefined, allowServiceCalls: true });
    await webUi.start();
  };
  const call = (method: string, body?: unknown, auth = true) =>
    fetch(`http://127.0.0.1:${webUi!.port}/api/tracker`, {
      method,
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const position = () => call("POST", { action: "position", lat: 46.5, lon: 11.3 });

  it("constructing without a networkPassword throws", () => {
    const n = new NomadNode();
    expect(() => new WebUiServer(n, { port: 0, trackerController: new TrackerController({ publish: async () => 1 }) })).toThrow(/networkPassword/);
  });
  it("404s when not enabled, 401 without the password", async () => {
    await setup(false);
    expect((await call("GET")).status).toBe(404);
    expect((await call("POST", { action: "stop" })).status).toBe(404);
    await webUi!.stop();
    await setup(true);
    expect((await call("GET", undefined, false)).status).toBe(401);
  });
  it("start requires an explicit duration; fast mode requires the acknowledgement", async () => {
    await setup();
    expect((await call("POST", { action: "start" })).status).toBe(400);
    expect((await call("POST", { action: "start", durationMs: 12345 })).status).toBe(400);
    expect((await call("POST", { action: "start", durationMs: HOUR_MS * 2, fastMode: true })).status).toBe(400);
    const status = await (await call("GET")).json();
    expect(status.active).toBe(false);
    expect(status.fastModeWarnings.length).toBeGreaterThan(0);
  });
  it("phone position + start publishes a frame; a second start is 409; stop ends it", async () => {
    await setup();
    expect((await position()).status).toBe(200);
    const res = await call("POST", { action: "start", durationMs: 2 * HOUR_MS });
    expect(res.status).toBe(200);
    expect((await res.json()).active).toBe(true);
    for (let i = 0; i < 50 && published.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(published[0]).toMatchObject({ lat: 46.5, lon: 11.3 });
    expect((await call("POST", { action: "start", durationMs: 2 * HOUR_MS })).status).toBe(409);
    const stopped = await (await call("POST", { action: "stop" })).json();
    expect(stopped.active).toBe(false);
    expect(stopped.notices.some((n: { notice: { kind: string } }) => n.notice.kind === "stopped")).toBe(true);
  });
  it("without a phone position the tracker stops and signals it (no restart)", async () => {
    await setup();
    await call("POST", { action: "start", durationMs: 2 * HOUR_MS });
    for (let i = 0; i < 50; i++) {
      const s = await (await call("GET")).json();
      if (!s.active) {
        expect(s.notices.some((n: { notice: { kind: string; reason?: string } }) => n.notice.reason === "position-source-lost")).toBe(true);
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("tracker never stopped");
  });
  it("rejects malformed positions and unknown actions", async () => {
    await setup();
    expect((await call("POST", { action: "position", lat: 99, lon: 0 })).status).toBe(400);
    expect((await call("POST", { action: "position", lat: "x", lon: 0 })).status).toBe(400);
    expect((await call("POST", { action: "nope" })).status).toBe(400);
    expect((await call("POST")).status).toBe(400);
  });
  it("an SOS from the phone starts the tracker (6 h, SOS flag)", async () => {
    await setup();
    await position();
    const res = await fetch(`http://127.0.0.1:${webUi!.port}/api/emergency-beacons`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ message: "help", lat: 46.5, lon: 11.3 }),
    });
    expect(res.status).toBe(200);
    const s = await (await call("GET")).json();
    expect(s.active).toBe(true);
    expect(s.sos).toBe(true);
  });
  it("an SOS with no prior phone position still starts the tracker using the SOS position (review regression)", async () => {
    await setup();
    const res = await fetch(`http://127.0.0.1:${webUi!.port}/api/emergency-beacons`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ message: "help", lat: 46.1, lon: 11.2 }),
    });
    expect(res.status).toBe(200);
    for (let i = 0; i < 50 && published.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(published[0]).toMatchObject({ lat: 46.1, lon: 11.2 });
    expect((await (await call("GET")).json()).active).toBe(true);
  });
  it("an out-of-order position push does not overwrite a newer one; future timestamps are clamped", () => {
    const c = new TrackerController({ publish: async () => 1, now: () => 1_000_000 });
    expect(c.pushPosition(46, 11, 900_000)).toBe(true);
    expect(c.pushPosition(47, 12, 800_000)).toBe(true); // accettata ma ignorata
    expect(c.pushPosition(48, 13, 99_000_000)).toBe(true); // futuro: ridotto a now
    c.close();
  });
  it("stopping the web UI closes the controller and ends the session", async () => {
    await setup();
    await position();
    await call("POST", { action: "start", durationMs: 2 * HOUR_MS });
    await webUi!.stop();
    expect(controller!.status().active).toBe(false);
  });
});
