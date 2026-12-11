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
  const TRACKER_TOKEN = "0123456789abcdef0123456789abcdef";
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
    webUi = new WebUiServer(node, { port: 0, networkPassword: TOKEN, trackerController: withController ? controller : undefined, trackerToken: withController ? TRACKER_TOKEN : undefined, allowServiceCalls: true });
    await webUi.start();
  };
  const call = (method: string, body?: unknown, auth = true, token: string | null = TRACKER_TOKEN) =>
    fetch(`http://127.0.0.1:${webUi!.port}/api/tracker`, {
      method,
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}), ...(token ? { "X-Tracker-Token": token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const position = () => call("POST", { action: "position", lat: 46.5, lon: 11.3 });

  it("constructing without a networkPassword throws", () => {
    const n = new NomadNode();
    expect(() => new WebUiServer(n, { port: 0, trackerController: new TrackerController({ publish: async () => 1 }), trackerToken: TRACKER_TOKEN })).toThrow(/networkPassword/);
    expect(() => new WebUiServer(n, { port: 0, networkPassword: TOKEN, trackerController: new TrackerController({ publish: async () => 1 }), trackerToken: "short" })).toThrow(/trackerToken/);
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "X-Tracker-Token": TRACKER_TOKEN },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "X-Tracker-Token": TRACKER_TOKEN },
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
  it("a guest with the network password but no tracker token cannot read, command or spoof the tracker", async () => {
    await setup();
    for (const token of [null, "wrong-token-wrong-token-1234"]) {
      expect((await call("GET", undefined, true, token)).status).toBe(401);
      expect((await call("POST", { action: "position", lat: 0, lon: 0 }, true, token)).status).toBe(401);
      expect((await call("POST", { action: "stop" }, true, token)).status).toBe(401);
      expect((await call("POST", { action: "start", durationMs: 2 * HOUR_MS }, true, token)).status).toBe(401);
    }
    expect((await (await call("GET")).json()).active).toBe(false);
  });
  it("a guest SOS (no tracker token) does not start the owner's tracker", async () => {
    await setup();
    const res = await fetch(`http://127.0.0.1:${webUi!.port}/api/emergency-beacons`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ message: "help", lat: 46.1, lon: 11.2 }),
    });
    expect(res.status).toBe(200); // l'SOS dell'ospite parte comunque
    expect((await (await call("GET")).json()).active).toBe(false);
  });
  it("/api/pairing shows the tracker token on the node's own machine only, never in the cached shared copy", async () => {
    node = new NomadNode({ positionTrackKey: KEY });
    controller = new TrackerController({ publish: async () => 1 });
    webUi = new WebUiServer(node, { port: 0, allowServiceCalls: true, networkPassword: TOKEN, trackerController: controller, trackerToken: TRACKER_TOKEN, pairingOnLan: true });
    await webUi.start();
    const local = await (await fetch(`http://127.0.0.1:${webUi.port}/api/pairing`)).json();
    expect(local.trackerToken).toBe(TRACKER_TOKEN);
    const forwarded = await (await fetch(`http://127.0.0.1:${webUi.port}/api/pairing`, { headers: { "X-Forwarded-For": "10.0.0.9" } })).json();
    expect(forwarded.trackerToken).toBeUndefined();
    const crossSite = await (await fetch(`http://127.0.0.1:${webUi.port}/api/pairing`, { headers: { Origin: "http://evil.example" } })).json();
    expect(crossSite.trackerToken).toBeUndefined();
  });
  it("CORS preflight allows the X-Tracker-Token header (review regression: the app is cross-origin)", async () => {
    await setup();
    const res = await fetch(`http://127.0.0.1:${webUi!.port}/api/tracker`, {
      method: "OPTIONS",
      headers: { Origin: "capacitor://localhost", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,x-tracker-token,content-type" },
    });
    expect((res.headers.get("access-control-allow-headers") ?? "").toLowerCase()).toContain("x-tracker-token");
  });
  it("401 carries a machine-readable reason; an SOS with a wrong token says trackerStarted:false", async () => {
    await setup();
    const res = await call("GET", undefined, true, "wrong-token-wrong-token-1234");
    expect(res.status).toBe(401);
    expect((await res.json()).reason).toBe("tracker-token");
    const sos = await fetch(`http://127.0.0.1:${webUi!.port}/api/emergency-beacons`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "X-Tracker-Token": "stale-stale-stale-stale-1" },
      body: JSON.stringify({ message: "help", lat: 46.1, lon: 11.2 }),
    });
    expect(sos.status).toBe(200);
    expect((await sos.json()).trackerStarted).toBe(false);
    expect((await (await call("GET")).json()).active).toBe(false);
  });
  it("wrong tokens accumulate in their own counter and lock the address (429), even though the password succeeds each time", async () => {
    node = new NomadNode({ positionTrackKey: KEY });
    controller = new TrackerController({ publish: async () => 1 });
    webUi = new WebUiServer(node, { port: 0, networkPassword: TOKEN, trackerController: controller, trackerToken: TRACKER_TOKEN, authThrottle: { maxFailures: 3, exemptLocal: false } });
    await webUi.start();
    for (let i = 0; i < 3; i++) expect((await call("GET", undefined, true, "wrong-token-wrong-token-1234")).status).toBe(401);
    const locked = await call("GET", undefined, true, TRACKER_TOKEN);
    expect(locked.status).toBe(429);
  });
  it("SOS with the right token reports trackerStarted:true", async () => {
    await setup();
    const sos = await fetch(`http://127.0.0.1:${webUi!.port}/api/emergency-beacons`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "X-Tracker-Token": TRACKER_TOKEN },
      body: JSON.stringify({ message: "help", lat: 46.1, lon: 11.2 }),
    });
    expect((await sos.json()).trackerStarted).toBe(true);
  });
  it("all real radio airtime counts once against the legal cap — own frames, others' traffic, a second radio, even while a publish is pending", async () => {
    let t = 1_800_000_000_000;
    let published = 0;
    let c!: TrackerController;
    const makeController = (extra: () => void) =>
      new TrackerController({
        publish: async () => {
          c.recordRadioTransmit(41); // il driver segnala il frame proprio durante publish: conta una volta nel totale reale
          extra(); // traffico altrui trasmesso mentre l'invio è in coda (es. un SOS a più frammenti): deve contare
          published++;
          return 1;
        },
        session: { airtimeS: 1, dutyCycle: 0.01, normalIntervalMs: 1000 }, // limite legale 36 s/ora, quota tracker 18 s
        airtimeForBytes: () => 1,
        now: () => t,
      });
    c = makeController(() => {
      for (let i = 0; i < 10; i++) c.recordRadioTransmit(100);
    });
    c.pushPosition(46, 11, t);
    c.session.start({ durationMs: 12 * HOUR_MS });
    await c.tick();
    expect(published).toBe(1); // totale reale: 1 (proprio) + 10 (altrui, durante publish) = 11 s
    for (let i = 0; i < 24; i++) c.recordRadioTransmit(100); // 35 s
    t += 250_000;
    c.pushPosition(46, 11, t);
    await c.tick(); // 35 + 1 = 36: ancora nel limite
    expect(published).toBe(2);
    t += 250_000;
    c.pushPosition(46, 11, t);
    await c.tick(); // il totale reale (47 s, di cui 10 durante publish) supera il limite: il tracker cede
    expect(published).toBe(2);
    c.close();
  });
  it("NomadNode re-emits transmitted-frame sizes of its transports as radio:tx", async () => {
    const n = new NomadNode();
    let handler: ((bytes: number) => void) | undefined;
    const seen: Array<[number, string]> = [];
    n.on("radio:tx", (bytes: number, id: string) => seen.push([bytes, id]));
    n.addTransport({
      id: "fake-radio",
      start: async () => {},
      stop: async () => {},
      connect: async () => "x",
      send: async () => {},
      onPacket: () => {},
      onPeerConnected: () => {},
      onPeerDisconnected: () => {},
      onTransmit: (h) => {
        handler = h;
      },
    });
    handler?.(41);
    expect(seen).toEqual([[41, "fake-radio"]]);
    await n.stop();
  });
});
