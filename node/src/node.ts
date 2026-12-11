import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { Identity } from "./identity.js";
import { PeerTable } from "./peer.js";
import { MessageType, Priority, createPacket, type Packet } from "./packet.js";
import {
  ChunkAssembler,
  ContentStore,
  chunkCountForSize,
  compressForTransfer,
  computeContentId,
  contentSigningPayload,
  decodeStoredContent,
  verifyContentSignature,
  type ContentMetadata,
} from "./content.js";
import { RemoteCatalog } from "./catalog.js";
import { BoundedFifoMap } from "./bounded-map.js";
import { SeenCache, decideForward } from "./routing.js";
import { PositionTrackStore, TRACK_KEY_BYTES, encodeTrackFrame, nextTrackCounter, peekTrackFrameHeader, senderTagFromNodeId, type PositionTrackPoint } from "./position-track.js";
import { COMPACT_MAX_TTL } from "./transports/compact-frame.js";
import { TrackRelayLimiter, type TrackRelayLimiterOptions } from "./track-relay.js";
import { PendingDeliveryQueue } from "./store-and-forward.js";
import { RateLimiter } from "./rate-limit.js";
import { TrustLevel, TrustManager, meetsTrustLevel, trustRank } from "./trust.js";
import { RelayPolicy, type RelayPolicyOptions } from "./relay-policy.js";
import {
  EncryptionIdentity,
  MAX_DEVICE_CLASS_LENGTH,
  decryptFromPeer,
  encryptForPeer,
  isValidDeviceClass,
  signIdentityAnnouncement,
  verifyIdentityAnnouncement,
  type EncryptedPayload,
  type IdentityAnnouncement,
} from "./encryption.js";
import { PeerDirectory } from "./peer-directory.js";
import { MessageHistory, MAX_MESSAGE_TEXT_LENGTH } from "./message-history.js";
import {
  PublicChannels,
  channelContentName,
  parseChannelFromContentName,
  isValidChannelName,
  extractChannelMessagePayload,
  type ChannelMessage,
} from "./public-channels.js";
import {
  Groups,
  extractGroupInvite,
  verifyGroupMessage,
  decryptGroupMessage,
  signGroupMessage,
  generateGroupId,
  generateGroupKey,
  type GroupInfo,
  type GroupMessage,
  type GroupMessagePacketPayload,
} from "./groups.js";
import { LocationRegistry, extractLocationReport, type LocationReportPayload } from "./location-registry.js";
import { Drops, DROP_CONTENT_NAME, MAX_DROP_LABEL_LENGTH, extractDropPayload, type Drop, type DropPayload, type DropKind } from "./drops.js";
import {
  RelayRegistry,
  extractRelayTelemetry,
  extractRelayCommand,
  verifySignedRelayCommandSubmission,
  type RelayEntry,
  type RelayStaticFields,
  type RelayTelemetryPayload,
  type RelayCommandPayload,
} from "./relay-registry.js";
import {
  EmergencyBeacons,
  EMERGENCY_BEACON_CONTENT_NAME,
  MAX_BEACON_MESSAGE_LENGTH,
  extractEmergencyBeaconPayload,
  extractEmergencyBeaconEnvelope,
  type EmergencyBeaconPayload,
  type EmergencyBeaconSighting,
} from "./emergency-beacon.js";
import type { BeaconBroadcastTransport } from "./transports/beacon-broadcast.js";
import {
  NodeAppends,
  extractNodeAppendPayload,
  verifySignedNodeAppendSubmission,
  MAX_NODE_APPEND_LABEL_LENGTH,
  type NodeAppend,
  type NodeAppendPayload,
} from "./node-appends.js";
import { RoutingTable } from "./routing-table.js";
import { ServiceDirectory } from "./service-directory.js";
import { serviceSigningPayload, verifyServiceAnnouncement, type ServiceAnnouncement, type ServiceHandler } from "./service.js";
import type { PeerAddress, Transport } from "./transport.js";
import {
  ExternalDeliveryDirectory,
  ExternalDeliveryQueue,
  EXTERNAL_DELIVERY_DIRECTORY_CONTENT_NAME,
  MAX_EXTERNAL_DELIVERY_DESTINATION_ID_LENGTH,
  attemptExternalDeliveryPost,
  computeExternalDeliveryAuthProof,
  extractExternalDeliveryDirectoryPayload,
  extractExternalDeliveryPayload,
  sealExternalDelivery,
  verifyExternalDeliveryAuthProof,
  type ExternalDeliveryAllowlist,
  type ExternalDeliveryDirectoryEntry,
  type ExternalDeliveryDirectoryPayload,
  type ExternalDeliveryPayload,
} from "./external-delivery.js";
import { fetchDiscoveryDirectory, lookupPeerAddress, parseDiscoveryAddress, postDiscoveryRegistration, signDiscoveryRegistration, type DiscoveryDirectoryEntry } from "./discovery-client.js";

export interface NomadNodeOptions {
  displayName?: string;
  identity?: Identity;
  defaultTtl?: number;
  contentRequestTimeoutMs?: number;
  /** How long a content provider may stay silent before getContent() tries the next known candidate, instead of waiting out contentRequestTimeoutMs on one unresponsive provider. */
  contentProviderTimeoutMs?: number;
  /** How long an undeliverable unicast packet is held before being dropped (spec §30, milestone 12). Never applies to Priority.EMERGENCY packets, which have no wall-clock TTL at all — see `PendingDeliveryQueue`'s own doc comment, "No wall-clock TTL for Priority.EMERGENCY". */
  storeAndForwardTtlMs?: number;
  /** Max packets held in the store-and-forward queue at once (spec §57 resource limits). */
  maxPendingDeliveries?: number;
  /** Max entries held in the remote (metadata-only) content catalog at once (spec §57 resource limits). */
  maxRemoteCatalogEntries?: number;
  /** Max node ids tracked in the trust table at once (spec §57 resource limits). */
  maxTrustEntries?: number;
  /** Max distinct content ids held (bytes included) in this node's local content store at once (spec §57 resource limits). */
  maxContentStoreEntries?: number;
  /** Max packets a single peer may send per window before further packets are dropped (spec §57). */
  maxPacketsPerWindow?: number;
  /** Rate-limiting window length in milliseconds. */
  rateLimitWindowMs?: number;
  /**
   * Minimum trust level (spec §54) a directly-connected peer must have
   * before this node will relay traffic on its behalf. Does not affect
   * whether that peer's own direct requests to us are served — only
   * whether we extend relay effort for it. Undefined (default) disables
   * this gate entirely, matching the prototype's previous behavior.
   *
   * Note: `TrustLevel.SEEN` is not a meaningful threshold here — every
   * peer that can reach this gate at all is already at least `SEEN`
   * (that level is assigned the moment a peer connects, before it can
   * send anything else), so `minTrustToRelay: SEEN` behaves identically
   * to leaving this unset. Use `VERIFIED` or higher for an actual gate.
   */
  minTrustToRelay?: TrustLevel;
  /** Whether/when this node relays traffic on behalf of others (spec §51, §58) — battery/charging-aware opt-out. */
  relayPolicy?: RelayPolicyOptions;
  /** X25519 key pair for end-to-end encrypted private messages (spec §52). Generated automatically if omitted. */
  encryptionIdentity?: EncryptionIdentity;
  /**
   * "Node Capabilities" (docs/next-steps.md, planned with the user 10
   * settembre 2026) — an optional, free-text label this node declares
   * about itself (e.g. "Box", "Card", "Relay"), piggybacked on the same
   * self-signed `IdentityAnnouncement` already used for the encryption key
   * above (encryption.ts) and propagated the exact same way, mesh-wide.
   * **Deliberately scoped to display-only**, an explicit decision made with
   * the user before writing any code: this label is shown in `/api/peers`/
   * `/api/status` and the mobile app's peers list, never consulted by
   * routing, trust, or any other decision anywhere in this codebase — a
   * node cannot attract traffic, elevate its own trust, or influence
   * anything by declaring a class, only change what others *see* about it.
   * Same "informational, never decisive" posture already applied to
   * relay-registry.ts's self-declared `batteryPercent`/`operator`.
   * Immutable for this node's lifetime once set here (never re-signed
   * later), and — a real limitation of reusing `IdentityAnnouncement`,
   * documented here rather than hidden — once a *peer's* announcement is
   * recorded by `PeerDirectory.record()`, it can never be updated even if
   * that peer later restarts with a different value (`PeerDirectory`'s own
   * doc comment: "the first validly signed binding... is authoritative for
   * that node's lifetime" — true for the encryption key since this
   * prototype never rotates it, and now equally true for this label,
   * accepted as a reasonable trade-off since a device's class changes far
   * less often than its encryption key would if it ever did rotate).
   * Throws in the constructor if provided but empty or longer than
   * `MAX_DEVICE_CLASS_LENGTH` (encryption.ts) — same fail-fast posture as
   * `emergencyBeaconKey`'s own length check further down in this interface.
   */
  deviceClass?: string;
  /** Max node ids tracked in the peer encryption-key directory at once (spec §57 resource limits). */
  maxPeerDirectoryEntries?: number;
  /** Max destinations tracked in the routing table at once (spec §57 resource limits). */
  maxRoutingTableEntries?: number;
  /** Routes with a hop-count cost above this are never adopted, bounding how far distance-vector updates propagate (spec §22). */
  maxRouteCost?: number;
  /** Max distinct content ids being chunk-reassembled at once, for both the requester and relay assemblers (spec §57 resource limits). */
  maxChunkAssemblyEntries?: number;
  /** Max chunks a single content id may claim during reassembly; also bounds the largest content this node will attempt to reassemble. */
  maxChunksPerContent?: number;
  /** Max (serviceId, providerId) entries tracked in the remote service directory at once (spec §57 resource limits). */
  maxServiceDirectoryEntries?: number;
  /** Max distinct 1:1 conversations tracked in `messageHistory` at once (spec §57 resource limits). */
  maxMessageHistoryPeers?: number;
  /** Max messages kept per conversation in `messageHistory` — the oldest is dropped once exceeded. */
  maxMessagesPerPeer?: number;
  /** Max distinct public channels tracked in `publicChannels` at once (spec §57 resource limits). */
  maxPublicChannels?: number;
  /** Max messages kept per channel in `publicChannels` — the oldest is dropped once exceeded. */
  maxMessagesPerChannel?: number;
  /** Max distinct encrypted groups tracked in `groups` at once (spec §57 resource limits). */
  maxGroups?: number;
  /** Max messages kept per group in `groups` — the oldest is dropped once exceeded. */
  maxMessagesPerGroup?: number;
  /** Max distinct reporters tracked in `locationRegistry` at once (spec §57 resource limits). */
  maxLocationReports?: number;
  /** A location report older than this (by its own sender-stamped timestamp) is treated as absent by `locationRegistry` — see `LocationRegistryOptions.maxReportAgeMs`. Undefined (default) never expires a report on its own. */
  maxLocationReportAgeMs?: number;
  /** Max distinct drops tracked in `drops` at once (spec §57 resource limits). */
  maxDrops?: number;
  /** Max distinct relays tracked in `relayRegistry` at once (spec §57 resource limits). */
  maxRelays?: number;
  /** Max distinct SOS sightings tracked in `emergencyBeacons` at once (spec §57 resource limits). */
  maxEmergencyBeacons?: number;
  /** Max distinct Node Appends tracked in `nodeAppends` at once (spec §57 resource limits). */
  maxNodeAppends?: number;
  /**
   * Minimum trust level (spec §54) a sender must have, *as seen by this
   * node*, before a Node Append (`docs/beacon.md`, "Directed Content
   * Delivery + Node Append") from them is accepted into `nodeAppends`
   * rather than silently dropped (`considerNodeAppend()`). Defaults to
   * `TrustLevel.VERIFIED` — same threshold already used elsewhere in this
   * codebase for a real (if modest) gate, e.g. `minTrustToRelay`'s own
   * doc comment. Worth being explicit about what `VERIFIED` actually
   * proves here (`trust.ts`'s own doc comment): it proves the sender's
   * self-signed identity announcement reached and checked out on *this*
   * node — via ordinary identity gossip, which happens automatically once
   * two nodes are mesh-connected, not via any deliberate "become an
   * operator" step. It excludes a sender whose identity has genuinely
   * never propagated this far, not an unverified stranger in the everyday
   * sense of the word.
   */
  minTrustForNodeAppend?: TrustLevel;
  /**
   * Minimum trust level (spec §54) a sender must have before a relay
   * command (`docs/beacon.md`, "Fixed Relay e Registro dei relay" — remote
   * reboot) from them is acted on (`considerRelayCommand()`) rather than
   * silently dropped. **Deliberately defaults to `TrustLevel.ADMIN`** — the
   * highest level `TrustManager` can assign, one full tier stricter than
   * `minTrustForNodeAppend`'s own `VERIFIED` default — because accepting
   * this payload causes this process to shut down
   * (`"relay:reboot-requested"`, see that event's own doc comment), not
   * merely store something for later reading. `ADMIN` is never assigned
   * automatically by ordinary protocol activity the way `SEEN`/`VERIFIED`
   * are (`trust.ts`'s own doc comment) — an operator provisioning a relay
   * must explicitly call `this.trust.set(emergencyNodeId, TrustLevel.ADMIN)`
   * for the one specific node id allowed to reboot it (`cli.ts`'s
   * `--trust-admin`), the same "provisioned out-of-band by whoever sets up
   * the mesh" model already used for `emergencyBeaconKey`.
   */
  minTrustForRelayCommand?: TrustLevel;
  /**
   * Pre-shared 32-byte AES-256-GCM key (`docs/beacon.md`, "Packet-vs-Observation/RSSI"
   * pezzo 3, parte "cifratura del payload verso il relay") — when set,
   * `sendEmergencyBeacon()` encrypts the beacon payload with it before
   * publishing, and `considerEmergencyBeacon()` uses it to decrypt an
   * incoming beacon's payload. The *same* key must be configured on every
   * node meant to read SOS content (typically an Emergency Node), never on
   * an ordinary relay in between — spec §54's "RIFUGIO-NET"/"SOCCORSO-NET"
   * deployment model, provisioned out-of-band by whoever sets up the mesh,
   * the only workable key-distribution model for a device (a pure Beacon
   * Mode Card) that never connects to anyone and so has no peer to derive
   * a key with. Omit (default) to keep the beacon payload in plaintext,
   * exactly as before this option existed — this is an opt-in change to
   * an existing, widely-tested default, never a silent behavior change.
   * Throws in the constructor if set but not exactly 32 bytes.
   */
  emergencyBeaconKey?: Buffer;
  /**
   * Tracker Mode (`docs/beacon.md`, `position-track.ts`): 32-byte group key. With it this node
   * authenticates and stores received compact track frames (`positionTracks`) and can originate
   * its own (`publishPositionTrack()`); without it the node still relays them blindly (never reads
   * a position), under the forwarding limits below. Throws if set but not exactly 32 bytes.
   */
  positionTrackKey?: Buffer;
  /** Forwarding limits for compact track frames (`track-relay.ts`). */
  trackRelay?: TrackRelayLimiterOptions;
  /** Largest hop count this node honors when forwarding a compact frame (the frame's own ttl is unauthenticated). Default 3. */
  maxTrackHops?: number;
  /**
   * Consegna esterna differita (`docs/service-catalog.md`, "Servizio
   * pianificato, non ancora costruito" alla stesura di questo commento —
   * ora costruito) — quando presente, questo nodo offre il ruolo di
   * "BOX": accetta `EXTERNAL_DELIVERY` indirizzati a sé (`handleExternalDelivery()`),
   * verificando `destinationId` (e, se configurata, la password —
   * `verifyExternalDeliveryAuthProof()`) contro questa mappa **privata**,
   * mai propagata così com'è. Assente (default) = ruolo non attivo: un
   * `EXTERNAL_DELIVERY` ricevuto viene scartato in silenzio, stesso
   * trattamento di un `destinationId` sconosciuto. Provisioning
   * out-of-band da parte dell'operatore (`node/src/cli.ts`'s
   * `--external-delivery-destinations <path.json>`), stesso modello già
   * usato per `emergencyBeaconKey`/`--trust-admin`.
   */
  externalDeliveryAllowlist?: ExternalDeliveryAllowlist;
  /** Max entry nella coda di consegna esterna in attesa (`externalDeliveryQueue`) — spec §57 resource limits, ma bounded anche sui byte totali, vedi sotto (le entry qui variano molto in dimensione, a differenza di un pacchetto ordinario). */
  maxExternalDeliveryEntries?: number;
  /** Tetto sui byte totali (ciphertext, non il file originale in chiaro) tenuti in `externalDeliveryQueue` contemporaneamente — punto di partenza conservativo (default 50 MB), da tarare sulle specifiche hardware reali del BOX. */
  maxExternalDeliveryBytes?: number;
  /** Quanto a lungo un invio resta in coda prima di essere scartato se la consegna verso l'esterno continua a fallire (default 24h) — "best-effort, nessun ack", coerente con la decisione esplicita dell'utente su questo pezzo. */
  externalDeliveryTtlMs?: number;
  /** Tetto sulla dimensione (byte grezzi, prima della codifica hex) del ciphertext di un singolo invio — un invio oltre questo limite viene rifiutato subito, mai troncato in silenzio (default 1 000 000, stesso ordine di `DEFAULT_MAX_RESPONSE_BYTES` in `internet-gateway.ts`). */
  maxExternalDeliveryPayloadBytes?: number;
  /** Max publisher distinti (BOX) tracciati in `externalDeliveryDirectory` at once (spec §57 resource limits). */
  maxExternalDeliveryDirectoryPublishers?: number;
  /**
   * "Internet come trasporto opzionale tra nodi mesh lontani" (`docs/next-steps.md`,
   * `node/src/discovery-client.ts`) — l'indirizzo di un servizio di discovery esterno a cui questo
   * nodo registra il proprio indirizzo raggiungibile (`registerWithDiscoveryService()`) e tramite cui
   * può risolvere il `nodeId` di un altro nodo prima di connettersi (`connectToDiscoveredPeer()`).
   * Assente (default) = funzionalità completamente inattiva — **nessun servizio di default imposto da
   * questo codice**, coerente con "Internet arricchisce, mai un requisito" già seguito da
   * `internet-gateway.ts`/`external-delivery.ts`. Provisioning out-of-band dell'operatore
   * (`cli.ts`'s `--discovery-service-url`), stesso modello già usato per `emergencyBeaconKey`.
   */
  discoveryServiceUrl?: string;
  /**
   * L'indirizzo (`host:port`) con cui questo nodo è raggiungibile da Internet — richiesto solo se si
   * vuole che `registerWithDiscoveryService()` pubblichi qualcosa (nessun attraversamento NAT
   * automatico in questa prima versione, `docs/next-steps.md`: l'operatore deve già sapere e aver
   * configurato il proprio indirizzo pubblico, es. una porta inoltrata sul router). Mai dedotto/scoperto
   * da questo codice — un valore sbagliato qui pubblicherebbe un indirizzo a cui nessuno arriva
   * realmente, ma è un problema di configurazione dell'operatore, non di sicurezza: la firma garantisce
   * solo che *quel* `nodeId` ha dichiarato quell'indirizzo, mai che sia corretto o raggiungibile
   * (vedi `discovery-client.ts`, header).
   */
  discoveryPublicAddress?: string;
  /**
   * Nome pubblico facoltativo (`discovery-client.ts`'s `DiscoveryRegistration.label`) — se presente,
   * `registerWithDiscoveryService()` lo include nella registrazione e questo nodo compare nella rubrica
   * pubblica sfogliabile del servizio di discovery configurato (`GET /directory`). Assente (default):
   * il nodo può comunque registrare il proprio indirizzo per farsi trovare da chi già conosce il suo
   * `nodeId` (rubrica privata lato app), senza comparire nell'elenco pubblico. Richiede
   * `discoveryServiceUrl`/`discoveryPublicAddress` per avere effetto.
   */
  discoveryPublicLabel?: string;
}

interface ContentWaiter {
  resolve: (data: Buffer) => void;
  reject: (err: Error) => void;
  timeout: NodeJS.Timeout;
}

/** Bounds how many alternate providers a single content request will remember (spec §57 resource limits). */
const MAX_CONTENT_CANDIDATES = 16;

/**
 * Bounds how many providers fetch concurrently for the same content id ("ARALD Data Plane",
 * docs/next-steps.md — multi-source retrieval for Open Content). V1 only ever splits a transfer in
 * two (see `handleContentFound()`'s doc comment for why), so this is really a safety cap rather
 * than a tuning knob yet — a future N-way split would raise it.
 */
const MAX_CONCURRENT_CONTENT_FETCHES = 2;

/**
 * Bounds how many `getContent()` fetches `considerChannelMessage()` can
 * have in flight at once (found by review) — without this, a single
 * inbound `SYNC_RESPONSE`/burst of `CONTENT_ANNOUNCE`s naming hundreds of
 * distinct `chat:<channel>` entries would make this node self-originate a
 * `CONTENT_QUERY` flood for every single one of them, all at once and
 * completely unthrottled: `rate-limit.ts`'s per-peer limiter only gates
 * packets this node *receives*, never ones it originates itself via
 * `floodExcept()` — the exact amplification class `docs/security.md` #39
 * already closed for `NewsGateway`'s own outbound `CONTENT_ANNOUNCE`s
 * (`MAX_EMERGENCY_ANNOUNCES_PER_SYNC`), reintroduced here on the *reactive*
 * fetch side instead of the announcing side. Only the proactive fetch is
 * capped, not the underlying knowledge: an entry beyond the cap is still
 * accepted into `remoteCatalog` as usual (`acceptCatalogEntry()`) and
 * simply isn't eagerly turned into a channel message — same "limit the
 * action, not the information" shape as #39's own fix.
 */
const MAX_CONCURRENT_CHANNEL_FETCHES = 16;

/** Same purpose and reasoning as `MAX_CONCURRENT_CHANNEL_FETCHES` immediately above, for `considerDrop()`'s reactive fetches — a separate, independent budget rather than sharing the channel one, so a burst of one kind can never starve the other. */
const MAX_CONCURRENT_DROP_FETCHES = 16;

/** Same purpose and reasoning as `MAX_CONCURRENT_DROP_FETCHES` immediately above, for `considerEmergencyBeacon()`'s reactive fetches — its own independent budget. */
const MAX_CONCURRENT_BEACON_FETCHES = 16;

/** Same purpose and reasoning as `MAX_CONCURRENT_DROP_FETCHES` immediately above, for `considerExternalDeliveryDirectory()`'s reactive fetches — its own independent budget, not shared with any other `consider*()`, so a burst of one content kind can never starve another (the same principle this constant's own siblings already document). */
const MAX_CONCURRENT_EXTERNAL_DELIVERY_DIRECTORY_FETCHES = 16;

/**
 * Bounds how many elevated-priority drops (`kind: "hazard"` or `"emergency"`,
 * `Priority.MESSAGING`/`Priority.EMERGENCY`) a single node can originate
 * within `ELEVATED_DROP_RATE_LIMIT_WINDOW_MS` — found necessary during
 * design, not by review: unlike `NewsGateway`'s
 * `MAX_EMERGENCY_ANNOUNCES_PER_SYNC` (which throttles a periodic sync loop
 * touching many items at once), a drop is created one at a time by an
 * explicit human/HTTP action (`POST /api/drops`, already gated behind the
 * network password) — the risk here is a misbehaving or compromised
 * *paired* client calling it in a tight loop, flooding the mesh at an
 * above-default priority over and over. `rate-limit.ts` only gates packets
 * this node *receives*, never ones it originates itself, same gap #39
 * closed for `NewsGateway`. Not partitioned per caller (unlike
 * `InternetGateway`'s per-IP limiter): every caller here is already
 * authenticated by the network password, so a single node-wide counter is
 * enough — there's no cheap-to-mint fake identity to rotate around it the
 * way an unauthenticated `fromNodeId`/source IP would allow elsewhere.
 *
 * A single shared counter covers both `"hazard"` and `"emergency"` (rather
 * than one budget each) — from a flood-risk standpoint the two are the same
 * concern (a caller pushing this node's own priority above the mesh-wide
 * default `Priority.CONTENT` repeatedly), and a caller could otherwise
 * double its effective flood budget by alternating kinds.
 *
 * Also consumed by `ingestSignedContent()` (found by review, `docs/security.md`
 * voce #81 — it originally bypassed this entirely) via the same
 * `tryConsumeElevatedDropBudget()` helper: a remote portal operator's
 * signed elevated-kind drop shares this Box's own node-wide budget with a
 * locally-originated one, not a separate allowance.
 */
const MAX_ELEVATED_DROPS_PER_WINDOW = 3;
const ELEVATED_DROP_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

/**
 * Maps a drop's severity `kind` to the `Priority` it publishes/propagates
 * at. `"hazard"` deliberately lands on `Priority.MESSAGING` rather than the
 * numerically-adjacent `Priority.CONTROL` — `CONTROL` is reserved for
 * protocol-internal traffic (PING/PONG/ACK/PEER_LIST/IDENTITY exchanges,
 * verified by grep before choosing this mapping), never user content, and
 * `MESSAGING` is already where other user-originated content
 * (DATA/PRIVATE_MESSAGE/GROUP_MESSAGE) sits.
 */
function dropKindPriority(kind: DropKind): Priority {
  switch (kind) {
    case "emergency":
      return Priority.EMERGENCY;
    case "hazard":
      return Priority.MESSAGING;
    case "info":
      return Priority.CONTENT;
  }
}

/**
 * Default/maximum lifetime for a drop (`NomadNode.publishDrop()`) — a drop is a notice tied to a
 * moment, never a permanent fixture like a channel, so unlike `publishContent()` in general it
 * always carries a `ttlMs`, capped so a caller can shorten it but never make it outlive this.
 * Exported (found by review, `docs/security.md`): `mirror-portal/lib/mesh-signing.ts` deliberately
 * vendors its own copy of this same value rather than importing across the Vercel-build boundary
 * (see that file's own doc comment) — exporting this lets a test cross-check the two constants
 * against each other directly, instead of the only synchronization being a doc comment that a
 * future change here could silently stop matching.
 */
export const DEFAULT_DROP_TTL_MS = 24 * 60 * 60 * 1000;
/** Same reasoning/export as `DEFAULT_DROP_TTL_MS` immediately above. */
export const MAX_DROP_TTL_MS = 72 * 60 * 60 * 1000;

/**
 * Result of `NomadNode.ingestSignedContent()`, `ingestSignedNodeAppend()`
 * ("Pezzo 2", `docs/security.md` voce #82), `ingestSignedRelayCommand()`
 * ("Pezzo 4", voce #83), **and** `ingestExternalDelivery()` ("Pezzo 3", voce
 * #84) — reused as-is rather than declaring a fourth near-identical type,
 * since all four feed the exact same `arald-backend` command poller, which
 * needs to make the exact same accept/give-up/retry distinction for any kind
 * of remote command. A plain boolean isn't enough because callers
 * (`web-ui.ts`'s HTTP endpoints, the command poller one layer further out)
 * need to tell a genuinely forged/corrupt submission apart from one that was
 * merely throttled, and react very differently to each:
 * - `"accepted"` — stored and, if requested, announced/recorded as a Drop, or
 *   recorded into `this.nodeAppends` (Node Append), emitted as
 *   `"relay:reboot-requested"` (relay command), or enqueued into
 *   `this.externalDeliveryQueue` (external delivery).
 * - `"rate-limited"` — the per-identity packet budget (`this.ingestRateLimiter`)
 *   or the relevant node-wide budget (`tryConsumeElevatedDropBudget()` /
 *   `tryConsumeElevatedNodeAppendBudget()` / `tryConsumeHttpIngestedNodeAppendBudget()`
 *   / `tryConsumeHttpIngestedRelayCommandBudget()`) was exhausted; the
 *   submission itself was never even checked. Worth resubmitting later —
 *   maps to HTTP 429, a *deferred* outcome for the command poller, never
 *   `failed`.
 * - `"rejected"` — the signature/hash didn't verify, the content was already
 *   expired, it was signed for a different target node (Node Append/relay
 *   command), it's a replay of an already-accepted relay command, or (external
 *   delivery only, which has no signature at all — see `ingestExternalDelivery()`'s
 *   own doc comment) the payload shape was invalid or `destinationId` doesn't
 *   match a destination this Box's own `externalDeliveryAllowlist` knows.
 *   Retrying the exact same bytes will never succeed — maps to HTTP 422, a
 *   *terminal* outcome.
 */
export type IngestSignedContentResult = "accepted" | "rate-limited" | "rejected";

/**
 * Same reasoning as `MAX_ELEVATED_DROPS_PER_WINDOW` immediately above — this
 * is the per-caller half of `sendEmergencyBeacon()`'s two-level anti-flood
 * (`docs/beacon.md` #4, "Card usa-e-getta"); the other half is the *global*
 * (not per-sender) budget on the *receiving* side
 * (`SimulatedLinkTransport.receiveBroadcast()`, `transports/simulated-link.ts`)
 * — see that constant's own doc comment for why a per-identity limit alone
 * can't defend against a throwaway-identity flood. This one instead
 * protects against a misbehaving local caller of `sendEmergencyBeacon()`
 * itself (there is no HTTP write endpoint for this — a SOS only ever
 * arrives from the mesh, never from `web-ui.ts` — so "caller" here means
 * whatever code on *this* process invokes the method, e.g. a buggy retry
 * loop). A repeated broadcast of the *same* already-signed SOS
 * (`broadcastRepeatCount`) is one logical event, not counted per repeat.
 */
const MAX_EMERGENCY_BEACON_PER_WINDOW = 3;
const EMERGENCY_BEACON_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

/** Default/maximum lifetime for an emergency beacon's underlying content (`NomadNode.sendEmergencyBeacon()`) — long enough that a delay-tolerant relay/sync can still deliver it well after the fact. Distinct from, and much more conservative than, `PendingDeliveryQueue`'s own handling of `Priority.EMERGENCY` (`store-and-forward.ts`, voce #120): that queue no longer expires an EMERGENCY entry by wall-clock at all (so it survives exactly as long as the courier holding it does), whereas this bound still caps how long the *content itself* stays valid/fetchable regardless of who's carrying it. */
const DEFAULT_BEACON_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BEACON_TTL_MS = 72 * 60 * 60 * 1000;

/**
 * Same reasoning as `MAX_ELEVATED_DROPS_PER_WINDOW`, applied to
 * `appendToNode()` instead of `publishDrop()` — a separate, independent
 * budget rather than sharing the drops one, matching this codebase's
 * established convention of one mirrored-but-separate constant per feature
 * (see `MAX_EMERGENCY_BEACON_PER_WINDOW` immediately above for the same
 * pattern). The risk is structurally identical: a `kind !== "info"` Node
 * Append is *not* automatically a small, single-hop send — `floodExcept()`
 * only takes a single-hop shortcut when the routing table already has a
 * route to the target; absent one, it floods to every connected peer
 * exactly like a broadcast (routing.ts's `decideForward()` only stops the
 * *final* recipient from re-forwarding, every intermediate hop still relays
 * it onward at whatever priority the sender chose) — so a misbehaving or
 * compromised paired client calling `appendToNode()` in a tight loop with
 * `kind: "emergency"` could otherwise flood the *entire* mesh at top
 * priority, not just the path to one target.
 */
const MAX_ELEVATED_NODE_APPENDS_PER_WINDOW = 3;
const ELEVATED_NODE_APPEND_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

/**
 * Node-wide budget for **every** `ingestSignedNodeAppend()` submission, regardless of `kind` —
 * found necessary by review ("Pezzo 2" del canale di comando, `docs/security.md` voce #82),
 * distinct from `MAX_ELEVATED_NODE_APPENDS_PER_WINDOW` above (which only gates `"hazard"`/
 * `"emergency"` and is shared with the mesh path via `appendToNode()`). The per-identity
 * `ingestRateLimiter` budget alone doesn't stop this: an HTTP caller who merely knows this Box's
 * network password (the same shared secret handed out for ordinary mobile pairing — not proof of
 * being a vetted portal operator, see `ingestSignedNodeAppend()`'s own doc comment) can
 * self-generate any number of *distinct* Ed25519 identities, each submitting only once, so a
 * per-identity budget never engages. `NodeAppends`' trust-ranked eviction (`trustRank` passed to
 * its constructor below) already makes it *harder* for a burst of never-vetted HTTP identities to
 * evict a genuinely mesh-sourced, ≥`minTrustForNodeAppend`-gated entry (see that class's own doc
 * comment for the known tie-break limitation this doesn't fully close) — but without *some*
 * node-wide throttle, a burst of throwaway identities could still rapidly evict each other (and
 * any earlier, legitimate operator-composed submission, which starts at the same "never
 * independently vetted" trust rank).
 * This budget bounds how fast that can happen to a controlled trickle instead of "hundreds within
 * seconds" — generous enough for real portal usage (several notes per Box in a normal session),
 * far too slow to meaningfully exhaust `NodeAppends`' bounded store before an operator would notice.
 */
const MAX_HTTP_INGESTED_NODE_APPENDS_PER_WINDOW = 20;
const HTTP_INGESTED_NODE_APPEND_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

/**
 * Default/maximum lifetime for a Node Append (`NomadNode.appendToNode()`) — same bounds as
 * `publishDrop()`'s own (`DEFAULT_DROP_TTL_MS`/`MAX_DROP_TTL_MS`), kept as separate constants rather
 * than shared ones so either can be retuned independently later without the two features silently
 * moving together. Exported (same reasoning/precedent as `DEFAULT_DROP_TTL_MS`/`MAX_DROP_TTL_MS`
 * above, "Pezzo 2" del canale di comando, `docs/security.md` voce #82): `mirror-portal/lib/
 * mesh-signing.ts` vendors its own copy for `signNodeAppend()`, and a test cross-checks the two
 * directly instead of relying on a doc comment alone to catch drift.
 */
export const DEFAULT_NODE_APPEND_TTL_MS = 24 * 60 * 60 * 1000;
/** Same reasoning/export as `DEFAULT_NODE_APPEND_TTL_MS` immediately above. */
export const MAX_NODE_APPEND_TTL_MS = 72 * 60 * 60 * 1000;

/**
 * Default cap on a single "Consegna esterna differita" submission's raw ciphertext size — same order
 * of magnitude as `DEFAULT_MAX_RESPONSE_BYTES` in `gateway/local-services/internet-gateway.ts`, a reasonable
 * starting point for a report/file, never a hard requirement. Exported (same reasoning as
 * `DEFAULT_DROP_TTL_MS`/`DEFAULT_NODE_APPEND_TTL_MS` above): `mirror-portal/lib/mesh-signing.ts`
 * vendors its own copy for "Pezzo 3" (`docs/security.md` voce #84), and
 * `tests/unit/mirror-portal-mesh-signing.test.ts` cross-checks the two directly.
 */
export const DEFAULT_MAX_EXTERNAL_DELIVERY_PAYLOAD_BYTES = 1_000_000;

/**
 * Same reasoning as `MAX_ELEVATED_NODE_APPENDS_PER_WINDOW`, applied to
 * `sendRelayCommand()` — not partitioned per-target/per-caller because
 * `sendRelayCommand()` is only ever invoked on behalf of an already
 * network-password-authenticated HTTP caller (`web-ui.ts`'s
 * `POST /api/relay-command`, gated the same way as `POST /api/relays`), the
 * same reasoning `MAX_ELEVATED_DROPS_PER_WINDOW` already documents for why
 * its own budget isn't split per caller. This exists to bound a buggy or
 * compromised Emergency Node dashboard from reboot-looping a relay by
 * accident, not to defend against an adversarial mesh peer — the real
 * defense against that is `minTrustForRelayCommand` on the *receiving* end.
 */
const MAX_RELAY_COMMANDS_PER_WINDOW = 3;
const RELAY_COMMAND_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

/**
 * Node-wide budget for `ingestSignedRelayCommand()` — "Pezzo 4" del canale
 * di comando Box↔specchio (`docs/emergency-portal.md`, `docs/security.md`
 * voce #83). `MAX_RELAY_COMMANDS_PER_WINDOW` above is the *sender's own
 * outgoing* budget (`sendRelayCommand()`, checked on the node originating a
 * command) — irrelevant here, since `ingestSignedRelayCommand()` runs on
 * the *receiving* Box, which has no equivalent receiving-side budget today
 * because it normally relies on `minTrustForRelayCommand` (ADMIN, a small
 * operator-curated set) as its real defense against volume.
 * `ingestSignedRelayCommand()` deliberately doesn't consult that gate (see
 * its own doc comment for why — the same "Fiducia" decision reused from
 * Pezzo 1/2, applied here to the single most sensitive payload in this
 * codebase), so this budget is the only volume defense left on this path —
 * kept deliberately small, smaller even than a routine drop/append budget,
 * because a false-positive here doesn't just add a spurious entry, it takes
 * the Box offline (subject to `--allow-remote-reboot` also being set, the
 * final, always-local, always-independent safety valve — see that flag's
 * own doc comment in `cli.ts`).
 */
const MAX_HTTP_INGESTED_RELAY_COMMANDS_PER_WINDOW = 3;
const HTTP_INGESTED_RELAY_COMMAND_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

/** Cap on `lastAcceptedRelayCommandAt` (constructor) — see that field's own doc comment for why it's no longer safe to leave unbounded. */
const MAX_TRACKED_RELAY_COMMAND_SENDERS = 256;

/**
 * Node-wide budget for **every** `ingestExternalDelivery()` submission, regardless of `destinationId`
 * — found necessary by code review (`docs/security.md` voce #84): `this.ingestRateLimiter.allow(destinationId)`
 * alone bounds how fast *one* destination's own budget is consumed, but does nothing to stop a flood
 * spread thinly across many distinct no-password destinations (or a single destination whose own
 * `RateLimiter` budget, shared node-wide default config, is far larger than `externalDeliveryQueue`'s
 * own `DEFAULT_MAX_QUEUE_ENTRIES` (100) — the queue's two-axis bound does *not* make an extra budget
 * redundant the way this method's own doc comment originally claimed: `enqueue()`'s priority-weighted
 * eviction picks the oldest entry at the *worst* rank across the **whole shared queue**, not
 * per-destination, and every HTTP-ingested submission here lands at the same `Priority.CONTENT` as a
 * genuine, already-queued mesh delivery — so a fast-enough burst of garbage on any one allowed
 * destination can evict real, long-waiting deliveries for *every* destination, not just its own).
 * Same "generous, dedicated" sizing as `MAX_HTTP_INGESTED_NODE_APPENDS_PER_WINDOW` (20/5min) — this
 * path isn't as catastrophic as an accepted reboot command, so it doesn't need
 * `MAX_HTTP_INGESTED_RELAY_COMMANDS_PER_WINDOW`'s much stricter 3/5min, but it does need something
 * well below the queue's own 100-entry capacity so a single burst can never come close to it.
 */
const MAX_HTTP_INGESTED_EXTERNAL_DELIVERIES_PER_WINDOW = 20;
const HTTP_INGESTED_EXTERNAL_DELIVERY_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

/** Defaults for `sendEmergencyBeacon()`'s broadcast repetition (see its own doc comment for why this is "repeat the same signed packet on a timer", not a real ACK-based retry). */
const DEFAULT_BEACON_BROADCAST_REPEAT_COUNT = 5;
const DEFAULT_BEACON_BROADCAST_REPEAT_INTERVAL_MS = 2000;

/**
 * Outranks any trust level `TrustManager` can actually assign (spec §54's
 * highest, ADMIN, ranks 4) for `ContentStore` eviction purposes. A node
 * never records trust for its own node id in its own `TrustManager` (there
 * is nothing to "earn" trust from itself for) — without this, content this
 * node published itself would score the same UNKNOWN rank as a freshly
 * minted throwaway identity, and could be evicted from a full store just as
 * readily. Deliberately finite, not `Infinity`: `BoundedFifoMap`'s eviction
 * search seeds its own "best so far" at `Infinity`, so a score of exactly
 * `Infinity` would never register as strictly lower than that sentinel.
 */
const OWN_CONTENT_TRUST_RANK = trustRank(TrustLevel.ADMIN) + 1;

/**
 * Bounds how many route entries a single ROUTE_ANNOUNCE packet may affect (spec §57). Unlike
 * SYNC_RESPONSE/IDENTITY_RESPONSE entries, a route carries no signature of its own to individually
 * rate-limit trust in — routingTable's trust-weighted eviction (node.ts constructor, `RoutingTable`
 * options) already protects against a low-trust announcer evicting high-trust routes, but without
 * this cap a single oversized packet could still spend a large amount of CPU/memory processing
 * thousands of fabricated destinations in one call, regardless of how few of them ultimately "win"
 * eviction. Generous for any real mesh's neighbor route table while still bounding one packet's
 * worst case; extra entries beyond this are silently dropped, not rejected outright.
 */
const MAX_ROUTES_PER_ANNOUNCE = 512;

/** Discovery-only service id a dedicated location-registry node advertises via `registerAsLocationRegistry()` — see that method's doc comment for why its handler never actually does anything with a `SERVICE_REQUEST`. */
const LOCATION_REGISTRY_SERVICE_ID = "service://location-registry";

/** Discovery-only service id a dedicated relay-registry node advertises via `registerAsRelayRegistry()` — same discovery-only shape as `LOCATION_REGISTRY_SERVICE_ID`, used only so `reportRelayTelemetry()` can find where to send telemetry. */
const RELAY_REGISTRY_SERVICE_ID = "service://relay-registry";

/** Inclusive chunk index range — see `PendingContentEntry.unassignedRanges`/`ActiveContentFetch`. */
interface ChunkRange {
  start: number;
  end: number;
}

/** One provider currently fetching a specific chunk range for us ("ARALD Data Plane" multi-source retrieval, docs/next-steps.md). */
interface ActiveContentFetch extends ChunkRange {
  /** Retries/reassigns this fetch's own range once it's made no progress for this long — refreshed on each chunk received from this provider, mirrors the old single-`providerTimer` design exactly, just per-fetch now. */
  timer: NodeJS.Timeout;
}

interface PendingContentEntry {
  contentId: string;
  /** True once a CONTENT_QUERY has been flooded for this content id, so concurrent local callers don't re-flood. */
  queried: boolean;
  /**
   * True once the first CONTENT_FOUND reply has been processed and this content's initial
   * fetch(es) started — distinct from `totalChunks` below (which starts out genuinely unknown):
   * this just means "the one-time split decision has already been made," not "we know the real
   * chunk count yet."
   */
  sized: boolean;
  /**
   * The real chunk count, learned from the first *accepted* CONTENT_CHUNK's own `totalChunks`
   * field — not from `metadata.size`. Deliberately the same ground truth `ChunkAssembler` itself
   * uses (it fixes its own internal total from the first `addChunk()` call for a content id too),
   * so `receivedChunks.size >= totalChunks` can never disagree with whether the assembler
   * considers itself complete — `tryAssembleAndResolve()`'s own doc comment explains why that
   * agreement matters. `metadata.size` is used only as a one-time *heuristic* for the initial
   * split in `handleContentFound()`, via `chunkCountForSize()`, never stored here: a declared byte
   * size and a wire-reported chunk count are two different claims and a provider's actual chunking
   * isn't guaranteed to agree with what a reader of this field might expect from the size alone —
   * trusting the wire value instead is what fixed a real bug found by this project's own existing
   * test suite (`tests/integration/content-provider-retry.test.ts`'s raw-socket tests hand-craft a
   * `totalChunks` independent of the signed metadata's `size`, which is unusual for a real
   * `ContentStore`-backed provider but still something no peer's claim should be assumed never to
   * do).
   */
  totalChunks?: number;
  /** The first CONTENT_FOUND reply's full metadata — kept so `tryAssembleAndResolve()` can call `ChunkAssembler.tryComplete()`/`ContentStore.putVerified()` the moment the last chunk arrives, from whichever provider sent it, rather than only when *a* provider's own CONTENT_COMPLETE happens to be the one for the whole range. */
  metadata?: ContentMetadata;
  /** Every chunk index actually accepted so far (see `handleContentChunk`), regardless of which active fetch it came from — the authoritative "do we actually have it all yet" signal `tryAssembleAndResolve()` needs (see `totalChunks`'s doc comment). */
  receivedChunks: Set<number>;
  /** Providers currently fetching a range for us, keyed by provider node id. At most `MAX_CONCURRENT_CONTENT_FETCHES`. */
  activeFetches: Map<string, ActiveContentFetch>;
  /**
   * Chunk ranges nobody is currently fetching, but a provider could be put to work on — created by
   * `handleContentFound()`'s initial 50/50 split (the second half starts here until a second
   * provider claims it) and by `abandonFetch()` handing a dead fetch's own range back here instead
   * of discarding it. Deliberately a list of independent ranges, not one merged span: V1 never needs
   * to prove there's at most one outstanding (two fetches dying around the same time could each
   * contribute their own) — a little fragmentation here only ever costs a provider re-sending a few
   * already-received chunks (harmless, `ChunkAssembler.addChunk()` no-ops on a repeat index), never
   * incorrectness.
   */
  unassignedRanges: ChunkRange[];
  /**
   * The highest chunk index any range decided so far — the initial split in `handleContentFound()`,
   * or a later gap closed in `handleContentChunk()` — has ever covered. Set once the first
   * CONTENT_FOUND reply sizes the transfer (from the `metadata.size` *estimate*, since that's all
   * that's known yet); if the real total learned from the wire later turns out larger than this,
   * `handleContentChunk()` pushes the newly-revealed gap onto `unassignedRanges` and advances this
   * to match, so metadata underestimating the real size can only ever leave a brief gap, never a
   * permanently-unassigned tail (found by review).
   */
  rangeHighWaterMark: number;
  /**
   * Providers that answered CONTENT_FOUND while no unassigned range was available to give them
   * (every known range already being actively fetched, or the content already fully received) —
   * tried in arrival order if an active fetch dies with nobody else immediately available (spec
   * §90-92: a peer that answered a moment ago isn't guaranteed to still be reachable in an
   * unreliable mesh).
   */
  candidates: string[];
  waiters: ContentWaiter[];
}

interface ContentQueryPayload {
  contentId: string;
}

/**
 * CONTENT_REQUEST's own payload (spec §25) — split from `ContentQueryPayload` once requesting a
 * sub-range became possible ("ARALD Data Plane", docs/next-steps.md). `chunkStart`/`chunkEnd`
 * (inclusive, absolute 0-based indices into the *full* content) are optional and mean "all of it"
 * when absent — so a provider that has never heard of ranges (or a request for content small
 * enough that no split ever happens) behaves exactly as before. A malformed/out-of-range pair is
 * clamped defensively by `handleContentRequest()`, never trusted as-is (spec §57/"il payload di un
 * pacchetto non è mai fidato quanto il suo tipo dichiarato", CLAUDE.md).
 */
interface ContentRequestPayload {
  contentId: string;
  chunkStart?: number;
  chunkEnd?: number;
}

interface ContentFoundPayload {
  queryId: string;
  contentId: string;
  metadata: ContentMetadata;
}

/**
 * Explicit "I no longer have this" reply to a CONTENT_REQUEST (spec §25),
 * sent by a provider that answered CONTENT_FOUND a moment ago but has since
 * lost the content — evicted from a bounded cache, or expired (spec §24) —
 * by the time the requester actually asked for the bytes. Lets the
 * requester fail over to the next known candidate immediately instead of
 * silently waiting out `contentProviderTimeoutMs` on a provider that will
 * never answer.
 */
interface ContentNotFoundPayload {
  contentId: string;
}

interface ContentChunkPayload {
  contentId: string;
  chunkIndex: number;
  totalChunks: number;
  data: string;
}

interface ContentCompletePayload {
  contentId: string;
  metadata: ContentMetadata;
}

/**
 * Proactive broadcast announcing a piece of content's existence — the
 * push counterpart to the pull-based CONTENT_QUERY cycle (spec §25).
 * Carries only signed metadata, never the bytes: a recipient still fetches
 * the actual content through the normal CONTENT_QUERY -> CONTENT_COMPLETE
 * cycle if/when it wants it. Opt-in per publish (`publishContent()`'s
 * `announce` option) — most publishers (e.g. KiwixGateway's catalog sync)
 * still rely on pull discovery/periodic catalog sync, this is for content
 * that should reach already-connected peers immediately (e.g. an
 * emergency bulletin or a new chat message) instead of waiting for either.
 */
interface ContentAnnouncePayload {
  metadata: ContentMetadata;
  /**
   * Base64-encoded content bytes, inline — optional, `undefined` for every
   * announce except `sendEmergencyBeacon()`'s (`emergency-beacon.ts`,
   * `docs/beacon.md`). Ordinary announced content (drops, channel messages)
   * is pulled on demand from whoever published it (`getContent()`'s
   * CONTENT_QUERY/CONTENT_REQUEST round trip) — that works because the
   * publisher stays reachable. A pure Beacon Mode originator does not: it
   * only ever advertises over `BeaconBroadcastTransport`, never accepts an
   * incoming connection, so nothing could ever pull from it after the fact.
   * Carrying the (small — a SOS payload is at most a few hundred bytes)
   * bytes inline lets every hop that hears the announce — broadcast or
   * ordinary connected flood, `handleContentAnnounce()` doesn't
   * distinguish — verify and cache them immediately, no follow-up fetch
   * ever needed. A relay that did cache them this way then transparently
   * becomes a fetchable provider for anyone else who only learns of this
   * content later (e.g. via catalog sync, metadata-only) — `getContent()`
   * already discovers *any* holder of the bytes, not just the original
   * publisher, so this doesn't require anything new there.
   */
  data?: string;
  /**
   * The publisher's self-signed `IdentityAnnouncement` (encryption.ts, spec
   * §52) — optional, `undefined` for every announce except
   * `sendEmergencyBeacon()`'s, for the same underlying reason `data` above
   * is. Normally a node's encryption key propagates to others only via
   * `IDENTITY_REQUEST`/`IDENTITY_RESPONSE`, kicked off on `peer:connected`
   * (`startIdentitySync()`) — a pure Beacon Mode device never connects to
   * anyone, so without this, nobody who only heard its broadcast could ever
   * learn its encryption key, and an Emergency Node operator's reply
   * (`sendPrivateMessage()`, which requires the recipient's key to already
   * be known) would fail. Carrying it inline lets every hop that accepts
   * this announce also accept the identity claim
   * (`acceptIdentityAnnouncement()`), the same self-contained-single-packet
   * shape already used for `data`.
   */
  senderAnnouncement?: IdentityAnnouncement;
}

interface SyncRequestPayload {
  /** Content ids the sender already knows about (has locally, or has previously learned of via sync) — spec §33. */
  knownContentIds: string[];
}

interface SyncResponsePayload {
  /** Metadata only, never the bytes (spec §33: "confrontare cataloghi", not re-transfer everything). */
  entries: ContentMetadata[];
}

interface IdentityRequestPayload {
  /** Node ids the sender already has a directory entry for — mirrors SyncRequestPayload's shape for content. */
  knownNodeIds: string[];
}

interface IdentityResponsePayload {
  announcements: IdentityAnnouncement[];
}

/**
 * A PRIVATE_MESSAGE carries the sender's own self-signed `IdentityAnnouncement`
 * alongside the ciphertext. Identity sync (like catalog sync) only exchanges
 * entries point-to-point at connection time and is never retroactively
 * re-announced to already-connected peers — so a destination reached only
 * via a relay that met the sender *after* the destination's own sync round
 * would otherwise never learn the sender's encryption key and could never
 * decrypt. Piggybacking a self-verifiable announcement removes that
 * dependency on sync ordering entirely: the destination can always decrypt
 * as long as the announcement's signature checks out.
 */
interface PrivateMessagePayload extends EncryptedPayload {
  senderAnnouncement: IdentityAnnouncement;
}

/**
 * A PRIVATE_MESSAGE payload's `text` field, if it has one shaped as a plain
 * chat message — used by `sendPrivateMessage()`/`handlePrivateMessage()` to
 * decide what's worth recording into `messageHistory` (never assumes
 * `payload` is trusted or well-formed; other private-message payloads
 * simply aren't chat messages). A `text` longer than
 * `MAX_MESSAGE_TEXT_LENGTH` is treated the same as a missing one — this is
 * the one place both the send and the *receive* path funnel through, so it
 * has to reject an oversized message on its own: a connected peer can send
 * an arbitrarily large `PRIVATE_MESSAGE` directly (spec §57, no HTTP layer
 * or its own request-body limit is involved on that path at all), unlike
 * `POST /api/messages`'s own length check, which only ever sees messages
 * *this* node originates.
 */
function extractChatText(payload: unknown): string | undefined {
  if (payload && typeof payload === "object" && typeof (payload as { text?: unknown }).text === "string") {
    const text = (payload as { text: string }).text;
    return text.length <= MAX_MESSAGE_TEXT_LENGTH ? text : undefined;
  }
  return undefined;
}

/**
 * Single-hop "Observation" attribution — shared by `considerDrop()` and
 * `considerEmergencyBeacon()`: whoever delivered a `CONTENT_ANNOUNCE`/sync
 * entry directly to this node, unless that's the content's own publisher
 * (a direct, non-relayed reception — recording "received from myself"
 * would be circular and useless). Never a full multi-hop path, only the
 * single hop closest to *this* node — see `Drop.receivedFrom`/
 * `EmergencyBeaconSighting.receivedFrom`'s own doc comments for why.
 */
function singleHopReceivedFrom(fromPeerId: string, publisherId: string): string | undefined {
  return fromPeerId !== publisherId ? fromPeerId : undefined;
}

/**
 * Distance-vector route advertisement (spec §22), exchanged directly
 * between neighbors like IDENTITY_REQUEST/RESPONSE — never flooded, since
 * it only ever concerns the two nodes on that link. `cost: null` withdraws
 * a destination (its route via the sender no longer exists), matching the
 * shape of a normal advertisement so the same handler processes both.
 */
interface RouteAnnouncePayload {
  routes: Array<{ destination: string; cost: number | null }>;
}

/** Proactive broadcast of a locally-offered service (spec §35) — flooded like CONTENT_QUERY, delivered to and re-forwarded by every relay along the way, so the whole mesh eventually learns of it without needing to ask. */
interface ServiceAnnouncePayload {
  announcement: ServiceAnnouncement;
}

/** "Who offers serviceId?" — broadcast fallback for a service this node hasn't already learned of via SERVICE_ANNOUNCE (spec §35), mirrors CONTENT_QUERY. */
interface ServiceQueryPayload {
  serviceId: string;
}

/** Actual invocation ("CALL service://ai", spec §37) of a specific known provider's service — unicast, unlike the two broadcast discovery packets above. */
interface ServiceRequestPayload {
  serviceId: string;
  payload: unknown;
}

/**
 * Serves two distinct replies with one packet type, matching spec §49's
 * minimal 4-type service protocol: a reply to SERVICE_QUERY carries
 * `queryId` + `announcement` (mirrors CONTENT_FOUND); a reply to
 * SERVICE_REQUEST carries `requestId` + exactly one of `result`/`error`
 * (mirrors CONTENT_COMPLETE, but without chunking — a service call/result
 * is assumed to fit in one packet, unlike arbitrary-size content).
 */
interface ServiceResponsePayload {
  serviceId: string;
  queryId?: string;
  announcement?: ServiceAnnouncement;
  requestId?: string;
  result?: unknown;
  error?: string;
}

/**
 * A mesh node (spec §7): wires identity, peer table, one or more transports,
 * controlled-flooding routing and the content-centric protocol together.
 * This is `nomad-node` (spec §13), currently implementing milestones 0-7 of
 * docs/roadmap.md.
 *
 * `NomadNode` is this class's historical name, dating to when this project
 * was itself called "Nomad-Net" — renamed **ARALD** on 4 September 2026
 * after a due-diligence review found the name overlapped with two unrelated
 * external projects (NomadNet by Mark Qvist, and Project N.O.M.A.D., the
 * external service this project's gateway optionally connects to — see
 * `docs/due-diligence-naming-2026-09-04.md` and `docs/reuse-vs-new.md`). The
 * class itself was not renamed — it is never visible outside this codebase,
 * and renaming it would touch several hundred references across `node/src/`
 * and `tests/` for no external benefit. No code from either external
 * project was copied here, and none of their rights are claimed or
 * infringed by this name — the overlap was in naming and application
 * domain only.
 */
export class NomadNode extends EventEmitter {
  readonly identity: Identity;
  readonly displayName: string;
  readonly peers = new PeerTable();
  readonly contentStore: ContentStore;
  /** Content known to exist elsewhere in the mesh via catalog sync (spec §33-34, milestone 13) but not fetched locally. */
  readonly remoteCatalog: RemoteCatalog;
  /** Per-node-id trust state (spec §54): SEEN/VERIFIED are earned automatically, TRUSTED/ADMIN are operator-assigned. */
  readonly trust: TrustManager;
  /** Known node id -> encryption key bindings (spec §52), propagated peer-to-peer like remoteCatalog. Deliberately never holds this node's own entry — see `ownAnnouncement`. */
  readonly peerDirectory: PeerDirectory;
  /** This node's X25519 key pair, used only for end-to-end encrypted private messages. */
  readonly encryptionIdentity: EncryptionIdentity;
  /**
   * This node's own self-signed identity announcement. Kept as a dedicated
   * field rather than the first entry ever inserted into `peerDirectory`
   * (as it briefly was) — that map is bounded and FIFO-evicting, and being
   * first in meant it was always the *first* thing evicted once the
   * directory filled up, silently breaking both `sendPrivateMessage()`
   * (piggybacks this) and `handleIdentityRequest()` (advertises it to new
   * peers). Special-cased at the two call sites that need it instead,
   * mirroring how `routingTable` never stores a route to this node itself.
   */
  private readonly ownAnnouncement: IdentityAnnouncement;
  /** Best known {nextHop, cost} per destination (spec §22), learned via ROUTE_ANNOUNCE. Unicast sends prefer a known route; flooding remains the fallback/bootstrap and is still used for broadcasts. */
  readonly routingTable: RoutingTable;
  /** Services known to exist elsewhere in the mesh (spec §35), via SERVICE_ANNOUNCE or a SERVICE_QUERY reply — analogous to remoteCatalog for content. */
  readonly services: ServiceDirectory;
  /** Local-only history of 1:1 private chat messages sent/received via `sendPrivateMessage()` (spec §56 "private messages") — never signed or propagated, purely for a thin HTTP client (`web-ui.ts`'s `/api/messages`) to poll. */
  readonly messageHistory: MessageHistory;
  /** Local, best-effort view of public (unencrypted) chat channels this node has learned about — built from already-verified `content://` publications (`chat:<channel>` naming convention, `public-channels.ts`), unlike `messageHistory` which is never itself part of the mesh's own propagated state. */
  readonly publicChannels: PublicChannels;
  /** Encrypted group chats this node is a member of — created via `createGroup()` or joined via a `PRIVATE_MESSAGE` invite (`considerGroupInvite()`), never a mesh-wide catalog the way `publicChannels`/`remoteCatalog` are (spec §56, docs/next-steps.md Opzione J, groups.ts). */
  readonly groups: Groups;
  /**
   * Opportunistically-shared positions this node has received via
   * `PRIVATE_MESSAGE` (`shareLocation()`/`considerLocationReport()`,
   * location-registry.ts) — latest report per sender only, consent-gated at
   * the sender's end (a report only ever arrives because its sender
   * explicitly called `shareLocation()` toward this node). A normal node
   * never exposes this over HTTP at all; only a node explicitly started
   * with `WebUiOptions.exposeLocationRegistry` does, see `location-registry.ts`'s
   * own doc comment for the full access-control reasoning.
   */
  readonly locationRegistry: LocationRegistry;
  /**
   * Local, best-effort view of drops — location-tagged public notices
   * (`docs/next-steps.md`), built entirely from already-verified `content://`
   * publications named `DROP_CONTENT_NAME` (`drops.ts`). Unlike
   * `locationRegistry`, a drop is public mesh content (spec §56 doesn't list
   * it as something to protect) — no dedicated-node/opt-in gating, any
   * ordinary gateway can serve `GET /api/drops`, same tier as `publicChannels`.
   */
  readonly drops: Drops;
  /**
   * Registry of physically-deployed Fixed/Mobile Relay hardware
   * (`docs/beacon.md`, "Fixed Relay e Registro dei relay") — static fields
   * entered once by an operator via `registerRelay()`, dynamic online/
   * last-seen state derived automatically from real peer connectivity (see
   * `addTransport()`'s `peer:connected`/`peer:disconnected` wiring below).
   * Same opt-in HTTP exposure model as `locationRegistry`
   * (`WebUiOptions.exposeRelayRegistry`) — see `relay-registry.ts`'s own
   * doc comment for why it needs neither lazy expiry nor trust-weighted
   * eviction, unlike `locationRegistry`/`drops`.
   */
  readonly relayRegistry: RelayRegistry;
  /**
   * Local sightings of emergency SOS beacons (`docs/beacon.md`, "Cosa manca
   * davvero" #1/#3 — the Emergency Node registry) this node has learned
   * about, via `sendEmergencyBeacon()` (this node originating one) or
   * `considerEmergencyBeacon()` (a `CONTENT_ANNOUNCE`/sync entry naming
   * `EMERGENCY_BEACON_CONTENT_NAME`). Same opt-in HTTP exposure model as
   * `locationRegistry`/`relayRegistry` (`WebUiOptions.exposeEmergencyBeacons`)
   * — see `emergency-beacon.ts`'s own doc comment for why it needs neither
   * lazy expiry nor trust-weighted eviction, unlike `drops`/`locationRegistry`.
   */
  readonly emergencyBeacons: EmergencyBeacons;

  /**
   * Content deposited on this specific node via a Node Append
   * (`docs/beacon.md`, "Directed Content Delivery + Node Append") —
   * populated by `considerNodeAppend()`, exposed read-only and
   * unconditionally via `web-ui.ts`'s `GET /api/node-appends`, same
   * always-on public-read posture as `drops` (never an opt-in flag like
   * `locationRegistry`/`relayRegistry`, since the intended reader is
   * "whoever connects to this node", not a dedicated operator).
   */
  readonly nodeAppends: NodeAppends;

  /**
   * Directory pubblica delle destinazioni di "Consegna esterna differita"
   * apprese dalla mesh (`docs/service-catalog.md`) — costruita interamente
   * da `content://` già verificato (`EXTERNAL_DELIVERY_DIRECTORY_CONTENT_NAME`,
   * `considerExternalDeliveryDirectory()`), mai propagata/firmata a sé.
   * Esposta senza gate via `web-ui.ts`'s `GET /api/external-delivery-destinations`
   * — stesso trattamento sempre-pubblico di `drops`/`nodeAppends`: non
   * contiene mai l'URL di consegna reale né una password, solo etichette/
   * chiavi pubbliche pensate per popolare un menu a tendina lato client.
   */
  readonly externalDeliveryDirectory: ExternalDeliveryDirectory;
  /**
   * Coda di invii "Consegna esterna differita" arrivati su questo nodo e
   * ancora in attesa di consegna reale verso l'esterno — popolata da
   * `handleExternalDelivery()` solo quando `externalDeliveryAllowlist` è
   * configurata (questo nodo offre il ruolo di BOX), mai esposta via HTTP
   * (a differenza di `drops`/`nodeAppends`, contiene solo ciphertext opaco
   * a questo stesso nodo — nulla da mostrare a un lettore comunque).
   */
  readonly externalDeliveryQueue: ExternalDeliveryQueue;

  private readonly defaultTtl: number;
  private readonly contentRequestTimeoutMs: number;
  private readonly contentProviderTimeoutMs: number;
  private readonly minTrustToRelay?: TrustLevel;
  private readonly minTrustForNodeAppend: TrustLevel;
  private readonly minTrustForRelayCommand: TrustLevel;
  private readonly emergencyBeaconKey: Buffer | undefined;
  private readonly positionTrackKey: Buffer | undefined;
  private readonly trackRelayLimiter: TrackRelayLimiter;
  private readonly maxTrackHops: number;
  private lastTrackCounter: number | undefined;
  /** Track history of every sender seen (only filled when `positionTrackKey` is set). */
  readonly positionTracks: PositionTrackStore;
  private readonly externalDeliveryAllowlist: ExternalDeliveryAllowlist | undefined;
  private readonly discoveryServiceUrl: string | undefined;
  private readonly discoveryPublicAddress: string | undefined;
  private readonly discoveryPublicLabel: string | undefined;
  /**
   * Public (unlike every other per-instance cap in this list) so
   * `web-ui.ts`'s `POST /api/external-delivery` can size its own HTTP
   * body-read limit to match this node's actual configured cap (base64
   * encoding + JSON overhead need headroom beyond the raw byte count) —
   * `sendExternalDelivery()` re-validates it independently regardless, this
   * only avoids the HTTP layer rejecting a body the mesh layer would have
   * accepted, or accepting one it's certain to reject anyway.
   */
  readonly maxExternalDeliveryPayloadBytes: number;
  /** Reentrancy guard for `attemptExternalDeliveries()` — see that method's own doc comment for why an overlapping `setInterval` tick must never run a second pass concurrently. */
  private externalDeliveryAttemptInFlight = false;
  private readonly seenCache = new SeenCache();
  private readonly requesterAssembler: ChunkAssembler;
  private readonly relayAssembler: ChunkAssembler;
  private readonly transports: Transport[] = [];
  private readonly peerTransport = new Map<string, Transport>();
  /**
   * How many currently-connected transports reference each peer id — exists solely to gate
   * `relayRegistry.markOnline()`/`markOffline()` correctly (found by review). `peers`/`peerTransport`
   * above are last-write-wins across multiple transports on the same node (no refcounting), which is
   * harmless for their own existing uses (routing/pending-delivery only ever care "is there *a*
   * route right now", not "how many") but would be a real bug for relay online/offline status: a
   * relay simultaneously reachable via two transports (e.g. TCP and a simulated radio,
   * `tests/integration/mixed-transport.test.ts` shows a node running both) would be wrongly marked
   * offline the moment either single link dropped, even while the other kept it fully reachable.
   * Deliberately scoped to just this — not a general fix for `peers`/`peerTransport`'s own
   * last-write-wins behavior, which is a wider pre-existing shape out of scope here.
   */
  private readonly peerConnectionCounts = new Map<string, number>();
  private readonly pendingContentRequests = new Map<string, PendingContentEntry>();
  private readonly pendingDeliveries: PendingDeliveryQueue;
  private readonly rateLimiter: RateLimiter;
  /**
   * Separate `RateLimiter` instance for `ingestSignedContent()`/`ingestSignedNodeAppend()` — found
   * by review ("Pezzo 2" del canale di comando, `docs/security.md` voce #82), applying equally to
   * `ingestSignedContent()` (Pezzo 1): both used to key `this.rateLimiter.allow()` on the HTTP
   * caller's *claimed* `publisherId`, sharing the exact same keyspace `handlePacket()` uses for
   * `fromPeerId` — a real, currently-connected transport peer's own packet budget. An HTTP caller
   * who already knows this Box's network password (the same shared secret handed out for ordinary
   * mobile pairing, not proof of being a vetted identity) could claim `publisherId` equal to a real
   * connected peer's `nodeId` and burn that peer's window with garbage that never even verifies —
   * `this.rateLimiter.allow()` runs before signature verification (safe for *that caller's own*
   * budget, since a lie about identity fails verification below regardless, but not safe for a
   * *third party's* shared window when both paths use the same map). A separate instance closes
   * this cross-path collision entirely: an HTTP-ingest claim can never share a bucket with a real
   * transport peer's own traffic, regardless of what identity it claims.
   */
  private readonly ingestRateLimiter: RateLimiter;
  private readonly relayPolicy: RelayPolicy;
  /** Services this node itself offers (spec §35), registered via `registerService()` — never network-fed, so unlike `services` this needs no bound. */
  private readonly localServices = new Map<string, { announcement: ServiceAnnouncement; handler: ServiceHandler }>();
  /** In-flight `callService()` invocations awaiting their SERVICE_RESPONSE, keyed by the SERVICE_REQUEST packet's own id. */
  private readonly pendingServiceCalls = new Map<
    string,
    { providerId: string; resolve: (result: unknown) => void; reject: (err: Error) => void; timeout: NodeJS.Timeout }
  >();
  /** In-flight `callService()` invocations currently awaiting a *local* handler (`withServiceTimeout()`) — tracked separately from `pendingServiceCalls` (which only ever holds remote, network-bound calls) so `stop()` can reject these too instead of leaving them alive past shutdown, found by review. */
  private readonly pendingLocalServiceCalls = new Set<{ reject: (err: Error) => void }>();
  /** Content ids `considerChannelMessage()` currently has a `getContent()` fetch in flight for — bounds concurrency to `MAX_CONCURRENT_CHANNEL_FETCHES` (see its own doc comment) and avoids issuing a second fetch for a content id already being retrieved. */
  private readonly pendingChannelFetches = new Set<string>();
  /** Same purpose as `pendingChannelFetches`, for `considerDrop()` — bounds concurrency to `MAX_CONCURRENT_DROP_FETCHES`. */
  private readonly pendingDropFetches = new Set<string>();
  /** Same purpose as `pendingDropFetches`, for `considerEmergencyBeacon()` — bounds concurrency to `MAX_CONCURRENT_BEACON_FETCHES`. */
  private readonly pendingBeaconFetches = new Set<string>();
  /** Same purpose as `pendingDropFetches`, for `considerExternalDeliveryDirectory()` — its own independent budget, bounds concurrency to `MAX_CONCURRENT_EXTERNAL_DELIVERY_DIRECTORY_FETCHES`. */
  private readonly pendingExternalDeliveryDirectoryFetches = new Set<string>();
  /** Sliding-window state for `MAX_ELEVATED_DROPS_PER_WINDOW` (see its own doc comment) — `publishDrop({ kind: "hazard" | "emergency" })` checks and updates this before publishing. */
  private elevatedDropWindow: { windowStart: number; count: number } = { windowStart: 0, count: 0 };
  /** Sliding-window state for `MAX_EMERGENCY_BEACON_PER_WINDOW` (see its own doc comment) — `sendEmergencyBeacon()` checks and updates this before publishing. */
  private emergencyBeaconWindow: { windowStart: number; count: number } = { windowStart: 0, count: 0 };
  /** Sliding-window state for `MAX_ELEVATED_NODE_APPENDS_PER_WINDOW` (see its own doc comment) — `appendToNode({ kind: "hazard" | "emergency" })` checks and updates this before sending. */
  private elevatedNodeAppendWindow: { windowStart: number; count: number } = { windowStart: 0, count: 0 };
  /** Sliding-window state for `MAX_HTTP_INGESTED_NODE_APPENDS_PER_WINDOW` (see its own doc comment) — `ingestSignedNodeAppend()` checks and updates this for every accepted submission, regardless of `kind`. */
  private httpIngestedNodeAppendWindow: { windowStart: number; count: number } = { windowStart: 0, count: 0 };
  /** Sliding-window state for `MAX_HTTP_INGESTED_RELAY_COMMANDS_PER_WINDOW` (see its own doc comment) — `ingestSignedRelayCommand()` checks and updates this for every accepted submission. */
  private httpIngestedRelayCommandWindow: { windowStart: number; count: number } = { windowStart: 0, count: 0 };
  /** Sliding-window state for `MAX_HTTP_INGESTED_EXTERNAL_DELIVERIES_PER_WINDOW` (see its own doc comment) — `ingestExternalDelivery()` checks and updates this for every accepted submission, regardless of `destinationId`. */
  private httpIngestedExternalDeliveryWindow: { windowStart: number; count: number } = { windowStart: 0, count: 0 };
  /** Sliding-window state for `MAX_RELAY_COMMANDS_PER_WINDOW` (see its own doc comment) — `sendRelayCommand()` checks and updates this before sending. */
  private relayCommandWindow: { windowStart: number; count: number } = { windowStart: 0, count: 0 };
  /**
   * Replay protection for `considerRelayCommand()`/`ingestSignedRelayCommand()`
   * (see their own doc comments) — the timestamp of the last *accepted*
   * relay command from each sender, keyed by that sender's node id. **No
   * longer unconditionally safe to leave unbounded** ("Pezzo 4" del canale
   * di comando, `docs/security.md` voce #83, found necessary proactively —
   * same lesson `NodeAppends`' own `trustRank` fix already taught, "Pezzo 2",
   * voce #82): an entry used to only ever exist for a sender that already
   * cleared `minTrustForRelayCommand` (ADMIN by default), a small,
   * operator-curated set — true no longer, since `ingestSignedRelayCommand()`
   * deliberately does *not* consult `this.trust` (see that method's own doc
   * comment for why). `trustRank` (constructor, same wiring `ContentStore`/
   * `NodeAppends` already use) means a lower-trust entry is evicted first if
   * this ever fills up — bounding memory growth from a flood of throwaway
   * HTTP-ingested identities without needing to touch the admission
   * decision itself.
   */
  private readonly lastAcceptedRelayCommandAt: BoundedFifoMap<string, number>;
  /** Monotonic counter backing `sendRelayCommand()`'s own timestamps (see that method's own comment) — guarantees every command this node sends is strictly newer than the last, even across two calls landing in the same `Date.now()` millisecond. */
  private lastSentRelayCommandTimestamp = 0;
  /**
   * Optional advertising-only transport for Beacon Mode (`transports/beacon-broadcast.ts`)
   * — deliberately **not** part of `transports`/`peerTransport` above:
   * `BeaconBroadcastTransport` isn't a `Transport` (no connect/peer
   * semantics), so it must never be reachable through `floodExcept()`'s
   * peer iteration. Wired via `setBroadcastTransport()`, consulted only by
   * `sendEmergencyBeacon()`.
   */
  private broadcastTransport: BeaconBroadcastTransport | undefined;
  /** Timers scheduled by `sendEmergencyBeacon()`'s broadcast repeats — tracked so `stop()` can cancel them, same discipline already applied to `pendingServiceCalls`'/`pendingLocalServiceCalls`' own timeouts (found necessary there by review). Without this, a repeat could still fire `broadcastTransport.advertise()` after the node (and its transports) have already stopped. */
  private readonly pendingBeaconRepeats = new Set<NodeJS.Timeout>();
  private started = false;

  constructor(options: NomadNodeOptions = {}) {
    super();
    this.identity = options.identity ?? Identity.generate();
    this.displayName = options.displayName ?? `NODE-${this.identity.nodeId.slice(0, 8)}`;
    this.defaultTtl = options.defaultTtl ?? 8;
    this.contentRequestTimeoutMs = options.contentRequestTimeoutMs ?? 3000;
    this.contentProviderTimeoutMs = options.contentProviderTimeoutMs ?? 1200;
    this.minTrustToRelay = options.minTrustToRelay;
    this.pendingDeliveries = new PendingDeliveryQueue({
      ttlMs: options.storeAndForwardTtlMs,
      maxSize: options.maxPendingDeliveries,
    });
    this.trust = new TrustManager({ maxSize: options.maxTrustEntries });
    // Same trust-weighted eviction as remoteCatalog/peerDirectory/routingTable/services below, with
    // one addition: this node's own published content must outrank anything network-sourced, since
    // this node's own id is never recorded in its own trust table (see OWN_CONTENT_TRUST_RANK).
    this.contentStore = new ContentStore({
      maxSize: options.maxContentStoreEntries,
      trustRank: (publisherId) => (publisherId === this.nodeId ? OWN_CONTENT_TRUST_RANK : trustRank(this.trust.get(publisherId))),
    });
    // A full catalog/directory evicts the least-trusted entry first, not just the oldest — the
    // same defense TrustManager already applies to itself (spec §57, docs/security.md).
    this.remoteCatalog = new RemoteCatalog({
      maxSize: options.maxRemoteCatalogEntries,
      trustRank: (publisherId) => trustRank(this.trust.get(publisherId)),
    });
    this.rateLimiter = new RateLimiter({
      maxPacketsPerWindow: options.maxPacketsPerWindow,
      windowMs: options.rateLimitWindowMs,
    });
    // Same tuning as this.rateLimiter above, but its own instance/keyspace — see that field's own
    // doc comment for why sharing one instance between real transport peers and HTTP-ingest claims
    // was a cross-path DoS vector.
    this.ingestRateLimiter = new RateLimiter({
      maxPacketsPerWindow: options.maxPacketsPerWindow,
      windowMs: options.rateLimitWindowMs,
    });
    this.relayPolicy = new RelayPolicy(options.relayPolicy);
    this.encryptionIdentity = options.encryptionIdentity ?? EncryptionIdentity.generate();
    this.peerDirectory = new PeerDirectory({
      maxSize: options.maxPeerDirectoryEntries,
      trustRank: (nodeId) => trustRank(this.trust.get(nodeId)),
    });
    if (options.deviceClass !== undefined && !isValidDeviceClass(options.deviceClass)) {
      throw new Error(`deviceClass must be 1-${MAX_DEVICE_CLASS_LENGTH} characters`);
    }
    this.ownAnnouncement = signIdentityAnnouncement(this.identity, this.encryptionIdentity, options.deviceClass);
    // Same trust-aware eviction as remoteCatalog/peerDirectory above — a route's only claim to
    // trust is the trust level of the peer that announced it (routes carry no signature of their
    // own, unlike content/identity/service claims), so eviction must be weighted by that instead
    // of falling back to plain FIFO.
    this.routingTable = new RoutingTable({
      maxSize: options.maxRoutingTableEntries,
      maxCost: options.maxRouteCost,
      trustRank: (nextHop) => trustRank(this.trust.get(nextHop)),
    });
    const assemblerOptions = { maxEntries: options.maxChunkAssemblyEntries, maxChunksPerEntry: options.maxChunksPerContent };
    this.requesterAssembler = new ChunkAssembler(assemblerOptions);
    this.relayAssembler = new ChunkAssembler(assemblerOptions);
    this.services = new ServiceDirectory({
      maxSize: options.maxServiceDirectoryEntries,
      trustRank: (providerId) => trustRank(this.trust.get(providerId)),
    });
    this.messageHistory = new MessageHistory({
      maxPeers: options.maxMessageHistoryPeers,
      maxMessagesPerPeer: options.maxMessagesPerPeer,
      trustRank: (peer) => trustRank(this.trust.get(peer)),
    });
    this.publicChannels = new PublicChannels({
      maxChannels: options.maxPublicChannels,
      maxMessagesPerChannel: options.maxMessagesPerChannel,
      trustRank: (author) => trustRank(this.trust.get(author)),
    });
    this.groups = new Groups({
      maxGroups: options.maxGroups,
      maxMessagesPerGroup: options.maxMessagesPerGroup,
      trustRank: (createdBy) => trustRank(this.trust.get(createdBy)),
    });
    this.locationRegistry = new LocationRegistry({
      maxReports: options.maxLocationReports,
      maxReportAgeMs: options.maxLocationReportAgeMs,
      trustRank: (reporterId) => trustRank(this.trust.get(reporterId)),
    });
    this.drops = new Drops({
      maxDrops: options.maxDrops,
      trustRank: (author) => trustRank(this.trust.get(author)),
    });
    this.relayRegistry = new RelayRegistry({ maxRelays: options.maxRelays });
    this.emergencyBeacons = new EmergencyBeacons({ maxBeacons: options.maxEmergencyBeacons });
    // trustRank wired (found by review, "Pezzo 2", docs/security.md voce #82): NodeAppends' own
    // doc comment above explains why plain FIFO stopped being safe once ingestSignedNodeAppend()
    // started recording entries without passing minTrustForNodeAppend's gate first.
    this.nodeAppends = new NodeAppends({ maxNodeAppends: options.maxNodeAppends, trustRank: (author) => trustRank(this.trust.get(author)) });
    // trustRank wired for the same reason (Pezzo 4, docs/security.md voce #83): see this field's
    // own doc comment for why plain unbounded storage stopped being safe.
    this.lastAcceptedRelayCommandAt = new BoundedFifoMap({
      maxSize: MAX_TRACKED_RELAY_COMMAND_SENDERS,
      evictionScore: (senderId) => trustRank(this.trust.get(senderId)),
    });
    this.minTrustForNodeAppend = options.minTrustForNodeAppend ?? TrustLevel.VERIFIED;
    this.minTrustForRelayCommand = options.minTrustForRelayCommand ?? TrustLevel.ADMIN;
    if (options.emergencyBeaconKey !== undefined && options.emergencyBeaconKey.length !== 32) {
      throw new Error("NomadNode: emergencyBeaconKey must be exactly 32 bytes (AES-256-GCM)");
    }
    this.emergencyBeaconKey = options.emergencyBeaconKey;
    if (options.positionTrackKey !== undefined && options.positionTrackKey.length !== TRACK_KEY_BYTES) {
      throw new Error("NomadNode: positionTrackKey must be exactly 32 bytes");
    }
    this.positionTrackKey = options.positionTrackKey;
    this.trackRelayLimiter = new TrackRelayLimiter(options.trackRelay);
    const hops = options.maxTrackHops;
    this.maxTrackHops = hops !== undefined && Number.isInteger(hops) && hops >= 0 && hops <= 8 ? hops : 3;
    this.positionTracks = new PositionTrackStore();
    this.discoveryServiceUrl = options.discoveryServiceUrl;
    this.discoveryPublicAddress = options.discoveryPublicAddress;
    this.discoveryPublicLabel = options.discoveryPublicLabel;
    this.externalDeliveryAllowlist = options.externalDeliveryAllowlist;
    this.maxExternalDeliveryPayloadBytes = options.maxExternalDeliveryPayloadBytes ?? DEFAULT_MAX_EXTERNAL_DELIVERY_PAYLOAD_BYTES;
    this.externalDeliveryDirectory = new ExternalDeliveryDirectory({ maxPublishers: options.maxExternalDeliveryDirectoryPublishers });
    this.externalDeliveryQueue = new ExternalDeliveryQueue({
      maxEntries: options.maxExternalDeliveryEntries,
      maxTotalBytes: options.maxExternalDeliveryBytes,
      ttlMs: options.externalDeliveryTtlMs,
    });
  }

  get nodeId(): string {
    return this.identity.nodeId;
  }

  get status(): "ONLINE" | "OFFLINE" {
    return this.started ? "ONLINE" : "OFFLINE";
  }

  /** This node's own self-declared device class (`NomadNodeOptions.deviceClass`), if any — see that option's own doc comment for the full "display-only" scope. */
  get deviceClass(): string | undefined {
    return this.ownAnnouncement.deviceClass;
  }

  /** Packets currently held for a destination that wasn't reachable yet (spec §30, milestone 12). */
  get pendingDeliveryCount(): number {
    return this.pendingDeliveries.size;
  }

  addTransport(transport: Transport): void {
    transport.onTrackFrame?.((frame, ttl) => this.handleTrackFrame(frame, ttl));
    transport.onTransmit?.((frameBytes) => this.emit("radio:tx", frameBytes, transport.id));
    transport.onPacket((packet, fromPeerId) => this.handlePacket(packet, fromPeerId));
    transport.onPeerConnected((peerId, address) => {
      this.peers.upsert(peerId, address);
      this.peerTransport.set(peerId, transport);
      this.trust.markSeen(peerId);
      this.peerConnectionCounts.set(peerId, (this.peerConnectionCounts.get(peerId) ?? 0) + 1);
      this.relayRegistry.markOnline(peerId);
      this.emit("peer:connected", peerId);
      void this.flushPendingDeliveries();
      void this.startCatalogSync(peerId);
      void this.startIdentitySync(peerId);
      const isNewDirectRoute = this.routingTable.offer(peerId, peerId, 1);
      void this.announceRoutes(peerId);
      // A brand-new direct neighbor is news to every *other* already-connected peer too — without this,
      // only peerId itself (via the full-table announceRoutes above) ever hears about it, and nobody else
      // discovers this link exists until some unrelated future update happens to carry it along.
      if (isNewDirectRoute) {
        for (const peer of this.peers.list()) {
          if (peer.id === peerId) continue;
          void this.announceRoutes(peer.id, [peerId]);
        }
      }
    });
    transport.onPeerDisconnected((peerId) => {
      this.peers.remove(peerId);
      this.peerTransport.delete(peerId);
      this.rateLimiter.reset(peerId);
      // Only mark offline once the *last* transport connected to this peer has dropped (found by
      // review) — see peerConnectionCounts's own doc comment for why peers/peerTransport above can't
      // be trusted for this same decision.
      const remaining = (this.peerConnectionCounts.get(peerId) ?? 1) - 1;
      if (remaining <= 0) {
        this.peerConnectionCounts.delete(peerId);
        this.relayRegistry.markOffline(peerId);
      } else {
        this.peerConnectionCounts.set(peerId, remaining);
      }
      this.emit("peer:disconnected", peerId);
      const withdrawn = this.routingTable.removeRoutesVia(peerId);
      if (withdrawn.length > 0) this.broadcastWithdrawal(withdrawn, peerId);
    });
    this.transports.push(transport);
  }

  async start(): Promise<void> {
    for (const transport of this.transports) await transport.start();
    this.started = true;
  }

  async stop(): Promise<void> {
    for (const transport of this.transports) await transport.stop();
    this.started = false;
    // Otherwise each in-flight callService() invocation (past the discovery stage) would keep its
    // promise, closures and setTimeout alive for up to its own full timeoutMs after the node — and
    // its transports — have already stopped, since no more SERVICE_RESPONSE can ever arrive to
    // settle it. Known gap this doesn't cover: a call still inside discoverService() (i.e. not yet
    // in pendingServiceCalls) has the same unaddressed leak shape as the pre-existing
    // waitForPeerKey()/pendingContentRequests waiters — out of scope here, see docs/security.md.
    for (const pending of this.pendingServiceCalls.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("node stopped while the service call was still in flight"));
    }
    this.pendingServiceCalls.clear();
    // Same reasoning as pendingServiceCalls just above, for a locally-served callService() instead
    // of a remote one — found missing by review. Each entry's own reject() (withServiceTimeout())
    // clears its underlying setTimeout too, so this also prevents the timer itself from outliving
    // stop() by up to the rest of timeoutMs.
    for (const pending of this.pendingLocalServiceCalls) {
      pending.reject(new Error("node stopped while the service call was still in flight"));
    }
    this.pendingLocalServiceCalls.clear();
    // Same reasoning as the two loops just above — a scheduled broadcast repeat firing after this
    // node's transports have already stopped would call into a BeaconBroadcastTransport whose medium
    // registration may itself be gone, for no benefit (nobody still cares about this run's advertising).
    for (const timer of this.pendingBeaconRepeats) clearTimeout(timer);
    this.pendingBeaconRepeats.clear();
  }

  async connect(address: PeerAddress, transportId?: string): Promise<string> {
    const transport = this.pickTransport(transportId);
    const peerId = await transport.connect(address);
    this.peers.upsert(peerId, address);
    this.peerTransport.set(peerId, transport);
    return peerId;
  }

  /**
   * Publishes local content, making it discoverable via CONTENT_QUERY
   * (spec §23-25). Signs the full metadata — not just the content id — with
   * this node's identity (spec §55), so any other node that later receives
   * it can verify both that the bytes are unmodified AND that the claimed
   * name/type/size actually came from this publisher, not relabeled by a
   * relay along the way. Goes through the same `putVerified` trust gate as
   * content received from the network, rather than a separate
   * "local, unchecked" path.
   *
   * `options.ttlMs`, if given, sets the content's expiry (spec §24) —
   * signed alongside the rest of the metadata so no relay can tamper with
   * it later. Omitted means the content never expires. Note that an
   * extremely small `ttlMs` can in principle race `putVerified()`'s own
   * expiry check below (both read `Date.now()`, moments apart) — pick a
   * value that comfortably outlives a single synchronous call if the
   * content actually needs to be servable at all after publishing.
   *
   * `options.announce`, if true, additionally floods a `CONTENT_ANNOUNCE`
   * (metadata only, see `ContentAnnouncePayload`) so already-connected
   * peers learn of this content immediately instead of waiting for a pull
   * query or the next catalog sync — for content where that latency
   * matters (an emergency bulletin, a new chat message), not the default
   * for routine publishing. `options.priority` sets that announce's
   * priority (default `Priority.CONTENT`, unchanged from before this
   * option existed); ignored if `announce` is not set.
   *
   * `options.priority` is now *also* carried into the stored/signed `ContentMetadata.priority`
   * (`docs/next-steps.md`, "Priorità immediata"), independent of whether `announce` is set — a
   * passively-cached piece of content (never announced, only pulled or relay-cached) deserves the
   * same priority-aware eviction protection as one that was. Left `undefined` when the caller
   * doesn't pass it, same as every other optional signed field here — never defaulted to
   * `Priority.CONTENT` at this layer, unlike the announce packet's own fallback just above, so a
   * caller that only cares about announce urgency and never asked for persisted priority doesn't
   * silently start tagging its content either.
   */
  publishContent(name: string, mimeType: string, data: Buffer, options: { ttlMs?: number; announce?: boolean; priority?: Priority } = {}): ContentMetadata {
    // "ARALD Content Compression & Optimization" (docs/next-steps.md): tried, kept only if it
    // actually helped — stored/signed/chunked bytes are whichever of the two compressForTransfer()
    // returns, transparently to every caller of this method (drops, beacons, external-delivery
    // directory, ordinary files — none of them had to change for this).
    const { data: storedData, encoding, originalSize } = compressForTransfer(data);
    const contentId = computeContentId(storedData);
    const size = storedData.length;
    const publisherId = this.nodeId;
    const expiresAt = options.ttlMs !== undefined ? Date.now() + options.ttlMs : undefined;
    const priority = options.priority;
    const signature = this.identity
      .sign(contentSigningPayload({ contentId, name, mimeType, size, publisherId, expiresAt, encoding, originalSize, priority }))
      .toString("hex");
    const metadata: ContentMetadata = {
      contentId,
      name,
      mimeType,
      size,
      createdAt: Date.now(),
      publisherId,
      signature,
      expiresAt,
      encoding,
      originalSize,
      priority,
    };
    if (!this.contentStore.putVerified(metadata, storedData)) {
      throw new Error("internal error: freshly signed content failed its own verification (bad signature, or ttlMs too small to survive publishing)");
    }
    if (options.announce) {
      void this.floodExcept(this.buildContentAnnouncePacket(metadata, options.priority ?? Priority.CONTENT));
    }
    return metadata;
  }

  /**
   * Accepts a piece of content already signed by some *other* identity —
   * unlike `publishContent()`, which always signs as `this.identity`, this
   * never signs anything. "Pezzo 1" of the canale di comando Box↔specchio
   * (`docs/emergency-portal.md`): a mirror-portal operator has their own
   * dedicated Ed25519 identity (never the Box's own), signs a Drop
   * server-side, and this Box only ever republishes the already-complete
   * signed object — exactly as if it had just arrived from a mesh peer.
   *
   * The Box never has to trust the caller for the signature itself:
   * `contentStore.putVerified()` independently re-verifies it against
   * `metadata.publisherId`'s own public key, the same check any peer's
   * `CONTENT_COMPLETE` goes through — a caller of this method (an
   * authenticated HTTP endpoint, `web-ui.ts`) only ever gates *whether* to
   * attempt the call at all, never *trusts* what's inside it. Never throws;
   * returns an `IngestSignedContentResult` (see its own doc comment) so a
   * caller can tell a genuinely forged/corrupt submission (`"rejected"` —
   * never worth retrying) apart from one that was merely throttled
   * (`"rate-limited"` — worth retrying later, found necessary by review
   * alongside the budget checks themselves, `docs/security.md` voce #81:
   * collapsing both into one boolean would have left `web-ui.ts` no way to
   * map them to different HTTP statuses, and `arald-backend`'s command
   * poller no way to tell "give up on this command" apart from "try again
   * next tick").
   *
   * Reuses `considerDrop()` unconditionally (a no-op for anything whose
   * `name` isn't `DROP_CONTENT_NAME`) so a remotely-ingested Drop's
   * bookkeeping (`this.drops`) stays byte-for-byte the same as one learned
   * from the mesh — `author` becomes the *operator's* node id
   * (`metadata.publisherId`), never this Box's own, and `receivedFrom` is
   * `undefined` (not relayed through an intermediate peer — the operator's
   * own signature is the first hop this Box ever sees it at).
   *
   * Two gaps found by review (`docs/security.md` voce #81), both closed
   * here rather than left to the HTTP layer (`web-ui.ts`), so they apply to
   * every caller of this method, not just the one endpoint:
   *
   * 1. Unlike content arriving from a real mesh peer — always checked
   *    against `this.rateLimiter.allow(fromPeerId)` before a packet ever
   *    reaches a handler (see the dispatch above `handleContentAnnounce()`)
   *    — this HTTP-originated path had no packet-rate budget at all, so an
   *    authenticated caller (the shared network password, or a compromised
   *    portal operator credential) could call it in an unbounded tight
   *    loop. Keying on the *claimed* `publisherId` is safe for the
   *    *caller's own* budget specifically because it's independently
   *    re-verified by `putVerified()` right below: a lie about
   *    `publisherId` fails verification, so it can never be used to dodge
   *    or borrow someone else's budget *on the caller's side*. It is
   *    checked against `this.ingestRateLimiter`, a **separate instance**
   *    from `this.rateLimiter` — found necessary by a later review pass
   *    ("Pezzo 2", `docs/security.md` voce #82): keying the *same* shared
   *    instance used for real connected transport peers would have let a
   *    caller who merely claims a real peer's `nodeId` burn that peer's
   *    actual packet budget with garbage that never verifies, a one-way
   *    DoS this method's own verification can't catch because the
   *    rate-limit check necessarily happens *before* verification.
   * 2. A Drop's announced priority was taken directly from the *caller-
   *    supplied, unsigned* `options.priority` — never checked against the
   *    Drop's own signed `kind`, unlike `publishDrop()`, which always
   *    derives it via `dropKindPriority()`. That let a caller sign a
   *    routine `"info"` drop but request `Priority.EMERGENCY` in the HTTP
   *    body, monopolizing the highest-priority LoRa queue bucket with
   *    content that was never actually emergency-severity — and let a
   *    `"hazard"`/`"emergency"` drop bypass `MAX_ELEVATED_DROPS_PER_WINDOW`
   *    entirely (that budget is only ever consumed by `publishDrop()`).
   *    Fixed by deriving the priority from the parsed payload's own `kind`
   *    whenever `metadata.name` is `DROP_CONTENT_NAME` (ignoring
   *    `options.priority` in that case) and running it through the same
   *    `tryConsumeElevatedDropBudget()` `publishDrop()` uses — checked
   *    *before* `putVerified()` stores anything, using the cheap
   *    `verifyContentSignature()`/`computeContentId()` pre-check below
   *    (same split `acceptCatalogEntry()` already uses), so an unsigned or
   *    forged submission can never burn through the budget on its own. A
   *    malformed/non-drop-shaped payload falls through unchanged to the
   *    pre-existing behavior (`options.priority` respected) — `considerDrop()`
   *    independently no-ops for it either way.
   */
  ingestSignedContent(metadata: ContentMetadata, data: Buffer, options: { announce?: boolean; priority?: Priority } = {}): IngestSignedContentResult {
    if (metadata.publisherId && !this.ingestRateLimiter.allow(metadata.publisherId)) return "rate-limited";

    // Cheap pre-verification (same checks `contentStore.putVerified()` makes internally) *before*
    // the elevated-drop budget below is ever touched — see this method's own doc comment, point 2.
    if (computeContentId(data) !== metadata.contentId || !verifyContentSignature(metadata)) return "rejected";
    if (metadata.expiresAt !== undefined && metadata.expiresAt <= Date.now()) return "rejected";

    let priority = options.priority ?? Priority.CONTENT;
    if (metadata.name === DROP_CONTENT_NAME) {
      let dropPayload: DropPayload | undefined;
      try {
        dropPayload = extractDropPayload(JSON.parse(data.toString("utf8")));
      } catch {
        dropPayload = undefined; // malformed JSON — considerDrop() below independently no-ops for this too
      }
      if (dropPayload) {
        if (dropPayload.kind !== "info" && !this.tryConsumeElevatedDropBudget()) return "rate-limited";
        priority = dropKindPriority(dropPayload.kind);
      }
    }

    if (!this.contentStore.putVerified(metadata, data)) return "rejected"; // re-verifies; the real store
    if (options.announce) {
      void this.floodExcept(this.buildContentAnnouncePacket(metadata, priority));
    }
    if (metadata.publisherId) this.considerDrop(metadata, metadata.publisherId);
    return "accepted";
  }

  /**
   * Accepts a Node Append signed by some *other* identity and addressed
   * (via `submission.targetNodeId`, part of what's signed) at *this* node —
   * "Pezzo 2" del canale di comando Box↔specchio (`docs/emergency-portal.md`,
   * `docs/security.md` voce #82), the remote-delivery counterpart of
   * `appendToNode()` the same way `ingestSignedContent()` is for
   * `publishDrop()`. Unlike a real mesh-originated append
   * (`handlePrivateMessage()` → `considerNodeAppend()`), this never arrives
   * through `PRIVATE_MESSAGE`'s ECDH channel at all — it's an ordinary
   * authenticated HTTP submission (`web-ui.ts`'s `POST
   * /api/ingest-node-append`) carrying its own Ed25519 signature instead
   * (`verifySignedNodeAppendSubmission()`, `node-appends.ts` — see that
   * module's own doc comment for why a signature, not a new encryption
   * channel, is the right replacement here: this delivery path has no
   * intermediate mesh couriers to keep the content secret *from* in the
   * first place, and `GET /api/node-appends` is already unauthenticated —
   * see that handler's own comment — so nothing about visibility once it
   * lands actually changes).
   *
   * Deliberately does **not** consult `this.trust`/`minTrustForNodeAppend`
   * the way `considerNodeAppend()` (the real-mesh path) does. That gate
   * exists to stop an arbitrary, never-vetted mesh peer from depositing
   * content here — and a caller of *this* method is, precisely, exactly
   * that kind of never-vetted identity as far as this Box's own
   * `TrustManager` is concerned (`this.trust.get(publisherId)` returns
   * `UNKNOWN` for an operator's fresh mesh identity the first time it's
   * ever used, same as a genuine attacker's throwaway one). **Corrected by
   * review** (`docs/security.md` voce #82): the original reasoning here
   * claimed the network password was "a strictly narrower gate" than
   * `minTrustForNodeAppend` — it is not. `networkPassword` is the same
   * shared secret handed out for ordinary mobile pairing (`web-ui.ts`), not
   * proof of being a vetted portal operator, and the mirror-portal's own
   * per-organization authorization happens entirely *before* this Box ever
   * sees the request — nothing here can tell "an authorized operator's
   * submission" apart from "anyone who learned the network password,
   * signing with a fresh throwaway identity". The "Fiducia" decision made
   * with the user (`docs/emergency-portal.md`, "trust for a portal operator
   * is automatic from their portal role") was never actually wired end to
   * end — no mechanism here maps a portal role onto a mesh `TrustLevel` yet;
   * that remains a real, open gap, not something this method closes.
   *
   * What actually protects `this.nodeAppends` from that gap today is
   * eviction-time, not admission-time: `NodeAppends` ranks eviction by the
   * live trust of an entry's `author` (`trustRank` wiring in the
   * constructor, `node-appends.ts`'s own doc comment) — so a flood of
   * self-generated identities submitted through this method can never
   * evict a genuinely mesh-vetted (`>= minTrustForNodeAppend`) entry, only
   * other equally-unvetted HTTP-ingested ones — plus
   * `tryConsumeHttpIngestedNodeAppendBudget()` below, which throttles how
   * fast *any* number of distinct identities can be admitted through this
   * channel at all. Together these bound the damage without requiring the
   * still-missing "portal role → mesh trust" pipeline; closing that gap
   * properly is future scope, not this piece's.
   *
   * Never throws; returns the same `IngestSignedContentResult` union
   * `ingestSignedContent()` does (`"accepted"` → 200, `"rejected"` → 422
   * terminal, `"rate-limited"` → 429 worth retrying) — reused as-is rather
   * than declaring a near-identical type for this method, since
   * `arald-backend`'s command poller needs to make the exact same
   * accept/give-up/retry distinction here it already makes for Drop
   * ingestion.
   *
   * Budget ordering mirrors `ingestSignedContent()`'s own fix (`docs/security.md`
   * voce #81, applied proactively here from the start): the per-identity
   * rate limiter (`this.ingestRateLimiter`, a **separate instance** from
   * `this.rateLimiter` — see that field's own doc comment for why sharing
   * one with real transport peers was itself a cross-path DoS vector found
   * by review here) is checked first on the *claimed* `publisherId` — safe
   * before verification, since a lie about it fails the signature check
   * below regardless, so it can only ever burn the liar's own claimed
   * identity's budget. Then signature/target/expiry are verified, and only
   * *then* are the two node-wide budgets consumed — **in a specific order,
   * itself found necessary by a second review pass**: the HTTP-ingest
   * budget (`tryConsumeHttpIngestedNodeAppendBudget()`, this endpoint's own
   * generous, dedicated resource, unconditional) is consumed *before*
   * `tryConsumeElevatedNodeAppendBudget()` (`kind !== "info"` only, shared
   * cross-path with `appendToNode()`'s own real mesh emergency traffic).
   * Checked the other way around, a submission already doomed to fail the
   * HTTP-ingest budget would still have irrevocably burned a slot of the
   * scarcer *shared* one first — this ordering guarantees the shared
   * budget is only ever touched by a submission that would otherwise have
   * gone on to succeed, so a caller who never has any real mesh trust
   * can't cheaply exhaust it and deny a genuine operator's real emergency
   * Node Append sent via the actual mesh. Verified/expired-checked first,
   * so a forged or already-expired submission can never burn through
   * either budget. `MAX_ELEVATED_NODE_APPENDS_PER_WINDOW` is already
   * dedicated to Node Append specifically (never shared with drops), so
   * unlike `ingestSignedContent()` (whose elevated-budget gate is scoped
   * to `DROP_CONTENT_NAME` only, flagged as a future-scope gap for exactly
   * this kind of reuse — voce #81, point "Fuori scope") this method needs
   * no extra gating on that front.
   */
  ingestSignedNodeAppend(submission: unknown): IngestSignedContentResult {
    const candidate = submission as { publisherId?: unknown } | null;
    if (candidate && typeof candidate.publisherId === "string" && !this.ingestRateLimiter.allow(candidate.publisherId)) {
      return "rate-limited";
    }

    const verified = verifySignedNodeAppendSubmission(submission);
    if (!verified) return "rejected";
    if (verified.targetNodeId !== this.nodeId) return "rejected";
    if (verified.expiresAt <= Date.now()) return "rejected";

    // Order matters (found by a second review pass, docs/security.md voce #82): the node-wide
    // HTTP-ingest budget (this endpoint's own, generous, dedicated resource) is checked *before*
    // the shared elevated-node-append budget (scarce, cross-path with appendToNode()'s real mesh
    // emergency traffic) — reversed, a submission already doomed to fail the HTTP-ingest check
    // would still have irrevocably burned a slot of the shared, scarcer budget for nothing. This
    // ordering means the shared budget is only ever touched by a submission that would otherwise
    // have gone on to succeed.
    if (!this.tryConsumeHttpIngestedNodeAppendBudget()) return "rate-limited";
    if (verified.kind !== "info" && !this.tryConsumeElevatedNodeAppendBudget()) return "rate-limited";

    const append: NodeAppend = {
      type: "node-append",
      text: verified.text,
      label: verified.label,
      kind: verified.kind,
      timestamp: verified.timestamp,
      expiresAt: verified.expiresAt,
      appendId: verified.signature,
      author: verified.publisherId,
    };
    this.nodeAppends.record(append);
    this.emit("node-append:received", append);
    return "accepted";
  }

  /**
   * Accepts a relay reboot command signed by some *other* identity and
   * addressed (via `submission.targetNodeId`, part of what's signed) at
   * *this* node — "Pezzo 4" del canale di comando Box↔specchio
   * (`docs/emergency-portal.md`, `docs/security.md` voce #83), the
   * remote-delivery counterpart of `sendRelayCommand()` the same way
   * `ingestSignedNodeAppend()` is for `appendToNode()`. Same reasoning as
   * that method for why a bespoke Ed25519 signature (`verifySignedRelayCommandSubmission()`,
   * `relay-registry.ts`), not a new encryption channel, is the right shape
   * for a command with no intermediate mesh couriers to keep secret from.
   *
   * **Deliberately does not consult `this.trust`/`minTrustForRelayCommand`**
   * — same "Fiducia" decision already reused for `ingestSignedNodeAppend()`
   * (`docs/emergency-portal.md`, "Canale di comando Box↔specchio — piano
   * pianificato": trust for a portal operator is automatic from their
   * portal role), applied here to `RelayCommandPayload`, **the single most
   * sensitive payload in this codebase** (that type's own doc comment,
   * `relay-registry.ts`) — a successful call here causes the receiving
   * process to shut down. This was discussed explicitly with the user
   * before writing this method (not assumed): the alternative — a real
   * per-Box ADMIN allowlist provisioned out of band, closing the gap
   * `ingestSignedNodeAppend()`'s own doc comment already flags as open —
   * was offered and declined in favor of reusing this same channel, for
   * consistency and speed. What actually bounds the risk of that choice,
   * layered on top of the ordinary network-password + portal-side
   * per-organization authorization every ingest endpoint already has:
   * - `verifySignedRelayCommandSubmission()` still requires a real Ed25519
   *   signature — a caller can't forge a submission for an identity whose
   *   private key it doesn't hold (mirror-portal's own custodied operator
   *   key), even though this method doesn't check *how much* that
   *   identity is independently trusted by this specific Box.
   * - `MAX_HTTP_INGESTED_RELAY_COMMANDS_PER_WINDOW` (see its own doc
   *   comment) — deliberately smaller than the other ingest paths'
   *   budgets, given the severity of what accepting a submission does.
   * - Replay protection shared with the real mesh path
   *   (`lastAcceptedRelayCommandAt`, see `considerRelayCommand()`'s own
   *   doc comment) — a captured, resubmitted signed command is a no-op,
   *   never a second reboot.
   * - **`--allow-remote-reboot`** (`cli.ts`) — the decisive, independent,
   *   always-local safety valve this whole design leans on: regardless of
   *   what this method accepts, the physical Box operator retains full
   *   local control over whether an accepted command ever causes an
   *   actual `shutdown()` at all. A Box operator who judges this channel
   *   too weak for their deployment simply never sets that flag.
   *
   * Never throws; returns the same `IngestSignedContentResult` union the
   * other two ingest methods do, for the same reason (the command poller
   * needs the identical accept/give-up/retry distinction here). On
   * `"accepted"`, only emits `"relay:reboot-requested"` — same posture as
   * `considerRelayCommand()`, never calls `process.exit()`/`shutdown()`
   * itself.
   */
  ingestSignedRelayCommand(submission: unknown): IngestSignedContentResult {
    const candidate = submission as { publisherId?: unknown } | null;
    if (candidate && typeof candidate.publisherId === "string" && !this.ingestRateLimiter.allow(candidate.publisherId)) {
      return "rate-limited";
    }

    const verified = verifySignedRelayCommandSubmission(submission);
    if (!verified) return "rejected";
    if (verified.targetNodeId !== this.nodeId) return "rejected";

    const lastAccepted = this.lastAcceptedRelayCommandAt.get(verified.publisherId);
    if (lastAccepted !== undefined && verified.timestamp <= lastAccepted) return "rejected"; // replay of a prior submission, never a legitimate new command

    if (!this.tryConsumeHttpIngestedRelayCommandBudget()) return "rate-limited";

    this.lastAcceptedRelayCommandAt.set(verified.publisherId, verified.timestamp);
    this.emit("relay:reboot-requested", verified.publisherId);
    return "accepted";
  }

  /**
   * Builds (but does not send) a `CONTENT_ANNOUNCE` packet for `metadata` —
   * extracted out of `publishContent()`'s own `options.announce` branch so
   * `sendEmergencyBeacon()` can reuse the *exact same packet object* (same
   * `packet.id`) for both the ordinary connected-peer flood (`floodExcept()`)
   * and every broadcast repeat (`broadcastTransport.advertise()`) — without
   * this, each would get its own randomly-generated `packet.id`, and a
   * receiver hearing both (e.g. a Beacon+Relay Mode node that is both
   * connected to the mesh and still advertising) would wrongly treat the
   * second one `SeenCache` sees as a brand new SOS instead of a repeat of
   * the same one.
   */
  private buildContentAnnouncePacket(
    metadata: ContentMetadata,
    priority: Priority,
    data?: Buffer,
    senderAnnouncement?: IdentityAnnouncement,
  ): Packet<ContentAnnouncePayload> {
    return this.originate<ContentAnnouncePayload>(
      MessageType.CONTENT_ANNOUNCE,
      { metadata, data: data?.toString("base64"), senderAnnouncement },
      { priority },
    );
  }

  /**
   * Everything this node can currently tell a user about: content it
   * actually holds plus content it only knows exists elsewhere via catalog
   * sync (spec §33, §59 "Search" UI). Local entries win on conflict, since
   * they mean the bytes are already here.
   */
  listKnownContent(): ContentMetadata[] {
    const merged = new Map<string, ContentMetadata>();
    for (const metadata of this.remoteCatalog.list()) merged.set(metadata.contentId, metadata);
    for (const metadata of this.contentStore.list()) merged.set(metadata.contentId, metadata);
    return Array.from(merged.values());
  }

  /**
   * Everything this node can currently tell a user about services (spec
   * §35, §59 "Services" count): those registered locally plus those known
   * to exist elsewhere via SERVICE_ANNOUNCE/SERVICE_QUERY (`services`).
   * Unlike `listKnownContent()`, a distinct provider of the same
   * `serviceId` is a distinct entry here (mirrors `ServiceDirectory`'s own
   * (serviceId, providerId) keying) — the same service offered by two
   * different nodes is genuinely two independent offerings, not a
   * duplicate to collapse.
   */
  listKnownServices(): ServiceAnnouncement[] {
    const merged = new Map<string, ServiceAnnouncement>();
    for (const announcement of this.services.list()) merged.set(`${announcement.serviceId} ${announcement.providerId}`, announcement);
    for (const { announcement } of this.localServices.values()) {
      merged.set(`${announcement.serviceId} ${announcement.providerId}`, announcement);
    }
    return Array.from(merged.values());
  }

  /** Whether this node is currently willing to relay traffic for others (spec §51/§58) — `relayPolicy` itself is private, so read-only surfaces like the web UI (spec §59) go through this instead of reaching in directly. Never reflects whether this node answers requests addressed to itself or serves its own content, only whether it forwards other peers' traffic (see `relayGateFor()`). */
  canRelayNow(): boolean {
    return this.relayPolicy.canRelayNow();
  }

  /**
   * Resolves a content id to its bytes: served from local cache if present,
   * otherwise discovered and retrieved through the mesh (spec §90-92,
   * "first/second/third technical objective").
   */
  getContent(contentId: string, options: { timeoutMs?: number } = {}): Promise<Buffer> {
    const cached = this.contentStore.get(contentId);
    if (cached) return Promise.resolve(decodeStoredContent(cached.metadata, cached.data));

    return new Promise<Buffer>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? this.contentRequestTimeoutMs;

      let entry = this.pendingContentRequests.get(contentId);
      if (!entry) {
        entry = {
          contentId,
          queried: false,
          sized: false,
          receivedChunks: new Set(),
          activeFetches: new Map(),
          unassignedRanges: [],
          rangeHighWaterMark: -1, // nothing decided yet — handleContentFound() sets this for real once the first reply sizes the transfer
          candidates: [],
          waiters: [],
        };
        this.pendingContentRequests.set(contentId, entry);
      }
      const activeEntry = entry;

      const waiter: ContentWaiter = {
        resolve,
        reject,
        timeout: setTimeout(() => {
          activeEntry.waiters = activeEntry.waiters.filter((w) => w !== waiter);
          if (activeEntry.waiters.length === 0) {
            this.clearActiveContentFetches(activeEntry);
            this.pendingContentRequests.delete(contentId);
          }
          reject(new Error(`content not found within mesh: ${contentId}`));
        }, timeoutMs),
      };
      activeEntry.waiters.push(waiter);

      // Only the first caller for a given content id actually floods a query;
      // concurrent callers for the same id piggyback on the same in-flight request.
      if (!activeEntry.queried) {
        activeEntry.queried = true;
        const query = this.originate<ContentQueryPayload>(
          MessageType.CONTENT_QUERY,
          { contentId },
          { priority: Priority.CONTENT },
        );
        void this.floodExcept(query);
      }
    });
  }

  ping(destination: string): void {
    const packet = this.originate(MessageType.PING, {}, { destination, priority: Priority.CONTROL });
    void this.floodExcept(packet);
  }

  sendData(destination: string, payload: unknown): string {
    const packet = this.originate(MessageType.DATA, payload, { destination, priority: Priority.MESSAGING });
    void this.floodExcept(packet);
    return packet.id;
  }

  /**
   * Sends an end-to-end encrypted message (spec §52, §56 "private
   * messages"), as opposed to `sendData()` — which stays deliberately
   * plaintext, since most of what this codebase's own test suite uses it
   * for is exercising routing/relay mechanics, not privacy. A relay
   * forwards the ciphertext without being able to read it; only
   * `destination` can decrypt it. Throws if `destination`'s encryption key
   * isn't known yet — call `waitForPeerKey()` first if it might not be.
   *
   * If `payload` looks like a chat message (a plain `{ text: string }`, the
   * shape the mobile app's chat UI sends via `/api/messages`), it's also
   * recorded into `messageHistory` — `payload` is otherwise unconstrained
   * (this method has other callers/tests that pass arbitrary shapes), so
   * anything else is sent normally but simply isn't added to the chat log.
   *
   * `options.priority` defaults to `Priority.MESSAGING`, the level every
   * caller before `appendToNode()` implicitly relied on — added so a Node
   * Append's `kind` can propagate onto the wire as `Priority.EMERGENCY`
   * (same reasoning `dropKindPriority()` already applies to drops) without
   * every other private-message caller (1:1 chat, group invites, location
   * reports) needing to pass anything new.
   */
  sendPrivateMessage(destination: string, payload: unknown, options: { priority?: Priority } = {}): string {
    const peerKey = this.peerDirectory.getKey(destination);
    if (!peerKey) {
      throw new Error(`cannot send private message: encryption key for ${destination} is not yet known`);
    }
    const sharedKey = this.encryptionIdentity.sharedKeyWith(peerKey);
    const encryptedPayload = encryptForPeer(sharedKey, Buffer.from(JSON.stringify(payload)));
    const packet = this.originate<PrivateMessagePayload>(
      MessageType.PRIVATE_MESSAGE,
      { ...encryptedPayload, senderAnnouncement: this.ownAnnouncement },
      { destination, priority: options.priority ?? Priority.MESSAGING },
    );
    void this.floodExcept(packet);
    const text = extractChatText(payload);
    if (text !== undefined) this.messageHistory.record(destination, "sent", text);
    return packet.id;
  }

  /**
   * Sends a "Node Append" (`docs/beacon.md`, "Directed Content Delivery +
   * Node Append") to `targetNodeId`: content deposited specifically at one
   * node — typically a Fixed Relay, but nothing here enforces that — rather
   * than flooded mesh-wide, for that node to locally redistribute to
   * whoever connects to *it* (`web-ui.ts`'s `GET /api/node-appends`), never
   * re-propagated further through the wider network.
   *
   * Directed delivery itself needed no new mechanism: `packet.destination`
   * + `floodExcept()`'s existing unicast/store-and-forward path
   * (`pendingDeliveries`) already deliver a packet to a specific node id
   * opportunistically, and `decideForward()` (`routing.ts`) already stops
   * the *final* recipient from forwarding it any further — exactly
   * "DIRECTED" semantics, reused as-is. What this method actually adds is
   * reusing `sendPrivateMessage()`'s existing E2E-encrypted unicast
   * (X25519+AES-256-GCM) instead of a new packet type or signing scheme:
   * the same ECDH-derived per-peer channel already used for group
   * invites/location reports/1:1 chat, which (a) makes `packet.source`
   * cryptographically authenticated once decryption succeeds at the target
   * — the trust gate `considerNodeAppend()` applies depends on this — and
   * (b) keeps the content genuinely private in transit, so an intermediate
   * relay can carry it without ever reading it.
   *
   * `expiresInMs` is resolved to an absolute `expiresAt` *here*, at send
   * time (like `publishContent()`'s `ttlMs` becoming `ContentMetadata.expiresAt`)
   * — never left as a relative duration for the target to reinterpret,
   * because store-and-forward delay before arrival is exactly the scenario
   * this feature exists for (spec §32 courier model). `kind` selects the
   * wire priority via the same `dropKindPriority()` drops already use —
   * `"emergency"`/`"hazard"` also consume the shared
   * `MAX_ELEVATED_NODE_APPENDS_PER_WINDOW` budget (validated *before* it's
   * consumed, same ordering fix `publishDrop()` already applies, for the
   * same reason: a non-positive `expiresInMs` must never burn budget on a
   * call that was never going to send anything).
   *
   * Throws (same as `sendPrivateMessage()`/`createGroup()`) if
   * `targetNodeId`'s encryption key isn't known yet. Acceptance at the
   * target is a separate, receiver-side decision
   * (`considerNodeAppend()`'s trust gate) this method has no visibility
   * into — a successful call here means "sent", never "accepted". Returns
   * the underlying packet id (`sendPrivateMessage()`'s own return value),
   * unchanged as the packet is relayed — useful for a caller/test that
   * needs to correlate a specific append with what shows up on the wire.
   */
  appendToNode(targetNodeId: string, append: { text: string; label?: string; kind?: DropKind; expiresInMs?: number }): string {
    if (append.text.length === 0 || append.text.length > MAX_MESSAGE_TEXT_LENGTH) {
      throw new Error(`node append text must be 1-${MAX_MESSAGE_TEXT_LENGTH} characters`);
    }
    if (append.label !== undefined && (append.label.length === 0 || append.label.length > MAX_NODE_APPEND_LABEL_LENGTH)) {
      throw new Error(`node append label must be 1-${MAX_NODE_APPEND_LABEL_LENGTH} characters`);
    }
    const kind: DropKind = append.kind ?? "info";
    if (kind !== "info" && kind !== "hazard" && kind !== "emergency") {
      throw new Error("appendToNode: 'kind' must be one of 'info', 'hazard', 'emergency'");
    }
    // Validated *before* the elevated rate limit below is consumed — same ordering fix as
    // publishDrop()'s own (see MAX_ELEVATED_NODE_APPENDS_PER_WINDOW's doc comment).
    if (append.expiresInMs !== undefined && (!Number.isFinite(append.expiresInMs) || append.expiresInMs <= 0)) {
      throw new Error("appendToNode: 'expiresInMs' must be a finite positive number");
    }
    // Same reasoning, same place in the ordering: an unknown target key is exactly the kind of
    // "this call was never going to send anything" failure the expiresInMs check above already
    // guards against — checked here (duplicating sendPrivateMessage()'s own error message so the
    // caller sees the identical text either way) rather than letting sendPrivateMessage() itself
    // discover it *after* the rate limit below has already been consumed (found by review).
    if (!this.peerDirectory.getKey(targetNodeId)) {
      throw new Error(`cannot send private message: encryption key for ${targetNodeId} is not yet known`);
    }
    if (kind !== "info" && !this.tryConsumeElevatedNodeAppendBudget()) {
      throw new Error("appendToNode: too many high-priority node appends, try again later");
    }
    const timestamp = Date.now();
    const ttlMs = Math.min(append.expiresInMs ?? DEFAULT_NODE_APPEND_TTL_MS, MAX_NODE_APPEND_TTL_MS);
    const payload: NodeAppendPayload = {
      type: "node-append",
      text: append.text,
      label: append.label,
      kind,
      timestamp,
      expiresAt: timestamp + ttlMs,
    };
    return this.sendPrivateMessage(targetNodeId, payload, { priority: dropKindPriority(kind) });
  }

  /**
   * Accepts (or silently rejects) a Node Append addressed to this node —
   * called from `handlePrivateMessage()` with `senderId` = the
   * cryptographically-authenticated `packet.source` (see `NodeAppend`'s own
   * doc comment for why that's trustworthy). Gated on `minTrustForNodeAppend`
   * (default `TrustLevel.VERIFIED`) — an insufficiently-trusted sender's
   * append is dropped without any error surfaced back to them (same silent
   * defensive posture as `considerLocationReport()`/`considerGroupInvite()`
   * for a shape/signature failure; there is no ack channel for
   * `PRIVATE_MESSAGE` to report rejection through even if this method
   * wanted to).
   */
  private considerNodeAppend(senderId: string, appendId: string, payload: NodeAppendPayload | undefined): void {
    if (!payload) return;
    if (!meetsTrustLevel(this.trust.get(senderId), this.minTrustForNodeAppend)) {
      this.emit("node-append:rejected", senderId);
      return;
    }
    const append: NodeAppend = { ...payload, appendId, author: senderId };
    this.nodeAppends.record(append);
    this.emit("node-append:received", append);
  }

  /**
   * Sends a "Consegna esterna differita" (`docs/service-catalog.md`,
   * `external-delivery.ts`) submission toward `boxNodeId` — a node
   * (typically a Box/Portable) that has been configured with an
   * `externalDeliveryAllowlist` and will hold `data` until real Internet
   * connectivity lets it forward the sealed bytes on to `destinationId`.
   *
   * Deliberately does **not** reuse `sendPrivateMessage()`, unlike
   * `appendToNode()`/`sendRelayCommand()`: those two are genuinely mesh-
   * private, decrypted by `boxNodeId` itself on arrival. Here `boxNodeId`
   * is only ever a courier — it must be able to read `destinationId`/
   * `authProof` in the clear (to decide whether to queue it at all) but
   * must *never* be able to decrypt `data`, which is sealed here directly
   * to `destinationPublicKeyHex` (`sealExternalDelivery()`, a fresh
   * ephemeral X25519 keypair per call — see that function's own doc
   * comment for why not this node's long-term mesh encryption identity).
   * So the packet itself carries the ciphertext already opaque to every
   * mesh hop including the final one, built directly via `originate()` +
   * `floodExcept()` — same low-level primitives `sendPrivateMessage()`
   * itself is built on, just without its extra mesh-level encryption layer
   * on top (which would be redundant here and would force `boxNodeId` to
   * decrypt just to reach an already-encrypted-again payload).
   *
   * `options.password`, if provided, is hashed into `authProof`
   * (`computeExternalDeliveryAuthProof()`) *here*, at this call — the raw
   * password itself never enters a `Packet` (docs/service-catalog.md's
   * design: the password stays confined to this single, already-trusted
   * hop). Throws if `destinationId` or `data` exceed their configured caps
   * — same "fail loudly before anything is sent" posture as
   * `appendToNode()`'s own validation.
   */
  sendExternalDelivery(
    boxNodeId: string,
    destinationId: string,
    destinationPublicKeyHex: string,
    data: Buffer,
    options: { password?: string; priority?: Priority } = {},
  ): string {
    if (destinationId.length === 0 || destinationId.length > MAX_EXTERNAL_DELIVERY_DESTINATION_ID_LENGTH) {
      throw new Error(`external delivery destinationId must be 1-${MAX_EXTERNAL_DELIVERY_DESTINATION_ID_LENGTH} characters`);
    }
    if (data.length === 0 || data.length > this.maxExternalDeliveryPayloadBytes) {
      throw new Error(`external delivery payload must be 1-${this.maxExternalDeliveryPayloadBytes} bytes`);
    }
    const sealed = sealExternalDelivery(destinationPublicKeyHex, data);
    const authProof =
      options.password !== undefined
        ? computeExternalDeliveryAuthProof(options.password, destinationId, sealed.nonce, sealed.ciphertext, sealed.authTag)
        : undefined;
    const payload: ExternalDeliveryPayload = {
      destinationId,
      senderEphemeralPublicKey: sealed.senderEphemeralPublicKey,
      nonce: sealed.nonce,
      ciphertext: sealed.ciphertext,
      authTag: sealed.authTag,
      authProof,
      submittedAt: Date.now(),
    };
    const packet = this.originate<ExternalDeliveryPayload>(MessageType.EXTERNAL_DELIVERY, payload, {
      destination: boxNodeId,
      priority: options.priority ?? Priority.CONTENT,
    });
    void this.floodExcept(packet);
    return packet.id;
  }

  /**
   * Accepts (or silently rejects) an external-delivery submission addressed
   * to this node — called from the packet dispatch with the raw,
   * not-yet-validated payload. No-op if this node hasn't been configured
   * with an `externalDeliveryAllowlist` (the role is off) — mirrors every
   * other opt-in role in this class (`considerRelayCommand()`,
   * `registerAsLocationRegistry()`, ...).
   *
   * Validates the payload shape first (`extractExternalDeliveryPayload()`,
   * capped to `maxExternalDeliveryPayloadBytes * 2` hex chars — hex
   * doubles the raw byte count), then looks `destinationId` up in the
   * **private** allowlist (never the public `externalDeliveryDirectory` —
   * that one only ever carries `{label, publicKeyHex, requiresPassword}`,
   * never a routable URL or a password, by design). An unknown
   * `destinationId` is silently dropped, same defensive posture as an
   * insufficiently-trusted `considerNodeAppend()` sender — no ack channel
   * exists for `EXTERNAL_DELIVERY` to report rejection through.
   *
   * If the matched destination configured a `password`,
   * `verifyExternalDeliveryAuthProof()` must also pass before this queues
   * anything — a missing or wrong `authProof` is rejected exactly like an
   * unknown `destinationId`, before the entry ever reaches
   * `externalDeliveryQueue` (never accepted-then-discarded).
   */
  private handleExternalDelivery(packet: Packet<ExternalDeliveryPayload>): void {
    if (!this.externalDeliveryAllowlist) return;
    const payload = extractExternalDeliveryPayload(packet.payload, this.maxExternalDeliveryPayloadBytes * 2);
    if (!payload) return;
    const destination = this.externalDeliveryAllowlist.get(payload.destinationId);
    if (!destination) return;
    if (!verifyExternalDeliveryAuthProof(payload.authProof, destination.password, payload.destinationId, payload.nonce, payload.ciphertext, payload.authTag)) {
      this.emit("external-delivery:rejected", payload.destinationId);
      return;
    }
    this.externalDeliveryQueue.enqueue({
      packetId: packet.id,
      destinationId: payload.destinationId,
      url: destination.url,
      senderEphemeralPublicKey: payload.senderEphemeralPublicKey,
      nonce: payload.nonce,
      ciphertext: payload.ciphertext,
      authTag: payload.authTag,
      submittedAt: payload.submittedAt,
      sizeBytes: Buffer.byteLength(payload.ciphertext, "hex"),
      priority: packet.priority,
    });
    this.emit("external-delivery:queued", packet.id);
  }

  /**
   * Accepts an already-sealed external-delivery submission composed
   * *outside* the mesh (mirror-portal's `POST /api/commands/external-
   * deliveries`, `mesh-signing.ts`'s `sealExternalDeliveryForPortal()`) and
   * addressed at this node's own `externalDeliveryAllowlist` — "Pezzo 3" del
   * canale di comando Box↔specchio (`docs/emergency-portal.md`,
   * `docs/security.md` voce #84), the remote-delivery counterpart of
   * `sendExternalDelivery()` the same way `ingestSignedNodeAppend()` is for
   * `appendToNode()`.
   *
   * **Deliberately carries no Ed25519 signature at all**, unlike every other
   * `ingest*()` method in this class — not an oversight, a direct consequence
   * of how the real mesh path already works: `handleExternalDelivery()`
   * above never checks a sender identity either (its own doc comment), since
   * this feature's whole security model is `destinationId` (looked up in the
   * **private** allowlist, never trusted from the payload) plus an optional
   * per-destination password, not who originated the packet. So this method
   * reuses `extractExternalDeliveryPayload()`/`verifyExternalDeliveryAuthProof()`
   * as-is — the exact same validation `handleExternalDelivery()` applies to a
   * real mesh packet's payload — just without a `Packet` wrapper to unwrap
   * first.
   *
   * `packetId` is derived deterministically (`sha256(destinationId:nonce:
   * ciphertext:authTag)`, never `Packet.id` since there is no `Packet` on
   * this path) rather than a fresh `randomUUID()` per call — found by code
   * review: `arald-backend/command-poller.ts` retries a `pending` command
   * (a transport failure reaching this endpoint, or any non-terminal status)
   * with the *exact same* stored bytes on the next tick. The other three
   * ingest methods are naturally idempotent against exactly this retry
   * (`ingestSignedNodeAppend()`'s `appendId` is the submission's own
   * signature, `ingestSignedRelayCommand()`'s replay guard rejects a
   * repeated `timestamp`) — this one had no equivalent, so a retried
   * delivery would mint a second, indistinguishable queue entry and
   * eventually `attemptExternalDeliveryPost()` the same file to the real
   * external organization twice. A random id would never collide with
   * itself on retry; this deterministic one does, so
   * `ExternalDeliveryQueue.enqueue()`'s own existing `has(packetId)` dedup
   * catches the retry as a no-op, same as the real mesh path's own
   * `packet.id` naturally would for a re-flooded packet.
   *
   * Rate-limited on **two independent axes**, both found necessary by code
   * review — a single budget alone left a real gap either way:
   * - `this.ingestRateLimiter.allow(destinationId)` — the same HTTP-ingest-only
   *   limiter instance `ingestSignedContent()`/`ingestSignedNodeAppend()`/
   *   `ingestSignedRelayCommand()` share, keyed here on `destinationId`
   *   instead of a signed `publisherId` (there is no identity to key on) —
   *   bounds how fast *one* destination's own share can be consumed. Checked
   *   only after `destinationId` is confirmed to be a real, admin-curated
   *   allowlist entry (an unknown/fabricated one is rejected first and never
   *   touches this limiter's bounded state at all) and after the auth proof
   *   itself verifies (cheap, but no reason to spend budget on a submission
   *   already doomed to fail, e.g. a password-guessing attempt against a
   *   protected destination).
   * - `tryConsumeHttpIngestedExternalDeliveryBudget()` — **node-wide**,
   *   across every `destinationId`, added after the per-destination budget
   *   above turned out *not* to make `externalDeliveryQueue`'s own two-axis
   *   bound (entry count + total bytes) sufficient on its own, contrary to
   *   this method's own earlier reasoning: `RateLimiter`'s default window is
   *   far larger than the queue's default `maxEntries`, so a burst against a
   *   single allowed, password-less destination could already exhaust the
   *   *entire shared queue* well before its own per-destination budget ran
   *   out — and because every HTTP-ingested entry lands at the same
   *   `Priority.CONTENT` as a genuine mesh-originated one, priority-weighted
   *   eviction offers no protection either: the oldest already-queued real
   *   delivery (for *any* destination) is evicted first, indistinguishably
   *   from the flood. See that budget's own doc comment for the full
   *   reasoning and sizing.
   *
   * Never throws; returns the same `IngestSignedContentResult` union the
   * other three ingest methods do (`"accepted"` → 200, `"rejected"` → 422
   * terminal, `"rate-limited"` → 429 deferred) so the command poller makes
   * the identical accept/give-up/retry decision here it already makes for
   * the other three.
   */
  ingestExternalDelivery(payload: unknown): IngestSignedContentResult {
    if (!this.externalDeliveryAllowlist) return "rejected";
    const parsed = extractExternalDeliveryPayload(payload, this.maxExternalDeliveryPayloadBytes * 2);
    if (!parsed) return "rejected";
    const destination = this.externalDeliveryAllowlist.get(parsed.destinationId);
    if (!destination) return "rejected";
    if (!verifyExternalDeliveryAuthProof(parsed.authProof, destination.password, parsed.destinationId, parsed.nonce, parsed.ciphertext, parsed.authTag)) {
      return "rejected";
    }
    if (!this.ingestRateLimiter.allow(parsed.destinationId)) return "rate-limited";
    if (!this.tryConsumeHttpIngestedExternalDeliveryBudget()) return "rate-limited";

    const packetId = `http-ingest:${createHash("sha256").update(`${parsed.destinationId}:${parsed.nonce}:${parsed.ciphertext}:${parsed.authTag}`).digest("hex")}`;
    this.externalDeliveryQueue.enqueue({
      packetId,
      destinationId: parsed.destinationId,
      url: destination.url,
      senderEphemeralPublicKey: parsed.senderEphemeralPublicKey,
      nonce: parsed.nonce,
      ciphertext: parsed.ciphertext,
      authTag: parsed.authTag,
      submittedAt: parsed.submittedAt,
      sizeBytes: Buffer.byteLength(parsed.ciphertext, "hex"),
      priority: Priority.CONTENT,
    });
    this.emit("external-delivery:queued", parsed.destinationId);
    return "accepted";
  }

  /**
   * Publishes this node's `externalDeliveryAllowlist` as a public
   * `content://` directory (`EXTERNAL_DELIVERY_DIRECTORY_CONTENT_NAME`) —
   * `{destinationId, label, publicKeyHex, requiresPassword}` per entry,
   * **never** `url`/`password` (those stay in the private allowlist,
   * read only by `handleExternalDelivery()`/`attemptExternalDeliveries()`
   * on this same process). No-op if `externalDeliveryAllowlist` isn't
   * configured. Same explicit-opt-in-action shape as
   * `registerAsLocationRegistry()`/`registerAsRelayRegistry()` — never
   * called automatically from the constructor or `start()`; `cli.ts` calls
   * it once, after `start()`, when `--external-delivery-destinations` was
   * given. Re-publishing on a config change is out of scope for this first
   * cut (a restart with an updated file is sufficient — see the plan's own
   * "Cosa NON fare").
   *
   * Records into this node's own `externalDeliveryDirectory` immediately —
   * same reasoning as `publishChannelMessage()`'s own doc comment on this
   * exact pattern: a locally-originated `CONTENT_ANNOUNCE` never loops back
   * to its own sender's `handleContentAnnounce()`, so without this a BOX
   * would never see its own directory in `GET /api/external-delivery-destinations`
   * until some other peer echoed it back via catalog sync.
   */
  publishExternalDeliveryDirectory(): void {
    if (!this.externalDeliveryAllowlist) return;
    const destinations: ExternalDeliveryDirectoryEntry[] = Array.from(this.externalDeliveryAllowlist.values()).map((d) => ({
      destinationId: d.destinationId,
      label: d.label,
      publicKeyHex: d.publicKeyHex,
      requiresPassword: d.password !== undefined,
    }));
    const payload: ExternalDeliveryDirectoryPayload = { destinations, createdAt: Date.now() };
    this.publishContent(EXTERNAL_DELIVERY_DIRECTORY_CONTENT_NAME, "application/json", Buffer.from(JSON.stringify(payload), "utf8"), {
      announce: true,
      priority: Priority.CONTENT,
    });
    this.externalDeliveryDirectory.record(this.nodeId, payload);
  }

  /**
   * Same shape and reasoning as `considerDrop()`/`considerEmergencyBeacon()`
   * — fires when a newly-learned piece of content's name matches
   * `EXTERNAL_DELIVERY_DIRECTORY_CONTENT_NAME` exactly. Bounded to
   * `MAX_CONCURRENT_EXTERNAL_DELIVERY_DIRECTORY_FETCHES` in flight, its own
   * independent budget (see that constant's own doc comment for why it is
   * never shared with `considerDrop()`'s/`considerChannelMessage()`'s).
   *
   * No `fromPeerId`/`receivedFrom` tracking here, unlike `considerDrop()`:
   * a directory publication isn't a single-hop "Observation" of an event —
   * it's a standing catalog entry, recorded per-`publisherId` by
   * `ExternalDeliveryDirectory.record()` regardless of which peer relayed
   * this particular copy.
   */
  private considerExternalDeliveryDirectory(metadata: ContentMetadata): void {
    if (metadata.name !== EXTERNAL_DELIVERY_DIRECTORY_CONTENT_NAME) return;
    const publisherId = metadata.publisherId;
    if (!publisherId) return;
    const { contentId } = metadata;
    if (
      this.pendingExternalDeliveryDirectoryFetches.has(contentId) ||
      this.pendingExternalDeliveryDirectoryFetches.size >= MAX_CONCURRENT_EXTERNAL_DELIVERY_DIRECTORY_FETCHES
    ) {
      return;
    }
    this.pendingExternalDeliveryDirectoryFetches.add(contentId);
    this.getContent(contentId, { timeoutMs: this.contentRequestTimeoutMs })
      .then((data) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString("utf8"));
        } catch {
          return; // malformed — never trust content shape just because the signature verified
        }
        const payload = extractExternalDeliveryDirectoryPayload(parsed);
        if (!payload) return;
        this.externalDeliveryDirectory.record(publisherId, payload);
      })
      .catch(() => {})
      .finally(() => this.pendingExternalDeliveryDirectoryFetches.delete(contentId));
  }

  /**
   * Drives `externalDeliveryQueue` toward delivery — meant to be called
   * periodically by an external timer (`cli.ts`'s
   * `--external-delivery-poll-interval-ms`), same pattern already
   * established for `reportRelayTelemetry()`: this class owns no
   * `setInterval` of its own (see `CLAUDE.md`'s own convention on this).
   * No-op if `externalDeliveryAllowlist` isn't configured (the role is
   * off, so the queue is guaranteed empty anyway).
   *
   * Sequential, not parallel, on purpose: these are outbound requests to a
   * handful of admin-configured external servers, not a burst against the
   * mesh — nothing here needs the concurrency `considerDrop()`-style
   * bounded-`Set` fan-out exists for. A failed attempt (`attemptExternalDeliveryPost()`
   * returning `false`) leaves the entry queued for the next tick, exactly
   * the "best-effort, no ack" posture already documented on
   * `ExternalDeliveryQueue` itself.
   *
   * Reentrancy-guarded (`externalDeliveryAttemptInFlight`, found by
   * code-review): `cli.ts` drives this off a bare `setInterval` that never
   * awaits the previous call, so a slow/unreachable destination
   * (`attemptExternalDeliveryPost()`'s own 10s default timeout, times
   * however many entries are due) can easily still be running when the
   * next tick fires. Without this guard, two overlapping calls would both
   * see the same still-queued entries (an entry is only `remove()`d
   * *after* a successful POST) and could each independently POST the same
   * file to the external organization's server — a real double-delivery in
   * a feature explicitly designed to be best-effort but single-delivery,
   * not a merely theoretical race.
   */
  async attemptExternalDeliveries(): Promise<void> {
    if (!this.externalDeliveryAllowlist || this.externalDeliveryAttemptInFlight) return;
    this.externalDeliveryAttemptInFlight = true;
    try {
      const entries = this.externalDeliveryQueue.entriesDueForAttempt();
      for (const entry of entries) {
        const delivered = await attemptExternalDeliveryPost(entry);
        if (delivered) {
          this.externalDeliveryQueue.remove(entry.packetId);
          this.emit("external-delivery:delivered", entry.packetId);
        }
      }
    } finally {
      this.externalDeliveryAttemptInFlight = false;
    }
  }

  /**
   * "Internet come trasporto opzionale tra nodi mesh lontani" (`docs/next-steps.md`,
   * `node/src/discovery-client.ts`) — registra/aggiorna l'indirizzo raggiungibile di questo nodo presso
   * `discoveryServiceUrl`, firmato con la propria identità Ed25519. No-op silenzioso (non lancia) se
   * `discoveryServiceUrl`/`discoveryPublicAddress` non sono configurati — stesso schema già usato da
   * `attemptExternalDeliveries()` ("se il ruolo non è attivo, nulla da fare"), così un chiamante
   * periodico (`cli.ts`'s `--discovery-register-interval-ms`, stesso schema di
   * `--report-relay-telemetry-interval-ms`) non deve controllare da sé se la funzionalità è abilitata.
   * Propaga invece qualunque fallimento *di rete* (servizio irraggiungibile, timeout, rifiuto) —
   * il chiamante decide come loggarlo, stesso schema di `reportRelayTelemetry()`.
   */
  async registerWithDiscoveryService(): Promise<void> {
    if (!this.discoveryServiceUrl || !this.discoveryPublicAddress) return;
    const registration = signDiscoveryRegistration(this.identity, this.discoveryPublicAddress, this.discoveryPublicLabel, Date.now());
    await postDiscoveryRegistration(this.discoveryServiceUrl, registration);
  }

  /**
   * Risolve `nodeId` tramite `discoveryServiceUrl` e si connette all'indirizzo trovato — la stessa
   * identica azione di `connect()` (usata da `--connect <host:porta>`), solo con l'indirizzo scoperto
   * invece che digitato a mano. Lancia se `discoveryServiceUrl` non è configurato (chiamare questo
   * metodo senza averlo configurato è un errore del chiamante, non uno stato "normale" da ignorare
   * silenziosamente come `registerWithDiscoveryService()` — a differenza di una registrazione periodica
   * e best-effort, qui un operatore ha esplicitamente chiesto di connettersi a un `nodeId` preciso e si
   * aspetta un esito chiaro), o se il servizio non conosce `nodeId` (nessun indirizzo da provare), o se
   * la connessione stessa fallisce (lo stesso `connect()` sottostante).
   */
  async connectToDiscoveredPeer(nodeId: string): Promise<string> {
    if (!this.discoveryServiceUrl) throw new Error("connectToDiscoveredPeer: no discovery service configured");
    const address = await lookupPeerAddress(this.discoveryServiceUrl, nodeId);
    if (!address) throw new Error(`connectToDiscoveredPeer: discovery service does not know nodeId ${nodeId}`);
    const { host, port } = parseDiscoveryAddress(address);
    return this.connect({ host, port });
  }

  /**
   * La rubrica pubblica del servizio di discovery configurato — usata da `web-ui.ts`'s
   * `GET /api/discovery-directory` per mostrarla al telefono senza che quest'ultimo debba conoscere
   * l'indirizzo del servizio (il gateway lo inoltra per conto suo, evitando anche eventuali problemi di
   * CORS sul servizio di discovery stesso). `[]`, mai un lancio, se `discoveryServiceUrl` non è
   * configurato — funzionalità inattiva è uno stato normale, non un errore. Propaga invece un fallimento
   * di rete (servizio configurato ma irraggiungibile) — un segnale diagnostico reale per l'operatore
   * (`web-ui.ts` lo mappa a 502), diverso da "nessun servizio configurato".
   */
  async getDiscoveryDirectory(): Promise<DiscoveryDirectoryEntry[]> {
    if (!this.discoveryServiceUrl) return [];
    return fetchDiscoveryDirectory(this.discoveryServiceUrl);
  }

  /**
   * Publishes a message to a public (unencrypted) chat channel
   * (`docs/next-steps.md` Opzione J) — a `content://` publication named
   * `chat:<channel>` (`channelContentName()`, `public-channels.ts`), signed
   * and flooded via `CONTENT_ANNOUNCE` (`{ announce: true, priority:
   * Priority.MESSAGING }`) exactly like any other announced content — no
   * new packet type, no protocol change (spec §55's existing content
   * signature already covers `name`, so a relay can't retag a message into
   * a different channel). `channel` is normalized to lowercase before
   * validation so a caller doesn't have to pre-normalize it; throws if the
   * normalized name still doesn't validate (`isValidChannelName()`), or if
   * `text` is empty or exceeds `MAX_MESSAGE_TEXT_LENGTH` — same length cap
   * as a 1:1 private message, one canonical limit for both.
   *
   * Records the message into this node's own `publicChannels` immediately
   * — a locally-originated `CONTENT_ANNOUNCE` never loops back to its own
   * sender's `handleContentAnnounce()`, so without this a node's own sends
   * would never appear in its own channel history at all. Every *other*
   * node's messages (and a relay re-learning of its own earlier forward)
   * go through `considerChannelMessage()` instead, on receipt.
   */
  publishChannelMessage(channel: string, text: string): ChannelMessage {
    const normalized = channel.toLowerCase();
    if (!isValidChannelName(normalized)) {
      throw new Error(`invalid channel name: ${JSON.stringify(channel)}`);
    }
    if (text.length === 0 || text.length > MAX_MESSAGE_TEXT_LENGTH) {
      throw new Error(`channel message text must be 1-${MAX_MESSAGE_TEXT_LENGTH} characters`);
    }
    // The timestamp is embedded in the signed payload bytes, not read back from
    // ContentMetadata.createdAt — content.ts's SignableContentFields doesn't cover createdAt, so a
    // relay could otherwise rewrite it in transit without invalidating the signature (found by
    // review, see ChannelMessage.timestamp's doc comment in public-channels.ts).
    const timestamp = Date.now();
    const metadata = this.publishContent(
      channelContentName(normalized),
      "application/json",
      Buffer.from(JSON.stringify({ text, timestamp }), "utf8"),
      { announce: true, priority: Priority.MESSAGING },
    );
    const message: ChannelMessage = { channel: normalized, author: this.nodeId, text, timestamp, contentId: metadata.contentId };
    this.publicChannels.record(message);
    return message;
  }

  /**
   * Attempts to consume one unit of `MAX_ELEVATED_DROPS_PER_WINDOW`'s shared, node-wide budget for
   * an elevated-severity (`"hazard"`/`"emergency"`) drop — resetting the window first if it has
   * rolled over. Returns `false` (nothing consumed) instead of throwing, so both `publishDrop()`
   * (which turns that into a thrown error, its own "fail loudly" contract for a locally-originated
   * drop) and `ingestSignedContent()` (which turns it into a plain `false` return, its own "never
   * throws" contract for a remotely-ingested one — `docs/security.md` voce #81, found by review)
   * can share the exact same counter: the physical LoRa channel this protects doesn't care whether
   * the flood would have come from this Box's own operator or a remote portal operator's signed
   * submission, only how many elevated-priority announces this Box originates in the window.
   */
  private tryConsumeElevatedDropBudget(): boolean {
    const now = Date.now();
    if (now - this.elevatedDropWindow.windowStart >= ELEVATED_DROP_RATE_LIMIT_WINDOW_MS) {
      this.elevatedDropWindow = { windowStart: now, count: 0 };
    }
    if (this.elevatedDropWindow.count >= MAX_ELEVATED_DROPS_PER_WINDOW) return false;
    this.elevatedDropWindow.count++;
    return true;
  }

  /**
   * Same shape as `tryConsumeElevatedDropBudget()` immediately above, for
   * `MAX_ELEVATED_NODE_APPENDS_PER_WINDOW` instead — extracted out of
   * `appendToNode()`'s own inline block ("Pezzo 2" del canale di comando,
   * `docs/security.md` voce #82) so `ingestSignedNodeAppend()` can share the
   * exact same counter, for the same reason `ingestSignedContent()` shares
   * `tryConsumeElevatedDropBudget()` with `publishDrop()`: the mesh-wide
   * flood risk this budget protects against doesn't care whether the
   * elevated-severity append originated from this Box's own paired client or
   * a remote portal operator's signed submission.
   */
  private tryConsumeElevatedNodeAppendBudget(): boolean {
    const now = Date.now();
    if (now - this.elevatedNodeAppendWindow.windowStart >= ELEVATED_NODE_APPEND_RATE_LIMIT_WINDOW_MS) {
      this.elevatedNodeAppendWindow = { windowStart: now, count: 0 };
    }
    if (this.elevatedNodeAppendWindow.count >= MAX_ELEVATED_NODE_APPENDS_PER_WINDOW) return false;
    this.elevatedNodeAppendWindow.count++;
    return true;
  }

  /**
   * Same shape, for `MAX_HTTP_INGESTED_NODE_APPENDS_PER_WINDOW` (see that constant's own doc
   * comment) — unlike `tryConsumeElevatedNodeAppendBudget()` above, consulted for **every**
   * `ingestSignedNodeAppend()` submission regardless of `kind`, never shared with the mesh path
   * (`appendToNode()`/`considerNodeAppend()` never call this): the risk it guards against is
   * specific to the HTTP channel (many distinct, never-vetted identities each submitting once),
   * not something a real mesh peer's own traffic could trigger.
   */
  private tryConsumeHttpIngestedNodeAppendBudget(): boolean {
    const now = Date.now();
    if (now - this.httpIngestedNodeAppendWindow.windowStart >= HTTP_INGESTED_NODE_APPEND_RATE_LIMIT_WINDOW_MS) {
      this.httpIngestedNodeAppendWindow = { windowStart: now, count: 0 };
    }
    if (this.httpIngestedNodeAppendWindow.count >= MAX_HTTP_INGESTED_NODE_APPENDS_PER_WINDOW) return false;
    this.httpIngestedNodeAppendWindow.count++;
    return true;
  }

  /**
   * Same shape, for `MAX_HTTP_INGESTED_RELAY_COMMANDS_PER_WINDOW` (see that constant's own doc
   * comment) — "Pezzo 4" del canale di comando, `docs/security.md` voce #83. Never shared with
   * `MAX_RELAY_COMMANDS_PER_WINDOW`/`relayCommandWindow` (`sendRelayCommand()`'s own *outgoing*
   * budget, checked on the sending node, not the receiving one) — this is the receiving Box's own,
   * the only volume defense `ingestSignedRelayCommand()` has left given it doesn't consult trust.
   */
  private tryConsumeHttpIngestedRelayCommandBudget(): boolean {
    const now = Date.now();
    if (now - this.httpIngestedRelayCommandWindow.windowStart >= HTTP_INGESTED_RELAY_COMMAND_RATE_LIMIT_WINDOW_MS) {
      this.httpIngestedRelayCommandWindow = { windowStart: now, count: 0 };
    }
    if (this.httpIngestedRelayCommandWindow.count >= MAX_HTTP_INGESTED_RELAY_COMMANDS_PER_WINDOW) return false;
    this.httpIngestedRelayCommandWindow.count++;
    return true;
  }

  /**
   * Same shape, for `MAX_HTTP_INGESTED_EXTERNAL_DELIVERIES_PER_WINDOW` (see that constant's own doc
   * comment) — "Pezzo 3" del canale di comando, `docs/security.md` voce #84. Node-wide, across every
   * `destinationId`, unlike `this.ingestRateLimiter.allow(destinationId)` (`ingestExternalDelivery()`'s
   * own per-destination budget) — the two are complementary: the per-destination one bounds how much
   * of the abuse any single allowed destination can absorb, this one bounds the total regardless of
   * how it's spread across the allowlist.
   */
  private tryConsumeHttpIngestedExternalDeliveryBudget(): boolean {
    const now = Date.now();
    if (now - this.httpIngestedExternalDeliveryWindow.windowStart >= HTTP_INGESTED_EXTERNAL_DELIVERY_RATE_LIMIT_WINDOW_MS) {
      this.httpIngestedExternalDeliveryWindow = { windowStart: now, count: 0 };
    }
    if (this.httpIngestedExternalDeliveryWindow.count >= MAX_HTTP_INGESTED_EXTERNAL_DELIVERIES_PER_WINDOW) return false;
    this.httpIngestedExternalDeliveryWindow.count++;
    return true;
  }

  /**
   * Publishes a drop — a location-tagged public notice (`docs/next-steps.md`,
   * concept credited to BitChat's mesh-local `BoardManager`, Unlicense/public
   * domain — see `drops.ts`'s own doc comment for the full mapping onto
   * existing ARALD primitives; no code reused, only the concept).
   * `lat`/`lon` are meant to be the caller's own current position (same
   * "always here, right now" posture as `shareLocation()`, never an
   * arbitrary point) — validated the same way. `expiresInMs` defaults to
   * `DEFAULT_DROP_TTL_MS` (24h) and is capped at `MAX_DROP_TTL_MS` (72h): a
   * drop is a notice tied to a moment, never a permanent fixture like a
   * channel.
   *
   * `kind` selects both the propagation priority and, indirectly, whether
   * this call is subject to the elevated-drop rate limit (proposta esterna
   * "HAZARD/INFO", analizzata e approvata dall'utente il 4 settembre 2026 —
   * `docs/beacon.md`; sostituisce il precedente `urgent: boolean` a due
   * livelli): `"emergency"` publishes at `Priority.EMERGENCY` (spec's "P0",
   * same mechanism as `service://emergency-news`, `docs/security.md` #39),
   * `"hazard"` at `Priority.MESSAGING` (visibile prima di un `"info"`
   * ordinario ma senza saltare la coda quanto un vero SOS/allerta d'area —
   * `Priority.CONTROL` è riservato al traffico di protocollo, mai
   * riutilizzabile qui), `"info"` at the ordinary `Priority.CONTENT` — see
   * `dropKindPriority()`. Both `"emergency"` and `"hazard"` publish at a
   * priority high enough to reach already-connected peers immediately via
   * `CONTENT_ANNOUNCE` instead of waiting for a pull query, so both share
   * the same `MAX_ELEVATED_DROPS_PER_WINDOW` budget (see its own doc
   * comment for why one shared counter, not two) and throw if it's
   * exhausted, same "fail loudly" posture as `sendPrivateMessage()`. A
   * `"info"` drop gets no special treatment beyond what any other announced
   * content already gets.
   */
  publishDrop(drop: { text: string; lat: number; lon: number; label?: string; kind: DropKind; expiresInMs?: number; createdAt?: number }): Drop {
    if (drop.text.length === 0 || drop.text.length > MAX_MESSAGE_TEXT_LENGTH) {
      throw new Error(`drop text must be 1-${MAX_MESSAGE_TEXT_LENGTH} characters`);
    }
    if (typeof drop.lat !== "number" || !Number.isFinite(drop.lat) || drop.lat < -90 || drop.lat > 90) {
      throw new Error("publishDrop: 'lat' must be a finite number in [-90, 90]");
    }
    if (typeof drop.lon !== "number" || !Number.isFinite(drop.lon) || drop.lon < -180 || drop.lon > 180) {
      throw new Error("publishDrop: 'lon' must be a finite number in [-180, 180]");
    }
    if (drop.label !== undefined && (drop.label.length === 0 || drop.label.length > MAX_DROP_LABEL_LENGTH)) {
      throw new Error(`drop label must be 1-${MAX_DROP_LABEL_LENGTH} characters`);
    }
    // Validated *before* the elevated-drop rate limit below is consumed — found by review: a
    // non-positive expiresInMs would otherwise make publishContent() below throw (its ttlMs would
    // produce an already-expired expiresAt, rejected by ContentStore.putVerified()) only *after*
    // the elevated counter was already incremented, letting a caller burn
    // MAX_ELEVATED_DROPS_PER_WINDOW's whole budget on requests that were never going to publish
    // anything — the exact "misbehaving or compromised paired client in a tight loop" scenario the
    // rate limit exists to stop.
    if (drop.expiresInMs !== undefined && (!Number.isFinite(drop.expiresInMs) || drop.expiresInMs <= 0)) {
      throw new Error("publishDrop: 'expiresInMs' must be a finite positive number");
    }
    // Anch'essa validata PRIMA di consumare il budget dei drop elevati (stessa ragione di expiresInMs).
    if (drop.createdAt !== undefined && !Number.isFinite(drop.createdAt)) {
      throw new Error("publishDrop: 'createdAt' must be a finite number");
    }
    if (drop.kind !== "info" && !this.tryConsumeElevatedDropBudget()) {
      throw new Error("publishDrop: too many high-priority drops, try again later");
    }
    const ttlMs = Math.min(drop.expiresInMs ?? DEFAULT_DROP_TTL_MS, MAX_DROP_TTL_MS);
    const now = Date.now();
    // `createdAt`: il momento in cui il client ha scritto il drop (un client che lo ha tenuto in coda
    // per ore, mobile/www/drop-queue.js). Un dato dichiarato dal client, mai autenticato: limitato a
    // [adesso - DEFAULT_DROP_TTL_MS, adesso]: la coda del telefono tiene un drop al massimo 24 ore
    // (`PENDING_DROP_MAX_AGE_MS`, drop-queue.js), quindi non serve una finestra più larga — e una più
    // larga lascerebbe a un client retrodatare un drop (che ordina in fondo a `drops.list()`) pur con
    // la scadenza piena. Mai nel futuro. Il resto del codice continua a leggere `timestamp` come
    // «il momento della segnalazione», solo più fedele.
    const timestamp = drop.createdAt === undefined ? now : Math.min(now, Math.max(now - DEFAULT_DROP_TTL_MS, drop.createdAt));
    const payload: DropPayload = { text: drop.text, lat: drop.lat, lon: drop.lon, label: drop.label, kind: drop.kind, timestamp };
    const metadata = this.publishContent(DROP_CONTENT_NAME, "application/json", Buffer.from(JSON.stringify(payload), "utf8"), {
      announce: true,
      priority: dropKindPriority(drop.kind),
      ttlMs,
    });
    const record: Drop = {
      ...payload,
      dropId: metadata.contentId,
      author: this.nodeId,
      expiresAt: metadata.expiresAt,
      // A fresh Date.now(), not a reuse of `timestamp` above — same reasoning as
      // sendEmergencyBeacon()'s own sighting.observedAt: genuinely the moment this node recorded
      // its own publish, not the moment it decided to publish (they coincide today because
      // publishContent() is synchronous, but the two are conceptually distinct fields).
      observedAt: Date.now(),
    };
    this.drops.record(record);
    return record;
  }

  /**
   * Wires an advertising-only Beacon Mode transport (`transports/beacon-broadcast.ts`)
   * into this node — deliberately separate from `addTransport()` (see
   * `broadcastTransport`'s own field doc comment for why). A Beacon+Relay
   * Mode device calls both `addTransport()` (mesh participation) and this
   * on the same `NomadNode` — nothing here prevents that, confirming
   * `docs/beacon.md`'s own claim that the two roles don't conflict
   * architecturally.
   */
  setBroadcastTransport(transport: BeaconBroadcastTransport): void {
    this.broadcastTransport = transport;
  }

  /**
   * Originates one Tracker Mode frame for this node's own position (needs `positionTrackKey`):
   * encodes it with a strictly increasing counter and broadcasts it on every transport that has
   * a compact radio frame. Returns the number of transports it was handed to. The counter is kept
   * in memory only — a device that restarts must persist it itself (`nextTrackCounter()` falls
   * back on the clock, the safety net documented in `position-track.ts`).
   */
  async publishPositionTrack(point: PositionTrackPoint, ttl: number = this.maxTrackHops): Promise<number> {
    if (!this.positionTrackKey) throw new Error("publishPositionTrack: positionTrackKey not configured");
    if (!Number.isInteger(ttl) || ttl < 0 || ttl > COMPACT_MAX_TTL) throw new Error(`publishPositionTrack: ttl must be an integer 0-${COMPACT_MAX_TTL}`);
    const senderTag = senderTagFromNodeId(this.nodeId);
    const counter = nextTrackCounter(this.lastTrackCounter, Date.now());
    const frame = encodeTrackFrame({ key: this.positionTrackKey, senderTag, counter, point });
    this.lastTrackCounter = counter;
    this.trackRelayLimiter.noteSeen(senderTag, counter);
    let sent = 0;
    for (const transport of this.transports) {
      if (!transport.sendTrackFrame) continue;
      try {
        await transport.sendTrackFrame(frame, ttl);
        sent++;
      } catch {
        // A full queue or a failing radio on one transport must not stop the others.
      }
    }
    return sent;
  }

  /**
   * Receives one compact track frame from a transport. Never throws and never trusts the frame:
   * with the group key it authenticates and stores it (and forwards only what authenticated and was
   * new); without it it can only forward blindly, under `TrackRelayLimiter` and the relay policy.
   * The frame's ttl and header are unauthenticated, so `maxTrackHops` clamps it locally.
   */
  private handleTrackFrame(frame: Buffer, ttl: number): void {
    const header = peekTrackFrameHeader(frame);
    if (!header) return;
    if (this.positionTrackKey) {
      const result = this.positionTracks.ingest(frame, this.positionTrackKey);
      if (!result.accepted) return; // authenticated knowledge: never forward invalid/replayed/stale frames
      this.emit("track:received", result.senderTag, result.point);
    }
    const hops = Math.min(ttl, this.maxTrackHops);
    // No peer identity exists at radio level, so `minTrustToRelay` (relayGateFor) cannot apply to compact frames:
    // only the relay policy and the limiter's budget bound what an unknown radio can make this node forward.
    if (hops < 1 || !this.relayPolicy.canRelayNow()) return;
    if (!this.transports.some((t) => t.sendTrackFrame)) return; // don't spend budget/floor when nothing can send
    if (!this.trackRelayLimiter.consider(header.senderTag, header.counter).forward) return;
    for (const transport of this.transports) {
      transport.sendTrackFrame?.(frame, hops - 1).catch(() => {});
    }
  }

  /**
   * Publishes and floods an emergency SOS (`docs/beacon.md`, "ARALD Card"
   * Beacon Mode / "Cosa manca davvero" #1) — always at `Priority.EMERGENCY`,
   * unlike `publishDrop()` there is no "non-urgent" variant. Callable by
   * *any* `NomadNode`, not only a dedicated Beacon device — coherent with
   * the "ARALD Network Effect" principle (`docs/emergency-rescue-network.md`):
   * a phone or any other originator can raise a SOS the same way.
   *
   * Two independent delivery paths, both carrying the *same* signed packet
   * (see `buildContentAnnouncePacket()`'s own doc comment for why that
   * matters):
   * 1. The ordinary `CONTENT_ANNOUNCE` flood to already-connected peers
   *    (works for every caller, exactly like any other announced content).
   * 2. If `setBroadcastTransport()` was called, additionally *advertises*
   *    the same packet over that transport, repeated `broadcastRepeatCount`
   *    times (default `DEFAULT_BEACON_BROADCAST_REPEAT_COUNT`) at
   *    `broadcastRepeatIntervalMs` apart (default
   *    `DEFAULT_BEACON_BROADCAST_REPEAT_INTERVAL_MS`) — "repeat the same
   *    transmission on a timer", **not** a real ACK-based retry: a
   *    connectionless broadcast has no reply channel to wait on (same
   *    honestly-declared limitation already accepted for `lora.ts`'s
   *    unmodeled duty-cycle). Each repeat is scheduled via a tracked
   *    `setTimeout` so `stop()` can cancel any still pending.
   *
   * Validates every field, and consumes the per-caller anti-flood budget
   * (`MAX_EMERGENCY_BEACON_PER_WINDOW`), **before** publishing anything —
   * same ordering fix `publishDrop()`'s own review already found necessary
   * once, applied here from the start instead of waiting to be found again.
   */
  sendEmergencyBeacon(
    beacon: {
      message?: string;
      lat?: number;
      lon?: number;
      ttlMs?: number;
      broadcastRepeatCount?: number;
      broadcastRepeatIntervalMs?: number;
    } = {},
  ): EmergencyBeaconSighting {
    if (beacon.message !== undefined && (beacon.message.length === 0 || beacon.message.length > MAX_BEACON_MESSAGE_LENGTH)) {
      throw new Error(`emergency beacon message must be 1-${MAX_BEACON_MESSAGE_LENGTH} characters`);
    }
    if (beacon.lat !== undefined && (!Number.isFinite(beacon.lat) || beacon.lat < -90 || beacon.lat > 90)) {
      throw new Error("sendEmergencyBeacon: 'lat' must be a finite number in [-90, 90]");
    }
    if (beacon.lon !== undefined && (!Number.isFinite(beacon.lon) || beacon.lon < -180 || beacon.lon > 180)) {
      throw new Error("sendEmergencyBeacon: 'lon' must be a finite number in [-180, 180]");
    }
    if (beacon.ttlMs !== undefined && (!Number.isFinite(beacon.ttlMs) || beacon.ttlMs <= 0)) {
      throw new Error("sendEmergencyBeacon: 'ttlMs' must be a finite positive number");
    }
    const now = Date.now();
    if (now - this.emergencyBeaconWindow.windowStart >= EMERGENCY_BEACON_RATE_LIMIT_WINDOW_MS) {
      this.emergencyBeaconWindow = { windowStart: now, count: 0 };
    }
    if (this.emergencyBeaconWindow.count >= MAX_EMERGENCY_BEACON_PER_WINDOW) {
      throw new Error("sendEmergencyBeacon: too many emergency beacons, try again later");
    }
    this.emergencyBeaconWindow.count++;

    const ttlMs = Math.min(beacon.ttlMs ?? DEFAULT_BEACON_TTL_MS, MAX_BEACON_TTL_MS);
    const timestamp = Date.now();
    const payload: EmergencyBeaconPayload = { message: beacon.message, lat: beacon.lat, lon: beacon.lon, timestamp };
    // Encrypted (this.emergencyBeaconKey set) or plaintext (unset, the pre-existing default) wire
    // bytes — see NomadNodeOptions.emergencyBeaconKey's own doc comment. Either way these are what
    // gets *signed* (passed into publishContent() below) — not necessarily what ends up stored, see
    // storedData right under it.
    const data = this.emergencyBeaconKey
      ? Buffer.from(JSON.stringify({ encrypted: true, ...encryptForPeer(this.emergencyBeaconKey, Buffer.from(JSON.stringify(payload), "utf8")) }), "utf8")
      : Buffer.from(JSON.stringify(payload), "utf8");
    // priority: Priority.EMERGENCY (docs/next-steps.md, "Priorità immediata" — the gap this closes):
    // without it, this content's ContentStore eviction score would default to Priority.CONTENT,
    // the same tier as any routine publish, leaving a throwaway Beacon identity's SOS the first
    // candidate evicted from a busy relay purely on trust — exactly the risk voce #120 left open.
    const metadata = this.publishContent(EMERGENCY_BEACON_CONTENT_NAME, "application/json", data, { ttlMs, priority: Priority.EMERGENCY });
    // "ARALD Content Compression & Optimization" may have compressed `data` before signing it —
    // metadata.contentId/size describe whatever publishContent() actually stored, not necessarily
    // `data` itself any more. The inline announce below must carry exactly those bytes (found by
    // code-review): a receiver's handleContentAnnounce() hashes the inline bytes and compares
    // against metadata.contentId, so inlining the pre-compression `data` would silently fail that
    // check on every receiver whenever compression kicks in — losing the SOS for good on any pure
    // Beacon Mode listener, which has no other way to ever learn these bytes.
    const storedData = this.contentStore.get(metadata.contentId)?.data ?? data;

    // Inline data + sender identity announcement (see ContentAnnouncePayload's own doc comments on
    // both fields) — required here, not optional: a pure Beacon Mode device that only broadcasts is
    // never reachable for a follow-up pull fetch, nor for the identity-sync exchange that would
    // otherwise let anyone reply to it.
    const announcePacket = this.buildContentAnnouncePacket(metadata, Priority.EMERGENCY, storedData, this.ownAnnouncement);
    void this.floodExcept(announcePacket);

    if (this.broadcastTransport) {
      const transport = this.broadcastTransport;
      const repeatCount = Math.max(1, beacon.broadcastRepeatCount ?? DEFAULT_BEACON_BROADCAST_REPEAT_COUNT);
      const repeatIntervalMs = beacon.broadcastRepeatIntervalMs ?? DEFAULT_BEACON_BROADCAST_REPEAT_INTERVAL_MS;
      transport.advertise(announcePacket);
      for (let i = 1; i < repeatCount; i++) {
        const timer = setTimeout(() => {
          this.pendingBeaconRepeats.delete(timer);
          transport.advertise(announcePacket);
        }, i * repeatIntervalMs);
        this.pendingBeaconRepeats.add(timer);
      }
    }

    const sighting: EmergencyBeaconSighting = {
      beaconContentId: metadata.contentId,
      deviceId: this.nodeId,
      message: beacon.message,
      lat: beacon.lat,
      lon: beacon.lon,
      timestamp,
      observedAt: Date.now(),
    };
    this.emergencyBeacons.record(sighting);
    return sighting;
  }

  /**
   * Creates a new end-to-end encrypted group chat (spec §56, docs/next-steps.md
   * Opzione J) with a fixed membership decided now — this v1 has no
   * "leave"/"remove member" operation, so there's nothing that would ever
   * need to trigger a key rotation (see `GroupInfo`'s doc comment in
   * groups.ts for why that's an explicit scope choice, not an oversight).
   *
   * Generates a fresh random group id and AES-256-GCM key, then sends each
   * member an invite as an ordinary `PRIVATE_MESSAGE` (`sendPrivateMessage()`
   * — same unicast encryption already used for 1:1 chat, no new transport
   * crypto). Throws before sending anything if any member's encryption key
   * isn't known yet (`peerDirectory`) — same "fail before partially acting"
   * posture as `sendPrivateMessage()` itself, so a typo'd/unreachable member
   * id never produces a half-delivered invite set.
   */
  createGroup(name: string, memberIds: string[]): GroupInfo {
    if (name.length === 0 || name.length > 128) {
      throw new Error("group name must be 1-128 characters");
    }
    const members = [...new Set(memberIds)].filter((id) => id !== this.nodeId);
    if (members.length === 0) {
      throw new Error("a group needs at least one other member");
    }
    for (const memberId of members) {
      if (!this.peerDirectory.getKey(memberId)) {
        throw new Error(`cannot create group: encryption key for ${memberId} is not yet known`);
      }
    }
    const groupId = generateGroupId();
    const key = generateGroupKey();
    const createdAt = Date.now();
    const info: GroupInfo = { groupId, name, key, members, createdBy: this.nodeId, createdAt };
    for (const memberId of members) {
      this.sendPrivateMessage(memberId, {
        type: "group-invite",
        groupId,
        name,
        groupKey: key.toString("hex"),
        members,
        createdBy: this.nodeId,
        createdAt,
      });
    }
    this.groups.addGroup(info);
    return info;
  }

  /**
   * Sends a message to a group this node is already a member of — a
   * broadcast `GROUP_MESSAGE` (like `CONTENT_ANNOUNCE`/`publishChannelMessage()`,
   * flooded to the whole mesh via `floodExcept()`), encrypted with the
   * group's shared key and signed by this node's own Ed25519 identity (see
   * `groupMessageSigningPayload()`'s doc comment in groups.ts for why the
   * signature is needed on top of the AES-GCM auth tag). Throws if `groupId`
   * isn't a group this node knows about — matches `sendPrivateMessage()`'s
   * "fail loudly, don't silently drop" posture for an unknown destination.
   *
   * Records the message into this node's own `groups` history immediately
   * — a self-originated broadcast never loops back to `handleGroupMessage()`,
   * same reasoning already documented on `publishChannelMessage()`.
   */
  sendGroupMessage(groupId: string, text: string): GroupMessage {
    const info = this.groups.getGroup(groupId);
    if (!info) {
      throw new Error(`cannot send to group ${groupId}: not a known group`);
    }
    if (text.length === 0 || text.length > MAX_MESSAGE_TEXT_LENGTH) {
      throw new Error(`group message text must be 1-${MAX_MESSAGE_TEXT_LENGTH} characters`);
    }
    const timestamp = Date.now();
    const payload = signGroupMessage(this.identity, groupId, info.key, { text, timestamp });
    const packet = this.originate<GroupMessagePacketPayload>(MessageType.GROUP_MESSAGE, payload, { priority: Priority.MESSAGING });
    void this.floodExcept(packet);
    const message: GroupMessage = { groupId, senderId: this.nodeId, text, timestamp, messageId: payload.signature };
    this.groups.recordMessage(message);
    return message;
  }

  /**
   * Handles a `group-invite`-shaped `PRIVATE_MESSAGE` payload (from
   * `handlePrivateMessage()`, after successful decryption) — records the
   * new group locally if it isn't already known. `senderId` (the decrypted
   * message's `packet.source`) is used as `GroupInfo.createdBy`, **not**
   * `invite.createdBy`: the latter is a self-declared field inside the
   * decrypted payload, unauthenticated on its own (found by review — see
   * `GroupInfo.createdBy`'s doc comment in groups.ts for the trust-ranking
   * attack this closes). `senderId` is the trustworthy one here — the
   * invite's authenticity already comes from `PRIVATE_MESSAGE`'s own
   * per-peer ECDH encryption (only `senderId` could have produced bytes
   * that decrypt successfully with our shared key), the same trust
   * boundary `handlePrivateMessage()` already relies on for
   * `messageHistory`.
   */
  private considerGroupInvite(senderId: string, invite: ReturnType<typeof extractGroupInvite>): void {
    if (!invite) return;
    this.groups.addGroup({
      groupId: invite.groupId,
      name: invite.name,
      key: Buffer.from(invite.groupKey, "hex"),
      members: invite.members,
      createdBy: senderId,
      createdAt: invite.createdAt,
    });
    this.emit("group:invited", invite.groupId, senderId);
  }

  /**
   * Shares this node's own current position with a chosen location registry
   * (`docs/next-steps.md` Opzione J "tracciamento posizione") — explicit,
   * opt-in, one report per call, never automatic/periodic sampling: there is
   * no background timer anywhere in this codebase that could call this on
   * its own. Discovers `service://location-registry`'s current provider
   * (same "discover then invoke" shape as `callService()`), then sends it a
   * `location-report`-shaped `PRIVATE_MESSAGE` — never `publishContent()`,
   * which is the opposite of what a personal position needs (cacheable and
   * discoverable by anyone in the mesh). `timestamp` is stamped here with
   * this node's own clock, once, never accepted as an argument — the same
   * reasoning already applied to `publishChannelMessage()`/`sendGroupMessage()`'s
   * own timestamps: an HTTP caller (`web-ui.ts`'s `POST /api/location-report`)
   * must never be able to backdate/forge one.
   *
   * Throws (same as `sendPrivateMessage()`) if no registry is discovered
   * within `options.timeoutMs`, or if the registry's encryption key isn't
   * known yet.
   */
  async shareLocation(location: { lat: number; lon: number; accuracy?: number }, options: { timeoutMs?: number } = {}): Promise<void> {
    if (typeof location.lat !== "number" || !Number.isFinite(location.lat) || location.lat < -90 || location.lat > 90) {
      throw new Error("shareLocation: 'lat' must be a finite number in [-90, 90]");
    }
    if (typeof location.lon !== "number" || !Number.isFinite(location.lon) || location.lon < -180 || location.lon > 180) {
      throw new Error("shareLocation: 'lon' must be a finite number in [-180, 180]");
    }
    if (
      location.accuracy !== undefined &&
      (typeof location.accuracy !== "number" || !Number.isFinite(location.accuracy) || location.accuracy < 0)
    ) {
      throw new Error("shareLocation: 'accuracy' must be a non-negative finite number");
    }
    const provider = await this.discoverService(LOCATION_REGISTRY_SERVICE_ID, options);
    const payload: LocationReportPayload = {
      type: "location-report",
      lat: location.lat,
      lon: location.lon,
      accuracy: location.accuracy,
      timestamp: Date.now(),
    };
    this.sendPrivateMessage(provider.providerId, payload);
  }

  /**
   * Handles a `location-report`-shaped `PRIVATE_MESSAGE` payload (from
   * `handlePrivateMessage()`, after successful decryption) — records it into
   * `locationRegistry`, keyed by `senderId` (the decrypted message's
   * `packet.source`), **never** a field out of the payload itself — same
   * authentication boundary already established for `considerGroupInvite()`/
   * `GroupInfo.createdBy`. Any node can passively receive and store a report
   * addressed to it (`handlePrivateMessage()` only ever decrypts messages
   * addressed to this node, so a report only ever arrives here because its
   * sender specifically chose to `shareLocation()` toward this node) — the
   * real access-control boundary is entirely on the *read* side
   * (`web-ui.ts`'s `exposeLocationRegistry`), not here.
   */
  private considerLocationReport(senderId: string, report: LocationReportPayload | undefined): void {
    if (!report) return;
    this.locationRegistry.record(senderId, report);
    this.emit("location:reported", senderId);
  }

  /** Resolves once `nodeId`'s encryption key is known (immediately, if already is), or rejects after `timeoutMs`. */
  waitForPeerKey(nodeId: string, options: { timeoutMs?: number } = {}): Promise<string> {
    const known = this.peerDirectory.getKey(nodeId);
    if (known) return Promise.resolve(known);

    return new Promise((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? this.contentRequestTimeoutMs;
      const timer = setTimeout(() => {
        this.off("identity:synced", handler);
        reject(new Error(`timed out waiting for ${nodeId}'s encryption key`));
      }, timeoutMs);
      const handler = (nodeIds: string[]): void => {
        if (!nodeIds.includes(nodeId)) return;
        clearTimeout(timer);
        this.off("identity:synced", handler);
        const key = this.peerDirectory.getKey(nodeId);
        if (key) resolve(key);
      };
      this.on("identity:synced", handler);
    });
  }

  /**
   * Registers a locally-provided service (spec §35, e.g. `service://translation`)
   * and floods a SERVICE_ANNOUNCE so the mesh learns of it proactively,
   * without waiting to be asked via SERVICE_QUERY. `handler` is invoked for
   * every SERVICE_REQUEST this node receives for `serviceId` — see
   * `ServiceHandler` (service.ts). Registering the same `serviceId` again
   * replaces both the handler and the announcement (re-signed with a fresh
   * `createdAt`, so it also supersedes the previous one in any peer's
   * `ServiceDirectory`).
   */
  registerService(
    serviceId: string,
    version: string,
    capabilities: string[],
    handler: ServiceHandler,
    options: { resourceRequirements?: string; availability?: boolean } = {},
  ): ServiceAnnouncement {
    const announcement = this.signOwnServiceAnnouncement(
      serviceId,
      version,
      capabilities,
      options.resourceRequirements,
      options.availability ?? true,
    );
    this.localServices.set(serviceId, { announcement, handler });
    void this.floodExcept(
      this.originate<ServiceAnnouncePayload>(MessageType.SERVICE_ANNOUNCE, { announcement }, { priority: Priority.SERVICE }),
    );
    return announcement;
  }

  /**
   * Opts this node into being a **location registry** — a node other nodes'
   * `shareLocation()` calls can discover and send reports to
   * (`docs/next-steps.md` Opzione J). **Never called automatically**: only
   * an operator who explicitly wants this node to collect shared positions
   * should call it (and, to actually read them back, also start its
   * `WebUiServer` with `exposeLocationRegistry: true` — a separate opt-in,
   * see `location-registry.ts`).
   *
   * Registers `service://location-registry` purely so `discoverService()`
   * can find a provider (spec §35's existing announce/query mechanism,
   * reused as-is) — the handler itself is never meaningfully invoked: the
   * real read/write paths are `shareLocation()`/`considerLocationReport()`,
   * both over `PRIVATE_MESSAGE`, **not** `SERVICE_REQUEST` (a `SERVICE_REQUEST`'s
   * caller identity is not cryptographically authenticated, see
   * `location-registry.ts`'s doc comment for why that ruled out doing this
   * as an ordinary service call). A stray direct `callService("service://location-registry", ...)`
   * from some other caller is rejected with a clear error instead of silently
   * doing nothing.
   */
  registerAsLocationRegistry(): ServiceAnnouncement {
    return this.registerService(
      LOCATION_REGISTRY_SERVICE_ID,
      "1.0.0",
      ["location-registry"],
      () => {
        throw new Error(`${LOCATION_REGISTRY_SERVICE_ID} is discovery-only — send a location report via shareLocation(), not callService()`);
      },
      { resourceRequirements: "richiede WebUiOptions.exposeLocationRegistry per la lettura via HTTP" },
    );
  }

  /**
   * Registers or updates a physical relay's static fields in
   * `relayRegistry` (`web-ui.ts`'s `POST /api/relays`, gated by
   * `WebUiOptions.exposeRelayRegistry`). Unlike `shareLocation()`, this has
   * no mesh round-trip and no service-discovery step: the operator entering
   * these fields is standing in front of the hardware and already knows
   * which node's HTTP endpoint to call, so this is a direct local write.
   *
   * If `fields.relayId` already happens to be a currently-connected peer
   * (the relay was already online before being registered, e.g. an
   * operator registering it once it's already reachable), marks it online
   * immediately instead of waiting for the next `peer:connected` event —
   * that event already fired, possibly before this relay existed in the
   * registry at all, so nothing would otherwise ever mark it online until
   * its *next* reconnect.
   *
   * Checked against `peerTransport`, **not** `peers` (found by review):
   * `peers` (`PeerTable`) is also populated by `handlePacket()`'s
   * `PEER_LIST` case for every entry an already-connected peer claims,
   * unauthenticated (`packet.source`/payload entries are never verified —
   * see the doc comment on that case). A malicious or buggy peer could
   * therefore make `peers.has(relayId)` true for a relay id it merely
   * *named*, without that relay ever having connected to anything —
   * `registerRelay()` would then mark it online with no real connection
   * behind it, and (since no genuine `peer:connected`/`peer:disconnected`
   * ever fires for it) nothing would ever correct that status back to
   * offline. `peerTransport` has no such path — it's set/deleted only from
   * this method and `addTransport()`'s own connect/disconnect callbacks
   * (a real transport-level event), never from packet contents.
   */
  registerRelay(fields: RelayStaticFields): RelayEntry {
    this.relayRegistry.upsert(fields);
    if (this.peerTransport.has(fields.relayId)) this.relayRegistry.markOnline(fields.relayId);
    // upsert() just set this key, so get() finding nothing here is unreachable — the non-null
    // assertion only tells TypeScript that, it doesn't skip any real check.
    return this.relayRegistry.get(fields.relayId)!;
  }

  /**
   * Opts this node into being a **relay registry** — a node other relays'
   * `reportRelayTelemetry()` calls can discover and send battery reports to
   * (`docs/beacon.md`, "Fixed Relay e Registro dei relay"). Mirrors
   * `registerAsLocationRegistry()` exactly, including *why* it's a
   * discovery-only service rather than an ordinary `callService()` target
   * (see that method's own doc comment): the real read/write paths are
   * `reportRelayTelemetry()`/`considerRelayTelemetry()`, both over
   * `PRIVATE_MESSAGE`, whose sender is cryptographically authenticated —
   * unlike a `SERVICE_REQUEST`'s `fromNodeId`.
   *
   * **Never called automatically**: only an operator who explicitly wants
   * this node to collect relay telemetry should call it (typically the same
   * Emergency Node that also has `WebUiOptions.exposeRelayRegistry` on to
   * read `relayRegistry` back over HTTP — a separate opt-in, same split as
   * `registerAsLocationRegistry()`/`exposeLocationRegistry`).
   */
  registerAsRelayRegistry(): ServiceAnnouncement {
    return this.registerService(
      RELAY_REGISTRY_SERVICE_ID,
      "1.0.0",
      ["relay-registry"],
      () => {
        throw new Error(`${RELAY_REGISTRY_SERVICE_ID} is discovery-only — send telemetry via reportRelayTelemetry(), not callService()`);
      },
      { resourceRequirements: "richiede WebUiOptions.exposeRelayRegistry per la lettura via HTTP" },
    );
  }

  /**
   * Reports this node's own current battery level to whichever node
   * advertises `service://relay-registry` (`registerAsRelayRegistry()`) —
   * mirrors `shareLocation()`'s discover-then-send shape exactly, applied to
   * relay telemetry instead of a position (`docs/beacon.md`, "Fixed Relay e
   * Registro dei relay"). `batteryPercent` is read from
   * `relayPolicy.getCurrentResourceState()` — the *same* self-declared value
   * (spec §51, no real hardware sensors in this prototype) already governing
   * whether this node relays at all under `RelayMode "battery-above"` — so a
   * caller never passes a battery value explicitly, and there is exactly one
   * place a deployment configures "what my battery level is"
   * (`NomadNodeOptions.relayPolicy.getResourceState`), not two that could
   * drift apart.
   *
   * Throws if no battery level is currently reported by `relayPolicy` (a
   * node with no `getResourceState` configured, or one that returns
   * `batteryPercent: undefined`, has nothing meaningful to send — reporting
   * a fabricated number would be worse than refusing), or (same as
   * `shareLocation()`) if no registry is discovered within
   * `options.timeoutMs`, or if the registry's encryption key isn't known
   * yet. `timestamp` is stamped here with this node's own clock, once,
   * never accepted as an argument — same anti-forgery reasoning already
   * applied to `shareLocation()`'s own `timestamp`.
   */
  async reportRelayTelemetry(options: { timeoutMs?: number } = {}): Promise<void> {
    const { batteryPercent } = this.relayPolicy.getCurrentResourceState();
    if (batteryPercent === undefined) {
      throw new Error("reportRelayTelemetry: no battery level is currently reported by relayPolicy");
    }
    const provider = await this.discoverService(RELAY_REGISTRY_SERVICE_ID, options);
    const payload: RelayTelemetryPayload = { type: "relay-telemetry", batteryPercent, timestamp: Date.now() };
    this.sendPrivateMessage(provider.providerId, payload);
  }

  /**
   * Handles a `relay-telemetry`-shaped `PRIVATE_MESSAGE` payload (from
   * `handlePrivateMessage()`, after successful decryption) — forwards it to
   * `relayRegistry.recordTelemetry()`, keyed by `senderId` (the
   * cryptographically-authenticated `packet.source`), same authentication
   * boundary already established for `considerLocationReport()`. See
   * `RelayRegistry.recordTelemetry()`'s own doc comment for why this is a
   * no-op for a `relayId` that isn't already a *registered* relay — this
   * method has no visibility into that decision, it just passes the report
   * through.
   */
  private considerRelayTelemetry(senderId: string, report: RelayTelemetryPayload | undefined): void {
    if (!report) return;
    this.relayRegistry.recordTelemetry(senderId, report);
    this.emit("relay:telemetry-reported", senderId);
  }

  /**
   * Sends a relay command (currently only `"reboot"`) to `targetNodeId` —
   * the operator-initiated counterpart to `reportRelayTelemetry()`, reusing
   * the same directed-delivery `sendPrivateMessage()` mechanism as
   * `appendToNode()` (see that method's own doc comment for why DIRECTED
   * delivery itself needed no new mechanism). Intended caller is
   * `web-ui.ts`'s `POST /api/relay-command`, itself gated by
   * `WebUiOptions.exposeRelayRegistry` + the node's network password — the
   * *origin*-side authentication. The *target*-side authorization is a
   * separate, receiver-side decision this method has no visibility into
   * (`considerRelayCommand()`'s `minTrustForRelayCommand` gate, default
   * `TrustLevel.ADMIN`): a successful call here means "sent", never
   * "accepted, and the relay is now rebooting".
   *
   * Same validation-before-rate-limit ordering already established for
   * `appendToNode()` (found by review there, applied proactively here): an
   * unknown target encryption key must never consume
   * `MAX_RELAY_COMMANDS_PER_WINDOW`'s budget on a call that was never going
   * to send anything.
   *
   * Throws (same as `sendPrivateMessage()`/`appendToNode()`) if
   * `targetNodeId`'s encryption key isn't known yet, or if the rate limit is
   * exhausted. Returns the underlying packet id, unchanged as `appendToNode()`'s.
   */
  sendRelayCommand(targetNodeId: string, command: "reboot" = "reboot"): string {
    if (!this.peerDirectory.getKey(targetNodeId)) {
      throw new Error(`cannot send private message: encryption key for ${targetNodeId} is not yet known`);
    }
    const now = Date.now();
    if (now - this.relayCommandWindow.windowStart >= RELAY_COMMAND_RATE_LIMIT_WINDOW_MS) {
      this.relayCommandWindow = { windowStart: now, count: 0 };
    }
    if (this.relayCommandWindow.count >= MAX_RELAY_COMMANDS_PER_WINDOW) {
      throw new Error("sendRelayCommand: too many relay commands, try again later");
    }
    this.relayCommandWindow.count++;
    // Strictly greater than the previous command's timestamp, even if this call and the last one
    // land in the same Date.now() millisecond (a real possibility for back-to-back calls, e.g. an
    // operator hitting several relays in a burst) — considerRelayCommand()'s replay guard on the
    // receiving end requires a strictly increasing timestamp per sender (this node's own identity,
    // as seen by whichever relay receives it), so a single, purely local monotonic counter here —
    // shared across every target — is sufficient: every legitimate command this node ever sends
    // carries a timestamp strictly greater than the one before it, to any receiver.
    const timestamp = Math.max(now, this.lastSentRelayCommandTimestamp + 1);
    this.lastSentRelayCommandTimestamp = timestamp;
    const payload: RelayCommandPayload = { type: "relay-command", command, timestamp };
    return this.sendPrivateMessage(targetNodeId, payload);
  }

  /**
   * Accepts (or silently rejects) a relay command addressed to this node —
   * called from `handlePrivateMessage()` with `senderId` = the
   * cryptographically-authenticated `packet.source`. Gated on
   * `minTrustForRelayCommand` (default `TrustLevel.ADMIN` — see that
   * option's own doc comment for why this is deliberately the strictest
   * gate in this codebase). An insufficiently-trusted sender's command is
   * dropped without any error surfaced back to them, same silent defensive
   * posture as `considerNodeAppend()` — there is no ack channel for
   * `PRIVATE_MESSAGE` to report rejection through even if this method
   * wanted to.
   *
   * On acceptance, **only emits `"relay:reboot-requested"`** — this class
   * never calls `process.exit()` or otherwise acts on the command itself.
   * That's a deliberate boundary: a library class calling `process.exit()`
   * would be untestable (it would kill the test runner) and would hardcode
   * one specific idea of "reboot" (a bare process exit) into `NomadNode`
   * itself, when the actual right action depends entirely on how this
   * process is being supervised (`cli.ts`'s `--allow-remote-reboot` is the
   * intended listener — see its own comment for why the actual exit is
   * opt-in *again*, on top of the trust gate here, and reuses the existing
   * `shutdown()` for a clean exit that a process supervisor then restarts).
   *
   * **Replay protection (found by review)**: `PRIVATE_MESSAGE`'s only
   * dedup is `SeenCache`'s bounded, evictable `packet.id` cache
   * (`routing.ts`) — an old copy of the *exact same* encrypted packet
   * (identical ciphertext/auth tag, so it still decrypts once its
   * `packet.id` has aged out of that cache) would otherwise re-trigger a
   * reboot with no operator action at that moment, unlike
   * `considerNodeAppend()`, which persists an `appendId` making redelivery
   * idempotent — nothing analogous exists for a fire-and-forget command
   * with no store. Guarded here instead by requiring
   * `command.timestamp` to be strictly greater than the last *accepted*
   * command's timestamp from the same `senderId` — a genuine resend uses a
   * fresh `Date.now()` (`sendRelayCommand()` never lets a caller supply
   * one), so this only ever blocks a literal replay of prior wire bytes,
   * never a legitimate new command. `lastAcceptedRelayCommandAt` used to be
   * safe left unbounded on the reasoning that an entry only ever existed
   * for a sender that already cleared the `minTrustForRelayCommand` gate
   * above — no longer true now that `ingestSignedRelayCommand()` also
   * writes into this same map without that gate (see its own doc comment
   * for why); it's bounded with `trustRank`-based eviction instead (see
   * this field's own doc comment, "Pezzo 4", `docs/security.md` voce #83).
   * Shared, not duplicated, between the two paths: whether a given
   * `senderId`'s last-accepted timestamp came from a real mesh
   * `PRIVATE_MESSAGE` or an HTTP-ingested submission, it's the same
   * logical fact about that one identity, so both paths must observe and
   * update the same state to actually prevent a replay across the two.
   */
  private considerRelayCommand(senderId: string, command: RelayCommandPayload | undefined): void {
    if (!command) return;
    if (!meetsTrustLevel(this.trust.get(senderId), this.minTrustForRelayCommand)) {
      this.emit("relay-command:rejected", senderId);
      return;
    }
    const lastAccepted = this.lastAcceptedRelayCommandAt.get(senderId);
    if (lastAccepted !== undefined && command.timestamp <= lastAccepted) {
      this.emit("relay-command:rejected", senderId);
      return;
    }
    this.lastAcceptedRelayCommandAt.set(senderId, command.timestamp);
    this.emit("relay:reboot-requested", senderId);
  }

  /**
   * Updates the availability of an already-registered local service and
   * re-announces it (spec §35 "availability") — e.g. a node temporarily
   * pulling its AI service out of rotation because it's overloaded, without
   * having to unregister and re-register the handler itself. Throws if
   * `serviceId` was never registered on this node.
   */
  setServiceAvailability(serviceId: string, availability: boolean): ServiceAnnouncement {
    const local = this.localServices.get(serviceId);
    if (!local) throw new Error(`service ${serviceId} is not registered on this node`);
    const { version, capabilities, resourceRequirements } = local.announcement;
    const announcement = this.signOwnServiceAnnouncement(serviceId, version, capabilities, resourceRequirements, availability);
    local.announcement = announcement;
    void this.floodExcept(
      this.originate<ServiceAnnouncePayload>(MessageType.SERVICE_ANNOUNCE, { announcement }, { priority: Priority.SERVICE }),
    );
    return announcement;
  }

  private signOwnServiceAnnouncement(
    serviceId: string,
    version: string,
    capabilities: string[],
    resourceRequirements: string | undefined,
    availability: boolean,
  ): ServiceAnnouncement {
    const providerId = this.nodeId;
    const createdAt = Date.now();
    const signature = this.identity
      .sign(serviceSigningPayload({ serviceId, version, capabilities, providerId, resourceRequirements, availability, createdAt }))
      .toString("hex");
    return { serviceId, version, capabilities, providerId, resourceRequirements, availability, createdAt, signature };
  }

  /**
   * Resolves once a provider for `serviceId` is known — immediately from a
   * local registration or an already-recorded announcement, otherwise after
   * flooding a SERVICE_QUERY and waiting for the first SERVICE_RESPONSE
   * (spec §35). Rejects after `timeoutMs` if nobody answers.
   */
  discoverService(serviceId: string, options: { timeoutMs?: number } = {}): Promise<ServiceAnnouncement> {
    // Only a genuinely available local registration short-circuits discovery — an unavailable one
    // (setServiceAvailability(id, false)) must fall through to the same providersFor()/query path
    // a remote caller would take, or a call could get "discovered" onto a provider that will just
    // turn around and refuse it, instead of finding another one that's actually available.
    const local = this.localServices.get(serviceId);
    if (local && local.announcement.availability) return Promise.resolve(local.announcement);
    const known = this.services.providersFor(serviceId)[0];
    if (known) return Promise.resolve(known);

    return new Promise((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? this.contentRequestTimeoutMs;
      const timer = setTimeout(() => {
        this.off("service:announced", handler);
        reject(new Error(`no provider found for service ${serviceId} within the mesh`));
      }, timeoutMs);
      const handler = (announcedServiceId: string): void => {
        if (announcedServiceId !== serviceId) return;
        const provider = this.services.providersFor(serviceId)[0];
        if (!provider) return; // an announcement fired for this serviceId, but not one that's actually available yet
        clearTimeout(timer);
        this.off("service:announced", handler);
        resolve(provider);
      };
      this.on("service:announced", handler);

      const query = this.originate<ServiceQueryPayload>(MessageType.SERVICE_QUERY, { serviceId }, { priority: Priority.SERVICE });
      void this.floodExcept(query);
    });
  }

  /**
   * Invokes `serviceId` (spec §36-37, e.g. `CALL service://ai`) — served
   * in-process with no network round trip at all if this node registered
   * the service itself, otherwise discovers a provider (as `discoverService()`
   * would) and sends it a SERVICE_REQUEST, resolving with the provider's
   * result or rejecting with its declared error / a timeout.
   */
  async callService(serviceId: string, payload: unknown, options: { timeoutMs?: number } = {}): Promise<unknown> {
    const timeoutMs = options.timeoutMs ?? this.contentRequestTimeoutMs;
    const local = this.localServices.get(serviceId);
    if (local && local.announcement.availability) {
      return this.withServiceTimeout(Promise.resolve(local.handler(payload, this.nodeId)), serviceId, timeoutMs);
    }
    const provider = await this.discoverService(serviceId, { timeoutMs });
    return this.invokeService(provider.providerId, serviceId, payload, timeoutMs);
  }

  /**
   * Bounds a locally-served `callService()` call to `timeoutMs`, the same
   * guarantee the remote-invocation path (`invokeService()`) already has —
   * found missing by review: a locally-registered handler that hangs (a
   * live HTTP proxy like `AiGateway`'s, stalled on a wedged backend) used
   * to leave the caller's promise pending forever, silently ignoring
   * `options.timeoutMs`, purely because the provider happened to be local
   * rather than remote.
   *
   * Deliberately does NOT delegate to the shared `raceTimeout()`
   * (`async-timeout.ts`): that helper keeps its timer internal, so nothing
   * outside it can `clearTimeout()` early, and `stop()` needs exactly that.
   * Managing the timer here directly mirrors the pattern `pendingServiceCalls`/
   * `stop()` already use for the remote path (explicit `clearTimeout()`
   * on every exit, not just a race that settles promptly but leaves the
   * loser's timer ticking). This call is registered in
   * `pendingLocalServiceCalls` for its duration so `stop()` can reject (and
   * this then clears its own timer) immediately instead of leaving it to
   * time out on its own well after the node has already shut down — the
   * same guarantee `pendingServiceCalls`/`invokeService()` already give the
   * remote-invocation path. Rejecting doesn't cancel the underlying handler
   * call itself (there's no general cancellation protocol for an arbitrary
   * `ServiceHandler`) — just stops making the caller wait for it.
   */
  private withServiceTimeout<T>(result: Promise<T>, serviceId: string, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry = {
        reject: (err: Error) => {
          clearTimeout(timer);
          this.pendingLocalServiceCalls.delete(entry);
          reject(err);
        },
      };
      const timer = setTimeout(() => entry.reject(new Error(`local service call to ${serviceId} timed out`)), timeoutMs);
      this.pendingLocalServiceCalls.add(entry);
      result.then(
        (value) => {
          clearTimeout(timer);
          this.pendingLocalServiceCalls.delete(entry);
          resolve(value);
        },
        (err: unknown) => entry.reject(err as Error),
      );
    });
  }

  private invokeService(providerId: string, serviceId: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const request = this.originate<ServiceRequestPayload>(
        MessageType.SERVICE_REQUEST,
        { serviceId, payload },
        { destination: providerId, priority: Priority.SERVICE },
      );
      const timer = setTimeout(() => {
        this.pendingServiceCalls.delete(request.id);
        reject(new Error(`service call to ${providerId} for ${serviceId} timed out`));
      }, timeoutMs);
      this.pendingServiceCalls.set(request.id, { providerId, resolve, reject, timeout: timer });
      void this.floodExcept(request);
    });
  }

  /** Announces this node's known peers (spec §15 "PEER_LIST"), informational only — does not auto-connect. */
  sharePeerList(destination?: string): void {
    const list = this.peers.list().map((p) => ({ id: p.id, address: p.address }));
    const packet = this.originate(MessageType.PEER_LIST, list, { destination, priority: Priority.CONTROL });
    void this.floodExcept(packet);
  }

  private pickTransport(transportId?: string): Transport {
    const transport = transportId ? this.transports.find((t) => t.id === transportId) : this.transports[0];
    if (!transport) throw new Error("no transport available");
    return transport;
  }

  private originate<T>(
    type: MessageType,
    payload: T,
    opts: { destination?: string; priority?: Priority; ttl?: number } = {},
  ): Packet<T> {
    const packet = createPacket({
      type,
      source: this.nodeId,
      destination: opts.destination,
      payload,
      priority: opts.priority,
      ttl: opts.ttl ?? this.defaultTtl,
    });
    // Mark our own packets as seen so a flooded copy that loops back to us is dropped, not reprocessed.
    this.seenCache.markSeen(packet.id);
    return packet;
  }

  /** Returns whether the send actually succeeded, so callers can tell a real delivery from a swallowed failure. */
  private async sendToPeer(peerId: string, packet: Packet): Promise<boolean> {
    const transport = this.peerTransport.get(peerId);
    if (!transport) return false;
    try {
      await transport.send(peerId, packet);
      return true;
    } catch {
      // best-effort: a peer that dropped mid-send will be cleaned up via onPeerDisconnected;
      // the caller (floodExcept) decides whether the failed send warrants a store-and-forward retry.
      return false;
    }
  }

  /**
   * Floods a packet to every currently connected peer (except the one it
   * arrived from, if any). If this is a unicast packet (a specific
   * destination is known, and it isn't us) and either there is nobody to
   * flood it to, or every send attempt failed, it is held in the
   * store-and-forward queue instead of being silently dropped (spec §30) —
   * retried automatically the next time a new peer connects (see
   * `flushPendingDeliveries`). Returns whether at least one send succeeded.
   */
  private async floodExcept(packet: Packet, exceptPeerId?: string): Promise<boolean> {
    const isUnicastElsewhere = packet.destination !== undefined && packet.destination !== this.nodeId;

    if (isUnicastElsewhere) {
      const route = this.routingTable.bestRoute(packet.destination!);
      if (route && route.nextHop !== exceptPeerId) {
        if (await this.sendToPeer(route.nextHop, packet)) {
          // Symmetric to "store-and-forward:queued" below — lets a caller (e.g. web-ui.ts) tell "handed
          // to a neighbor just now" apart from "queued locally, no reachable peer yet" without polling.
          // Says nothing about the *final* recipient ever receiving it — this mesh has no end-to-end ack
          // for unicast content types (only the unused MessageType.ACK/DATA pair does), so this event
          // only ever means "left this device", never "delivered".
          this.emit("store-and-forward:handed-off", packet);
          return true;
        }
        // The routed next hop just failed (e.g. dropped mid-send) — fall through to flooding
        // rather than queuing immediately, since other peers may still be able to relay it.
      }
    }

    const targets = this.peers.list().filter((p) => p.id !== exceptPeerId);
    const delivered =
      targets.length > 0 && (await Promise.all(targets.map((p) => this.sendToPeer(p.id, packet)))).some(Boolean);

    if (isUnicastElsewhere) {
      if (delivered) {
        this.emit("store-and-forward:handed-off", packet);
      } else {
        this.pendingDeliveries.enqueue(packet, exceptPeerId);
        this.emit("store-and-forward:queued", packet);
      }
    }

    return delivered;
  }

  /**
   * Retries every packet still worth delivering, typically triggered by a
   * new peer connecting (spec §32, courier). A queued packet originally
   * relayed on behalf of `exceptPeerId` (as opposed to one we originated
   * ourselves) must pass the same trust/relay-policy gates a fresh forward
   * decision would — conditions can change between when it was queued and
   * when it's retried (trust revoked, battery since dropped) — otherwise
   * store-and-forward would be a silent way around both gates.
   */
  private async flushPendingDeliveries(): Promise<void> {
    await Promise.all(
      this.pendingDeliveries.drain().map(async (delivery) => {
        const { packet, exceptPeerId } = delivery;
        if (exceptPeerId !== undefined) {
          const gate = this.relayGateFor(exceptPeerId);
          if (gate !== "ok") {
            // Still worth retrying later if circumstances change — re-queue rather than drop. Uses
            // requeue() (carries delivery's own original expiresAt), not enqueue() (would compute a
            // fresh one) — see PendingDeliveryQueue's own doc comment, point 2, for why a courier
            // that connects/disconnects/reconnects often (its entire reason to exist) would otherwise
            // never actually let a persistently-denied entry expire.
            this.pendingDeliveries.requeue(delivery);
            this.emitRelayGateDenied(gate, exceptPeerId, packet.type);
            return;
          }
        }
        await this.floodExcept(packet, exceptPeerId);
      }),
    );
  }

  /** Whether this node is currently willing to relay on behalf of `peerId` (spec §54, §51/§58). */
  private relayGateFor(peerId: string): "trust" | "policy" | "ok" {
    if (this.minTrustToRelay && !meetsTrustLevel(this.trust.get(peerId), this.minTrustToRelay)) return "trust";
    if (!this.relayPolicy.canRelayNow()) return "policy";
    return "ok";
  }

  private emitRelayGateDenied(gate: "trust" | "policy", peerId: string, packetType: MessageType): void {
    if (gate === "trust") {
      this.emit("trust:relay-denied", peerId, this.trust.get(peerId));
    } else {
      this.emit("relay-policy:denied", peerId, packetType);
    }
  }

  /**
   * Announces this node's catalog to a newly connected peer (spec §33-34,
   * milestone 13). This is a direct, single-hop exchange — sent straight to
   * the peer via `sendToPeer`, not flooded — because it only ever concerns
   * the two nodes that just connected, exactly like the HELLO handshake.
   */
  private async startCatalogSync(peerId: string): Promise<void> {
    const knownContentIds = this.listKnownContent().map((m) => m.contentId);
    const request = this.originate<SyncRequestPayload>(
      MessageType.SYNC_REQUEST,
      { knownContentIds },
      { destination: peerId, priority: Priority.CONTROL },
    );
    await this.sendToPeer(peerId, request);
  }

  /**
   * Announces this node's known identity directory (node id -> encryption
   * key bindings, spec §52) to a newly connected peer — same pattern as
   * `startCatalogSync`, and for the same reason: propagates transitively
   * across the mesh as nodes connect in sequence, without ever needing a
   * network-wide flood for what's fundamentally point-to-point information.
   */
  private async startIdentitySync(peerId: string): Promise<void> {
    const knownNodeIds = [this.nodeId, ...this.peerDirectory.list().map((a) => a.nodeId)];
    const request = this.originate<IdentityRequestPayload>(
      MessageType.IDENTITY_REQUEST,
      { knownNodeIds },
      { destination: peerId, priority: Priority.CONTROL },
    );
    await this.sendToPeer(peerId, request);
  }

  /**
   * Sends `peerId` this node's full distance vector (spec §22), split-horizon
   * filtered — routes that go via `peerId` itself are omitted, since
   * advertising a peer's own best path back to it can never help and is how
   * naive distance-vector protocols form 2-node routing loops. This always
   * includes an implicit route to this node itself at cost 0, so `peerId`
   * learns how to reach us — direct, sent like every other sync exchange,
   * never flooded.
   */
  private async announceRoutes(peerId: string, destinations?: string[]): Promise<void> {
    const filter = destinations === undefined ? undefined : new Set(destinations);
    const known = this.routingTable
      .list()
      .filter((route) => route.nextHop !== peerId && route.destination !== peerId)
      .filter((route) => filter === undefined || filter.has(route.destination))
      .map((route) => ({ destination: route.destination, cost: route.cost }));
    const routes = filter === undefined || filter.has(this.nodeId)
      ? [{ destination: this.nodeId, cost: 0 }, ...known]
      : known;
    if (routes.length === 0) return;

    const announcement = this.originate<RouteAnnouncePayload>(
      MessageType.ROUTE_ANNOUNCE,
      { routes },
      { destination: peerId, priority: Priority.CONTROL },
    );
    await this.sendToPeer(peerId, announcement);
  }

  /** Tells every remaining peer (except the one that just disconnected) that `destinations` are no longer reachable via us. */
  private broadcastWithdrawal(destinations: string[], exceptPeerId: string): void {
    for (const peer of this.peers.list()) {
      if (peer.id === exceptPeerId) continue;
      const routes = destinations.map((destination) => ({ destination, cost: null }));
      const announcement = this.originate<RouteAnnouncePayload>(
        MessageType.ROUTE_ANNOUNCE,
        { routes },
        { destination: peer.id, priority: Priority.CONTROL },
      );
      void this.sendToPeer(peer.id, announcement);
    }
  }

  private handlePacket(packet: Packet, fromPeerId: string): void {
    if (!this.rateLimiter.allow(fromPeerId)) {
      // Over budget for this window (spec §57): drop without processing, forwarding, or even
      // touching the peer table — a flooding peer shouldn't cost this node more than the check itself.
      this.emit("rate-limit:exceeded", fromPeerId, packet.type);
      return;
    }

    this.peers.touch(fromPeerId);

    if (packet.type === MessageType.HELLO) {
      // Handshake-only: identifies the peer at the transport layer, never routed or delivered further.
      return;
    }

    const decision = decideForward(packet, this.nodeId, this.seenCache);
    if (decision.duplicate) return;

    // A relay caches transiting content whenever it isn't the final destination itself — including the
    // edge case where TTL is exhausted on arrival and the packet is about to be dropped rather than forwarded.
    if (!decision.deliverLocally && (packet.type === MessageType.CONTENT_CHUNK || packet.type === MessageType.CONTENT_COMPLETE)) {
      this.observeRelayedContent(packet);
    }

    if (decision.deliverLocally) {
      this.deliver(packet, fromPeerId);
    }

    if (decision.forwardPacket) {
      // This peer's own direct requests to us are unaffected either way — these gates only
      // decide whether we extend relay effort ferrying its traffic onward to others (spec §54, §57, §51/§58).
      const gate = this.relayGateFor(fromPeerId);
      if (gate !== "ok") {
        const denied = decision.forwardPacket;
        if (denied.destination !== undefined && denied.destination !== this.nodeId) {
          // Worth retrying later — trust can be upgraded, a battery-gated policy can recover —
          // so this is a queue, not a drop (consistent with how flushPendingDeliveries re-queues
          // on a denial found at retry time, so the packet is treated the same regardless of
          // which attempt — first or retried — the gate happened to catch it on).
          this.pendingDeliveries.enqueue(denied, fromPeerId);
        }
        this.emitRelayGateDenied(gate, fromPeerId, denied.type);
      } else {
        void this.floodExcept(decision.forwardPacket, fromPeerId);
      }
    }
  }

  private deliver(packet: Packet, fromPeerId: string): void {
    switch (packet.type) {
      case MessageType.PING:
        void this.sendToPeer(
          fromPeerId,
          this.originate(MessageType.PONG, {}, { destination: packet.source, priority: Priority.CONTROL }),
        );
        this.emit("ping", packet.source);
        break;

      case MessageType.PONG:
        this.emit("pong", packet.source);
        break;

      case MessageType.PEER_LIST: {
        // decodePacket() never validates payload shape (only the envelope) — a raw PEER_LIST with a
        // non-array or null payload, or a non-object entry inside it, used to crash the process here
        // (`for...of` on a non-iterable, or `entry.id` on `null`); every field is checked before use.
        const list = Array.isArray(packet.payload)
          ? (packet.payload as unknown[]).filter(
              (entry): entry is { id: string; address?: PeerAddress } =>
                typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "string",
            )
          : [];
        for (const entry of list) {
          if (entry.id !== this.nodeId) this.peers.upsert(entry.id, entry.address);
        }
        this.emit("peer-list", list);
        break;
      }

      case MessageType.DATA:
        this.emit("data", packet);
        void this.sendToPeer(
          fromPeerId,
          this.originate(MessageType.ACK, { ackOf: packet.id }, { destination: packet.source, priority: Priority.CONTROL }),
        );
        break;

      case MessageType.ACK:
        this.emit("ack", packet);
        break;

      case MessageType.CONTENT_QUERY:
        this.handleContentQuery(packet as Packet<ContentQueryPayload>);
        break;

      case MessageType.CONTENT_FOUND:
        this.handleContentFound(packet as Packet<ContentFoundPayload>);
        break;

      case MessageType.CONTENT_NOT_FOUND:
        this.handleContentNotFound(packet as Packet<ContentNotFoundPayload>);
        break;

      case MessageType.CONTENT_REQUEST:
        this.handleContentRequest(packet as Packet<ContentRequestPayload>);
        break;

      case MessageType.CONTENT_CHUNK:
        this.handleContentChunk(packet as Packet<ContentChunkPayload>);
        break;

      case MessageType.CONTENT_COMPLETE:
        this.handleContentComplete(packet as Packet<ContentCompletePayload>);
        break;

      case MessageType.CONTENT_ANNOUNCE:
        this.handleContentAnnounce(packet as Packet<ContentAnnouncePayload>, fromPeerId);
        break;

      case MessageType.SYNC_REQUEST:
        this.handleSyncRequest(packet as Packet<SyncRequestPayload>, fromPeerId);
        break;

      case MessageType.SYNC_RESPONSE:
        this.handleSyncResponse(packet as Packet<SyncResponsePayload>, fromPeerId);
        break;

      case MessageType.IDENTITY_REQUEST:
        this.handleIdentityRequest(packet as Packet<IdentityRequestPayload>, fromPeerId);
        break;

      case MessageType.IDENTITY_RESPONSE:
        this.handleIdentityResponse(packet as Packet<IdentityResponsePayload>);
        break;

      case MessageType.PRIVATE_MESSAGE:
        this.handlePrivateMessage(packet as Packet<PrivateMessagePayload>);
        break;

      case MessageType.ROUTE_ANNOUNCE:
        this.handleRouteAnnounce(packet as Packet<RouteAnnouncePayload>, fromPeerId);
        break;

      case MessageType.SERVICE_ANNOUNCE:
        this.handleServiceAnnounce(packet as Packet<ServiceAnnouncePayload>);
        break;

      case MessageType.SERVICE_QUERY:
        this.handleServiceQuery(packet as Packet<ServiceQueryPayload>);
        break;

      case MessageType.SERVICE_REQUEST:
        this.handleServiceRequest(packet as Packet<ServiceRequestPayload>);
        break;

      case MessageType.SERVICE_RESPONSE:
        this.handleServiceResponse(packet as Packet<ServiceResponsePayload>);
        break;

      case MessageType.GROUP_MESSAGE:
        this.handleGroupMessage(packet as Packet<GroupMessagePacketPayload>);
        break;

      case MessageType.EXTERNAL_DELIVERY:
        this.handleExternalDelivery(packet as Packet<ExternalDeliveryPayload>);
        break;

      default:
        break;
    }
  }

  private handleContentQuery(packet: Packet<ContentQueryPayload>): void {
    // decodePacket() never validates payload shape — a raw CONTENT_QUERY with no `payload` (or a
    // non-string contentId) used to crash the process here; every CONTENT_* handler below follows
    // the same `packet.payload?.field` + typeof guard already used by SYNC_*/IDENTITY_*/SERVICE_*.
    const contentId = packet.payload?.contentId;
    if (typeof contentId !== "string") return;
    const stored = this.contentStore.get(contentId);
    if (!stored) return; // We don't have it; decideForward already keeps the flood going.
    const response = this.originate<ContentFoundPayload>(
      MessageType.CONTENT_FOUND,
      { queryId: packet.id, contentId, metadata: stored.metadata },
      { destination: packet.source, priority: Priority.CONTENT },
    );
    void this.floodExcept(response);
  }

  /**
   * First reply ever for this content id: sizes the transfer from `metadata.size`
   * (`chunkCountForSize()`) and, if it's more than one chunk, splits it in half right away — the
   * front half goes to this provider immediately, the back half starts out in
   * `unassignedRanges` so a second provider that answers moments later (common for popular
   * content cached on many relays) can fetch it concurrently instead of sitting idle as a pure
   * fallback candidate ("ARALD Data Plane" multi-source retrieval, docs/next-steps.md). A
   * single-chunk transfer can't be split at all — full range to the one provider, identical to
   * this method's behavior before this feature existed.
   *
   * A later reply (this content's size already known) tries to put the new provider to work on
   * whatever's still unassigned; if there's nothing to assign right now (every known range either
   * already being fetched or fully received), it's remembered as a fallback candidate instead —
   * same role `candidates` has always had, just reached by a different path now.
   */
  private handleContentFound(packet: Packet<ContentFoundPayload>): void {
    const contentId = packet.payload?.contentId;
    if (typeof contentId !== "string") return;
    const entry = this.pendingContentRequests.get(contentId);
    if (!entry) return; // not waiting on this
    if (entry.activeFetches.has(packet.source) || entry.candidates.includes(packet.source)) return; // already known, one way or the other

    if (!entry.sized) {
      const metadata = packet.payload?.metadata;
      if (!metadata || typeof metadata !== "object" || typeof metadata.size !== "number") return; // can't size the transfer from this reply — wait for one that actually carries usable metadata
      entry.sized = true;
      entry.metadata = metadata;
      // Heuristic only, from the claimed byte size — never stored (see `totalChunks`'s own doc
      // comment for why the wire-reported value, learned once a real chunk arrives, is what
      // actually governs completion, not this estimate).
      const estimatedTotalChunks = chunkCountForSize(metadata.size);
      entry.rangeHighWaterMark = estimatedTotalChunks - 1;
      if (estimatedTotalChunks > 1) {
        const mid = Math.ceil(estimatedTotalChunks / 2);
        this.requestRangeFromProvider(entry, packet.source, 0, mid - 1);
        entry.unassignedRanges.push({ start: mid, end: estimatedTotalChunks - 1 });
      } else {
        this.requestRangeFromProvider(entry, packet.source, 0, estimatedTotalChunks - 1);
      }
      return;
    }

    if (!this.tryAssignUnassignedRange(entry, packet.source) && entry.candidates.length < MAX_CONTENT_CANDIDATES) {
      entry.candidates.push(packet.source);
    }
  }

  /**
   * Puts `providerId` to work on the first available unassigned range, if any and if under
   * `MAX_CONCURRENT_CONTENT_FETCHES`. Returns whether it actually found something to assign. The
   * cap only applies to adding a genuinely *new* provider — re-assigning a provider that already
   * has a slot (`requestRangeFromProvider()`'s own doc comment: the gap-closing case) just updates
   * that existing slot, never consumes a second one, so it must never be blocked by a cap check
   * that would otherwise read as "already full" purely because this same provider occupies one of
   * the slots being counted.
   */
  private tryAssignUnassignedRange(entry: PendingContentEntry, providerId: string): boolean {
    if (!entry.activeFetches.has(providerId) && entry.activeFetches.size >= MAX_CONCURRENT_CONTENT_FETCHES) return false;
    const range = entry.unassignedRanges.shift();
    if (!range) return false;
    this.requestRangeFromProvider(entry, providerId, range.start, range.end);
    return true;
  }

  /**
   * The provider we're fetching `[chunkStart, chunkEnd]` from just told us explicitly it no
   * longer has this content (CONTENT_NOT_FOUND) — abandon that fetch immediately rather than
   * waiting for its own timer to expire on a request that will never get a CONTENT_CHUNK/COMPLETE.
   * A reply from anyone this node isn't actively fetching from is ignored: it can only be stale
   * (about a fetch already abandoned) or forged, and either way must never interrupt whichever
   * attempt is genuinely in flight — same trust boundary as handleContentChunk/handleContentComplete.
   */
  private handleContentNotFound(packet: Packet<ContentNotFoundPayload>): void {
    const contentId = packet.payload?.contentId;
    if (typeof contentId !== "string") return;
    const entry = this.pendingContentRequests.get(contentId);
    if (!entry || !entry.activeFetches.has(packet.source)) return;
    this.abandonFetch(contentId, packet.source);
  }

  /**
   * Sends CONTENT_REQUEST to `providerId` for `[chunkStart, chunkEnd]` and arms the retry timer
   * that abandons this specific fetch if it stays silent — see `ActiveContentFetch`'s own doc
   * comment. Clears any timer this same provider already had running first (found by review): a
   * provider can legitimately be asked again while its previous range is still nominally "active"
   * (handleContentChunk's gap-closing re-request to the same provider that just revealed a larger
   * real total than expected) — without this, `activeFetches.set()` below would silently overwrite
   * the old `ActiveContentFetch` object but leave its timer running, and that stale timer firing
   * later would look up the *new* entry by the same provider id and wrongly abandon it.
   */
  private requestRangeFromProvider(entry: PendingContentEntry, providerId: string, chunkStart: number, chunkEnd: number): void {
    const existing = entry.activeFetches.get(providerId);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => this.abandonFetch(entry.contentId, providerId), this.contentProviderTimeoutMs);
    entry.activeFetches.set(providerId, { start: chunkStart, end: chunkEnd, timer });
    const request = this.originate<ContentRequestPayload>(
      MessageType.CONTENT_REQUEST,
      { contentId: entry.contentId, chunkStart, chunkEnd },
      { destination: providerId, priority: Priority.CONTENT },
    );
    void this.floodExcept(request);
  }

  /**
   * `providerId`'s fetch for `contentId` has died — either its own retry timer fired after
   * `contentProviderTimeoutMs` of silence, or it told us explicitly via CONTENT_NOT_FOUND. Its
   * assigned range goes back onto `unassignedRanges` rather than being discarded: any chunks it
   * already delivered stay in the assembler exactly as received (only the *range bookkeeping* is
   * reused), so the worst case is a next provider redundantly re-sending a few already-arrived
   * indices — harmless, `ChunkAssembler.addChunk()` just overwrites them — never the old
   * behavior's "throw away all progress and start over" on every single retry. Immediately tries
   * the next waiting candidate so the retry doesn't just sit there until a fresh CONTENT_FOUND
   * happens to arrive on its own.
   */
  private abandonFetch(contentId: string, providerId: string): void {
    const entry = this.pendingContentRequests.get(contentId);
    if (!entry) return;
    const fetch = entry.activeFetches.get(providerId);
    if (!fetch) return; // already cleaned up (e.g. a timer firing just after this same fetch completed)
    clearTimeout(fetch.timer);
    entry.activeFetches.delete(providerId);
    entry.unassignedRanges.push({ start: fetch.start, end: fetch.end });
    this.tryKeepFetchesGoing(entry);
  }

  /**
   * Offers every still-unassigned range to a waiting candidate first (same priority order
   * `candidates` has always had), then — if any range is still unassigned after that —
   * back to `fallbackProviderId` itself, when given one. The fallback matters for the single-copy
   * case this feature must never regress: when exactly one provider ever answers CONTENT_FOUND,
   * the initial 50/50 split in `handleContentFound()` still hands it only the front half, and with
   * no second provider ever arriving to claim the back half, nothing would otherwise ever ask for
   * it — a provider that just finished a fetch (handleContentComplete) has already proven it's
   * reachable and (at least a moment ago) still had the content, making it the obvious one to ask
   * for the rest rather than leaving the transfer to hang until the outer per-waiter timeout.
   */
  private tryKeepFetchesGoing(entry: PendingContentEntry, fallbackProviderId?: string): void {
    while (entry.candidates.length > 0) {
      const next = entry.candidates.shift()!;
      if (!this.tryAssignUnassignedRange(entry, next)) {
        entry.candidates.unshift(next); // nothing to give it right now (no range left, or already at the concurrency cap) — not consumed
        break;
      }
    }
    if (fallbackProviderId) this.tryAssignUnassignedRange(entry, fallbackProviderId);
  }

  private handleContentRequest(packet: Packet<ContentRequestPayload>): void {
    const contentId = packet.payload?.contentId;
    if (typeof contentId !== "string") return;
    const stored = this.contentStore.get(contentId);
    if (!stored) {
      // We advertised this a moment ago via CONTENT_FOUND (or the requester assumed we still had
      // it) but don't any more — evicted, or expired (spec §24) in the meantime. Say so explicitly
      // rather than staying silent, so the requester can abandon this fetch and move on right away
      // instead of waiting out contentProviderTimeoutMs on a request we'll never answer.
      const notFound = this.originate<ContentNotFoundPayload>(
        MessageType.CONTENT_NOT_FOUND,
        { contentId },
        { destination: packet.source, priority: Priority.CONTENT },
      );
      void this.floodExcept(notFound);
      return;
    }
    const chunks = this.contentStore.chunksFor(contentId);
    // chunkStart/chunkEnd are optional (a requester predating multi-source retrieval never sets
    // them, meaning "all of it") and, when present, untrusted network input — clamped to what this
    // node actually has to offer rather than trusted as-is (spec §57; CLAUDE.md, "il payload di un
    // pacchetto non è mai fidato quanto il suo tipo dichiarato").
    const rawStart = packet.payload?.chunkStart;
    const rawEnd = packet.payload?.chunkEnd;
    const lastIndex = chunks.length - 1;
    const chunkStart = Number.isInteger(rawStart) && (rawStart as number) >= 0 ? Math.min(rawStart as number, lastIndex) : 0;
    const chunkEnd = Number.isInteger(rawEnd) && (rawEnd as number) >= chunkStart ? Math.min(rawEnd as number, lastIndex) : lastIndex;
    for (let chunkIndex = chunkStart; chunkIndex <= chunkEnd; chunkIndex++) {
      const chunkPacket = this.originate<ContentChunkPayload>(
        MessageType.CONTENT_CHUNK,
        { contentId, chunkIndex, totalChunks: chunks.length, data: chunks[chunkIndex].toString("base64") },
        { destination: packet.source, priority: Priority.CONTENT },
      );
      void this.floodExcept(chunkPacket);
    }
    const completePacket = this.originate<ContentCompletePayload>(
      MessageType.CONTENT_COMPLETE,
      { contentId, metadata: stored.metadata },
      { destination: packet.source, priority: Priority.CONTENT },
    );
    void this.floodExcept(completePacket);
  }

  private handleContentChunk(packet: Packet<ContentChunkPayload>): void {
    const contentId = packet.payload?.contentId;
    const data = packet.payload?.data;
    // contentId/data must be strings before anything below touches them (Buffer.from(data, ...)
    // throws on a non-string); chunkIndex/totalChunks are passed through as-is — addChunk()
    // (content.ts) already validates them defensively regardless of type.
    if (typeof contentId !== "string" || typeof data !== "string") return;
    const { chunkIndex, totalChunks } = packet.payload;
    const entry = this.pendingContentRequests.get(contentId);
    // A chunk from a provider we're not (or no longer) actively fetching from — stale (abandonFetch
    // already requeued whatever it was assigned) or forged. Ignored exactly like the old
    // single-`activeProvider` check, just keyed by the map instead of one field.
    if (entry && !entry.activeFetches.has(packet.source)) return;
    const accepted = this.requesterAssembler.addChunk(contentId, chunkIndex, totalChunks, Buffer.from(data, "base64"));
    if (entry) {
      // Gated on the assembler's own acceptance (found by review): refreshing this fetch's own
      // timer for a chunk it rejected would let a provider hold one of the
      // `MAX_CONCURRENT_CONTENT_FETCHES` slots indefinitely by repeatedly sending
      // malformed/out-of-range chunks without ever making real progress — the one slot the old
      // single-provider code had no real concurrency to starve, but these do. Real progress still
      // gets a fresh window instead of abandoning an in-progress transfer mid-flight
      // (contentProviderTimeoutMs measures time since the *last* genuinely accepted chunk from THIS
      // provider, not a hard deadline on the whole, possibly multi-provider, transfer) — a
      // garbage-only provider's *original* timer, left untouched, still fires and reclaims its slot.
      if (accepted) {
        const fetch = entry.activeFetches.get(packet.source)!;
        clearTimeout(fetch.timer);
        fetch.timer = setTimeout(() => this.abandonFetch(contentId, packet.source), this.contentProviderTimeoutMs);

        // `totalChunks` is actually learned here (see its own doc comment) — `??=` so only the
        // *first* accepted chunk's claim ever fixes it, same "first write wins" rule the assembler
        // itself applies internally. Recording into `receivedChunks` is further gated on
        // `chunkIndex < entry.totalChunks` (found by review): the assembler validates chunkIndex
        // against *this chunk's own* claimed totalChunks, not the entry's already-fixed one, so a
        // later chunk honestly or maliciously claiming a *different* totalChunks (e.g. 16 instead
        // of the fixed 10) could otherwise add an out-of-range index (15) that inflates
        // `receivedChunks.size` past the real `totalChunks` while a genuinely missing real index
        // (e.g. 7) never arrives — tryAssembleAndResolve() would then see `haveAll` true too early
        // and wrongly reject the whole transfer as a hash mismatch instead of still waiting.
        const previouslyUnknownTotal = entry.totalChunks === undefined;
        entry.totalChunks ??= totalChunks;
        if (chunkIndex < entry.totalChunks) entry.receivedChunks.add(chunkIndex);

        // The very first accepted chunk can reveal a real total larger than handleContentFound()'s
        // metadata.size-based *estimate* (found by review) — that estimate is never stored (only
        // used once, there, to decide the initial split) specifically because metadata isn't
        // signature-verified yet and a provider's actual chunking isn't guaranteed to match a
        // claimed byte size. Without this, the gap between what was estimated and the real total
        // would never be assigned to anyone and the transfer would hang until the unrelated outer
        // per-waiter timeout. `rangeHighWaterMark` is the highest index any range decided so far —
        // initial split or this — has ever covered; recorded here purely as bookkeeping, deliberately
        // *not* also handed to tryKeepFetchesGoing() from this method (found by review, second pass):
        // the provider whose chunk just revealed the gap can easily still have more chunks of its
        // *original* assignment in flight (e.g. a multi-chunk front half with only chunk 0 in so
        // far) — reassigning it to the new gap right now would overwrite its still-live
        // `ActiveContentFetch` entry, so its own still-arriving CONTENT_COMPLETE for the *original*
        // range would then be mistaken for completing the *new* one, untracking the provider while
        // it's still genuinely delivering the gap's real chunks and causing handleContentChunk's own
        // `!entry.activeFetches.has(packet.source)` guard to silently drop every one of them. Leaving
        // the gap in `unassignedRanges` for now and letting handleContentComplete's own
        // tryKeepFetchesGoing() call pick it up is safe by construction: that only ever runs once a
        // provider's *current* assignment is verifiably finished.
        if (previouslyUnknownTotal && entry.totalChunks - 1 > entry.rangeHighWaterMark) {
          entry.unassignedRanges.push({ start: entry.rangeHighWaterMark + 1, end: entry.totalChunks - 1 });
          entry.rangeHighWaterMark = entry.totalChunks - 1;
        }
      }
      // Deliberately *not* tryAssembleAndResolve() here (found by review): resolving the moment the
      // last chunk lands, ahead of any provider's own CONTENT_COMPLETE, let a multi-hop getContent()
      // return before an upstream relay on the same path had necessarily finished observing/caching
      // that COMPLETE itself (tests/integration/cache-replication.test.ts's "third objective" —
      // spec §91-92 — depends on a relay having a complete copy by the time a downstream request
      // through it resolves). Completion is still checked reactively — just from
      // handleContentComplete below, once per provider's own CONTENT_COMPLETE, which already
      // covers the multi-provider case (each active fetch unconditionally sends one once done with
      // its own range) without needing to also react to every individual chunk.
    }
  }

  private handleContentComplete(packet: Packet<ContentCompletePayload>): void {
    const contentId = packet.payload?.contentId;
    const metadata = packet.payload?.metadata;
    if (typeof contentId !== "string" || !metadata || typeof metadata !== "object") return;
    const entry = this.pendingContentRequests.get(contentId);
    // Same reasoning as handleContentChunk: a late COMPLETE from an abandoned fetch must never be
    // allowed to interrupt a different attempt genuinely in progress.
    if (entry && !entry.activeFetches.has(packet.source)) return;
    if (entry) {
      // This provider is done sending its own assigned range — not necessarily the *whole*
      // content any more (a provider assigned only half of it sends this after that half, same as
      // always). Stop tracking its fetch, then see if anything still unassigned should go to it or
      // a waiting candidate (tryKeepFetchesGoing's own doc comment) before checking whether
      // everything is actually in yet, from every provider combined.
      clearTimeout(entry.activeFetches.get(packet.source)!.timer);
      entry.activeFetches.delete(packet.source);
      this.tryKeepFetchesGoing(entry, packet.source);
    }
    this.tryAssembleAndResolve(contentId, metadata);
  }

  /**
   * Checks whether `contentId` is now fully assembled across every provider that's contributed
   * chunks so far, and resolves/rejects accordingly — called after every CONTENT_CHUNK and every
   * CONTENT_COMPLETE, since in a multi-provider fetch either one could be the event that completes
   * it, regardless of whose range it belongs to. `ChunkAssembler.tryComplete()`'s own `undefined`
   * return is ambiguous on its own (it means both "not all chunks in yet" and "all chunks in, but
   * the hash/signature didn't verify" — see that method's doc comment), which is why this needs its
   * own `entry.receivedChunks.size` check to tell the two apart: only the second is a real failure
   * worth rejecting every waiter over; the first just means keep waiting on whatever's still
   * fetching. `fallbackMetadata` lets handleContentComplete hand over a freshly-arrived CONTENT_COMPLETE's
   * metadata for a request this node hadn't otherwise learned the size of yet (defensive — in
   * practice `entry.metadata` is already set by the time any fetch exists, via handleContentFound).
   */
  private tryAssembleAndResolve(contentId: string, fallbackMetadata?: ContentMetadata): void {
    const entry = this.pendingContentRequests.get(contentId);
    if (!entry) return;
    const metadata = entry.metadata ?? fallbackMetadata;
    if (!metadata || entry.totalChunks === undefined) return; // nothing to assemble against yet

    const haveAll = entry.receivedChunks.size >= entry.totalChunks;
    const data = this.requesterAssembler.tryComplete(contentId, metadata);

    // putVerified() re-checks the hash (redundant with tryComplete's own check, harmless) and —
    // critically — the publisher signature (spec §55). A caller must never be handed bytes this
    // node itself wouldn't trust enough to cache: resolving with `data` regardless of this result
    // would let a node with a forged/missing signature still succeed a getContent() call.
    const stored = data ? this.contentStore.putVerified(metadata, data) : false;

    if (stored) {
      if (metadata.publisherId) this.trust.markVerified(metadata.publisherId);
      this.clearActiveContentFetches(entry);
      this.pendingContentRequests.delete(contentId);
      // Same decode step as the cache-hit path above — a caller of getContent() must never see the
      // raw wire bytes when `metadata.encoding` says they need reversing first.
      const decoded = decodeStoredContent(metadata, data!);
      for (const waiter of entry.waiters) {
        clearTimeout(waiter.timeout);
        waiter.resolve(decoded);
      }
      return;
    }

    if (!haveAll) return; // still waiting on more chunks from one or more providers — not a failure yet

    // Every expected chunk is in, but it still didn't verify — a genuine failure, not just "not
    // done yet". Same two error messages as before this feature existed.
    this.clearActiveContentFetches(entry);
    this.pendingContentRequests.delete(contentId);
    const error = new Error(
      data
        ? `content signature invalid, untrusted publisher, or already expired: ${contentId}`
        : `content hash mismatch or incomplete transfer: ${contentId}`,
    );
    for (const waiter of entry.waiters) {
      clearTimeout(waiter.timeout);
      waiter.reject(error);
    }
  }

  /** Clears every active fetch's retry timer for `entry` — the one cleanup step every exit path (resolved, rejected, or the outer per-waiter timeout) needs, now that there can be more than one. */
  private clearActiveContentFetches(entry: PendingContentEntry): void {
    for (const fetch of entry.activeFetches.values()) clearTimeout(fetch.timer);
    entry.activeFetches.clear();
  }

  /**
   * Passive/opportunistic caching (spec §27, §91-92): a relay reassembles content it forwards and
   * caches it too. Reached for a packet addressed to some *other* node — never validated by
   * handleContentChunk/handleContentComplete, since those only run when this node is itself the
   * destination — so the same defensive payload guards apply here independently.
   */
  private observeRelayedContent(packet: Packet): void {
    if (packet.type === MessageType.CONTENT_CHUNK) {
      // Cast, not Partial<...> — the fields below are read defensively regardless of what the
      // static type claims (decodePacket() never validated any of this), and addChunk() itself
      // re-validates chunkIndex/totalChunks at runtime no matter their declared type.
      const payload = packet.payload as ContentChunkPayload | undefined;
      if (!payload || typeof payload.contentId !== "string" || typeof payload.data !== "string") return;
      const { contentId, data } = payload;
      if (this.contentStore.has(contentId)) return;
      this.relayAssembler.addChunk(contentId, payload.chunkIndex, payload.totalChunks, Buffer.from(data, "base64"));
    } else if (packet.type === MessageType.CONTENT_COMPLETE) {
      const payload = packet.payload as ContentCompletePayload | undefined;
      const contentId = payload?.contentId;
      const metadata = payload?.metadata;
      if (typeof contentId !== "string" || !metadata || typeof metadata !== "object") return;
      if (this.contentStore.has(contentId)) {
        this.relayAssembler.discard(contentId);
        return;
      }
      const data = this.relayAssembler.tryComplete(contentId, metadata);
      if (data && this.contentStore.putVerified(metadata, data) && metadata.publisherId) {
        this.trust.markVerified(metadata.publisherId);
      }
    }
  }

  /** Replies with catalog entries the requester doesn't already know about (spec §33) — metadata only, never bytes. */
  private handleSyncRequest(packet: Packet<SyncRequestPayload>, fromPeerId: string): void {
    const known = new Set(Array.isArray(packet.payload?.knownContentIds) ? packet.payload.knownContentIds : []);
    const newEntries = this.listKnownContent().filter((metadata) => !known.has(metadata.contentId));
    if (newEntries.length === 0) return;

    const response = this.originate<SyncResponsePayload>(
      MessageType.SYNC_RESPONSE,
      { entries: newEntries },
      { destination: packet.source, priority: Priority.CONTROL },
    );
    void this.sendToPeer(fromPeerId, response);
  }

  /**
   * Shared trust-boundary check for one piece of untrusted catalog metadata
   * (spec §55) — a SYNC_RESPONSE entry and a CONTENT_ANNOUNCE are the same
   * kind of claim ("this content exists, signed by X") arriving by two
   * different paths (a peer's catalog reply vs. an unsolicited broadcast),
   * so both funnel through this one check rather than keeping two
   * near-identical copies that could silently drift apart. Records into
   * `remoteCatalog` and marks the publisher verified as a side effect;
   * returns the metadata if accepted, `undefined` otherwise (never throws
   * — `metadata` is untrusted network input, validated defensively).
   */
  private acceptCatalogEntry(metadata: ContentMetadata | null | undefined): ContentMetadata | undefined {
    if (!metadata || typeof metadata.contentId !== "string") return undefined; // malformed — never trust it
    if (this.contentStore.has(metadata.contentId)) return undefined; // we already hold the actual bytes
    if (!verifyContentSignature(metadata)) return undefined; // unsigned or forged claim — never trust it
    if (metadata.expiresAt !== undefined && metadata.expiresAt <= Date.now()) return undefined; // dead on arrival (spec §24) — not worth recording
    this.remoteCatalog.record(metadata);
    if (metadata.publisherId) this.trust.markVerified(metadata.publisherId);
    return metadata;
  }

  /**
   * Records a proactively-announced piece of content (spec §25, push
   * counterpart to CONTENT_QUERY) — existence/metadata only, the actual
   * bytes still have to be fetched through the normal CONTENT_QUERY ->
   * CONTENT_COMPLETE cycle if/when wanted.
   */
  private handleContentAnnounce(packet: Packet<ContentAnnouncePayload>, fromPeerId: string): void {
    const accepted = this.acceptCatalogEntry(packet.payload?.metadata);
    if (accepted) {
      this.emit("content:announced", accepted);
      // Inline bytes (see ContentAnnouncePayload.data's own doc comment) — a no-op for every announce
      // except sendEmergencyBeacon()'s. putVerified() re-checks the hash and signature itself (same
      // trust boundary as every other bytes-plus-metadata path in this file), so a forged/garbage
      // `data` field here just silently fails to store rather than corrupting anything.
      if (typeof packet.payload?.data === "string") {
        try {
          this.contentStore.putVerified(accepted, Buffer.from(packet.payload.data, "base64"));
        } catch {
          // Malformed base64 — never trust it, same defensive posture as every other payload field.
        }
      }
      // Same reasoning as the inline `data` handling above, for the sender's encryption key — only
      // ever meaningful when it's genuinely a claim about the content's own publisher (a forged
      // announcement of *someone else's* key riding along would otherwise let a malicious relay
      // plant a fake identity announcement for an unrelated node id it doesn't control).
      if (packet.payload?.senderAnnouncement?.nodeId === accepted.publisherId) {
        this.acceptIdentityAnnouncement(packet.payload.senderAnnouncement);
      }
      this.considerChannelMessage(accepted);
      this.considerDrop(accepted, fromPeerId);
      this.considerEmergencyBeacon(accepted, fromPeerId);
      this.considerExternalDeliveryDirectory(accepted);
    }
  }

  /**
   * Records what a peer's catalog reply announced — existence only;
   * retrieval still happens on demand via getContent(). A SYNC_RESPONSE is
   * untrusted network input just like a CONTENT_COMPLETE: each entry must
   * carry a valid publisher signature (spec §55) before it's trusted enough
   * to keep and re-advertise to the next peer — otherwise a single
   * malicious node could inject fabricated "this content exists, signed by
   * <victim>" claims that propagate transitively across catalog syncs.
   */
  private handleSyncResponse(packet: Packet<SyncResponsePayload>, fromPeerId: string): void {
    const entries = Array.isArray(packet.payload?.entries) ? packet.payload.entries : [];
    const accepted: ContentMetadata[] = [];
    for (const metadata of entries) {
      const result = this.acceptCatalogEntry(metadata);
      if (result) {
        accepted.push(result);
        this.considerChannelMessage(result);
        this.considerDrop(result, fromPeerId);
        this.considerEmergencyBeacon(result, fromPeerId);
        this.considerExternalDeliveryDirectory(result);
      }
    }
    if (accepted.length > 0) this.emit("catalog-sync", accepted);
  }

  /**
   * Kicks off fetching the bytes of a newly-learned piece of content, if
   * (and only if) its name matches the `chat:<channel>` convention
   * (`parseChannelFromContentName()`, `public-channels.ts`) — the metadata
   * alone never carries the message text (spec §24-25, "announce is
   * metadata-only"). Fire-and-forget: a fetch failure (provider offline,
   * timeout) is silently dropped rather than retried — the same
   * best-effort posture store-and-forward itself has for undeliverable
   * traffic; the message simply never appears in `publicChannels` for this
   * node. `getContent()` already dedups concurrent requests for the same
   * content id, and `PublicChannels.record()` dedups by `contentId` on
   * arrival, so calling this twice for the same content (once via
   * `CONTENT_ANNOUNCE`, once via a racing catalog sync) is harmless.
   *
   * Bounded to `MAX_CONCURRENT_CHANNEL_FETCHES` fetches in flight at once
   * (see that constant's own doc comment) — an entry beyond the cap is
   * simply never turned into a reactive fetch, same "cap the action, not
   * the knowledge" shape as `docs/security.md` #39.
   */
  private considerChannelMessage(metadata: ContentMetadata): void {
    const channel = parseChannelFromContentName(metadata.name);
    const publisherId = metadata.publisherId;
    if (!channel || !publisherId) return;
    const { contentId } = metadata;
    if (this.pendingChannelFetches.has(contentId) || this.pendingChannelFetches.size >= MAX_CONCURRENT_CHANNEL_FETCHES) return;
    this.pendingChannelFetches.add(contentId);
    this.getContent(contentId, { timeoutMs: this.contentRequestTimeoutMs })
      .then((data) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString("utf8"));
        } catch {
          return; // malformed — never trust content shape just because the signature verified
        }
        const message = extractChannelMessagePayload(parsed);
        if (!message) return;
        this.publicChannels.record({ channel, author: publisherId, text: message.text, timestamp: message.timestamp, contentId });
      })
      .catch(() => {})
      .finally(() => this.pendingChannelFetches.delete(contentId));
  }

  /**
   * Same shape and reasoning as `considerChannelMessage()` immediately
   * above, for drops (`drops.ts`) — fires when a newly-learned piece of
   * content's name matches `DROP_CONTENT_NAME` exactly. Bounded to
   * `MAX_CONCURRENT_DROP_FETCHES` in flight (independent budget from
   * `considerChannelMessage()`'s, see that constant's own doc comment).
   *
   * `fromPeerId` becomes `Drop.receivedFrom` — same reasoning and same
   * single-hop-only limitation as `considerEmergencyBeacon()`'s own doc
   * comment: `undefined` when it coincides with the drop's own author (a
   * direct, non-relayed reception — recording "received from myself" would
   * be circular and useless), otherwise the peer that delivered the
   * `CONTENT_ANNOUNCE`/sync entry directly to this node, never a full path.
   */
  private considerDrop(metadata: ContentMetadata, fromPeerId: string): void {
    if (metadata.name !== DROP_CONTENT_NAME) return;
    const publisherId = metadata.publisherId;
    if (!publisherId) return;
    const { contentId } = metadata;
    if (this.pendingDropFetches.has(contentId) || this.pendingDropFetches.size >= MAX_CONCURRENT_DROP_FETCHES) return;
    this.pendingDropFetches.add(contentId);
    this.getContent(contentId, { timeoutMs: this.contentRequestTimeoutMs })
      .then((data) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString("utf8"));
        } catch {
          return; // malformed — never trust content shape just because the signature verified
        }
        const payload = extractDropPayload(parsed);
        if (!payload) return;
        this.drops.record({
          ...payload,
          dropId: contentId,
          author: publisherId,
          expiresAt: metadata.expiresAt,
          receivedFrom: singleHopReceivedFrom(fromPeerId, publisherId),
          observedAt: Date.now(),
        });
      })
      .catch(() => {})
      .finally(() => this.pendingDropFetches.delete(contentId));
  }

  /**
   * Decodes already-fetched, signature-verified beacon bytes into a plain
   * `EmergencyBeaconPayload` — transparently handling both the legacy
   * plaintext shape and the encrypted envelope
   * (`NomadNodeOptions.emergencyBeaconKey`, `emergency-beacon.ts`'s own doc
   * comment on `EmergencyBeaconEncryptedEnvelope`). `parsed` matching the
   * encrypted-envelope shape is checked *first*: if this node has no key
   * configured, or decryption fails (wrong/rotated key, corrupted bytes),
   * this returns `undefined` exactly like any other malformed payload —
   * the sighting is silently not recorded, but nothing about the packet's
   * own routing/caching/forwarding ever depended on this succeeding
   * (`decideForward()`/`ContentStore` work on raw bytes, never on this
   * parse) — a relay without the key still fully participates in
   * forwarding it, it just can't read it, exactly the "blind forwarding"
   * property this key exists for. Anything not matching the encrypted
   * shape falls through to `extractEmergencyBeaconPayload()` unchanged —
   * the pre-existing, still-fully-supported plaintext path.
   */
  private decodeEmergencyBeaconPayload(parsed: unknown): EmergencyBeaconPayload | undefined {
    const envelope = extractEmergencyBeaconEnvelope(parsed);
    if (envelope) {
      if (!this.emergencyBeaconKey) return undefined;
      try {
        const plaintext = decryptFromPeer(this.emergencyBeaconKey, envelope);
        return extractEmergencyBeaconPayload(JSON.parse(plaintext.toString("utf8")));
      } catch {
        return undefined; // wrong/rotated key, corrupted ciphertext, or malformed JSON once decrypted
      }
    }
    return extractEmergencyBeaconPayload(parsed);
  }

  /**
   * Same shape and reasoning as `considerDrop()` immediately above, for
   * emergency beacons (`emergency-beacon.ts`) — fires when a newly-learned
   * piece of content's name matches `EMERGENCY_BEACON_CONTENT_NAME` exactly.
   * Bounded to `MAX_CONCURRENT_BEACON_FETCHES` in flight (independent
   * budget from `considerChannelMessage()`/`considerDrop()`'s own, same
   * "one burst of one kind can't starve another" reasoning).
   *
   * `fromPeerId` becomes `EmergencyBeaconSighting.receivedFrom` — but only
   * when it's genuinely a *relay* hop, not the beacon's own identity: a
   * broadcast received directly from a pure Beacon Mode transmitter
   * (`SimulatedLinkTransport.receiveBroadcast()`) sets `fromPeerId` to
   * `packet.source`, i.e. the beacon itself — recording that as "received
   * from" would be circular and useless (see `EmergencyBeaconSighting`'s
   * own doc comment on why this is deliberately a single hop, not a full
   * path).
   */
  private considerEmergencyBeacon(metadata: ContentMetadata, fromPeerId: string): void {
    if (metadata.name !== EMERGENCY_BEACON_CONTENT_NAME) return;
    const publisherId = metadata.publisherId;
    if (!publisherId) return;
    const { contentId } = metadata;
    if (this.pendingBeaconFetches.has(contentId) || this.pendingBeaconFetches.size >= MAX_CONCURRENT_BEACON_FETCHES) return;
    this.pendingBeaconFetches.add(contentId);
    this.getContent(contentId, { timeoutMs: this.contentRequestTimeoutMs })
      .then((data) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString("utf8"));
        } catch {
          return; // malformed — never trust content shape just because the signature verified
        }
        const payload = this.decodeEmergencyBeaconPayload(parsed);
        if (!payload) return;
        this.emergencyBeacons.record({
          ...payload,
          beaconContentId: contentId,
          deviceId: publisherId,
          observedAt: Date.now(),
          receivedFrom: singleHopReceivedFrom(fromPeerId, publisherId),
        });
      })
      .catch(() => {})
      .finally(() => this.pendingBeaconFetches.delete(contentId));
  }

  /** Replies with directory entries the requester doesn't already know about (spec §52) — mirrors handleSyncRequest for content. */
  private handleIdentityRequest(packet: Packet<IdentityRequestPayload>, fromPeerId: string): void {
    const known = new Set(Array.isArray(packet.payload?.knownNodeIds) ? packet.payload.knownNodeIds : []);
    const newAnnouncements = this.peerDirectory.list().filter((a) => !known.has(a.nodeId));
    if (!known.has(this.nodeId)) newAnnouncements.push(this.ownAnnouncement);
    if (newAnnouncements.length === 0) return;

    const response = this.originate<IdentityResponsePayload>(
      MessageType.IDENTITY_RESPONSE,
      { announcements: newAnnouncements },
      { destination: packet.source, priority: Priority.CONTROL },
    );
    void this.sendToPeer(fromPeerId, response);
  }

  /**
   * Records what a peer's identity directory reply announced. Each entry
   * is a self-signed `IdentityAnnouncement` (spec §52, §55's pattern
   * applied to identity) — a relay cannot forge "node X's encryption key
   * is Y" for a node id it doesn't control the Ed25519 private key for, so
   * this is safe to trust and re-share exactly like catalog sync.
   */
  private handleIdentityResponse(packet: Packet<IdentityResponsePayload>): void {
    const announcements = Array.isArray(packet.payload?.announcements) ? packet.payload.announcements : [];
    const accepted: string[] = [];
    for (const announcement of announcements) {
      if (this.acceptIdentityAnnouncement(announcement)) accepted.push(announcement.nodeId);
    }
    if (accepted.length > 0) this.emit("identity:synced", accepted);
  }

  /**
   * Shared trust-boundary check for one self-signed `IdentityAnnouncement`
   * (spec §52/§55) — extracted out of `handleIdentityResponse()`'s own loop
   * body so `handleContentAnnounce()` and `handlePrivateMessage()` can both
   * reuse it for their own piggybacked `senderAnnouncement`
   * (`ContentAnnouncePayload`/`PrivateMessagePayload`): all three are "here
   * is node X's encryption key, self-signed by X" claims arriving by
   * different paths, so all three funnel through this one check rather than
   * keeping near-identical copies that could silently drift apart — same
   * reasoning `acceptCatalogEntry()` already applies to content metadata.
   * Returns whether it was newly accepted (a duplicate claim already on
   * file is not "new", but not an error either).
   *
   * **Bug found while building Node Append (`docs/beacon.md`, piece 2),
   * fixed here**: `handlePrivateMessage()` used to duplicate this method's
   * first three checks inline (nodeId match against `packet.source`,
   * signature, `peerDirectory.record()`) but never called
   * `this.trust.markVerified()` afterward, unlike this shared method and
   * unlike `handleContentAnnounce()`'s own use of it — an inconsistency
   * invisible until Node Append became the first feature to actually gate
   * behavior on a private-message sender's trust level. In practice this
   * made the very first private message from a sender a target had never
   * independently gossiped-verified (the common case for a multi-hop
   * relayed message — see `PrivateMessagePayload`'s own doc comment on why
   * the announcement is piggybacked at all) leave that sender stuck at
   * `UNKNOWN`/`SEEN` forever, since nothing else re-triggers this check for
   * an already-recorded peer-directory entry. Routing `handlePrivateMessage()`
   * through this same method (see its own call site) fixes it for every
   * trust-gated feature built on `PRIVATE_MESSAGE`, not just this one.
   */
  private acceptIdentityAnnouncement(announcement: IdentityAnnouncement | undefined | null): boolean {
    if (!announcement || announcement.nodeId === this.nodeId) return false; // malformed, or a claim about ourselves — never record either
    // deviceClass is part of the signed payload (encryption.ts), so a valid signature only proves
    // the announcing node really did sign whatever shape it sent — nothing stops a node (honest but
    // buggy, or hostile) from self-signing a malformed deviceClass (wrong type off the wire, or an
    // oversized string). The whole announcement is rejected here rather than just stripping the bad
    // field, because stripping it would invalidate the signature for anyone this node re-shares it
    // with (verifyIdentityAnnouncement() recomputes the signed payload from whatever fields the
    // announcement currently carries) — same "reject the whole malformed claim" precedent already
    // used for e.g. a Drop with a bad label (drops.ts's extractDropPayload()), not a novel policy.
    if (announcement.deviceClass !== undefined && !isValidDeviceClass(announcement.deviceClass)) return false;
    if (!verifyIdentityAnnouncement(announcement)) return false; // unsigned or forged claim — never trust it
    if (!this.peerDirectory.record(announcement)) return false;
    this.trust.markVerified(announcement.nodeId);
    return true;
  }

  /**
   * Applies a neighbor's distance-vector advertisement (spec §22):
   * `fromPeerId` is always exactly 1 hop away, so every entry it advertises
   * costs `entry.cost + 1` via `fromPeerId` from here. A route this node
   * adopts or withdraws as a result is re-advertised (split horizon
   * applied per recipient by `announceRoutes`/`broadcastWithdrawal`) so the
   * update propagates outward — the same triggered-update pattern
   * distance-vector protocols like RIP use, without waiting on a periodic
   * refresh this prototype doesn't run.
   */
  private handleRouteAnnounce(packet: Packet<RouteAnnouncePayload>, fromPeerId: string): void {
    const routes = (Array.isArray(packet.payload?.routes) ? packet.payload.routes : []).slice(0, MAX_ROUTES_PER_ANNOUNCE);
    const changed: string[] = [];
    const withdrawn: string[] = [];
    for (const entry of routes) {
      if (!entry || typeof entry.destination !== "string") continue; // malformed entry — never trust it
      if (entry.destination === this.nodeId) continue; // never need a route to ourselves
      if (entry.cost === null) {
        if (this.routingTable.withdraw(entry.destination, fromPeerId)) withdrawn.push(entry.destination);
        continue;
      }
      if (typeof entry.cost !== "number") continue; // malformed cost — never trust it
      if (this.routingTable.offer(entry.destination, fromPeerId, entry.cost + 1)) changed.push(entry.destination);
    }

    if (changed.length > 0) {
      this.emit("routing:updated", changed);
      for (const peer of this.peers.list()) {
        if (peer.id === fromPeerId) continue;
        void this.announceRoutes(peer.id, changed);
      }
    }
    if (withdrawn.length > 0) this.broadcastWithdrawal(withdrawn, fromPeerId);
  }

  /**
   * Decrypts a PRIVATE_MESSAGE addressed to us (spec §52, §56 "private
   * messages: end-to-end encrypted"). Requires already knowing the
   * sender's encryption key (via identity sync) — if we don't, or if
   * decryption/authentication fails (wrong key, tampered ciphertext), the
   * message is rejected rather than silently dropped, so a caller waiting
   * on it can tell the difference between "never arrived" and "arrived but
   * couldn't be trusted".
   */
  private handlePrivateMessage(packet: Packet<PrivateMessagePayload>): void {
    // Guard kept here rather than folded into acceptIdentityAnnouncement() itself: a PRIVATE_MESSAGE
    // must only ever accept an announcement *about its own sender*, never an arbitrary identity
    // riding along (same "never let a relay pass off someone else's identity" principle
    // handleContentAnnounce() already applies to a beacon's own senderAnnouncement).
    const senderAnnouncement = packet.payload?.senderAnnouncement;
    if (senderAnnouncement && senderAnnouncement.nodeId === packet.source && this.acceptIdentityAnnouncement(senderAnnouncement)) {
      this.emit("identity:synced", [senderAnnouncement.nodeId]);
    }

    const senderKey = this.peerDirectory.getKey(packet.source);
    if (!senderKey) {
      this.emit("private-message:failed", packet.source, "sender's encryption key is not yet known");
      return;
    }
    try {
      const sharedKey = this.encryptionIdentity.sharedKeyWith(senderKey);
      const payload: unknown = JSON.parse(decryptFromPeer(sharedKey, packet.payload).toString("utf8"));
      const text = extractChatText(payload);
      if (text !== undefined) this.messageHistory.record(packet.source, "received", text);
      this.considerGroupInvite(packet.source, extractGroupInvite(payload));
      this.considerLocationReport(packet.source, extractLocationReport(payload));
      this.considerNodeAppend(packet.source, packet.id, extractNodeAppendPayload(payload));
      this.considerRelayTelemetry(packet.source, extractRelayTelemetry(payload));
      this.considerRelayCommand(packet.source, extractRelayCommand(payload));
      this.emit("private-message", { ...packet, payload });
    } catch (err) {
      this.emit("private-message:failed", packet.source, (err as Error).message);
    }
  }

  /**
   * Handles a broadcast `GROUP_MESSAGE` (spec §56, groups.ts). Every node
   * in the mesh sees this packet (it's flooded like `CONTENT_ANNOUNCE`), so
   * two checks happen in a specific order: first the sender's Ed25519
   * signature is verified (`verifyGroupMessage()` — cheap, and meaningful
   * even to a non-member: it proves the claimed sender really produced this
   * packet, independent of the group key), *then* the group is looked up
   * locally — if this node isn't a member (the ordinary case for most of
   * the mesh, not an error), the ciphertext is simply never decrypted or
   * stored. A signature or shape failure is dropped the same defensive way
   * as every other packet handler in this codebase. A *decryption* failure
   * for a group we ARE a member of is different — that's an anomaly (a
   * tampered packet, or a key mismatch), so it's surfaced via
   * `group-message:failed` rather than silently swallowed like the
   * "not a member" case above.
   */
  private handleGroupMessage(packet: Packet<GroupMessagePacketPayload>): void {
    const verified = verifyGroupMessage(packet.payload);
    if (!verified) return;
    const info = this.groups.getGroup(verified.groupId);
    if (!info) return; // not a member of this group — the ordinary case, nothing to decrypt
    try {
      const plaintext = decryptGroupMessage(verified, info.key);
      if (!plaintext) return;
      const message: GroupMessage = {
        groupId: verified.groupId,
        senderId: verified.senderId,
        text: plaintext.text,
        timestamp: plaintext.timestamp,
        messageId: verified.signature,
      };
      this.groups.recordMessage(message);
      this.emit("group-message", message);
    } catch (err) {
      this.emit("group-message:failed", verified.groupId, (err as Error).message);
    }
  }

  /** Records a (verified) SERVICE_ANNOUNCE broadcast — see `ServiceDirectory.record()` for why a later announcement for the same (serviceId, providerId) wins, unlike content's catalog. */
  private handleServiceAnnounce(packet: Packet<ServiceAnnouncePayload>): void {
    this.recordServiceAnnouncement(packet.payload?.announcement);
  }

  /** Shared by handleServiceAnnounce and handleServiceResponse's query-reply branch — both carry the same self-verifying announcement shape. */
  private recordServiceAnnouncement(announcement: ServiceAnnouncement | undefined): void {
    if (!announcement || typeof announcement.serviceId !== "string" || typeof announcement.providerId !== "string") return;
    // A valid signature only proves the claimed providerId produced this exact JSON, never that its
    // shape is sane — a peer that controls its own (trivially generated) keypair can self-sign a
    // `capabilities` of any type. Left unchecked, that reaches every consumer of services.list()/
    // listKnownServices(), including WebUiServer's /api/services -> the browser's `.map()` over it.
    if (!Array.isArray(announcement.capabilities)) return;
    if (!verifyServiceAnnouncement(announcement)) return; // unsigned or forged claim — never trust it
    this.services.record(announcement);
    this.trust.markVerified(announcement.providerId);
    this.emit("service:announced", announcement.serviceId);
  }

  /** Replies SERVICE_RESPONSE (with this node's own announcement) for every locally-registered, currently-available service matching `serviceId` (spec §35). */
  private handleServiceQuery(packet: Packet<ServiceQueryPayload>): void {
    const local = this.localServices.get(packet.payload?.serviceId);
    if (!local || !local.announcement.availability) return;
    const response = this.originate<ServiceResponsePayload>(
      MessageType.SERVICE_RESPONSE,
      { serviceId: local.announcement.serviceId, queryId: packet.id, announcement: local.announcement },
      { destination: packet.source, priority: Priority.SERVICE },
    );
    void this.floodExcept(response);
  }

  /**
   * Invokes the local handler for a SERVICE_REQUEST (spec §36-37) and
   * replies with its result — or with `error` if the service isn't
   * registered/available here, or if the handler itself throws/rejects.
   * Either way a reply is always sent, so `callService()` on the other end
   * never hangs waiting on a provider that simply couldn't serve it.
   */
  private handleServiceRequest(packet: Packet<ServiceRequestPayload>): void {
    // decodePacket() (packet.ts) validates the packet envelope but never its payload shape, so a
    // malformed SERVICE_REQUEST (e.g. missing `payload` entirely) reaches here with
    // packet.payload possibly undefined — every access below stays behind `?.`/a resolved local
    // `serviceId` so that can never throw and crash the process.
    const serviceId = packet.payload?.serviceId;
    const local = typeof serviceId === "string" ? this.localServices.get(serviceId) : undefined;
    const respond = (result: unknown, error: string | undefined): void => {
      const response = this.originate<ServiceResponsePayload>(
        MessageType.SERVICE_RESPONSE,
        { serviceId: serviceId ?? "", requestId: packet.id, result, error },
        { destination: packet.source, priority: Priority.SERVICE },
      );
      void this.floodExcept(response);
    };
    if (!local || !local.announcement.availability) {
      respond(undefined, `service ${serviceId} is not available on this node`);
      return;
    }
    Promise.resolve()
      .then(() => local.handler(packet.payload.payload, packet.source))
      .then((result) => respond(result, undefined))
      .catch((err) => respond(undefined, err instanceof Error ? err.message : "service handler failed"));
  }

  /**
   * Handles both roles SERVICE_RESPONSE can carry (spec §49's minimal
   * 4-type service protocol): a discovery reply (`announcement` present,
   * recorded the same way a SERVICE_ANNOUNCE would be) and/or a call result
   * (`requestId` present, resolving the matching `callService()` promise).
   * The `requestId` branch is gated on `packet.source` matching the
   * provider that specific pending call was actually sent to — the same
   * trust boundary `handleContentChunk`/`handleContentComplete` apply to
   * content transfers, so a reply claiming a `requestId` it was never
   * asked to answer can't hijack an in-flight call.
   */
  private handleServiceResponse(packet: Packet<ServiceResponsePayload>): void {
    if (packet.payload?.announcement) this.recordServiceAnnouncement(packet.payload.announcement);

    const requestId = packet.payload?.requestId;
    if (requestId === undefined) return;
    const pending = this.pendingServiceCalls.get(requestId);
    if (!pending || packet.source !== pending.providerId) return;
    this.pendingServiceCalls.delete(requestId);
    clearTimeout(pending.timeout);
    if (packet.payload.error !== undefined) pending.reject(new Error(packet.payload.error));
    else pending.resolve(packet.payload.result);
  }
}
