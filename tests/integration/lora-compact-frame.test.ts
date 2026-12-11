import { once } from "node:events";
import { MockBinding, type MockPortBinding } from "@serialport/binding-mock";
import { SerialPortStream } from "@serialport/stream";
import { afterEach, describe, expect, it } from "vitest";
import { Identity } from "../../node/src/identity.js";
import { MessageType, createPacket } from "../../node/src/packet.js";
import { TRACK_FRAME_BYTES } from "../../node/src/position-track.js";
import { LoraSerialTransport } from "../../node/src/transports/lora-serial.js";
import { LoraSerialSx1262Transport } from "../../node/src/transports/lora-serial-sx1262.js";
import { COMPACT_FRAME_TRACK_BYTES, encodeCompactTrackFrame } from "../../node/src/transports/compact-frame.js";
import { FakeSX127xSerialDevice, linkFakeRadios as link127 } from "../helpers/fake-sx127x-serial-device.js";
import { FakeSX126xSerialDevice, linkFakeRadios as link126 } from "../helpers/fake-sx126x-serial-device.js";

let n = 0;
const track = (fill: number) => {
  const f = Buffer.alloc(TRACK_FRAME_BYTES, fill);
  f[0] = 1;
  return f;
};

type AnyTransport = LoraSerialTransport | LoraSerialSx1262Transport;
interface Rig {
  name: string;
  make(): Promise<{ transport: AnyTransport; nodeId: string; device: { simulateIncomingRadioFrame(b: Buffer): void; onTransmit?: (b: Buffer) => void } }>;
  link(a: unknown, b: unknown): void;
}

async function stream(): Promise<{ stream: SerialPortStream; port: MockPortBinding }> {
  const path = `/dev/mock-compact-${n++}`;
  MockBinding.createPort(path, { record: true });
  const s = new SerialPortStream({ binding: MockBinding, path, baudRate: 57600 });
  await once(s, "open");
  return { stream: s, port: s.port as MockPortBinding };
}

const rigs: Rig[] = [
  {
    name: "SX127x",
    async make() {
      const { stream: s, port } = await stream();
      const device = new FakeSX127xSerialDevice(port);
      const nodeId = Identity.generate().nodeId;
      return { transport: new LoraSerialTransport(nodeId, s, { pollIntervalMs: 5, connectTimeoutMs: 2000 }), nodeId, device };
    },
    link: (a, b) => link127(a as FakeSX127xSerialDevice, b as FakeSX127xSerialDevice),
  },
  {
    name: "SX1262",
    async make() {
      const { stream: s, port } = await stream();
      const device = new FakeSX126xSerialDevice(port);
      const nodeId = Identity.generate().nodeId;
      return { transport: new LoraSerialSx1262Transport(nodeId, s, { pollIntervalMs: 5, connectTimeoutMs: 2000 }), nodeId, device };
    },
    link: (a, b) => link126(a as FakeSX126xSerialDevice, b as FakeSX126xSerialDevice),
  },
];

describe.each(rigs)("compact track frame over the $name driver", (rig) => {
  const transports: AnyTransport[] = [];
  afterEach(async () => {
    await Promise.all(transports.map((t) => t.stop()));
    transports.length = 0;
    MockBinding.reset();
  });

  async function pair() {
    const a = await rig.make();
    const b = await rig.make();
    transports.push(a.transport, b.transport);
    rig.link(a.device, b.device);
    await Promise.all([a.transport.start(), b.transport.start()]);
    return { a, b };
  }

  it("delivers a compact frame with no peer connection, in a single 41-byte radio frame", async () => {
    const { a, b } = await pair();
    const sent: Buffer[] = [];
    const orig = a.device.onTransmit;
    a.device.onTransmit = (bytes) => { sent.push(bytes); orig?.(bytes); };
    const got = new Promise<{ frame: Buffer; ttl: number }>((resolve) => b.transport.onTrackFrame((frame, ttl) => resolve({ frame, ttl })));
    await a.transport.sendTrackFrame(track(5), 2);
    const { frame, ttl } = await got;
    expect(frame.equals(track(5))).toBe(true);
    expect(ttl).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0].length).toBe(COMPACT_FRAME_TRACK_BYTES);
  });

  it("reports every transmitted radio frame's size through onTransmit (duty-cycle accounting)", async () => {
    const { a } = await pair();
    const reported: number[] = [];
    a.transport.onTransmit((bytes) => reported.push(bytes));
    a.transport.onTransmit(() => {
      throw new Error("faulty listener must not break the radio");
    });
    await a.transport.sendTrackFrame(track(3), 1);
    await a.transport.sendTrackFrame(track(4), 1);
    expect(reported).toEqual([COMPACT_FRAME_TRACK_BYTES, COMPACT_FRAME_TRACK_BYTES]);
  });

  it("does not create a peer connection from a compact frame", async () => {
    const { a, b } = await pair();
    let connected = false;
    b.transport.onPeerConnected(() => { connected = true; });
    const got = new Promise<void>((resolve) => b.transport.onTrackFrame(() => resolve()));
    await a.transport.sendTrackFrame(track(1), 1);
    await got;
    await new Promise((r) => setTimeout(r, 30));
    expect(connected).toBe(false);
  });

  it("malformed or hostile compact frames are dropped without crashing, and normal traffic still works afterwards", async () => {
    const { a, b } = await pair();
    let tracks = 0;
    b.transport.onTrackFrame(() => tracks++);
    const good = encodeCompactTrackFrame(track(2), 1);
    const bad: Buffer[] = [
      good.subarray(0, 20),
      Buffer.concat([good, Buffer.alloc(3)]),
      Buffer.from(good.map((v, i) => (i === 0 ? 9 : v))),
      Buffer.from(good.map((v, i) => (i === 4 ? 1 : v))),
      Buffer.from(good.map((v, i) => (i === 1 ? 250 : v))),
      Buffer.alloc(8), // compact marker, empty payload
    ];
    for (const frame of bad) {
      b.device.simulateIncomingRadioFrame(frame);
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(tracks).toBe(0);
    const peerId = await a.transport.connect({ host: "x", port: 0 });
    const received = new Promise<void>((resolve) => b.transport.onPacket((p) => p.type === MessageType.DATA && resolve()));
    await a.transport.send(peerId, createPacket({ type: MessageType.DATA, source: a.nodeId, payload: { ok: true } }));
    await received;
  });

  it("a queued SOS packet is transmitted before a queued track frame", async () => {
    const { a, b } = await pair();
    const peerId = await a.transport.connect({ host: "x", port: 0 });
    const order: string[] = [];
    a.device.onTransmit = (bytes) => {
      order.push(bytes.readUInt16BE(6) === 0 ? "track" : "packet");
      b.device.simulateIncomingRadioFrame(bytes);
    };
    // Fill the radio with a first send so the next two both wait in the queue.
    const first = a.transport.send(peerId, createPacket({ type: MessageType.DATA, source: a.nodeId, payload: { x: 1 } }));
    const trackSend = a.transport.sendTrackFrame(track(3), 1);
    const sos = a.transport.send(peerId, createPacket({ type: MessageType.DATA, source: a.nodeId, payload: { sos: 1 }, priority: 0 }));
    await Promise.all([first, trackSend, sos]);
    expect(order.indexOf("track")).toBe(order.length - 1);
  });

  it("caps pending track frames and rejects invalid arguments", async () => {
    const { a } = await pair();
    await expect(a.transport.sendTrackFrame(Buffer.alloc(5), 1)).rejects.toThrow();
    await expect(a.transport.sendTrackFrame(track(1), 99)).rejects.toThrow();
    const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => a.transport.sendTrackFrame(track(i), 1)));
    expect(results.some((r) => r.status === "rejected" && /queue full/.test(String(r.reason)))).toBe(true);
  });

  it("stop() rejects waiting track frames and frees the pending counter", async () => {
    const { a } = await pair();
    const p = Array.from({ length: 5 }, (_, i) => a.transport.sendTrackFrame(track(i), 1).then(() => "ok", () => "rejected"));
    await a.transport.stop();
    const out = await Promise.all(p);
    expect(out.includes("rejected")).toBe(true);
  });

  it("sendTrackFrame rejects before start() and after stop()", async () => {
    const a = await rig.make();
    transports.push(a.transport);
    await expect(a.transport.sendTrackFrame(track(1), 1)).rejects.toThrow(/not started/);
    await a.transport.start();
    await a.transport.stop();
    await expect(a.transport.sendTrackFrame(track(1), 1)).rejects.toThrow(/not started/);
  });
});

describe("airtime accounting on a failed TX (SX127x)", () => {
  afterEach(() => MockBinding.reset());
  it("a TX that never reports TxDone is still reported through onTransmit (the airtime was spent)", async () => {
    const { stream: s, port } = await stream();
    const device = new FakeSX127xSerialDevice(port);
    (device as unknown as { transmitCurrentFifo: () => void }).transmitCurrentFifo = () => {}; // radio on air, TxDone never arrives
    const transport = new LoraSerialTransport(Identity.generate().nodeId, s, { pollIntervalMs: 5, connectTimeoutMs: 2000, txTimeoutMs: 60 });
    await transport.start();
    const reported: number[] = [];
    transport.onTransmit((bytes) => reported.push(bytes));
    await expect(transport.sendTrackFrame(track(7), 1)).rejects.toThrow(/TxDone/);
    expect(reported).toEqual([COMPACT_FRAME_TRACK_BYTES]);
    await transport.stop();
  });
});
