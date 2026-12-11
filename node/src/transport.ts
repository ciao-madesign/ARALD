import type { Packet } from "./packet.js";

export interface PeerAddress {
  host: string;
  port: number;
}

export type PacketHandler = (packet: Packet, fromPeerId: string) => void;
export type PeerConnectedHandler = (peerId: string, address: PeerAddress | undefined) => void;
export type PeerDisconnectedHandler = (peerId: string) => void;

/**
 * Transport abstraction (spec §41). The routing engine and NomadNode depend
 * only on this interface, never on a concrete transport, so BLE/Wi-Fi
 * transports (spec §42-44, roadmap milestone 8/14) can be added later
 * without touching routing logic (spec §16, §67).
 */
export interface Transport {
  readonly id: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Opens a connection to a peer and resolves once the peer's node id is known (handshake complete). */
  connect(address: PeerAddress): Promise<string>;
  send(peerId: string, packet: Packet): Promise<void>;
  onPacket(handler: PacketHandler): void;
  onPeerConnected(handler: PeerConnectedHandler): void;
  onPeerDisconnected(handler: PeerDisconnectedHandler): void;
  /**
   * Optional (Tracker Mode, `transports/compact-frame.ts`): broadcast one fixed-size 33-byte
   * track frame without the JSON `Packet` envelope, no peer connection needed. Only transports
   * with a real compact radio frame (the LoRa serial drivers) implement it — `NomadNode` calls it
   * only when present, so it never depends on a specific transport.
   */
  sendTrackFrame?(trackFrame: Buffer, ttl: number): Promise<void>;
  /** Optional counterpart of `sendTrackFrame()`: called for every well-formed compact frame received (authentication is the caller's job). */
  onTrackFrame?(handler: (trackFrame: Buffer, ttl: number) => void): void;
}
