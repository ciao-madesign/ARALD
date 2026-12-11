import type { IncomingMessage, ServerResponse } from "node:http";
import { TRACK_BATTERY_UNKNOWN, TrackFlags } from "./position-track.js";

/** Most recent points of each track sent per `/api/position-tracks` response — bounds the body (256 senders x 288 stored points would be MBs, polled every few seconds by each phone). */
const MAX_TRACK_POINTS_IN_RESPONSE = 100;
import { randomBytes, timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { BodyTooLargeError, LoopbackHttpServer, readRequestBody, sendBinary, sendJson } from "./loopback-http-server.js";
import type { NomadNode } from "./node.js";
import type { TrackerController } from "./tracker-controller.js";
import type { ContentEncoding, ContentMetadata } from "./content.js";
import { MAX_MESSAGE_TEXT_LENGTH, type StoredMessage } from "./message-history.js";
import type { TrustLevel } from "./trust.js";
import { encodeQr, qrToSvg } from "./qrcode.js";
import { raceTimeout } from "./async-timeout.js";
import type { MbtilesReader } from "./map-tiles.js";
import { BoundedFifoMap } from "./bounded-map.js";
import { AuthFailureThrottle, type AuthThrottleOptions } from "./auth-throttle.js";
import { isThisMachine, looksForwarded, machineAddresses } from "./machine-address.js";
import { extractRelayRegistration } from "./relay-registry.js";
import { PRIORITY_LEVEL_COUNT, priorityRank, type Packet, type Priority } from "./packet.js";

export interface WebUiOptions {
  /** Port to listen on; 0 (default) lets the OS assign one — useful in tests, mirrors TcpTransport's own `port` convention. */
  port?: number;
  /**
   * Deliberately bound to loopback only by default (spec §59 describes a
   * local status/search page, not a public one) — this prototype has no
   * authentication on the read-only endpoints below, so binding wider than
   * localhost without one would expose this node's peer list, known
   * content, and search to anyone who can reach the port. Set this to your
   * LAN address (e.g. the machine's Wi-Fi IP) only when a mobile client on
   * the same network needs to reach it — see `allowServiceCalls` for the
   * one endpoint that additionally requires a pairing token regardless of
   * `host`.
   */
  host?: string;
  /**
   * Self-declared, the same way `RelayPolicy`'s battery/charging state is
   * (relay-policy.ts) — this prototype has no real Internet connectivity
   * probe, and spec §60's whole point is "Internet: OFFLINE / ARALD:
   * ONLINE" as the experience to demonstrate, not something to detect.
   * Defaults to always reporting OFFLINE.
   */
  internetStatus?: () => "ONLINE" | "OFFLINE";
  /**
   * Enables `POST /api/call` (spec §36-37 `CALL service://...`) — the one
   * write/action endpoint this otherwise strictly read-only interface
   * exposes, built for the mobile client (`docs/next-steps.md` Opzione H)
   * to invoke a service like `service://ai` from a phone. Off by default;
   * when true, `networkPassword` is required (the constructor throws
   * otherwise) — there is no scenario where this should be enabled without
   * one, since it lets any caller who has the password invoke any
   * registered service with any payload, a materially bigger risk than the
   * read-only endpoints below it.
   */
  allowServiceCalls?: boolean;
  /**
   * A human-friendly label for this node's mobile pairing "network" — the
   * same role a Wi-Fi router's SSID plays, so a person setting up the
   * mobile app (`docs/next-steps.md` Opzione H) thinks in terms of "join
   * this network" rather than "enter this IP address". Purely cosmetic,
   * never used to route or authenticate anything — served back by
   * `/api/status` and `/api/pairing` (both only when `allowServiceCalls` is
   * true) so the mobile app can show "Connesso a: <networkName>" instead
   * of the raw address once paired. Defaults to `node.displayName` if
   * `allowServiceCalls` is true and this isn't given.
   */
  networkName?: string;
  /**
   * Required when `allowServiceCalls` is true — the "Wi-Fi password"
   * equivalent for pairing a mobile client. Every `POST /api/call` request
   * must carry this exact value as `Authorization: Bearer <password>`
   * (compared in constant time via `node:crypto.timingSafeEqual` to avoid
   * a timing side-channel); a mismatched or missing one gets `401`.
   * `generateNetworkPassword()` below produces one in a short, typeable
   * format (e.g. `K7XM-2QRT`) — deliberately not a long hex string, the
   * same reasoning a Wi-Fi router's default WPA key is short and
   * human-typeable rather than cryptographically maximal. Also served back
   * by `/api/pairing` (unauthenticated — reading the password can't
   * itself require the password) so a human standing at this node's own
   * screen can read it off and relay it verbally, the same way a Wi-Fi
   * password is often shared out loud or off a router sticker rather than
   * only ever read from a terminal — see `docs/security.md` for what that
   * implies about who can read it.
   */
  networkPassword?: string;
  /**
   * The address (host, no port) a phone on the same network should use to reach this node — the
   * "one-time address" a human types once into the mobile app (`mobile/README.md`), and what the
   * QR code on `/api/pairing`/the dashboard's "Collega un telefono" panel encodes alongside
   * `networkName`/`networkPassword` so scanning it needs zero typing at all. Only meaningful
   * together with `allowServiceCalls`. When omitted and `host` is a wildcard/loopback address
   * (`0.0.0.0`, `127.0.0.1`, `localhost`, `::`, or simply not given), this is auto-detected via
   * `node:os.networkInterfaces()` (first non-internal IPv4 address found) — a best-effort guess
   * that can pick the wrong interface on a multi-NIC machine (VPNs, Docker bridges, ...), which is
   * exactly why this option exists to override it explicitly. No QR/`address` field is served at
   * all when neither resolves to anything (e.g. no network interface found) — degrades to the
   * existing text-only pairing panel rather than emitting a guess that might be wrong.
   */
  publicHost?: string;
  /**
   * Enables `GET /api/location-registry` — this node's own copy of
   * opportunistically-shared positions (`node.locationRegistry`,
   * spec/docs/next-steps.md Opzione J "tracciamento posizione"). Off by
   * default and **independent of `allowServiceCalls`**: a location registry
   * is meant to run on a *separate, dedicated* node with its own network
   * password, distributed only to trusted operators, never to the general
   * guest-facing gateway — see `node/src/location-registry.ts`'s doc
   * comment for the full reasoning (a naive TrustLevel check inside a
   * `service://...` handler was considered and rejected as spoofable).
   * When true, `networkPassword` is required (the constructor throws
   * otherwise), same as `allowServiceCalls`. Sending a report
   * (`POST /api/location-report`) is a *different*, unrelated gate — it
   * only needs `allowServiceCalls`, the same as any other outgoing private
   * message, since sharing a position works on any ordinary gateway a phone
   * is paired to, not just a dedicated registry node.
   */
  exposeLocationRegistry?: boolean;
  /**
   * Enables `GET /api/relays` and `POST /api/relays` — this node's own copy
   * of physically-deployed relay hardware (`node.relayRegistry`,
   * `docs/beacon.md` "Fixed Relay e Registro dei relay"). Off by default
   * and **independent of `allowServiceCalls`**, same reasoning and same
   * shape as `exposeLocationRegistry`: a relay registry is meant to run on
   * whichever node an installer is authorized to write to, gated by that
   * node's own network password, not exposed to the general guest-facing
   * gateway by default. When true, `networkPassword` is required (the
   * constructor throws otherwise). Unlike `exposeLocationRegistry`/
   * `POST /api/location-report` (whose *write* side only needs
   * `allowServiceCalls`, since sharing a position works from any ordinary
   * gateway a phone is paired to), both reading *and* writing the relay
   * registry are gated on this single flag — there is no equivalent "any
   * gateway can send one" case: registering a relay is an install-time
   * operator action on one specific node, not something an arbitrary
   * paired phone should be able to do just by being on the mesh.
   */
  exposeRelayRegistry?: boolean;
  /**
   * Enables `GET /api/emergency-beacons` — this node's own local sightings
   * of SOS beacons (`node.emergencyBeacons`, `docs/beacon.md` "Cosa manca
   * davvero" #3, the Emergency Node view). Off by default and
   * **independent of `allowServiceCalls`**, same reasoning and same shape
   * as `exposeLocationRegistry`/`exposeRelayRegistry`: an Emergency Node is
   * an operator role, gated by that node's own network password, not
   * exposed to the general guest-facing gateway by default. When true,
   * `networkPassword` is required (the constructor throws otherwise).
   *
   * **Read-only, gated by this flag alone** — seeing *every* sighting this
   * node has observed is the operator-only capability described above.
   * `POST /api/emergency-beacons` (voce #107, `CLAUDE.md`) is a *separate*,
   * ordinary write path instead — gated the same way as every other
   * guest-facing action (`allowServiceCalls && networkPassword`, same as
   * `POST /api/messages`/`POST /api/location-report`), **never** by this
   * flag: a phone originating its own SOS through this gateway must not
   * require the gateway to have opted into exposing every sighting it has
   * observed to begin with — that would make raising an SOS depend on an
   * unrelated operator-role configuration, backwards from the goal of
   * reaching the mesh through as many channels as possible. An operator's
   * reply reuses the ordinary 1:1 messaging endpoints (`POST /api/messages`,
   * voce #36) addressed to the sighting's own `deviceId` — no dedicated
   * reply endpoint needed, the beacon is already reachable like any other
   * peer via store-and-forward.
   */
  exposeEmergencyBeacons?: boolean;
  /**
   * Enables `GET /api/position-tracks` — the Tracker Mode history this node has authenticated
   * (`node.positionTracks`, `docs/beacon.md`). Needs the node to have a `positionTrackKey` (otherwise
   * the list is always empty) and, like the other operator views, a `networkPassword` (the
   * constructor throws otherwise). Read-only: a track only ever arrives from the mesh. Off by default.
   * **Privacy**: it serves decrypted positions to every holder of the network password, so like
   * `exposeLocationRegistry` it belongs on a *dedicated operator node*, never on a guest-facing
   * gateway whose password is handed to guests (the tracker group is a narrower audience).
   */
  exposePositionTracks?: boolean;
  /**
   * Enables `GET/POST /api/tracker` — start/stop of this node's own Tracker Mode session and the
   * position pushed by the paired phone (`tracker-controller.ts`, `docs/beacon.md`). Needs a
   * `networkPassword`; a position pushed by a phone is the only source (decision 2).
   */
  trackerController?: TrackerController;
  /**
   * Segreto dedicato al telefono abbinato per comandare il tracker (header `X-Tracker-Token`), in aggiunta alla
   * password di rete: quella la ottiene anche un ospite (con `allowServiceCalls` la mostra `/api/pairing`), questo
   * token invece è mostrato solo sulla macchina del nodo (mai via `pairingOnLan`). Obbligatorio con `trackerController`,
   * almeno 16 caratteri. Senza token valido: `/api/tracker` risponde 401 e un SOS non avvia il tracker del nodo.
   */
  trackerToken?: string;
  /**
   * Limite ai tentativi sbagliati sulla password di rete (docs/security.md voce #143): per indirizzo, mai globale — dopo
   * `maxFailures` (default 10) password presentate e sbagliate in `windowMs` (default 10 minuti) l'indirizzo riceve `429`
   * con `Retry-After` su ogni richiesta che porta un'intestazione `Authorization`, fino alla fine della finestra. Le
   * richieste dalla macchina stessa non sono limitate. `false` lo spegne. Ha effetto dove la password non è già letta
   * da `GET /api/pairing` (che con `allowServiceCalls` la mostra a chiunque raggiunga il server, per scelta di design):
   * cioè con `exposeRelayRegistry`/`exposeEmergencyBeacons`/… senza `allowServiceCalls`.
   */
  authThrottle?: AuthThrottleOptions | false;
  /**
   * `GET /api/pairing` (e con esso il pannello «Collega un telefono» e la pagina `/welcome`) mostra la password di rete e
   * il QR **solo a chi si collega dalla macchina del nodo** (docs/security.md voce #144): prima li dava a chiunque
   * raggiungesse il server, quindi la password non proteggeva nulla sul LAN. Con `true` torna il comportamento di prima
   * (utile per un Box senza schermo, da cui si inquadra il QR da un altro dispositivo sul LAN): la password diventa
   * leggibile da ogni dispositivo che raggiunge il server.
   */
  pairingOnLan?: boolean;
  /** Indirizzi della macchina del nodo (default: letti dal sistema). Serve ai test per far sembrare «remota» una richiesta da loopback. */
  machineAddresses?: () => Set<string>;
  /**
   * Enables `GET /api/map-info` and `GET /api/map-tiles/:z/:x/:y` — offline
   * topographic map tiles read from a local MBTiles file (`map-tiles.ts`),
   * `docs/next-steps.md`. Pass an already-opened `MbtilesReader` (opening
   * and validating the file is the caller's job — `cli.ts` — so this class
   * never needs to know about file paths). Off by default (`undefined`),
   * same "not registered, not offered" posture as every other opt-in
   * feature here.
   *
   * Deliberately **unauthenticated**, unlike `exposeLocationRegistry`: map
   * tiles are terrain data, not personal/private information (spec §56
   * only calls out positions/messages, never geography, as something to
   * protect) — same tier as `/api/content`/`/api/channels`. Serving a tile
   * also costs only a local disk read against a file the operator already
   * has, never a live outbound fetch — unlike `InternetGateway`, there is
   * no metered-bandwidth concern to gate against with a password either.
   */
  mapTiles?: MbtilesReader;
  /**
   * Enables `POST /api/ingest-signed-content` — "Pezzo 1" del canale di
   * comando Box↔specchio (`docs/emergency-portal.md`): accetta un
   * content-item già firmato da un'identità mesh non locale (l'identità
   * dedicata di un operatore del portale, mai quella del Box) e lo
   * inietta nella mesh (`NomadNode.ingestSignedContent()`) esattamente
   * come se fosse appena arrivato da un peer. Off by default and gated on
   * `networkPassword`, same shape as `exposeRelayRegistry`/
   * `exposeEmergencyBeacons` — a genuinely new mesh-state-changing
   * capability, not something the ordinary guest-facing gateway offers
   * just by being paired. `arald-backend`'s command poller is the only
   * intended caller, but the endpoint itself has no way to know that —
   * the signature verification inside `ingestSignedContent()` is what
   * actually keeps a caller from injecting a forged claim, this flag only
   * gates whether the *attempt* is even possible on this deployment.
   */
  allowRemoteContentIngest?: boolean;
  /**
   * Enables `POST /api/ingest-node-append` — "Pezzo 2" del canale di
   * comando Box↔specchio (`docs/emergency-portal.md`, `docs/security.md`
   * voce #82): accetta un Node Append firmato da un'identità mesh non
   * locale (la stessa identità per-operatore già custodita dal portale per
   * "Pezzo 1", mai una nuova) e lo registra localmente
   * (`NomadNode.ingestSignedNodeAppend()`) — mai propagato oltre, stessa
   * postura "single-node deposit" di ogni Node Append. Indipendente da
   * `allowRemoteContentIngest`: un operatore del Box può abilitare l'uno
   * senza l'altro, stessa filosofia di opt-in granulare già usata per
   * `exposeRelayRegistry`/`exposeEmergencyBeacons`. Off by default, gated
   * on `networkPassword` (stessa validazione in costruzione di
   * `allowRemoteContentIngest`).
   */
  allowRemoteNodeAppendIngest?: boolean;
  /**
   * Enables `POST /api/ingest-relay-command` — "Pezzo 4" del canale di
   * comando Box↔specchio (`docs/emergency-portal.md`, `docs/security.md`
   * voce #83): accetta un comando di riavvio relay firmato da un'identità
   * mesh non locale e lo inoltra a `NomadNode.ingestSignedRelayCommand()`.
   * Off by default, gated on `networkPassword` (stessa validazione degli
   * altri due opt-in di ingest), indipendente da entrambi — un Box può
   * abilitare qualunque combinazione. **Il vero interruttore decisivo resta
   * `--allow-remote-reboot`** (`cli.ts`): questo flag da solo decide
   * solo se il Box *ascolta* un comando firmato in arrivo dal portale,
   * mai se lo esegue — vedi `NomadNode.ingestSignedRelayCommand()`'s own
   * doc comment per il ragionamento completo su questo canale
   * (deliberatamente meno vagliato di quanto la fiducia mesh richiederebbe
   * di norma per questo comando, una decisione discussa esplicitamente
   * con l'utente).
   */
  allowRemoteRelayCommandIngest?: boolean;
  /**
   * Enables `POST /api/ingest-external-delivery` — "Pezzo 3" del canale di
   * comando Box↔specchio (`docs/emergency-portal.md`, `docs/security.md`
   * voce #84): accetta una "Consegna esterna differita" già sigillata
   * composta dal portale (`mirror-portal/lib/mesh-signing.ts`'s
   * `sealExternalDeliveryForPortal()`) e la inoltra a
   * `NomadNode.ingestExternalDelivery()`. A differenza degli altri tre
   * ingest, questo canale non porta alcuna firma Ed25519 — vedi quel
   * metodo's own doc comment per il perché: il percorso mesh reale
   * (`handleExternalDelivery()`) non controlla mai l'identità del mittente
   * nemmeno lì, solo `destinationId`/password per-destinazione. Off by
   * default, gated on `networkPassword` (stessa validazione degli altri
   * ingest opt-in), indipendente dagli altri tre.
   */
  allowRemoteExternalDeliveryIngest?: boolean;
}

const WILDCARD_OR_LOOPBACK_HOSTS = new Set(["0.0.0.0", "127.0.0.1", "localhost", "::", "::1"]);

// GET /api/map-tiles/:z/:x/:y rate limiting (handleGetMapTile()/checkMapTileRateLimit() below) —
// found by review: unlike every other endpoint here, this one runs a synchronous node:sqlite query
// per request with no authentication gating it.
export const MAP_TILE_RATE_LIMIT_WINDOW_MS = 10_000;
export const MAX_MAP_TILE_REQUESTS_PER_WINDOW = 300; // generous for a real pan/zoom burst — see the handler's own doc comment
const MAX_TRACKED_MAP_TILE_RATE_LIMIT_IPS = 4096; // same bound InternetGateway uses for its own per-caller rate limit state

/**
 * The exact paths iOS/macOS, Android, Windows, and Firefox/Linux each
 * request automatically right after joining a Wi-Fi network, to decide
 * whether to show their own "Sign in to network" popup — well-known,
 * externally-defined by each OS, not something this project controls:
 *   - Apple: `/hotspot-detect.html`, `/library/test/success.html`
 *     (expects a specific "Success" HTML page)
 *   - Android/ChromeOS: `/generate_204`, `/gen_204` (expects HTTP 204, empty body)
 *   - Windows: `/connecttest.txt` (expects "Microsoft Connect Test"), `/ncsi.txt` (expects "Microsoft NCSI")
 *   - Firefox/Linux (NetworkManager): `/success.txt` (expects "success\n")
 * This node answers every one of them with the same 302 to `/` (see the
 * call site) — different from what each OS expects as "already online",
 * which is exactly what makes each of them conclude there's a captive
 * portal and open a browser on their own. Not guaranteed on every
 * OS/version (this project doesn't control that behavior) — the manual
 * QR/network-name+password pairing flow (`docs/guida-hardware-rifugio.md`)
 * always remains available as a fallback regardless.
 */
const CAPTIVE_PORTAL_PROBE_PATHS = new Set([
  "/hotspot-detect.html",
  "/library/test/success.html",
  "/generate_204",
  "/gen_204",
  "/connecttest.txt",
  "/ncsi.txt",
  "/success.txt",
]);

/** Best-effort LAN IPv4 address for this machine — see `WebUiOptions.publicHost`'s doc comment for why this is a fallback, not the primary source of truth. */
function detectLanIPv4(): string | undefined {
  const interfaces = networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return undefined;
}

interface StatusPayload {
  displayName: string;
  nodeId: string;
  connected: boolean;
  internet: "ONLINE" | "OFFLINE";
  localNetwork: "ONLINE" | "OFFLINE";
  peers: number;
  services: number;
  /** Of everything this node currently knows *exists* (locally cached + known elsewhere via catalog sync), the share it actually holds bytes for. 0 when nothing is known at all yet, rather than a vacuous 100%. */
  cachedContentPercent: number;
  /** `NomadNode.canRelayNow()` — whether this node is currently willing to forward other peers' traffic (spec §51/§58), not whether it answers requests addressed to itself. */
  relaying: boolean;
  /** This node's mobile-pairing "network name" (`WebUiOptions.networkName`) — present only when `allowServiceCalls` is on, since that's the only time the concept of a pairing network exists at all. */
  networkName?: string;
  /** This node's own self-declared device class (`node.deviceClass`, "Node Capabilities") — display-only, `undefined` if never declared. */
  deviceClass?: string;
}

interface PairingInfo {
  networkName: string;
  networkPassword: string;
  /** Solo sulla macchina del nodo (mai con `pairingOnLan`): il token dedicato che abilita il telefono abbinato a comandare il tracker. */
  trackerToken?: string;
  /** `host:port` a phone should connect to — present only when a public host could be resolved (explicit `publicHost` or auto-detected LAN IPv4), see `WebUiOptions.publicHost`. */
  address?: string;
  /** `data:image/svg+xml;base64,...` — a scannable QR encoding `arald://pair?h=<address>&n=<networkName>&p=<networkPassword>`, so the mobile app never needs any of the three typed manually. Present only when `address` is known and the pairing URI fits the encoder's capacity (`node/src/qrcode.ts`, ~272 bytes) — omitted, not an empty string, when either isn't true, so the client can tell "not offered" apart from "would be an empty image". */
  qrDataUri?: string;
}

const PAIRING_URI_PREFIX = "arald://pair?";

/** `arald://pair?h=<host:port>&n=<networkName>&p=<networkPassword>` — parsed back by the mobile app's QR scanner (`mobile/www/app.js`, `parsePairingUri()`), never interpreted by the OS (no intent filter registered, this scheme is only ever read by our own camera-scanning code, not "opened"). */
function buildPairingUri(address: string, networkName: string, networkPassword: string): string {
  const params = new URLSearchParams({ h: address, n: networkName, p: networkPassword });
  return PAIRING_URI_PREFIX + params.toString();
}

interface PeerEntry {
  nodeId: string;
  shortLabel: string;
  trustLevel: TrustLevel;
  connectedAt: number;
  lastSeen: number;
  /** Whether this peer's encryption key is already known (`peerDirectory`) — `sendPrivateMessage()`/the chat UI's "message" action needs this; identity sync can lag a moment behind the connection itself. */
  canMessage: boolean;
  /** This peer's self-declared device class ("Node Capabilities", node.ts's `NomadNodeOptions.deviceClass` doc comment) — display-only, `undefined` if it never declared one or identity sync hasn't reached it yet (same lag as `canMessage`, same source). */
  deviceClass?: string;
}

interface ServiceEntry {
  serviceId: string;
  version: string;
  capabilities: string[];
  providerId: string;
  providerLabel: string;
  /** True when this node itself is the provider — the client renders this distinctly from a remote provider. */
  isLocal: boolean;
  availability: boolean;
}

interface ContentEntry {
  contentId: string;
  name: string;
  mimeType: string;
  size: number;
  availableLocally: boolean;
  /**
   * Best-effort routing hint for content this node knows about but doesn't
   * hold — deliberately NOT a full path like spec §59's mockup
   * (`NODE-B -> NODE-C -> NOMAD`): this prototype's distance-vector routing
   * (routing-table.ts, spec §22) only ever knows the best *next hop* toward
   * a destination, never the full multi-hop path, so showing one would be
   * fabricated. `undefined` when no route is known yet either.
   */
  availableThrough?: string;
}

interface GroupSummary {
  groupId: string;
  name: string;
  members: string[];
  createdBy: string;
  createdAt: number;
}

/** `GroupInfo` minus `key` — the group's symmetric key never leaves this node over HTTP, even to an authenticated caller (the mobile app never needs it directly; the server does the encrypting/decrypting on its behalf). */
function toGroupSummary(info: { groupId: string; name: string; members: string[]; createdBy: string; createdAt: number }): GroupSummary {
  return { groupId: info.groupId, name: info.name, members: info.members, createdBy: info.createdBy, createdAt: info.createdAt };
}

interface ChannelSummary {
  channel: string;
  messageCount: number;
  /** `timestamp` of the most recent message this node has learned for `channel` — lets a client sort/highlight by recent activity without fetching every channel's full history. */
  lastActivity: number;
}

/** Every public channel this node currently has at least one message for (spec's content-centric design has no channel-creation step, so "known channels" only ever means "channels this node has actually learned a message in") — public/no-auth, same tier as `/api/content`, since channel messages are explicitly not private (spec §56 only calls out 1:1 private messages, not public channels). */
function buildChannelList(node: NomadNode): ChannelSummary[] {
  return node.publicChannels.list().map((channel) => {
    const messages = node.publicChannels.get(channel);
    return { channel, messageCount: messages.length, lastActivity: messages[messages.length - 1].timestamp };
  });
}

function buildStatus(node: NomadNode, internetStatus: () => "ONLINE" | "OFFLINE", networkName: string | undefined): StatusPayload {
  // Uses listKnownContent()'s own dedup-by-contentId (contentStore.size + remoteCatalog.size would
  // double-count anything present in both — e.g. learned via catalog sync and later actually
  // fetched, where handleContentComplete() stores the bytes but never prunes the now-redundant
  // remoteCatalog entry).
  const known = node.listKnownContent();
  const localCount = known.filter((metadata) => node.contentStore.has(metadata.contentId)).length;
  const cachedContentPercent = known.length === 0 ? 0 : Math.round((localCount / known.length) * 100);

  return {
    displayName: node.displayName,
    nodeId: node.nodeId,
    connected: node.status === "ONLINE",
    internet: internetStatus(),
    localNetwork: node.status === "ONLINE" ? "ONLINE" : "OFFLINE",
    peers: node.peers.size,
    // listKnownServices() itself deliberately includes unavailable entries (general "everything
    // ever heard of" knowledge, mirrors listKnownContent()) — the status page's "Services" count
    // means "usable right now", so it filters here rather than narrowing the shared API's contract.
    services: node.listKnownServices().filter((announcement) => announcement.availability).length,
    cachedContentPercent,
    relaying: node.canRelayNow(),
    networkName,
    deviceClass: node.deviceClass,
  };
}

function shortNodeLabel(nodeId: string): string {
  return `NODE-${nodeId.slice(0, 8)}`;
}

function buildPeers(node: NomadNode): PeerEntry[] {
  return node.peers.list().map((peer) => ({
    nodeId: peer.id,
    shortLabel: shortNodeLabel(peer.id),
    trustLevel: node.trust.get(peer.id),
    connectedAt: peer.connectedAt,
    lastSeen: peer.lastSeen,
    canMessage: node.peerDirectory.has(peer.id),
    deviceClass: node.peerDirectory.getDeviceClass(peer.id),
  }));
}

function buildServices(node: NomadNode): ServiceEntry[] {
  return node.listKnownServices().map((announcement) => ({
    serviceId: announcement.serviceId,
    version: announcement.version,
    capabilities: announcement.capabilities,
    providerId: announcement.providerId,
    providerLabel: announcement.providerId === node.nodeId ? "Questo nodo" : shortNodeLabel(announcement.providerId),
    isLocal: announcement.providerId === node.nodeId,
    availability: announcement.availability,
  }));
}

function contentEntryFor(node: NomadNode, metadata: ContentMetadata): ContentEntry {
  const availableLocally = node.contentStore.has(metadata.contentId);
  let availableThrough: string | undefined;
  if (!availableLocally && metadata.publisherId) {
    const route = node.routingTable.bestRoute(metadata.publisherId);
    if (route) availableThrough = `next hop: ${shortNodeLabel(route.nextHop)}`;
  }
  return {
    contentId: metadata.contentId,
    name: metadata.name,
    mimeType: metadata.mimeType,
    // The logical/original size, not the compressed-on-the-wire one, when the two differ — found
    // by code-review: a human reading this list wants to know how big *their* file is, never the
    // internal detail of how many bytes compression happened to shrink it to for transfer.
    size: metadata.originalSize ?? metadata.size,
    availableLocally,
    availableThrough,
  };
}

/**
 * Defensively parses an untrusted `metadata` field of `POST /api/ingest-
 * signed-content`'s body into a `ContentMetadata` — same posture as every
 * other network/HTTP-sourced payload in this codebase (`CLAUDE.md`,
 * "Convenzioni consolidate": never trust the shape just because the type
 * looked right). `publisherId`/`signature` are required here (unlike
 * `ContentMetadata`'s own type, where both are optional for the
 * locally-trusted `put()` path) — this endpoint only ever exists to accept
 * *signed* content, so an entry missing either is rejected before it ever
 * reaches `ingestSignedContent()`'s real signature check.
 */
function extractIngestMetadata(raw: unknown): ContentMetadata | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.contentId !== "string" || r.contentId.length === 0) return undefined;
  if (typeof r.name !== "string" || r.name.length === 0) return undefined;
  if (typeof r.mimeType !== "string" || r.mimeType.length === 0) return undefined;
  if (typeof r.size !== "number" || !Number.isFinite(r.size) || r.size < 0) return undefined;
  if (typeof r.createdAt !== "number" || !Number.isFinite(r.createdAt)) return undefined;
  if (typeof r.publisherId !== "string" || r.publisherId.length === 0) return undefined;
  if (typeof r.signature !== "string" || r.signature.length === 0) return undefined;
  if (r.expiresAt !== undefined && (typeof r.expiresAt !== "number" || !Number.isFinite(r.expiresAt))) return undefined;
  // "ARALD Content Compression & Optimization" (docs/next-steps.md) fields — signed the same way
  // expiresAt is (contentSigningPayload()'s own doc comment): dropping them here instead of
  // passing them through would silently strip part of what an external signer (e.g. a mirror-portal
  // operator ingesting a compressed Drop) actually signed, making verifyContentSignature() fail
  // closed on perfectly legitimate content — found while adding compression, before it ever shipped
  // a real caller that compresses here, not a bug found in production.
  if (r.encoding !== undefined && r.encoding !== "zstd") return undefined;
  if (r.originalSize !== undefined && (typeof r.originalSize !== "number" || !Number.isFinite(r.originalSize) || r.originalSize < 0)) return undefined;
  // Same reasoning as encoding/originalSize above, now also signed (docs/next-steps.md, "Priorità
  // immediata", docs/security.md voce #124) — found by code-review: dropping it here would make
  // verifyContentSignature() fail closed on a legitimate priority-tagged submission exactly like a
  // dropped encoding would. Validated strictly (a real Priority enum value, not just any number) so
  // a malformed claim is rejected outright here rather than silently reaching ContentStore.
  if (r.priority !== undefined && (typeof r.priority !== "number" || !Number.isInteger(r.priority) || r.priority < 0 || r.priority >= PRIORITY_LEVEL_COUNT)) {
    return undefined;
  }
  return {
    contentId: r.contentId,
    name: r.name,
    mimeType: r.mimeType,
    size: r.size,
    createdAt: r.createdAt,
    publisherId: r.publisherId,
    signature: r.signature,
    expiresAt: r.expiresAt as number | undefined,
    encoding: r.encoding as ContentEncoding | undefined,
    originalSize: r.originalSize as number | undefined,
    priority: r.priority as Priority | undefined,
  };
}

/** Everything this node knows about (spec §59 "browse", not just search) — same shape `buildSearchResults()` filters down to a query match. */
function buildContentList(node: NomadNode): ContentEntry[] {
  return node.listKnownContent().map((metadata) => contentEntryFor(node, metadata));
}

function buildSearchResults(node: NomadNode, query: string): ContentEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [];

  return node
    .listKnownContent()
    .filter((metadata) => metadata.name.toLowerCase().includes(needle))
    .map((metadata) => contentEntryFor(node, metadata));
}

const PAGE_HTML = `<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8">
<title>ARALD</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  /* Restyle 13 settembre 2026 (docs/security.md voce #76): stessa identità visiva appena approvata
     per mirror-portal/ (stessi valori esatti di colore, stesso linguaggio di forma) — le due pagine
     sono "sorelle" per scelta architetturale dichiarata da tempo (vedi mirror-portal/app/globals.css,
     riga 1-4). Deliberatamente SENZA la tipografia Google Fonts usata lì: questa pagina gira in
     locale sul Box, che può non avere mai accesso a Internet (il punto centrale di ARALD) — stack di
     sistema qui, stessa scelta già presa per l'app mobile ("font auto-ospitati... per funzionare
     offline", mobile/README.md) applicata nel modo più semplice possibile: niente da scaricare.

     Migrazione token Waypoint, Fase 3 dell'audit UX/UI (docs/security.md voce #88, 21 settembre
     2026): stessi valori di colore appena migrati in mirror-portal/app/globals.css (palette
     "Waypoint" — mobile/www/styles.css — al posto della precedente). accent/accent-dark/header-from/
     header-to restano invariati (erano già il colore signal di Waypoint). Solo il colore cambia qui,
     non il font: la scelta "stack di sistema, niente da scaricare" sopra resta valida
     indipendentemente da questa voce — non rivista, non necessaria (i font auto-ospitati di
     mirror-portal risolvono lo stesso problema in un modo diverso, ma qui il vantaggio di zero I/O
     per i font non vale il costo di una nuova infrastruttura di serving statico su questo server
     scritto a mano, per una voce classificata "basso rischio, cambio meccanico di variabili CSS").
  */
  :root {
    color-scheme: light dark;
    --bg: #eef0e3; --card: #ffffff; --border: #c9cdbc; --ink: #1e231f; --muted: #5f6656;
    --accent: #1c6b57; --accent-dark: #123f33; --accent-soft: #e5f2ee;
    --good: #3f5636; --good-soft: #dee7d6;
    --warn: #8f5518; --warn-soft: #f2dec4;
    --off: #5f6656; --off-soft: #e3e5d8;
    /* Fixed, deliberately NOT overridden in the dark media query below — found by review: the header
       bar's white text needs a consistently dark fill to read well, but --accent/--accent-dark are
       themselves flipped LIGHT in dark mode (correct for their other job, small accents/links/icons
       on a dark page background) — using them for the header gradient in both themes left dark mode
       at ~2.2-2.8:1 contrast, well under WCAG AA. This brand bar stays visually the same dark teal in
       both themes instead (a colored header doesn't have to invert with the rest of the page). */
    --header-from: #1c6b57;
    --header-to: #123f33;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #10151a; --card: #1a2329; --border: #2b363c; --ink: #edeae0; --muted: #93a099;
      --accent: #4fbfa2; --accent-dark: #2f8b71; --accent-soft: #163a32;
      --good: #7fa36e; --good-soft: #26331f;
      --warn: #e0954b; --warn-soft: #3a2814;
      --off: #9aa090; --off-soft: #2a2e26;
    }
  }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--ink);
    margin: 0;
    line-height: 1.45;
  }
  .mono { font-family: ui-monospace, "SF Mono", Menlo, monospace; }
  header {
    background: linear-gradient(180deg, var(--header-from) 0%, var(--header-to) 130%);
    color: #fff;
    padding: 1em;
  }
  .header-inner {
    max-width: 64em; margin: 0 auto;
    display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 0.5em;
  }
  .page-inner { max-width: 64em; margin: 0 auto; padding: 1.2em 1em 3em; }
  h1 { margin: 0; font-size: 1.4em; letter-spacing: 0.02em; }
  h2 { margin: 0 0 0.7em; font-size: 1em; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
  #node-label { font-size: 0.85em; opacity: 0.85; }
  .pill { display: inline-flex; align-items: center; gap: 0.4em; padding: 0.25em 0.7em; border-radius: 999px; font-size: 0.82em; font-weight: 600; }
  .pill.good { background: var(--good-soft); color: var(--good); }
  .pill.warn { background: var(--warn-soft); color: var(--warn); }
  .pill.off { background: var(--off-soft); color: var(--off); }
  .dot { width: 0.55em; height: 0.55em; border-radius: 50%; background: currentColor; flex: none; }
  /* Inside the colored header bar, the soft light-on-light pill above would lose all contrast — a
     translucent-white treatment instead, dot color still carrying the good/off distinction (mirrors
     mirror-portal/app/globals.css's own .role-pill, adapted here for a status dot instead of text). */
  header .pill { background: rgba(255, 255, 255, 0.18); color: #fff; }
  header .pill.good .dot { background: #8fe0bd; }
  header .pill.off .dot { background: #f2b3ab; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(9.5em, 1fr)); gap: 0.7em; margin-bottom: 1.4em; }
  .stat { background: var(--card); border: 1px solid var(--border); border-radius: 0.6em; padding: 0.8em 1em; }
  .stat .v { font-size: 1.5em; font-weight: 700; }
  .stat .l { font-size: 0.78em; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; }
  .panels { display: grid; grid-template-columns: 1fr 1fr; gap: 1em; margin-bottom: 1em; }
  @media (max-width: 44em) { .panels { grid-template-columns: 1fr; } }
  .panel { background: var(--card); border: 1px solid var(--border); border-radius: 0.6em; padding: 1em; }
  .panel ul { list-style: none; margin: 0; padding: 0; }
  .panel li { padding: 0.55em 0; border-top: 1px solid var(--border); }
  .panel li:first-child { border-top: none; padding-top: 0; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 0.6em; }
  .row-title { display: flex; align-items: center; gap: 0.5em; min-width: 0; }
  .row-title span.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .muted { color: var(--muted); font-size: 0.85em; }
  .tags { display: flex; gap: 0.3em; flex-wrap: wrap; margin-top: 0.3em; }
  .tag { font-size: 0.72em; background: var(--bg); border: 1px solid var(--border); border-radius: 0.3em; padding: 0.05em 0.4em; color: var(--muted); }
  .empty { color: var(--muted); font-style: italic; padding: 0.4em 0; }
  #search-input { width: 100%; font: inherit; padding: 0.55em 0.7em; border-radius: 0.5em; border: 1px solid var(--border); background: var(--bg); color: var(--ink); margin-bottom: 0.8em; }
  #content-panel { margin-bottom: 1em; }
  /* Niente più bordo accentato: era pensato per farlo risaltare in cima alla pagina (stato
     Operational), prima che si spostasse qui dentro "Configurazione" — dove ogni pannello ha
     lo stesso peso visivo, nessuno "urgente" più di un altro (voce #117). */
  #pairing-panel { margin-bottom: 1em; }
  #pairing-panel .pairing-body { display: flex; gap: 1.4em; flex-wrap: wrap; align-items: flex-start; }
  #pairing-panel .pairing-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(11em, 1fr)); gap: 1em; flex: 1; min-width: 12em; }
  #pairing-panel .k { font-size: 0.78em; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; margin-bottom: 0.25em; }
  #pairing-panel .v { font-size: 1.35em; font-weight: 700; font-family: ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.02em; }
  #pairing-panel p { margin: 0.8em 0 0; font-size: 0.85em; color: var(--muted); }
  #pairing-qr { width: 9em; height: 9em; border-radius: 0.5em; background: #fff; padding: 0.5em; flex: none; }
  /* Separazione Operational/Configuration (docs/ux-ui-design-system.md §11, "Non mischiare
     continuamente configurazione e operatività"): un'intestazione di sola lettura (mai un pannello a
     sé, non ha azioni proprie) che segna dove inizia il blocco "configurazione" della pagina — stesso
     trattamento tipografico di ogni <h2> di pannello, ma fuori da ogni .panel e con un margine/bordo
     sopra per marcare visivamente il confine. */
  /* Solo le proprietà che un <h2> normale non ha già (margine/bordo di separazione) — font-size,
     text-transform, letter-spacing e color sono già quelli della regola "h2" sopra, dato che questa
     classe è sempre applicata a un <h2>: ripeterli qui li farebbe solo divergere in futuro se uno dei
     due viene cambiato senza l'altro. */
  .section-divider { margin: 1.6em 0 0.8em; padding-top: 1.2em; border-top: 1px solid var(--border); }
  #identity-panel { margin-bottom: 1em; }
  .identity-list { display: flex; flex-direction: column; gap: 0.6em; margin: 0; }
  .identity-list > div { display: flex; align-items: baseline; justify-content: space-between; gap: 1em; }
  .identity-list dt { margin: 0; color: var(--muted); font-size: 0.85em; }
  .identity-list dd { margin: 0; text-align: right; font-size: 0.9em; overflow-wrap: anywhere; }
  @media (max-width: 26em) {
    /* Narrow phones only — the connected-pill's own text ("Connesso"/"Non connesso") wraps
       awkwardly next to the h1 at very small widths without this, since header's flex-wrap alone
       still tries to fit both on one line before giving up. */
    .header-inner { flex-direction: column; align-items: flex-start; }
  }
</style>
</head>
<body>
<header>
  <div class="header-inner">
    <div>
      <h1>ARALD</h1>
      <div id="node-label" class="mono"></div>
    </div>
    <span id="connected-pill" class="pill off"><span class="dot"></span><span>...</span></span>
  </div>
</header>

<div class="page-inner">

<div id="stats" class="stats"></div>

<div class="panels">
  <section class="panel">
    <h2>Vicini connessi</h2>
    <ul id="peers"></ul>
  </section>
  <section class="panel">
    <h2>Servizi conosciuti</h2>
    <ul id="services"></ul>
  </section>
</div>

<section class="panel" id="content-panel">
  <h2>Contenuti</h2>
  <form id="search-form">
    <input id="search-input" type="text" placeholder="Cerca per nome..." autocomplete="off">
  </form>
  <ul id="content"></ul>
</section>

<!-- Separazione Operational/Configuration (docs/ux-ui-design-system.md §11) — tutto sopra questo
     punto è "cosa sta succedendo ora" (stato, vicini, servizi, contenuti raggiungibili), sempre
     aggiornato ogni 5s da refreshAll(). Tutto sotto è configurazione tecnica/identità del nodo,
     statica per l'intera vita di questo processo (mai nel poll periodico, vedi i commenti di
     renderIdentity()/loadPairingInfo() nello script sotto). -->
<h2 class="section-divider">Configurazione</h2>

<!-- Niente riga "Nome rete" qui: coincide quasi sempre con displayName (già nell'header, #node-label)
     e quando il pairing è abilitato è già mostrata, ben più in evidenza, in #pairing-panel subito
     sotto — ripeterla qui sarebbe lo stesso fatto scritto due volte nella stessa sezione (trovato da
     code-review, voce #117). -->
<section class="panel" id="identity-panel">
  <h2>Identità del nodo</h2>
  <dl class="identity-list">
    <div><dt>ID nodo</dt><dd id="identity-node-id" class="mono"></dd></div>
    <div><dt>Classe dispositivo</dt><dd id="identity-device-class"></dd></div>
  </dl>
</section>

<section class="panel" id="pairing-panel" hidden>
  <h2>Collega un telefono</h2>
  <p id="pairing-remote-note" role="note" hidden>Per ragioni di sicurezza la password di rete e il QR si vedono solo da questa pagina aperta sul computer del nodo stesso (non da un altro dispositivo della rete). Se il nodo non ha uno schermo, la password è sul cartello del Box o nel terminale; per mostrarla anche sulla rete (meno sicuro) avvia il nodo con <code>--pairing-on-lan true</code>.</p>
  <div class="pairing-body" id="pairing-values">
    <img id="pairing-qr" alt="QR di pairing" hidden>
    <div class="pairing-grid">
      <div>
        <div class="k">Nome rete</div>
        <div class="v" id="pairing-name"></div>
      </div>
      <div>
        <div class="k">Password</div>
        <div class="v mono" id="pairing-password"></div>
      </div>
    </div>
  </div>
  <p>Apri l'app ARALD sul telefono, sulla stessa rete Wi-Fi, e inquadra il QR — oppure inserisci questi dati a mano.</p>
</section>

</div>

<script>
function timeAgo(ms) {
  var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "adesso";
  var m = Math.round(s / 60);
  if (m < 60) return "da " + m + " min";
  var h = Math.round(m / 60);
  if (h < 24) return "da " + h + " h";
  return "da " + Math.round(h / 24) + " g";
}

function formatBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return Math.round(n / 1024) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}

var TRUST_LABELS = {
  UNKNOWN: "Sconosciuto",
  SEEN: "Visto",
  VERIFIED: "Verificato",
  TRUSTED: "Fidato",
  ADMIN: "Admin",
};

function el(tag, props, children) {
  var e = document.createElement(tag);
  if (props) for (var k in props) { if (k === "className") e.className = props[k]; else if (k === "textContent") e.textContent = props[k]; }
  if (children) for (var i = 0; i < children.length; i++) e.append(children[i]);
  return e;
}

function renderEmptyIfNeeded(list, items, message) {
  list.textContent = "";
  if (items.length === 0) {
    list.append(el("li", null, [el("div", { className: "empty", textContent: message })]));
    return true;
  }
  return false;
}

function renderStats(s) {
  var stats = document.getElementById("stats");
  stats.textContent = "";
  var entries = [
    ["Vicini", String(s.peers)],
    ["Servizi attivi", String(s.services)],
    ["Contenuto in cache", s.cachedContentPercent + "%"],
    ["Relay", s.relaying ? "attivo" : "fermo"],
    ["Internet", s.internet === "ONLINE" ? "online" : "offline"],
    ["Rete ARALD", s.localNetwork === "ONLINE" ? "online" : "offline"],
  ];
  for (var i = 0; i < entries.length; i++) {
    stats.append(el("div", { className: "stat" }, [
      el("div", { className: "v", textContent: entries[i][1] }),
      el("div", { className: "l", textContent: entries[i][0] }),
    ]));
  }

  var pill = document.getElementById("connected-pill");
  pill.className = "pill " + (s.connected ? "good" : "off");
  pill.querySelector("span:last-child").textContent = s.connected ? "Connesso" : "Non connesso";

  document.getElementById("node-label").textContent = s.displayName + " · " + s.nodeId.slice(0, 12) + "...";

  // Identità del nodo (pannello "Configurazione") — resa una sola volta, mai a ogni giro dei 5s:
  // nodeId/networkName/deviceClass sono fissi per l'intera vita di questo processo, stessa
  // disciplina già applicata a loadPairingInfo() sotto ("mai nel poll periodico, non c'è nulla da
  // aggiornare"). identityRendered evita di ritoccare questo DOM a ogni refreshStatus() inutilmente.
  if (!identityRendered) {
    renderIdentity(s);
    identityRendered = true;
  }
}

var identityRendered = false;

/**
 * Identità/configurazione del nodo (docs/ux-ui-design-system.md §11: "Configuration — ID nodo; rete;
 * ..."). Deliberatamente minimale rispetto all'elenco completo della specifica (radio, impostazioni,
 * aggiornamenti, log): questo prototipo non ha oggi alcuna configurazione modificabile da questa
 * pagina (tutto è impostato via flag CLI una tantum all'avvio, mai cambiabile dal browser — vedi
 * cli.ts) né un meccanismo di log/aggiornamento reale da mostrare — mostrare placeholder per
 * funzionalità inesistenti violerebbe la stessa regola già applicata altrove in questo progetto (mai
 * un'informazione non verificata/non reale presentata come se lo fosse, CLAUDE.md). Solo due fatti
 * statici che /api/status espone già per davvero: ID nodo completo (qui mai troncato, a differenza
 * dell'etichetta nell'header) e classe dispositivo auto-dichiarata (se impostata —
 * NomadNodeOptions.deviceClass, mai mostrata altrove su questa pagina prima d'ora). networkName non è
 * ripetuto qui: coincide quasi sempre con displayName (già nell'header) ed è già mostrato in
 * #pairing-panel quando il pairing è abilitato (vedi il commento HTML sopra a questo pannello).
 */
function renderIdentity(s) {
  document.getElementById("identity-node-id").textContent = s.nodeId;
  document.getElementById("identity-device-class").textContent = s.deviceClass || "—";
}

function renderPeers(peers) {
  var list = document.getElementById("peers");
  if (renderEmptyIfNeeded(list, peers, "Nessun vicino connesso al momento.")) return;
  for (var i = 0; i < peers.length; i++) {
    var p = peers[i];
    list.append(el("li", null, [
      el("div", { className: "row" }, [
        el("div", { className: "row-title" }, [el("span", { className: "name mono", textContent: p.shortLabel })]),
        el("span", { className: "muted", textContent: timeAgo(p.connectedAt) }),
      ]),
      el("div", { className: "tags" }, [el("span", { className: "tag", textContent: TRUST_LABELS[p.trustLevel] || p.trustLevel })]),
    ]));
  }
}

function renderServices(services) {
  var list = document.getElementById("services");
  if (renderEmptyIfNeeded(list, services, "Nessun servizio conosciuto.")) return;
  for (var i = 0; i < services.length; i++) {
    var svc = services[i];
    var pill = el("span", { className: "pill " + (svc.availability ? "good" : "off"), textContent: svc.availability ? "disponibile" : "non disponibile" });
    list.append(el("li", null, [
      el("div", { className: "row" }, [
        el("div", { className: "row-title" }, [el("span", { className: "name mono", textContent: svc.serviceId })]),
        pill,
      ]),
      el("div", { className: "muted", textContent: (svc.isLocal ? "Offerto da questo nodo" : "Offerto da " + svc.providerLabel) + " · v" + svc.version }),
      el("div", { className: "tags" }, (Array.isArray(svc.capabilities) ? svc.capabilities : []).map(function (c) { return el("span", { className: "tag", textContent: String(c) }); })),
    ]));
  }
}

function renderContent(entries, emptyMessage) {
  var list = document.getElementById("content");
  if (renderEmptyIfNeeded(list, entries, emptyMessage)) return;
  for (var i = 0; i < entries.length; i++) {
    var c = entries[i];
    var pill = el("span", { className: "pill " + (c.availableLocally ? "good" : "warn"), textContent: c.availableLocally ? "in cache" : "remoto" });
    list.append(el("li", null, [
      el("div", { className: "row" }, [
        el("div", { className: "row-title" }, [el("span", { className: "name", textContent: c.name })]),
        pill,
      ]),
      el("div", { className: "muted", textContent: c.mimeType + " · " + formatBytes(c.size) + (c.availableThrough ? " · " + c.availableThrough : "") }),
    ]));
  }
}

async function fetchJson(path) {
  var res = await fetch(path);
  return res.json();
}

async function refreshStatus() {
  renderStats(await fetchJson("/api/status"));
}

async function refreshPeers() {
  renderPeers(await fetchJson("/api/peers"));
}

async function refreshServices() {
  renderServices(await fetchJson("/api/services"));
}

// Bumped on every refreshContent() call and captured per-call, so a response for a since-superseded
// query (e.g. the periodic 5s poll firing while a debounced keystroke fetch is still in flight, or
// two keystrokes racing each other) can never overwrite a newer render — only the response matching
// the *latest* request is ever applied.
var contentRequestId = 0;

async function refreshContent() {
  var requestId = ++contentRequestId;
  var q = document.getElementById("search-input").value.trim();
  var entries, emptyMessage;
  if (q.length === 0) {
    entries = await fetchJson("/api/content");
    emptyMessage = "Nessun contenuto conosciuto ancora.";
  } else {
    entries = await fetchJson("/api/search?q=" + encodeURIComponent(q));
    emptyMessage = "Nessun risultato per \\"" + q + "\\".";
  }
  if (requestId !== contentRequestId) return; // superseded by a newer request while this one was in flight
  renderContent(entries, emptyMessage);
}

var searchDebounce;
document.getElementById("search-input").addEventListener("input", function () {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(refreshContent, 250);
});
document.getElementById("search-form").addEventListener("submit", function (event) {
  event.preventDefault();
  clearTimeout(searchDebounce);
  refreshContent();
});

function refreshAll() {
  refreshStatus();
  refreshPeers();
  refreshServices();
  refreshContent();
}

// Fetched once, not on the 5s poll — the network name/password never change for the lifetime of
// this server process (cli.ts generates a fresh one only on restart), so there's nothing to refresh.
async function loadPairingInfo() {
  var res = await fetch("/api/pairing");
  if (res.status === 403) {
    // pairing abilitato ma riservato alla macchina del nodo (voce #144): un avviso al posto di nome/password/QR
    document.getElementById("pairing-values").hidden = true;
    document.getElementById("pairing-remote-note").hidden = false;
    document.getElementById("pairing-panel").hidden = false;
    return;
  }
  if (!res.ok) return; // pairing not enabled on this node — panel stays hidden
  var info = await res.json();
  document.getElementById("pairing-name").textContent = info.networkName;
  document.getElementById("pairing-password").textContent = info.networkPassword;
  var qr = document.getElementById("pairing-qr");
  if (info.qrDataUri) {
    qr.src = info.qrDataUri; // data: URI set via .src, never innerHTML — see mobile app's own textContent-only discipline
    qr.hidden = false;
  }
  document.getElementById("pairing-panel").hidden = false;
}

refreshAll();
loadPairingInfo();
setInterval(refreshAll, 5000);
</script>
</body>
</html>
`;

/**
 * Pagina di benvenuto per il primo avvio di un ARALD Box/Portable (`docs/next-steps.md`, ultimo
 * punto dello sprint UX/UI finale, dopo la voce #117): aperta automaticamente dal browser al posto
 * della dashboard ordinaria solo sul genuino primo avvio (`cli.ts`'s `portableFirstRun` — mai per un
 * riavvio di un'installazione già configurata). Un solo scopo, nessuna navigazione propria: mostrare
 * subito il QR di pairing in grande, invece che una dashboard operativa (stats/vicini/servizi) senza
 * ancora nulla da mostrare — un Box appena acceso non ha peer né servizi, quella pagina sarebbe vuota
 * esattamente nel momento in cui l'utente ha più bisogno di capire "cosa faccio adesso".
 *
 * Deliberatamente NON un wizard multi-passo: un'unica schermata con il QR e un link "Vai alla
 * dashboard" verso "/" — lo stesso ambito già descritto in `docs/next-steps.md` ("pagina di
 * benvenuto con QR", non una sequenza di passi). Riusa `GET /api/pairing` (stesso endpoint, stesso
 * schema `PairingInfo` di `loadPairingInfo()` sopra) invece di un endpoint dedicato — nessun nuovo
 * stato lato server, nessun flag `WebUiOptions` in più: questa route è sempre raggiungibile, come
 * ogni altra pagina di questo server, l'apertura automatica al primo avvio è l'unica cosa "nuova" e
 * vive interamente in `cli.ts`. Se il pairing non è configurato su questo nodo (improbabile per un
 * vero Box/Portable, dove `--portable` imposta sempre `--allow-service-calls`/una password di rete —
 * ma questa route non lo presume, è raggiungibile anche su un nodo di sviluppo qualunque) mostra un
 * messaggio onesto invece di un QR vuoto o rotto.
 *
 * Token di colore e le classi `.panel`/`.pairing-body`/`.pairing-grid`/`.k`/`.v`/`.muted` duplicati
 * da `PAGE_HTML` sopra piuttosto che condivisi: stessa scelta architetturale già presa per questo
 * file verso `mirror-portal/app/globals.css` (pagine "sorelle", stessi valori, nessun meccanismo di
 * condivisione CSS tra loro) — qui applicata tra due pagine dello stesso file invece che tra due
 * progetti, per lo stesso motivo (questo server scrive HTML a mano, senza un bundler che renderebbe
 * l'estrazione gratuita).
 */
const WELCOME_PAGE_HTML = `<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8">
<title>ARALD — Benvenuto</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root {
    color-scheme: light dark;
    --bg: #eef0e3; --card: #ffffff; --border: #c9cdbc; --ink: #1e231f; --muted: #5f6656;
    --accent: #1c6b57; --accent-dark: #123f33;
    --header-from: #1c6b57; --header-to: #123f33;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #10151a; --card: #1a2329; --border: #2b363c; --ink: #edeae0; --muted: #93a099;
      --accent: #4fbfa2; --accent-dark: #2f8b71;
    }
  }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--ink);
    margin: 0; line-height: 1.45;
  }
  .mono { font-family: ui-monospace, "SF Mono", Menlo, monospace; }
  header {
    background: linear-gradient(180deg, var(--header-from) 0%, var(--header-to) 130%);
    color: #fff; padding: 1.4em 1em;
  }
  .header-inner { max-width: 32em; margin: 0 auto; text-align: center; }
  h1 { margin: 0; font-size: 1.6em; letter-spacing: 0.02em; }
  .welcome-tagline { margin-top: 0.3em; opacity: 0.9; font-size: 1em; }
  .welcome-inner { max-width: 32em; margin: 0 auto; padding: 1.6em 1em 3em; }
  .panel { background: var(--card); border: 1px solid var(--border); border-radius: 0.6em; padding: 1.2em; }
  h2 { margin: 0 0 0.5em; font-size: 1em; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
  .welcome-intro { margin: 0 0 1.2em; font-size: 0.92em; color: var(--muted); }
  .pairing-body { display: flex; gap: 1.4em; flex-wrap: wrap; align-items: center; justify-content: center; }
  .pairing-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10em, 1fr)); gap: 1em; flex: 1; min-width: 11em; }
  .k { font-size: 0.78em; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; margin-bottom: 0.25em; }
  .v { font-size: 1.35em; font-weight: 700; font-family: ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.02em; }
  /* Più grande della sua controparte in PAGE_HTML (9em): qui è l'unico contenuto della pagina, non
     un pannello fra tanti — il focus assoluto di questa schermata. */
  #welcome-qr { width: 12em; height: 12em; border-radius: 0.5em; background: #fff; padding: 0.6em; flex: none; }
  .muted { color: var(--muted); font-size: 0.9em; }
  .welcome-continue {
    display: inline-block; margin-top: 1.4em; color: var(--accent-dark); font-weight: 600;
    text-decoration: none; font-size: 0.95em;
  }
  .welcome-continue:hover { text-decoration: underline; }
  @media (prefers-color-scheme: dark) { .welcome-continue { color: var(--accent); } }
</style>
</head>
<body>
<header>
  <div class="header-inner">
    <h1>ARALD</h1>
    <div class="welcome-tagline">Il tuo Box è pronto.</div>
  </div>
</header>

<div class="welcome-inner">
  <section class="panel">
    <h2>Collega un telefono</h2>
    <p class="welcome-intro">Apri l'app ARALD sul telefono, sulla stessa rete Wi-Fi, e inquadra questo codice — oppure inserisci questi dati a mano.</p>
    <div id="welcome-pairing-ready" class="pairing-body" hidden>
      <img id="welcome-qr" alt="QR di pairing" hidden>
      <div class="pairing-grid">
        <div><div class="k">Nome rete</div><div class="v" id="welcome-name"></div></div>
        <div><div class="k">Password</div><div class="v mono" id="welcome-password"></div></div>
      </div>
    </div>
    <p id="welcome-pairing-missing" class="muted" hidden>Il pairing non è configurato su questo nodo.</p>
    <p id="welcome-pairing-remote" class="muted" hidden>Il QR e la password si vedono solo da questa pagina aperta sul computer del nodo stesso. Aprila da lì, oppure leggi la password sul cartello del Box o nel terminale.</p>
  </section>
  <a class="welcome-continue" href="/">Vai alla dashboard &rarr;</a>
</div>

<script>
// Stesso schema di loadPairingInfo() in PAGE_HTML — chiamata una sola volta, nessun poll: questa
// pagina si vede una volta per installazione, nulla qui cambia mentre resta aperta.
(async function loadWelcomePairing() {
  var res = await fetch("/api/pairing");
  if (res.status === 403) {
    document.getElementById("welcome-pairing-remote").hidden = false;
    return;
  }
  if (!res.ok) {
    document.getElementById("welcome-pairing-missing").hidden = false;
    return;
  }
  var info = await res.json();
  document.getElementById("welcome-name").textContent = info.networkName;
  document.getElementById("welcome-password").textContent = info.networkPassword;
  var qr = document.getElementById("welcome-qr");
  if (info.qrDataUri) {
    qr.src = info.qrDataUri; // data: URI via .src, mai innerHTML — stessa disciplina di PAGE_HTML
    qr.hidden = false;
  }
  document.getElementById("welcome-pairing-ready").hidden = false;
})();
</script>
</body>
</html>
`;

/**
 * Local status/search web interface (spec §59): "l'utente non deve essere
 * costretto a capire il routing" — a human-readable dashboard over data
 * this node already tracks (peers, known services, cached-content ratio)
 * plus content browsing/search. Loopback-bound by default (see
 * `WebUiOptions`) and, for every endpoint except one, strictly read-only —
 * this is a status page, not a general admin API. The one exception is
 * `POST /api/call` (`handleCall()` below), added for the mobile client
 * (`docs/next-steps.md` Opzione H) so a phone can invoke a service like
 * `service://ai`: off unless `allowServiceCalls` is explicitly set, and
 * gated by its own network password even when it is, regardless of
 * whether `host` is loopback or a LAN address — see `docs/security.md`.
 * `GET /api/pairing` (`handlePairing()` below) shows that same network
 * name/password back for a human to read, deliberately without requiring
 * the password itself.
 */
/** Richiesta del browser fatta dalla pagina del nodo stessa: nessun segnale cross-site e Host letterale (IP, localhost, .local). */
function isSameOriginLocalRequest(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none") return false;
  const host = (req.headers.host ?? "").toLowerCase();
  const origin = req.headers.origin;
  if (typeof origin === "string") {
    try {
      if (new URL(origin).host.toLowerCase() !== host) return false;
    } catch {
      return false;
    }
  }
  const name = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.replace(/:\d+$/, "");
  return name === "localhost" || name.endsWith(".local") || /^[\d.]+$/.test(name) || name.includes(":");
}

export class WebUiServer {
  private readonly node: NomadNode;
  private readonly internetStatus: () => "ONLINE" | "OFFLINE";
  private readonly allowServiceCalls: boolean;
  private readonly exposeLocationRegistry: boolean;
  private readonly exposeRelayRegistry: boolean;
  private readonly exposeEmergencyBeacons: boolean;
  private readonly exposePositionTracks: boolean;
  private readonly trackerController: TrackerController | undefined;
  private readonly trackerToken: string | undefined;
  private readonly allowRemoteContentIngest: boolean;
  private readonly allowRemoteNodeAppendIngest: boolean;
  private readonly allowRemoteRelayCommandIngest: boolean;
  private readonly allowRemoteExternalDeliveryIngest: boolean;
  private readonly networkName: string | undefined;
  private readonly networkPassword: string | undefined;
  private readonly authThrottle: AuthFailureThrottle | undefined;
  /** Contatore separato per il token del tracker: `authorize()` azzera quello della password a ogni successo, quindi i token sbagliati non si accumulerebbero mai lì. */
  private readonly trackerThrottle: AuthFailureThrottle | undefined;
  private readonly pairingOnLan: boolean;
  private readonly machineAddresses: () => Set<string>;
  private readonly publicHost: string | undefined;
  private readonly mapTiles: MbtilesReader | undefined;
  private readonly mapTileRateLimitState = new BoundedFifoMap<string, { windowStart: number; count: number }>({
    maxSize: MAX_TRACKED_MAP_TILE_RATE_LIMIT_IPS,
  });
  // awaitDeliveryStatus()'s own state — see that method's doc comment. One shared pair of `this.node`
  // listeners for the whole server lifetime (attached lazily, `ensureDeliveryStatusListeners()`)
  // instead of one pair per in-flight send: a burst of concurrent sends used to push past Node's
  // default EventEmitter maxListeners (10) and print MaxListenersExceededWarning (found by review).
  private deliveryStatusListenersAttached = false;
  private readonly deliveryStatusWaiters = new Map<string, (status: "sent" | "queued") => void>();
  /**
   * `POST /api/drops` con `idempotencyKey`: il drop già pubblicato per quella chiave, così un
   * ritentativo del client (risposta persa, coda sul telefono) non pubblica un duplicato. Solo in
   * memoria e limitata: un riavvio del nodo la azzera (il duplicato resterebbe possibile solo se la
   * richiesta originale e il suo ritentativo sono separati da un riavvio).
   */
  private readonly dropsByIdempotencyKey = new BoundedFifoMap<string, { drop: { expiresAt?: number }; fingerprint: string }>({ maxSize: 512 });
  private readonly recentDeliveryStatuses = new BoundedFifoMap<string, "sent" | "queued">({ maxSize: 200 });
  private cachedPairingInfo: PairingInfo | undefined;
  private readonly httpServer: LoopbackHttpServer;

  constructor(node: NomadNode, options: WebUiOptions = {}) {
    this.node = node;
    this.internetStatus = options.internetStatus ?? (() => "OFFLINE");
    this.allowServiceCalls = options.allowServiceCalls ?? false;
    if (this.allowServiceCalls && !options.networkPassword) {
      throw new Error("WebUiServer: allowServiceCalls requires a networkPassword");
    }
    this.networkName = this.allowServiceCalls ? (options.networkName ?? node.displayName) : undefined;
    this.networkPassword = options.networkPassword;
    this.pairingOnLan = options.pairingOnLan ?? false;
    this.machineAddresses = options.machineAddresses ?? machineAddresses;
    this.authThrottle = options.authThrottle === false ? undefined : new AuthFailureThrottle({ localAddresses: this.machineAddresses, ...(options.authThrottle ?? {}) });
    this.trackerThrottle = options.authThrottle === false ? undefined : new AuthFailureThrottle({ localAddresses: this.machineAddresses, ...(options.authThrottle ?? {}) });
    this.exposeLocationRegistry = options.exposeLocationRegistry ?? false;
    if (this.exposeLocationRegistry && !options.networkPassword) {
      throw new Error("WebUiServer: exposeLocationRegistry requires a networkPassword");
    }
    this.exposeRelayRegistry = options.exposeRelayRegistry ?? false;
    if (this.exposeRelayRegistry && !options.networkPassword) {
      throw new Error("WebUiServer: exposeRelayRegistry requires a networkPassword");
    }
    this.exposeEmergencyBeacons = options.exposeEmergencyBeacons ?? false;
    if (this.exposeEmergencyBeacons && !options.networkPassword) {
      throw new Error("WebUiServer: exposeEmergencyBeacons requires a networkPassword");
    }
    this.exposePositionTracks = options.exposePositionTracks ?? false;
    if (this.exposePositionTracks && !options.networkPassword) {
      throw new Error("WebUiServer: exposePositionTracks requires a networkPassword");
    }
    this.trackerController = options.trackerController;
    this.trackerToken = options.trackerToken;
    if (this.trackerController && !options.networkPassword) {
      throw new Error("WebUiServer: trackerController requires a networkPassword");
    }
    if (this.trackerController && (typeof this.trackerToken !== "string" || this.trackerToken.length < 16)) {
      throw new Error("WebUiServer: trackerController requires a trackerToken of at least 16 characters");
    }
    this.allowRemoteContentIngest = options.allowRemoteContentIngest ?? false;
    if (this.allowRemoteContentIngest && !options.networkPassword) {
      throw new Error("WebUiServer: allowRemoteContentIngest requires a networkPassword");
    }
    this.allowRemoteNodeAppendIngest = options.allowRemoteNodeAppendIngest ?? false;
    if (this.allowRemoteNodeAppendIngest && !options.networkPassword) {
      throw new Error("WebUiServer: allowRemoteNodeAppendIngest requires a networkPassword");
    }
    this.allowRemoteRelayCommandIngest = options.allowRemoteRelayCommandIngest ?? false;
    if (this.allowRemoteRelayCommandIngest && !options.networkPassword) {
      throw new Error("WebUiServer: allowRemoteRelayCommandIngest requires a networkPassword");
    }
    this.allowRemoteExternalDeliveryIngest = options.allowRemoteExternalDeliveryIngest ?? false;
    if (this.allowRemoteExternalDeliveryIngest && !options.networkPassword) {
      throw new Error("WebUiServer: allowRemoteExternalDeliveryIngest requires a networkPassword");
    }
    this.mapTiles = options.mapTiles;
    const boundHost = options.host ?? "127.0.0.1";
    this.publicHost = options.publicHost ?? (WILDCARD_OR_LOOPBACK_HOSTS.has(boundHost) ? detectLanIPv4() : boundHost);
    this.httpServer = new LoopbackHttpServer((req, res) => this.handleRequest(req, res), {
      port: options.port,
      host: options.host,
    });
  }

  /** Actual bound port once started (useful when constructed with port 0, e.g. in tests); the requested port before that. */
  get port(): number {
    return this.httpServer.port;
  }

  async start(): Promise<void> {
    await this.httpServer.start();
  }

  async stop(): Promise<void> {
    this.trackerController?.close();
    await this.httpServer.stop();
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    // A mobile client (docs/next-steps.md Opzione H) is a separate origin from this server (a
    // Capacitor WebView, not a page this server itself served), so its fetch()es are cross-origin
    // and blocked by the browser/WebView's own CORS enforcement unless this response explicitly
    // allows it. This used to be conditional on allowServiceCalls/exposeLocationRegistry/mapTiles —
    // the flags that opt a deployment into "an external client is expected to talk to this" — but
    // GET/POST /api/drops (bacheca, docs/next-steps.md) broke that assumption: unlike every other
    // cross-origin-relevant endpoint before it, it's offered unconditionally on every node, with no
    // opt-in flag of its own (found by review: a node started with none of the three flags — a
    // legitimate shape, e.g. a read-only bulletin node — would otherwise have silently CORS-blocked
    // exactly the always-on Bacheca panel the mobile app shows on every gateway, the same bug class
    // already found and fixed twice before for exposeLocationRegistry and mapTiles when *they* were
    // added). Since there is now always at least one endpoint meant to be reachable cross-origin,
    // the header is unconditional — applied uniformly up front (every response, including 404s)
    // instead of sprinkled through each branch below.
    res.setHeader("Access-Control-Allow-Origin", "*");

    if (req.method === "OPTIONS") {
      // A cross-origin GET/POST with a custom `Authorization` header and (for POST) a JSON
      // Content-Type is a "non-simple" request, so a real browser/WebView sends this preflight
      // first — unconditional for the same reason the header above is, now that at least one
      // cross-origin-relevant endpoint is always reachable.
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Tracker-Token",
        "Access-Control-Max-Age": "600",
      });
      res.end();
      return;
    }

    if (req.method === "POST") {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/api/call") {
        void this.handleCall(req, res);
        return;
      }
      if (url.pathname === "/api/messages") {
        void this.handleSendMessage(req, res);
        return;
      }
      if (url.pathname === "/api/channel-messages") {
        void this.handleSendChannelMessage(req, res);
        return;
      }
      if (url.pathname === "/api/drops") {
        void this.handleCreateDrop(req, res);
        return;
      }
      if (url.pathname === "/api/node-append") {
        void this.handleSendNodeAppend(req, res);
        return;
      }
      if (url.pathname === "/api/groups") {
        void this.handleCreateGroup(req, res);
        return;
      }
      if (url.pathname === "/api/group-messages") {
        void this.handleSendGroupMessage(req, res);
        return;
      }
      if (url.pathname === "/api/location-report") {
        void this.handleShareLocation(req, res);
        return;
      }
      if (url.pathname === "/api/relays") {
        void this.handleRegisterRelay(req, res);
        return;
      }
      if (url.pathname === "/api/relay-command") {
        void this.handleSendRelayCommand(req, res);
        return;
      }
      if (url.pathname === "/api/tracker") {
        void this.handlePostTracker(req, res);
        return;
      }
      if (url.pathname === "/api/emergency-beacons") {
        void this.handlePostEmergencyBeacon(req, res);
        return;
      }
      if (url.pathname === "/api/discover-peer") {
        void this.handleDiscoverPeer(req, res);
        return;
      }
      if (url.pathname === "/api/external-delivery") {
        void this.handleSendExternalDelivery(req, res);
        return;
      }
      if (url.pathname === "/api/ingest-signed-content") {
        void this.handleIngestSignedContent(req, res);
        return;
      }
      if (url.pathname === "/api/ingest-node-append") {
        void this.handleIngestNodeAppend(req, res);
        return;
      }
      if (url.pathname === "/api/ingest-relay-command") {
        void this.handleIngestRelayCommand(req, res);
        return;
      }
      if (url.pathname === "/api/ingest-external-delivery") {
        void this.handleIngestExternalDelivery(req, res);
        return;
      }
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    // req.method is provably GET or HEAD by this point — both earlier branches (POST, everything
    // else) already returned — so req.url can be trusted directly, no fallback-to-"/" ternary needed.
    const url = new URL(req.url ?? "/", "http://localhost");

    // Captive-portal auto-redirect: once this node's own Wi-Fi access point resolves every DNS name
    // to itself (dnsmasq wildcard config, docs/guida-hardware-rifugio.md — outside this npm
    // workspace, OS-level setup), a phone that just joined the network still requests these exact
    // well-known paths, on whatever hostname each OS itself picked (never this node's real address —
    // matched on `url.pathname` alone, never `Host`, for exactly that reason) to decide whether to
    // show its own "Sign in to network" popup. Answering with anything other than what each OS
    // expects as "already online" (Apple/Android/Windows/Firefox each expect different exact
    // content — see CAPTIVE_PORTAL_PROBE_PATHS's own doc comment) makes it conclude there's a
    // captive portal and open a browser on its own, pointed at Location — this node's own dashboard.
    // GET only: every OS's real probe is a GET; matching HEAD too would just be surface no real
    // client exercises. Always active, no new WebUiOptions flag: a fixed redirect on a handful of
    // paths no other route uses has no security implication worth gating (unlike allowServiceCalls).
    if (req.method === "GET" && CAPTIVE_PORTAL_PROBE_PATHS.has(url.pathname)) {
      res.writeHead(302, { Location: "/" });
      res.end();
      return;
    }

    if (url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(PAGE_HTML) });
      res.end(PAGE_HTML);
      return;
    }

    // Sempre raggiungibile (nessun flag `WebUiOptions`, come ogni altra pagina qui) — solo cli.ts
    // decide di aprirla automaticamente al posto di "/" al primo avvio di un Box/Portable. Vedi il
    // doc comment di WELCOME_PAGE_HTML sopra.
    if (url.pathname === "/welcome") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(WELCOME_PAGE_HTML) });
      res.end(WELCOME_PAGE_HTML);
      return;
    }

    if (url.pathname === "/api/status") {
      sendJson(res, 200, buildStatus(this.node, this.internetStatus, this.networkName));
      return;
    }

    if (url.pathname === "/api/pairing") {
      this.handlePairing(req, res);
      return;
    }

    if (url.pathname === "/api/peers") {
      sendJson(res, 200, buildPeers(this.node));
      return;
    }

    if (url.pathname === "/api/services") {
      sendJson(res, 200, buildServices(this.node));
      return;
    }

    if (url.pathname === "/api/content") {
      sendJson(res, 200, buildContentList(this.node));
      return;
    }

    if (url.pathname === "/api/search") {
      sendJson(res, 200, buildSearchResults(this.node, url.searchParams.get("q") ?? ""));
      return;
    }

    if (url.pathname === "/api/messages") {
      this.handleGetMessages(req, res, url);
      return;
    }

    if (url.pathname === "/api/channels") {
      sendJson(res, 200, buildChannelList(this.node));
      return;
    }

    if (url.pathname === "/api/channel-messages") {
      this.handleGetChannelMessages(res, url);
      return;
    }

    if (url.pathname === "/api/drops") {
      sendJson(res, 200, this.node.drops.list());
      return;
    }

    if (url.pathname === "/api/node-appends") {
      sendJson(res, 200, this.node.nodeAppends.list());
      return;
    }

    if (url.pathname === "/api/external-delivery-destinations") {
      sendJson(res, 200, this.node.externalDeliveryDirectory.list());
      return;
    }

    if (url.pathname === "/api/discovery-directory") {
      void this.handleGetDiscoveryDirectory(res);
      return;
    }

    if (url.pathname === "/api/groups") {
      this.handleGetGroups(req, res);
      return;
    }

    if (url.pathname === "/api/group-messages") {
      this.handleGetGroupMessages(req, res, url);
      return;
    }

    if (url.pathname === "/api/location-registry") {
      this.handleGetLocationRegistry(req, res);
      return;
    }

    if (url.pathname === "/api/relays") {
      this.handleGetRelayRegistry(req, res);
      return;
    }

    if (url.pathname === "/api/position-tracks") {
      this.handleGetPositionTracks(req, res);
      return;
    }

    if (url.pathname === "/api/tracker") {
      this.handleGetTracker(req, res);
      return;
    }

    if (url.pathname === "/api/emergency-beacons") {
      this.handleGetEmergencyBeacons(req, res);
      return;
    }

    if (url.pathname === "/api/map-info") {
      this.handleGetMapInfo(res);
      return;
    }

    if (url.pathname.startsWith("/api/map-tiles/")) {
      this.handleGetMapTile(req, res, url.pathname);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  }

  /**
   * `GET /api/pairing` — the "network name" and "network password" a human
   * standing at this node's own screen can read off and relay to whoever
   * is setting up the mobile app, the same way a Wi-Fi password is often
   * shared out loud or read off a router sticker rather than only ever
   * available to whoever has terminal access to the machine (`cli.ts`
   * still prints both to the console too). Unauthenticated — requiring
   * the password to read the password would be circular — but, since
   * docs/security.md voce #144, **only answered to a request coming from
   * this node's own machine** (`403` otherwise, unless `pairingOnLan`):
   * before that anyone who could reach this LAN-bound server could read
   * the password, so it protected nothing on the LAN. 404s when pairing
   * isn't enabled, same posture as `handleCall()` below.
   *
   * Also includes `address`/`qrDataUri` when a public host could be
   * resolved (`WebUiOptions.publicHost`, explicit or auto-detected) — the
   * QR encodes the full pairing URI (address + name + password) so the
   * mobile app's camera scanner never needs any of the three typed
   * manually, not even the one-time address. Silently omitted (not an
   * error) when no public host is known, or when the pairing URI happens
   * to exceed the QR encoder's capacity (`node/src/qrcode.ts`, an
   * operator-chosen `--network-name` would have to be extremely long) —
   * the text fields above still work either way, this is additive.
   */
  private handlePairing(req: IncomingMessage, res: ServerResponse): void {
    // Checks `=== undefined` rather than falsiness for networkName specifically — the constructor
    // only ever leaves it undefined when allowServiceCalls is false (see constructor), so an
    // operator-chosen empty-string display name would otherwise be misread as "pairing not
    // configured" and make this 404 even though handleCall() (whose guard doesn't touch
    // networkName at all) is fully working, an inconsistency between the two endpoints' notion of
    // "is pairing enabled".
    if (!this.allowServiceCalls || this.networkName === undefined || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    // La password (e il QR che la contiene) solo a chi è sulla macchina del nodo (voce #144), salvo `pairingOnLan`:
    // controllato DOPO il 404 di «pairing non abilitato», così un visitatore remoto non impara nulla di più di prima
    // sul fatto che il pairing esista, tranne che è riservato.
    if (!this.pairingOnLan && (looksForwarded(req.headers) || !isThisMachine(req.socket.remoteAddress, this.machineAddresses))) {
      sendJson(res, 403, { error: "pairing info is shown only on this node's own machine", reason: "local-only" });
      return;
    }
    // Mai a una pagina di un altro sito: il CORS «*» (necessario ad altri endpoint) qui non vale, e una richiesta
    // cross-site dal browser del PC del nodo (o con Host non locale, DNS rebinding) viene rifiutata. La pagina
    // del nodo stessa chiama questo endpoint same-origin, senza Origin.
    res.removeHeader("Access-Control-Allow-Origin");
    if (!this.pairingOnLan && !isSameOriginLocalRequest(req)) {
      sendJson(res, 403, { error: "pairing info is not available to cross-site requests", reason: "local-only" });
      return;
    }
    // Memoized — networkName/networkPassword/publicHost/port are all fixed for the server's
    // lifetime once start() resolves (see the class doc comment), so recomputing this on every
    // request would just redo the same QR encode (8-mask trial + Reed-Solomon over every block)
    // for an answer that can never change, the one endpoint here plausible enough to be hit
    // repeatedly (a phone re-checking pairing info, a script polling it) to make that worth caching.
    if (!this.cachedPairingInfo) {
      const info: PairingInfo = { networkName: this.networkName, networkPassword: this.networkPassword };
      if (this.publicHost) {
        const address = `${this.publicHost}:${this.port}`;
        info.address = address;
        const uri = buildPairingUri(address, this.networkName, this.networkPassword);
        const qr = encodeQr(uri);
        if (qr) {
          const svg = qrToSvg(qr, { moduleSize: 6, margin: 4 });
          info.qrDataUri = `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
        }
      }
      this.cachedPairingInfo = info;
    }
    const onThisMachine = !looksForwarded(req.headers) && isThisMachine(req.socket.remoteAddress, this.machineAddresses) && isSameOriginLocalRequest(req);
    sendJson(res, 200, this.trackerToken && onThisMachine ? { ...this.cachedPairingInfo, trackerToken: this.trackerToken } : this.cachedPairingInfo);
  }

  /** Il token del tracker nell'header `X-Tracker-Token`, confrontato a tempo costante. Non risponde: chi chiama decide. */
  private hasValidTrackerToken(req: IncomingMessage): boolean {
    const presented = req.headers["x-tracker-token"];
    return typeof presented === "string" && this.trackerToken !== undefined && timingSafeStringEqual(presented, this.trackerToken);
  }

  /** Come `authorize()` ma per il token del tracker: un token sbagliato conta come tentativo fallito nello stesso limite per indirizzo. */
  private authorizeTracker(req: IncomingMessage, res: ServerResponse): boolean {
    const presented = typeof req.headers["x-tracker-token"] === "string";
    if (this.trackerThrottle && presented) {
      const wait = this.trackerThrottle.lockedForSeconds(req.socket.remoteAddress);
      if (wait > 0) {
        res.setHeader("Retry-After", String(wait));
        sendJson(res, 429, { error: "too many failed attempts, try again later", reason: "tracker-token-throttled" });
        return false;
      }
    }
    if (this.hasValidTrackerToken(req)) {
      if (presented) this.trackerThrottle?.recordSuccess(req.socket.remoteAddress);
      return true;
    }
    if (presented) this.trackerThrottle?.recordFailure(req.socket.remoteAddress);
    sendJson(res, 401, { error: "missing or invalid tracker token", reason: "tracker-token" });
    return false;
  }

  /**
   * `POST /api/call` — invokes `NomadNode.callService()` on behalf of the
   * caller (spec §36-37 `CALL service://...`). Not reachable at all unless
   * `allowServiceCalls` was set at construction; when it wasn't, this
   * returns a plain `404` rather than a `403`/`401`, so the endpoint's mere
   * existence isn't revealed to a caller who doesn't already know the
   * network password — same "don't confirm what you're guarding" posture
   * as refusing to distinguish "wrong password" from "no password" below.
   */
  private async handleCall(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_CALL_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { serviceId?: unknown; payload?: unknown; timeoutMs?: unknown } | null;
    const serviceId = body?.serviceId;
    if (typeof serviceId !== "string" || serviceId.length === 0) {
      sendJson(res, 400, { error: "'serviceId' must be a non-empty string" });
      return;
    }
    // Restricted to services this node already knows about and considers available — the same
    // set /api/services already shows the caller — rather than letting an arbitrary serviceId fall
    // through into callService()'s discoverService() path. Without this, any string here (up to
    // MAX_CALL_BODY_BYTES) would flood a SERVICE_QUERY to the whole mesh on every miss (spec §21
    // controlled flooding, re-flooded further by every peer that doesn't recognize it either) — a
    // single authenticated HTTP request turning into mesh-wide traffic, unlike every other endpoint
    // on this class, which only ever reads this node's own local state.
    if (!isKnownAvailableService(this.node, serviceId)) {
      sendJson(res, 404, { error: `unknown or unavailable service: ${serviceId}` });
      return;
    }
    const timeoutMs = resolveCallTimeoutMs(body?.timeoutMs);

    try {
      // callService() applies timeoutMs independently to discovery *and* invocation (node.ts), so
      // its own worst case is up to 2x timeoutMs — wrapped here so this endpoint never holds the
      // HTTP connection open longer than the single timeoutMs it advertises, regardless. The
      // underlying call isn't cancelled if it loses this race; it just finishes in the background.
      const result = await raceTimeout(
        this.node.callService(serviceId, body?.payload, { timeoutMs }),
        timeoutMs,
        `service call did not complete within ${timeoutMs}ms`,
      );
      sendJson(res, 200, { result });
    } catch (err) {
      // Same convention as every other service-call error path in this codebase (node.ts's
      // handleServiceRequest, the gateway handlers): forward only err.message, never a stack trace.
      sendJson(res, 502, { error: (err as Error).message });
    }
  }

  /**
   * `GET /api/messages?peer=<nodeId>` — the 1:1 conversation history with
   * `peer` (`node.messageHistory`), oldest first. Unlike `/api/peers`,
   * `/api/services`, `/api/content` (always readable, no sensitive data),
   * this requires the same network-password auth as `POST /api/call` —
   * message text is "Private messages" (spec §56), not public mesh state,
   * so it gets the one gate this class otherwise reserves for writes.
   */
  private handleGetMessages(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;
    const peer = url.searchParams.get("peer");
    if (!peer) {
      sendJson(res, 400, { error: "'peer' query parameter is required" });
      return;
    }
    const messages: StoredMessage[] = this.node.messageHistory.get(peer);
    sendJson(res, 200, { messages });
  }

  /**
   * `POST /api/messages` — sends a 1:1 encrypted chat message (body
   * `{ to, text }`) via `NomadNode.sendPrivateMessage()`. Same auth as
   * `POST /api/call`; a 404 when `to`'s encryption key isn't known yet
   * mirrors `handleCall()`'s "unknown or unavailable service" — "can't
   * reach this recipient (yet)" is the same class of condition.
   */
  /**
   * Attaches the *single* shared pair of `this.node` listeners `awaitDeliveryStatus()` needs, once per
   * server lifetime — not once per in-flight send. An earlier version attached its own pair of
   * listeners inside every `awaitDeliveryStatus()` call; a burst of concurrent sends (several phones on
   * one relay sending within the same ~1.5s window) pushed the listener count for one event name past
   * `EventEmitter`'s default `maxListeners` (10) and printed `MaxListenersExceededWarning` (found by
   * review) — every listener was still correctly cleaned up, so nothing actually leaked, but the
   * pattern didn't scale. `recentDeliveryStatuses` (bounded, see its own field comment) replaces the
   * old per-call `seenBeforeId` buffer for the same reason it existed: when `floodExcept()` finds zero
   * connected peers, it never awaits real I/O, so the "queued" event fires synchronously inside
   * `sendFn()` itself, before `awaitDeliveryStatus()` below has an id to key a waiter on.
   */
  private ensureDeliveryStatusListeners(): void {
    if (this.deliveryStatusListenersAttached) return;
    this.deliveryStatusListenersAttached = true;
    const record = (packetId: string, status: "sent" | "queued"): void => {
      const waiter = this.deliveryStatusWaiters.get(packetId);
      if (waiter) {
        this.deliveryStatusWaiters.delete(packetId);
        waiter(status);
      } else {
        this.recentDeliveryStatuses.set(packetId, status);
      }
    };
    this.node.on("store-and-forward:queued", (packet: Packet) => record(packet.id, "queued"));
    this.node.on("store-and-forward:handed-off", (packet: Packet) => record(packet.id, "sent"));
  }

  /**
   * Calls `sendFn()` (expected to be `NomadNode.sendPrivateMessage()`/`sendExternalDelivery()`,
   * synchronous, returning the new packet's id) and resolves once that packet is either handed to a
   * neighbor or queued locally by `NomadNode.floodExcept()` (node.ts's
   * `"store-and-forward:handed-off"`/`"store-and-forward:queued"` events, dispatched via
   * `ensureDeliveryStatusListeners()` above) — the only two locally-knowable outcomes for a unicast
   * send today (`docs/security.md` voce #86, "Le mie attività"). Neither status is a delivery
   * confirmation: this mesh has no end-to-end ack for `PRIVATE_MESSAGE`/`EXTERNAL_DELIVERY` (only the
   * unused `MessageType.ACK`/`DATA` pair does) — `"sent"` only ever means "left this device", never
   * "arrived".
   *
   * Both events are gated on `floodExcept()`'s own `isUnicastElsewhere` (`packet.destination !==
   * this.nodeId`) — a caller whose `to`/`boxNodeId` names *this* node itself would never see either
   * event and always fall through to the timeout below. `handleSendMessage()` can't reach that case
   * (`sendPrivateMessage()` already throws first: a node never holds its own key in `peerDirectory`);
   * `handleSendExternalDelivery()` rejects a self-addressed `boxNodeId` before ever calling this, for
   * the same reason.
   *
   * On timeout (deliberately generous — see `DELIVERY_STATUS_AWAIT_MS`), defaults to `"sent"` rather
   * than surfacing an error: a slow-to-settle event is far less likely in practice than a genuine
   * hand-off, and this status is advisory UI copy either way, not a correctness guarantee.
   */
  private awaitDeliveryStatus(sendFn: () => string, timeoutMs: number = DELIVERY_STATUS_AWAIT_MS): Promise<{ id: string; status: "sent" | "queued" }> {
    this.ensureDeliveryStatusListeners();
    return new Promise((resolve, reject) => {
      let id: string;
      try {
        id = sendFn();
      } catch (err) {
        reject(err as Error);
        return;
      }
      const alreadySeen = this.recentDeliveryStatuses.get(id);
      if (alreadySeen !== undefined) {
        resolve({ id, status: alreadySeen });
        return;
      }
      const timer = setTimeout(() => {
        this.deliveryStatusWaiters.delete(id);
        resolve({ id, status: "sent" });
      }, timeoutMs);
      this.deliveryStatusWaiters.set(id, (status) => {
        clearTimeout(timer);
        resolve({ id, status });
      });
    });
  }

  private async handleSendMessage(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { to?: unknown; text?: unknown } | null;
    const to = body?.to;
    if (typeof to !== "string" || to.length === 0) {
      sendJson(res, 400, { error: "'to' must be a non-empty string" });
      return;
    }
    const text = body?.text;
    if (typeof text !== "string" || text.length === 0) {
      sendJson(res, 400, { error: "'text' must be a non-empty string" });
      return;
    }
    if (text.length > MAX_MESSAGE_TEXT_LENGTH) {
      sendJson(res, 400, { error: `'text' must be at most ${MAX_MESSAGE_TEXT_LENGTH} characters` });
      return;
    }

    try {
      const { id, status } = await this.awaitDeliveryStatus(() => this.node.sendPrivateMessage(to, { text }));
      sendJson(res, 200, { id, status });
    } catch (err) {
      // sendPrivateMessage()'s only synchronous throw today is the "encryption key not yet
      // known" case (node.ts) — mapped to 404, same as handleCall()'s "unknown or unavailable
      // service". Anything else falls back to handleCall()'s own 502 convention for unexpected
      // downstream failures, so a future second throw reason in sendPrivateMessage() doesn't
      // silently become a misleading 404.
      const message = (err as Error).message;
      sendJson(res, message.includes("encryption key") ? 404 : 502, { error: message });
    }
  }

  /**
   * `GET /api/channel-messages?channel=<name>` — the message history for a
   * public channel (`node.publicChannels`), oldest first. Unlike
   * `/api/messages` (1:1 private chat), this is unauthenticated, same tier
   * as `/api/peers`/`/api/services`/`/api/content` — a public channel's
   * whole point is that its contents are public mesh state, not "Private
   * messages" (spec §56), so there is nothing here to gate on read.
   */
  private handleGetChannelMessages(res: ServerResponse, url: URL): void {
    const channel = url.searchParams.get("channel");
    if (!channel) {
      sendJson(res, 400, { error: "'channel' query parameter is required" });
      return;
    }
    sendJson(res, 200, { messages: this.node.publicChannels.get(channel.toLowerCase()) });
  }

  /**
   * `POST /api/channel-messages` — publishes a message to a public channel
   * (body `{ channel, text }`) via `NomadNode.publishChannelMessage()`.
   * Same auth as `POST /api/call`/`POST /api/messages` — reading a public
   * channel needs no password, but *posting* to one is still an action
   * gated behind pairing, same as every other write this class exposes.
   */
  private async handleSendChannelMessage(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { channel?: unknown; text?: unknown } | null;
    const channel = body?.channel;
    if (typeof channel !== "string" || channel.length === 0) {
      sendJson(res, 400, { error: "'channel' must be a non-empty string" });
      return;
    }
    const text = body?.text;
    if (typeof text !== "string" || text.length === 0) {
      sendJson(res, 400, { error: "'text' must be a non-empty string" });
      return;
    }

    try {
      const message = this.node.publishChannelMessage(channel, text);
      sendJson(res, 200, { message });
    } catch (err) {
      // publishChannelMessage()'s own validation throws (invalid channel name, text length) — the
      // caller's input was rejected, not a downstream failure, so 400 rather than handleCall()'s
      // 502 convention for unexpected service failures.
      sendJson(res, 400, { error: (err as Error).message });
    }
  }

  /**
   * `POST /api/drops` — publishes a drop (body `{ text, lat, lon, label?, kind?, expiresInMs?, idempotencyKey?, createdAt? }`)
   * via `NomadNode.publishDrop()`. Same auth as `POST /api/channel-messages` — reading drops needs
   * no password (`GET /api/drops`, public mesh content), but *creating* one is still gated behind
   * pairing like every other write this class exposes. `lat`/`lon`'s deeper validation happens
   * inside `publishDrop()` itself — this only checks shallow types, same split already used by
   * `handleShareLocation()`/`handleCreateGroup()`. `kind` is validated against the exact three
   * `DropKind` values here (rather than importing the type from `drops.ts`, which this file
   * otherwise has no dependency on) because an invalid value must produce a 400 before ever
   * reaching `publishDrop()`.
   */
  private async handleCreateDrop(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { text?: unknown; lat?: unknown; lon?: unknown; label?: unknown; kind?: unknown; expiresInMs?: unknown; idempotencyKey?: unknown; createdAt?: unknown } | null;
    const text = body?.text;
    if (typeof text !== "string" || text.length === 0) {
      sendJson(res, 400, { error: "'text' must be a non-empty string" });
      return;
    }
    if (typeof body?.lat !== "number" || typeof body?.lon !== "number") {
      sendJson(res, 400, { error: "'lat' and 'lon' must be numbers" });
      return;
    }
    const label = body.label;
    if (label !== undefined && typeof label !== "string") {
      sendJson(res, 400, { error: "'label' must be a string" });
      return;
    }
    const kind = body.kind ?? "info";
    if (kind !== "info" && kind !== "hazard" && kind !== "emergency") {
      sendJson(res, 400, { error: "'kind' must be one of 'info', 'hazard', 'emergency'" });
      return;
    }
    const expiresInMs = body.expiresInMs;
    if (expiresInMs !== undefined && typeof expiresInMs !== "number") {
      sendJson(res, 400, { error: "'expiresInMs' must be a number" });
      return;
    }
    const createdAt = body.createdAt;
    if (createdAt !== undefined && typeof createdAt !== "number") {
      sendJson(res, 400, { error: "'createdAt' must be a number" });
      return;
    }
    const idempotencyKey = body.idempotencyKey;
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH)) {
      sendJson(res, 400, { error: `'idempotencyKey' must be a string of 1-${MAX_IDEMPOTENCY_KEY_LENGTH} characters` });
      return;
    }
    // Impronta del contenuto: la stessa chiave con un contenuto diverso è un errore del client (o una
    // collisione fra due client), mai «già pubblicato» — il chiamante crederebbe pubblicata una
    // segnalazione che in realtà è stata scartata.
    const fingerprint = JSON.stringify([text, body.lat, body.lon, label ?? null, kind]);
    if (idempotencyKey !== undefined) {
      const existing = this.dropsByIdempotencyKey.get(idempotencyKey);
      if (existing && existing.drop.expiresAt !== undefined && existing.drop.expiresAt <= Date.now()) {
        // Il drop di quella chiave è scaduto: non esiste più sulla mesh, quindi non è un duplicato.
        this.dropsByIdempotencyKey.delete(idempotencyKey);
      } else if (existing) {
        if (existing.fingerprint !== fingerprint) {
          sendJson(res, 409, { error: "'idempotencyKey' already used for a different drop" });
          return;
        }
        // Già pubblicato per questa chiave: stessa risposta della prima volta, nessun secondo drop.
        sendJson(res, 200, { drop: existing.drop, duplicate: true });
        return;
      }
    }

    try {
      const drop = this.node.publishDrop({ text, lat: body.lat, lon: body.lon, label, kind, expiresInMs, createdAt });
      // publishDrop() è sincrona: fra il controllo sopra e questa registrazione nessun'altra richiesta
      // può inserirsi, quindi due richieste con la stessa chiave non pubblicano mai entrambe.
      if (idempotencyKey !== undefined) this.dropsByIdempotencyKey.set(idempotencyKey, { drop, fingerprint });
      sendJson(res, 200, { drop });
    } catch (err) {
      // publishDrop()'s own validation throws for both a rejected input (bad lat/lon/text/label —
      // 400, same convention as handleSendChannelMessage()) and an exhausted elevated-drop rate
      // limit (429) — distinguished by message content, same split already used elsewhere in this
      // class (e.g. handleShareLocation()) for a single throwing call covering more than one
      // failure mode.
      const message = (err as Error).message;
      sendJson(res, message.includes("too many high-priority drops") ? 429 : 400, { error: message });
    }
  }

  /**
   * `POST /api/ingest-signed-content` — "Pezzo 1" del canale di comando
   * Box↔specchio (`docs/emergency-portal.md`, `docs/security.md` voce
   * #81). Body `{ metadata: ContentMetadata, data: <base64>, priority?:
   * number }`. Gated on `allowRemoteContentIngest` (404 when off — same
   * "not registered, not offered" posture as every other opt-in endpoint
   * here) **and** the network password, same shape as `POST /api/drops`.
   *
   * This endpoint's own auth only answers "is this caller even allowed to
   * attempt an ingest on this deployment" — it never decides whether the
   * *content itself* is legitimate. That's `NomadNode.ingestSignedContent()`'s
   * job (independent Ed25519 verification against `metadata.publisherId`,
   * never this caller's identity), whose `IngestSignedContentResult` maps
   * onto three genuinely different statuses (found necessary by review
   * alongside that method's own new rate-limit/elevated-drop-budget checks,
   * `docs/security.md` voce #81 — a plain boolean couldn't carry this
   * distinction): `"accepted"` → 200, `"rejected"` → 422 ("the submission
   * itself doesn't verify" — terminal, never worth retrying), `"rate-
   * limited"` → 429 (worth retrying later). These mean genuinely different
   * things to `arald-backend`'s command poller: 401 means its own network
   * password is stale, 422 means one specific queued command is
   * corrupt/forged and should be marked failed, and 429 means this Box's
   * own per-identity or elevated-drop budget is temporarily exhausted and
   * the command should be retried, not given up on.
   */
  private async handleIngestSignedContent(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowRemoteContentIngest || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { metadata?: unknown; data?: unknown; priority?: unknown } | null;
    const metadata = extractIngestMetadata(body?.metadata);
    if (!metadata) {
      sendJson(res, 400, { error: "'metadata' is missing or malformed" });
      return;
    }
    if (typeof body?.data !== "string") {
      sendJson(res, 400, { error: "'data' must be a base64-encoded string" });
      return;
    }
    // Buffer.from(..., "base64") never throws (Node's decoder silently skips invalid characters
    // instead of raising) — found by review: a try/catch here was dead code that could never fire,
    // giving a false impression that malformed base64 was being explicitly rejected. A garbage
    // input just decodes to different-than-intended bytes, which fail `ingestSignedContent()`'s own
    // hash/signature check below (422) — the same posture `handleSendExternalDelivery()`'s own
    // `dataBase64` handling already documents further down in this file.
    const data = Buffer.from(body.data, "base64");

    const result = this.node.ingestSignedContent(metadata, data, { announce: true, priority: priorityRank(body.priority) });
    if (result === "rate-limited") {
      sendJson(res, 429, { error: "too many requests for this identity, or this Box's elevated-drop budget is exhausted — try again later" });
      return;
    }
    if (result === "rejected") {
      sendJson(res, 422, { error: "content did not verify (bad signature, hash mismatch, or already expired)" });
      return;
    }
    sendJson(res, 200, { contentId: metadata.contentId });
  }

  /**
   * `POST /api/ingest-node-append` — "Pezzo 2" del canale di comando
   * Box↔specchio (`docs/emergency-portal.md`, `docs/security.md` voce
   * #82). Body `{ text, label?, kind?, timestamp, expiresAt, targetNodeId,
   * publisherId, signature }` — the exact shape
   * `NomadNode.ingestSignedNodeAppend()` verifies (see that method's own
   * doc comment for why a signature, not `ContentMetadata`/base64 data
   * like `POST /api/ingest-signed-content`, is the right shape here).
   * Gated on `allowRemoteNodeAppendIngest` (404 when off) **and** the
   * network password, same posture as every other opt-in endpoint here —
   * this endpoint's own auth only answers "is this caller even allowed to
   * attempt an ingest on this deployment", never whether the submission
   * itself is legitimate. Status mapping identical to
   * `handleIngestSignedContent()`, for the same reason (the command poller
   * makes the same accept/give-up/retry decision either way): `"accepted"`
   * → 200, `"rejected"` → 422 (terminal), `"rate-limited"` → 429
   * (deferred).
   */
  private async handleIngestNodeAppend(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowRemoteNodeAppendIngest || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    // Only a coarse HTTP-layer shape check here (is this even a plain object at all — an array
    // passes typeof === "object" too, so it's excluded explicitly) — the rest of the shape
    // (types/lengths/required fields) plus the signature itself are `ingestSignedNodeAppend()`'s
    // job, same split `handleIngestSignedContent()` uses for `data`/`ContentMetadata`. Unlike that
    // endpoint, there's no separate binary blob or HTTP-specific decoding step here (a Node Append's
    // `text` is already small, bounded by `MAX_MESSAGE_TEXT_LENGTH`), so one combined verification
    // step in `node.ts` is enough — no `extract*()` pre-pass needed in this class.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, { error: "request body must be a JSON object" });
      return;
    }

    const result = this.node.ingestSignedNodeAppend(parsed);
    if (result === "rate-limited") {
      sendJson(res, 429, { error: "too many requests for this identity, or this Box's elevated-node-append budget is exhausted — try again later" });
      return;
    }
    if (result === "rejected") {
      sendJson(res, 422, { error: "submission did not verify (bad signature, wrong target node, or already expired)" });
      return;
    }
    sendJson(res, 200, { accepted: true });
  }

  /**
   * `POST /api/ingest-relay-command` — "Pezzo 4" del canale di comando
   * Box↔specchio (`docs/emergency-portal.md`, `docs/security.md` voce
   * #83). Body `{ command, timestamp, targetNodeId, publisherId,
   * signature }` — the exact shape `NomadNode.ingestSignedRelayCommand()`
   * verifies. Gated on `allowRemoteRelayCommandIngest` (404 when off)
   * **and** the network password, same posture as every other opt-in
   * endpoint here — but this one gates the single most sensitive action
   * this class exposes (see `ingestSignedRelayCommand()`'s own doc
   * comment for the full reasoning and the real safety valve,
   * `--allow-remote-reboot`, which is independent of this flag entirely).
   * Status mapping identical to the other two ingest endpoints: `"accepted"`
   * → 200, `"rejected"` → 422 (terminal), `"rate-limited"` → 429 (deferred).
   */
  private async handleIngestRelayCommand(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowRemoteRelayCommandIngest || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    // Same coarse HTTP-layer shape check as handleIngestNodeAppend() — the rest of the shape plus
    // the signature itself are ingestSignedRelayCommand()'s job.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, { error: "request body must be a JSON object" });
      return;
    }

    const result = this.node.ingestSignedRelayCommand(parsed);
    if (result === "rate-limited") {
      sendJson(res, 429, { error: "too many requests for this identity, or this Box's relay-command budget is exhausted — try again later" });
      return;
    }
    if (result === "rejected") {
      sendJson(res, 422, { error: "submission did not verify (bad signature, wrong target node, or a replay of a prior command)" });
      return;
    }
    sendJson(res, 200, { accepted: true });
  }

  /**
   * `POST /api/ingest-external-delivery` — "Pezzo 3" del canale di comando
   * Box↔specchio (`docs/emergency-portal.md`, `docs/security.md` voce #84).
   * Body `{ destinationId, senderEphemeralPublicKey, nonce, ciphertext,
   * authTag, submittedAt }` — the exact `ExternalDeliveryPayload` shape
   * `NomadNode.ingestExternalDelivery()` verifies (`external-delivery.ts`'s
   * `extractExternalDeliveryPayload()`), already sealed server-side by the
   * portal (`mirror-portal/lib/mesh-signing.ts`'s
   * `sealExternalDeliveryForPortal()`) — this Box never sees plaintext on
   * this path either, same as the real mesh one. Gated on
   * `allowRemoteExternalDeliveryIngest` (404 when off) **and** the network
   * password, same posture as every other opt-in endpoint here.
   *
   * Body size limit is sized dynamically off `node.maxExternalDeliveryPayloadBytes`
   * (same reasoning as `handleSendExternalDelivery()`'s own dynamic cap) —
   * but doubled, not `* 4/3`: this body's `ciphertext` field is hex-encoded
   * (`extractExternalDeliveryPayload()`'s own `maxCiphertextHexLength`
   * convention), not base64.
   *
   * Status mapping identical to the other three ingest endpoints:
   * `"accepted"` → 200, `"rejected"` → 422 (terminal), `"rate-limited"` → 429
   * (deferred).
   */
  private async handleIngestExternalDelivery(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowRemoteExternalDeliveryIngest || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    const maxBodyBytes = this.node.maxExternalDeliveryPayloadBytes * 2 + 4096;
    let raw: Buffer;
    try {
      raw = await readRequestBody(req, maxBodyBytes, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    // Same coarse HTTP-layer shape check as the other ingest handlers — the rest of the shape is
    // ingestExternalDelivery()'s job (there is no signature to verify on this path, see that
    // method's own doc comment for why).
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, { error: "request body must be a JSON object" });
      return;
    }

    const result = this.node.ingestExternalDelivery(parsed);
    if (result === "rate-limited") {
      sendJson(res, 429, { error: "too many requests for this destination, or this Box's ingest budget is exhausted — try again later" });
      return;
    }
    if (result === "rejected") {
      sendJson(res, 422, { error: "submission did not verify (malformed payload, or unknown destinationId)" });
      return;
    }
    sendJson(res, 200, { accepted: true });
  }

  /**
   * `POST /api/node-append` — sends a Node Append (body
   * `{ targetNodeId, text, label?, kind?, expiresInMs? }`) via
   * `NomadNode.appendToNode()` (`docs/beacon.md`, "Directed Content Delivery
   * + Node Append"). Same auth as `POST /api/drops` — this originates mesh
   * traffic on behalf of the HTTP caller, so it's gated behind pairing like
   * every other write this class exposes. Unlike `POST /api/drops`, there is
   * no unauthenticated read counterpart to this specific endpoint — `GET
   * /api/node-appends` (plural) reads what landed on *this* node, an
   * entirely separate, always-public concern (see that handler's own
   * comment). `kind` validated the same way `handleCreateDrop()` already
   * does, for the same reason (an invalid value must 400 before ever
   * reaching `appendToNode()`).
   */
  private async handleSendNodeAppend(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as
      | { targetNodeId?: unknown; text?: unknown; label?: unknown; kind?: unknown; expiresInMs?: unknown }
      | null;
    const targetNodeId = body?.targetNodeId;
    if (typeof targetNodeId !== "string" || targetNodeId.length === 0) {
      sendJson(res, 400, { error: "'targetNodeId' must be a non-empty string" });
      return;
    }
    const text = body?.text;
    if (typeof text !== "string" || text.length === 0) {
      sendJson(res, 400, { error: "'text' must be a non-empty string" });
      return;
    }
    const label = body?.label;
    if (label !== undefined && typeof label !== "string") {
      sendJson(res, 400, { error: "'label' must be a string" });
      return;
    }
    const kind = body?.kind ?? "info";
    if (kind !== "info" && kind !== "hazard" && kind !== "emergency") {
      sendJson(res, 400, { error: "'kind' must be one of 'info', 'hazard', 'emergency'" });
      return;
    }
    const expiresInMs = body?.expiresInMs;
    if (expiresInMs !== undefined && typeof expiresInMs !== "number") {
      sendJson(res, 400, { error: "'expiresInMs' must be a number" });
      return;
    }

    try {
      this.node.appendToNode(targetNodeId, { text, label, kind, expiresInMs });
      sendJson(res, 200, { sent: true });
    } catch (err) {
      // appendToNode()'s own validation throws for a rejected input (bad text/label — 400, same
      // convention as handleCreateDrop()), an exhausted elevated-node-append rate limit (429), and an
      // unknown target encryption key (400 — a client error: the target hasn't been discovered yet,
      // not a server-side failure) — distinguished by message content, same split already used
      // elsewhere in this class.
      const message = (err as Error).message;
      sendJson(res, message.includes("too many high-priority node appends") ? 429 : 400, { error: message });
    }
  }

  /**
   * `GET /api/groups` — the encrypted groups this node is a member of
   * (`node.groups`), never including the group key itself
   * (`toGroupSummary()`). Same auth tier as `/api/messages` — unlike a
   * public channel, a group's name/membership is private information
   * (spec §56), not public mesh state.
   */
  private handleGetGroups(req: IncomingMessage, res: ServerResponse): void {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;
    sendJson(res, 200, this.node.groups.listGroups().map(toGroupSummary));
  }

  /**
   * `GET /api/group-messages?groupId=...` — the decrypted message history
   * for a group this node is a member of (`node.groups`), oldest first.
   * Same auth as `GET /api/groups`. An unknown `groupId` (never joined, or
   * a typo) returns an empty list rather than a 404 — mirrors
   * `handleGetChannelMessages()`'s own "unknown channel" behavior, not
   * something worth distinguishing from "no messages yet".
   */
  private handleGetGroupMessages(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;
    const groupId = url.searchParams.get("groupId");
    if (!groupId) {
      sendJson(res, 400, { error: "'groupId' query parameter is required" });
      return;
    }
    sendJson(res, 200, { messages: this.node.groups.getMessages(groupId) });
  }

  /**
   * `POST /api/groups` — creates a new encrypted group (body
   * `{ name, members: string[] }`) via `NomadNode.createGroup()`. Same auth
   * as `POST /api/messages`. A 404 when a member's encryption key isn't
   * known yet mirrors `handleSendMessage()`'s identical mapping; a 400 for
   * `createGroup()`'s own input validation (empty name, no members).
   */
  private async handleCreateGroup(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { name?: unknown; members?: unknown } | null;
    const name = body?.name;
    if (typeof name !== "string" || name.length === 0) {
      sendJson(res, 400, { error: "'name' must be a non-empty string" });
      return;
    }
    const members = body?.members;
    if (!Array.isArray(members) || !members.every((m) => typeof m === "string")) {
      sendJson(res, 400, { error: "'members' must be an array of node id strings" });
      return;
    }

    try {
      const info = this.node.createGroup(name, members);
      sendJson(res, 200, { group: toGroupSummary(info) });
    } catch (err) {
      // createGroup()'s own throws are either input validation (bad name/no members, 400) or an
      // unreachable member's encryption key not being known yet — the same "can't reach this
      // recipient (yet)" condition handleSendMessage() already maps to 404.
      const message = (err as Error).message;
      sendJson(res, message.includes("encryption key") ? 404 : 400, { error: message });
    }
  }

  /**
   * `POST /api/group-messages` — sends a message to a group this node is
   * already a member of (body `{ groupId, text }`) via
   * `NomadNode.sendGroupMessage()`. Same auth as `POST /api/groups`; a 404
   * for an unknown `groupId` (not a member), a 400 for an invalid `text`.
   */
  private async handleSendGroupMessage(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { groupId?: unknown; text?: unknown } | null;
    const groupId = body?.groupId;
    if (typeof groupId !== "string" || groupId.length === 0) {
      sendJson(res, 400, { error: "'groupId' must be a non-empty string" });
      return;
    }
    const text = body?.text;
    if (typeof text !== "string" || text.length === 0) {
      sendJson(res, 400, { error: "'text' must be a non-empty string" });
      return;
    }

    try {
      const message = this.node.sendGroupMessage(groupId, text);
      sendJson(res, 200, { message });
    } catch (err) {
      // sendGroupMessage()'s own throws are either "not a known group" (404, not a member) or
      // text-length validation (400) — same split as handleCreateGroup() above.
      const message = (err as Error).message;
      sendJson(res, message.includes("not a known group") ? 404 : 400, { error: message });
    }
  }

  /**
   * `GET /api/location-registry` — every currently-known, non-expired
   * shared position (`node.locationRegistry.list()`, spec/docs/next-steps.md
   * Opzione J). Gated on `exposeLocationRegistry` specifically, **not**
   * `allowServiceCalls` — see `WebUiOptions.exposeLocationRegistry`'s doc
   * comment for why these are deliberately independent flags. 404 when this
   * node hasn't opted in, same "don't confirm what you're guarding" posture
   * as `handleCall()`.
   */
  private handleGetLocationRegistry(req: IncomingMessage, res: ServerResponse): void {
    if (!this.exposeLocationRegistry || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;
    sendJson(res, 200, this.node.locationRegistry.list());
  }

  /**
   * `GET /api/position-tracks` — Tracker Mode history (`node.positionTracks`, `docs/beacon.md`): one
   * entry per sender tag, most recently *heard* first. `heardAgeMs` is measured on this node's own
   * clock from the last accepted frame (immune to a wrong clock on the tracker); `latest.ageMs` is the
   * age of the position itself (tracker clock, clamped at 0). `points` is the last
   * `MAX_TRACK_POINTS_IN_RESPONSE` points only (the response is polled by every open phone) with the
   * full count in `pointCount`. `senderTag` is a group-level claim, never proof of identity. Same
   * 404-then-401 gating posture as `handleGetRelayRegistry()`, on `exposePositionTracks`.
   */
  private handleGetPositionTracks(req: IncomingMessage, res: ServerResponse): void {
    if (!this.exposePositionTracks || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;
    const store = this.node.positionTracks;
    const tracks = [];
    for (const senderTag of store.senders()) {
      const latest = store.getLatest(senderTag);
      const heardAgeMs = store.getHeardAgeMs(senderTag);
      if (!latest || heardAgeMs === undefined) continue;
      const { point, ageMs } = latest;
      const all = store.getTrack(senderTag);
      tracks.push({
        senderTag,
        heardAgeMs,
        latest: {
          lat: point.lat,
          lon: point.lon,
          timestamp: point.timestamp,
          ageMs,
          batteryPercent: point.batteryPercent === TRACK_BATTERY_UNKNOWN ? null : point.batteryPercent,
          sos: (point.flags & TrackFlags.SOS) !== 0,
          fastMode: (point.flags & TrackFlags.FAST_MODE) !== 0,
        },
        pointCount: all.length,
        points: all.slice(-MAX_TRACK_POINTS_IN_RESPONSE).map((p) => ({ lat: p.lat, lon: p.lon, timestamp: p.timestamp })),
      });
    }
    tracks.sort((a, b) => a.heardAgeMs - b.heardAgeMs);
    sendJson(res, 200, tracks);
  }

  /** `GET /api/tracker` — stato della sessione + ultimi avvisi (polling del telefono). 404 se non attivato, poi 401. */
  private handleGetTracker(req: IncomingMessage, res: ServerResponse): void {
    if (!this.trackerController || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;
    if (!this.authorizeTracker(req, res)) return;
    sendJson(res, 200, this.trackerController.status());
  }

  /**
   * `POST /api/tracker` — `{action: "start", durationMs, fastMode?, acknowledgedFastModeWarnings?}`,
   * `{action: "stop"}` o `{action: "position", lat, lon, timestamp?}` (la posizione del telefono
   * abbinato, unica sorgente). Una durata mancante o non valida è un 400: il consenso a tempo è
   * obbligatorio (decisione 3), mai un default silenzioso.
   */
  private async handlePostTracker(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.trackerController || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;
    if (!this.authorizeTracker(req, res)) return;
    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      if (err instanceof BodyTooLargeError) sendJson(res, 413, { error: "request body too large" });
      else sendJson(res, 400, { error: "failed to read request body" });
      return;
    }
    let body: { action?: unknown; durationMs?: unknown; fastMode?: unknown; acknowledgedFastModeWarnings?: unknown; lat?: unknown; lon?: unknown; timestamp?: unknown } | null;
    try {
      body = raw.length === 0 ? null : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }
    const controller = this.trackerController;
    switch (body?.action) {
      case "position":
        if (!controller.pushPosition(body.lat, body.lon, body.timestamp)) {
          sendJson(res, 400, { error: "'lat' and 'lon' must be numbers within range" });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      case "stop":
        controller.stop();
        sendJson(res, 200, controller.status());
        return;
      case "start": {
        if (typeof body.durationMs !== "number") {
          sendJson(res, 400, { error: "'durationMs' is required" });
          return;
        }
        const result = controller.start({
          durationMs: body.durationMs,
          fastMode: body.fastMode === true,
          acknowledgedFastModeWarnings: body.acknowledgedFastModeWarnings === true,
        });
        if (!result.ok) {
          sendJson(res, result.reason === "already-active" ? 409 : 400, { error: result.reason });
          return;
        }
        sendJson(res, 200, controller.status());
        return;
      }
      default:
        sendJson(res, 400, { error: "'action' must be start, stop or position" });
    }
  }

  /**
   * `GET /api/relays` — every registered relay, static fields plus current
   * online/last-seen state (`node.relayRegistry.list()`, `docs/beacon.md`
   * "Fixed Relay e Registro dei relay"). Same 404-then-401 gating posture as
   * `handleGetLocationRegistry()`, on `exposeRelayRegistry` instead.
   */
  private handleGetRelayRegistry(req: IncomingMessage, res: ServerResponse): void {
    if (!this.exposeRelayRegistry || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;
    sendJson(res, 200, this.node.relayRegistry.list());
  }

  /**
   * `GET /api/emergency-beacons` — every locally-known SOS sighting
   * (`node.emergencyBeacons.list()`, `docs/beacon.md` "Cosa manca davvero"
   * #3, the Emergency Node view). Same 404-then-401 gating posture as
   * `handleGetLocationRegistry()`/`handleGetRelayRegistry()`, on
   * `exposeEmergencyBeacons` instead — see that option's own doc comment
   * for why `handlePostEmergencyBeacon()` below is gated differently, not
   * on this same flag.
   */
  private handleGetEmergencyBeacons(req: IncomingMessage, res: ServerResponse): void {
    if (!this.exposeEmergencyBeacons || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;
    sendJson(res, 200, this.node.emergencyBeacons.list());
  }

  /**
   * `POST /api/emergency-beacons` (voce #107) — lets a paired phone originate an SOS *through this
   * gateway*, a second independent channel alongside the phone's own Bluetooth relay
   * (`mobile/www/ble-client.js`'s `sendEmergencyBeaconViaRelay()`/coda persistente, voce #106):
   * explicit requirement from the user, "SOS sempre persistente su ogni canale possibile, il primo
   * che funziona libera l'SOS" — a phone already on the same Wi-Fi/LAN as a paired gateway reaches
   * the mesh through it instantly, without ever needing a Bluetooth peer. No separate "Internet
   * channel" is needed on top of this: if the gateway itself has real Internet access
   * (`docs/deployment.md`), the SOS already benefits from it the moment `sendEmergencyBeacon()`'s
   * ordinary `CONTENT_ANNOUNCE` flood reaches an Emergency Node/Box with Internet — the same mesh
   * propagation every other piece of content-centric traffic already gets, not a new code path.
   *
   * Gated exactly like every other guest-facing write (`allowServiceCalls && networkPassword`, same
   * as `handleSendMessage()`/`handleShareLocation()`) — **never** `exposeEmergencyBeacons`: that flag
   * is the operator-only capability of seeing *every* sighting this node has observed (see its own
   * doc comment), an unrelated and much broader thing than a guest phone raising its own SOS through
   * whatever gateway it happens to be paired to. Tying this write to that flag would make "can I send
   * an SOS at all" depend on whether this particular gateway opted into an operator role — backwards
   * from the goal of maximizing reachability.
   *
   * `sendEmergencyBeacon()` (`node.ts`) already validates every field and enforces its own anti-flood
   * budget (`MAX_EMERGENCY_BEACON_PER_WINDOW`) — this handler only validates the JSON body's shape
   * (same thin-wrapper convention as `handleSendNodeAppend()`/`handleCreateDrop()` above), then maps
   * the one thrown error that isn't a client input mistake (the rate limit) to 429, everything else
   * to 400 — same split those handlers already use.
   */
  private async handlePostEmergencyBeacon(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { message?: unknown; lat?: unknown; lon?: unknown } | null;
    const message = body?.message;
    if (message !== undefined && typeof message !== "string") {
      sendJson(res, 400, { error: "'message' must be a string" });
      return;
    }
    const lat = body?.lat;
    if (lat !== undefined && typeof lat !== "number") {
      sendJson(res, 400, { error: "'lat' must be a number" });
      return;
    }
    const lon = body?.lon;
    if (lon !== undefined && typeof lon !== "number") {
      sendJson(res, 400, { error: "'lon' must be a number" });
      return;
    }

    try {
      const sighting = this.node.sendEmergencyBeacon({ message, lat, lon });
      let trackerStarted = false;
      // Un SOS avvia (o prolunga) il tracker (decisione 3): la posizione dell'SOS è la prima del tracker, altrimenti
      // la sessione troverebbe la sorgente vuota e si fermerebbe subito.
      // Solo con il token del telefono abbinato: l'SOS di un ospite non deve avviare né spostare il tracker del proprietario.
      if (this.trackerController && this.hasValidTrackerToken(req)) {
        if (lat !== undefined && lon !== undefined) this.trackerController.pushPosition(lat, lon);
        this.trackerController.startFromSos();
        trackerStarted = true;
      }
      // `trackerStarted: false` con un tracker configurato = token mancante/scaduto: l'app lo dice, mai un silenzio.
      sendJson(res, 200, this.trackerController ? { beaconContentId: sighting.beaconContentId, trackerStarted } : { beaconContentId: sighting.beaconContentId });
    } catch (err) {
      // sendEmergencyBeacon()'s own validation throws for a rejected input (bad message/lat/lon —
      // 400) and an exhausted anti-flood budget (429) — distinguished by message content, same
      // convention handleSendNodeAppend() already uses above.
      const msg = (err as Error).message;
      sendJson(res, msg.includes("too many emergency beacons") ? 429 : 400, { error: msg });
    }
  }

  /**
   * `GET /api/discovery-directory` ("Internet come trasporto opzionale tra nodi mesh lontani",
   * `docs/next-steps.md`) — la rubrica pubblica del servizio di discovery configurato su questo gateway
   * (`node.getDiscoveryDirectory()`), inoltrata al telefono senza che quest'ultimo debba conoscere
   * l'indirizzo del servizio o affrontare eventuali problemi di CORS su di esso. **Sempre pubblico**,
   * stessa fascia di `/api/external-delivery-destinations` — mai `url`/indirizzi, solo nomi pubblici e
   * stato di verifica, nessuna password richiesta per leggerla. `200 []` se nessun servizio è
   * configurato (feature inattiva, uno stato normale); `502` se è configurato ma irraggiungibile (un
   * segnale diagnostico reale per l'operatore, mai confuso col caso "nessun servizio" sopra).
   */
  private async handleGetDiscoveryDirectory(res: ServerResponse): Promise<void> {
    try {
      sendJson(res, 200, await this.node.getDiscoveryDirectory());
    } catch (err) {
      sendJson(res, 502, { error: (err as Error).message });
    }
  }

  /**
   * `POST /api/discover-peer` (voce "Internet come trasporto opzionale", `docs/next-steps.md`) — chiede
   * al gateway di risolvere `nodeId` tramite il proprio servizio di discovery configurato e connettersi
   * all'indirizzo trovato (`node.connectToDiscoveredPeer()`) — la stessa identica azione di
   * `--connect <host:porta>` lato CLI, solo con l'indirizzo scoperto invece che digitato a mano. Gated
   * come ogni altra azione interattiva ordinaria (`allowServiceCalls && networkPassword`, stesso schema
   * di `handlePostEmergencyBeacon()`) — connettersi a un contatto remoto non è un'azione privilegiata
   * più di inviare un messaggio o condividere la propria posizione.
   */
  private async handleDiscoverPeer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { nodeId?: unknown } | null;
    if (typeof body?.nodeId !== "string" || body.nodeId.length === 0) {
      sendJson(res, 400, { error: "'nodeId' must be a non-empty string" });
      return;
    }

    try {
      const peerId = await this.node.connectToDiscoveredPeer(body.nodeId);
      sendJson(res, 200, { peerId });
    } catch (err) {
      // connectToDiscoveredPeer() lancia per: nessun servizio di discovery configurato su questo
      // gateway (404 — un errore di configurazione, non qualcosa che l'operatore del telefono può
      // correggere da qui), nodeId sconosciuto al servizio (404), o un fallimento della connessione
      // stessa una volta trovato l'indirizzo (502 — lo stesso trattamento che avrebbe --connect).
      const msg = (err as Error).message;
      sendJson(res, msg.includes("no discovery service configured") || msg.includes("does not know nodeId") ? 404 : 502, { error: msg });
    }
  }

  /**
   * `POST /api/relays` — registers or updates a physical relay's static
   * fields (`node.registerRelay()`). Same 404-then-401 gating as
   * `handleGetRelayRegistry()` — see `WebUiOptions.exposeRelayRegistry`'s
   * doc comment for why *both* directions share this one flag, unlike
   * location reports. Body validated by `extractRelayRegistration()`
   * (`relay-registry.ts`) — same defensive posture as every other
   * externally-sourced payload in this codebase, 400 on anything malformed.
   */
  private async handleRegisterRelay(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.exposeRelayRegistry || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;
    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }
    const fields = extractRelayRegistration(parsed);
    if (!fields) {
      sendJson(res, 400, { error: "invalid relay registration" });
      return;
    }
    const entry = this.node.registerRelay(fields);
    sendJson(res, 200, entry);
  }

  /**
   * `POST /api/relay-command` — sends a remote command (currently only
   * `"reboot"`) to a relay via `NomadNode.sendRelayCommand()`
   * (`docs/beacon.md`, "Fixed Relay e Registro dei relay"). Same
   * 404-then-401 gating as `handleRegisterRelay()`/`handleGetRelayRegistry()`
   * — this endpoint only exists on the same kind of deployment that manages
   * a relay registry at all, on `exposeRelayRegistry` — this is the
   * *origin*-side authentication only; the target relay's own
   * `minTrustForRelayCommand` gate is a separate, receiver-side decision
   * this endpoint has no visibility into (see `sendRelayCommand()`'s own
   * doc comment).
   */
  private async handleSendRelayCommand(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.exposeRelayRegistry || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { targetNodeId?: unknown; command?: unknown } | null;
    const targetNodeId = body?.targetNodeId;
    if (typeof targetNodeId !== "string" || targetNodeId.length === 0) {
      sendJson(res, 400, { error: "'targetNodeId' must be a non-empty string" });
      return;
    }
    const command = body?.command ?? "reboot";
    if (command !== "reboot") {
      sendJson(res, 400, { error: "'command' must be 'reboot'" });
      return;
    }

    try {
      this.node.sendRelayCommand(targetNodeId, command);
      sendJson(res, 200, { sent: true });
    } catch (err) {
      // sendRelayCommand()'s own validation throws for an unknown target encryption key (400 — a
      // client error: the target hasn't been discovered yet, not a server-side failure) and an
      // exhausted rate limit (429) — distinguished by message content, same convention as
      // handleSendNodeAppend().
      const message = (err as Error).message;
      sendJson(res, message.includes("too many relay commands") ? 429 : 400, { error: message });
    }
  }

  /**
   * `POST /api/external-delivery` — submits a "Consegna esterna differita"
   * (`docs/service-catalog.md`, `external-delivery.ts`) via
   * `NomadNode.sendExternalDelivery()`. Body `{ boxNodeId, destinationId,
   * publicKeyHex, dataBase64, password? }` — the first three fields are
   * never typed by the operator, only echoed back from whatever entry of
   * `GET /api/external-delivery-destinations` they picked in the client UI
   * (`docs/next-steps.md`'s own design: an operator selects a friendly
   * label, never handles a technical address). `password` is the one field
   * an operator genuinely types, only when the selected entry's
   * `requiresPassword` was true — hashed into `authProof` by
   * `sendExternalDelivery()` itself, never sent any further as-is.
   *
   * Same auth tier as `POST /api/drops`/`POST /api/node-append`
   * (`allowServiceCalls` + `networkPassword`, not `exposeRelayRegistry` or
   * any BOX-specific flag) — this node doesn't need to be the BOX itself,
   * only a gateway the operator is paired with; the packet is routed
   * mesh-wide toward `boxNodeId` regardless of which node originates it.
   *
   * Body size limit is sized dynamically off `node.maxExternalDeliveryPayloadBytes`
   * (base64 expands the raw byte count by ~4/3, plus a fixed allowance for
   * the JSON envelope's other, tiny fields) rather than a fixed constant
   * like every other handler here — unlike a chat message or a relay
   * command, this body's dominant field is an admin-configurable file
   * payload, so a fixed cap sized for the *default* would silently reject
   * a legitimate submission on a node configured with a larger cap.
   */
  private async handleSendExternalDelivery(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    const maxBodyBytes = Math.ceil((this.node.maxExternalDeliveryPayloadBytes * 4) / 3) + 4096;
    let raw: Buffer;
    try {
      raw = await readRequestBody(req, maxBodyBytes, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as
      | { boxNodeId?: unknown; destinationId?: unknown; publicKeyHex?: unknown; dataBase64?: unknown; password?: unknown }
      | null;
    const boxNodeId = body?.boxNodeId;
    if (typeof boxNodeId !== "string" || boxNodeId.length === 0) {
      sendJson(res, 400, { error: "'boxNodeId' must be a non-empty string" });
      return;
    }
    if (boxNodeId === this.node.nodeId) {
      // A self-addressed destination is meaningless (there is no "external" to deliver to) — rejected
      // here rather than left to fall through: floodExcept()'s isUnicastElsewhere is false for a
      // packet addressed to this node's own id, so neither of awaitDeliveryStatus()'s events would ever
      // fire and every such request would silently stall for the full timeout (found by review).
      sendJson(res, 400, { error: "'boxNodeId' cannot be this node's own id" });
      return;
    }
    const destinationId = body?.destinationId;
    if (typeof destinationId !== "string" || destinationId.length === 0) {
      sendJson(res, 400, { error: "'destinationId' must be a non-empty string" });
      return;
    }
    const publicKeyHex = body?.publicKeyHex;
    if (typeof publicKeyHex !== "string" || publicKeyHex.length === 0) {
      sendJson(res, 400, { error: "'publicKeyHex' must be a non-empty string" });
      return;
    }
    const dataBase64 = body?.dataBase64;
    if (typeof dataBase64 !== "string" || dataBase64.length === 0) {
      sendJson(res, 400, { error: "'dataBase64' must be a non-empty string" });
      return;
    }
    const password = body?.password;
    if (password !== undefined && typeof password !== "string") {
      sendJson(res, 400, { error: "'password' must be a string" });
      return;
    }

    // Buffer.from(..., "base64") never throws (Node's decoder silently skips invalid characters
    // instead) — the only observable failure mode of a garbage input is decoding to zero/fewer
    // bytes than expected, caught below rather than via a try/catch that could never fire.
    const data = Buffer.from(dataBase64, "base64");
    if (data.length === 0) {
      sendJson(res, 400, { error: "'dataBase64' decoded to an empty file" });
      return;
    }

    try {
      const { id: packetId, status } = await this.awaitDeliveryStatus(() =>
        this.node.sendExternalDelivery(boxNodeId, destinationId, publicKeyHex, data, { password }),
      );
      sendJson(res, 200, { sent: true, packetId, status });
    } catch (err) {
      // sendExternalDelivery()'s own validation throws for oversized destinationId/data (400, the
      // client picked/attached something outside this node's configured caps) — no rate limit exists
      // on this path (unlike appendToNode()/sendRelayCommand()), so every failure here is a 400.
      sendJson(res, 400, { error: (err as Error).message });
    }
  }

  /**
   * `GET /api/map-info` — this gateway's map name/zoom range/bounds, so
   * `mapview.js` knows what it can ask for before it asks. 404 when
   * `mapTiles` isn't configured (`WebUiOptions.mapTiles`), same "don't
   * confirm what you're not offering" posture as every other capability-gated
   * endpoint here — never authenticated, see that option's own doc comment
   * for why.
   */
  private handleGetMapInfo(res: ServerResponse): void {
    if (!this.mapTiles) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    sendJson(res, 200, this.mapTiles.metadata);
  }

  /**
   * `GET /api/map-tiles/:z/:x/:y` — raw tile bytes read straight from the
   * local MBTiles file (`map-tiles.ts`), never routed through
   * `ContentStore`/the mesh (see `MbtilesReader`'s doc comment for why).
   * 404 for every "nothing to serve" case alike — feature not configured,
   * malformed or out-of-range z/x/y in the path, or a z/x/y this file
   * simply has no tile for — a client can't distinguish these from each
   * other and doesn't need to: all four mean "don't draw a tile here".
   *
   * **Rate-limited** (`checkMapTileRateLimit()` below), unlike every other
   * endpoint on this class — found by review: `MbtilesReader.getTile()` is
   * a synchronous `node:sqlite` query on Node's single thread, and this
   * endpoint is unauthenticated and reachable by anyone on the LAN. The
   * MBTiles spec doesn't guarantee a `(zoom_level, tile_column, tile_row)`
   * index exists in an operator-supplied file — without one, a burst of
   * guaranteed-miss requests (e.g. wildly out-of-range x/y) forces a full
   * table scan each, which could stall this node's single event loop for
   * everyone. Bounding z/x/y against the file's own declared range (below)
   * closes the cheap, obviously-wrong case at zero query cost; the rate
   * limit is the real backstop, same reasoning `InternetGateway` already
   * applies to its own unauthenticated caller (`docs/security.md` #45) —
   * keyed by source IP here rather than a mesh node id, since a raw TCP
   * connection's peer address isn't spoofable the cheap way `fromNodeId` is
   * on a `SERVICE_REQUEST`, making a per-IP limit alone (no global tier)
   * meaningful on its own.
   */
  private handleGetMapTile(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    if (!this.mapTiles) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const parts = pathname.slice("/api/map-tiles/".length).split("/");
    // `parts.some((p) => p === "")` matters on its own: Number("") is 0, not NaN, so without this an
    // empty segment (e.g. a trailing slash, "/api/map-tiles/10/512/") would silently parse as z=10/
    // x=512/y=0 instead of being rejected as malformed — found by review, same Number("")===0 footgun
    // map-tiles.ts's own parseFiniteInt() already guards against for MBTiles metadata parsing.
    if (parts.length !== 3 || parts.some((part) => part === "")) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const [z, x, y] = parts.map((part) => Number(part));
    // z capped at a fixed, sane absolute bound *before* computing 2**z below — real maps never go
    // anywhere near this deep (z20 is already sub-meter resolution), and without this cap a z far
    // beyond it would make 2**z overflow to Infinity, turning the "in range" check below into a
    // silent no-op instead of a rejection.
    if (![z, x, y].every((n) => Number.isInteger(n) && n >= 0) || z > 30) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const { minzoom, maxzoom } = this.mapTiles.metadata;
    const maxTileIndex = 2 ** z - 1;
    if ((minzoom !== undefined && z < minzoom) || (maxzoom !== undefined && z > maxzoom) || x > maxTileIndex || y > maxTileIndex) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.checkMapTileRateLimit(req)) {
      sendJson(res, 429, { error: "too many map tile requests, slow down" });
      return;
    }
    const tile = this.mapTiles.getTile(z, x, y);
    if (!tile) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    // A given z/x/y always resolves to the same bytes for the lifetime of this MBTiles file (never
    // mutated by this reader), so the browser can cache tiles indefinitely instead of re-requesting
    // the same ones on every pan — mapview.js deliberately rebuilds its tile grid on every render
    // rather than keeping its own DOM-level cache, relying on exactly this for repeat-view speed.
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    sendBinary(res, 200, this.mapTiles.metadata.contentType, tile);
  }

  /**
   * `true` when this request may proceed, `false` once the calling IP has
   * exceeded `MAX_MAP_TILE_REQUESTS_PER_WINDOW` within `MAP_TILE_RATE_LIMIT_WINDOW_MS`
   * — generous enough for legitimate rapid panning/zooming (a viewport
   * redraw requests a few dozen tiles at once, most already
   * browser-cached via the `Cache-Control` above) while still bounding the
   * worst case from a single source. No `evictionScore`/trust weighting
   * here (unlike `InternetGateway`'s `rateLimitState`) — a source IP isn't
   * a mesh identity an attacker can mint for free the way a fake
   * `fromNodeId` is, so a plain FIFO bound on tracked IPs is enough.
   */
  private checkMapTileRateLimit(req: IncomingMessage): boolean {
    const key = req.socket.remoteAddress ?? "unknown";
    const now = Date.now();
    const entry = this.mapTileRateLimitState.get(key);
    if (!entry || now - entry.windowStart >= MAP_TILE_RATE_LIMIT_WINDOW_MS) {
      this.mapTileRateLimitState.set(key, { windowStart: now, count: 1 });
      return true;
    }
    if (entry.count >= MAX_MAP_TILE_REQUESTS_PER_WINDOW) return false;
    entry.count++;
    return true;
  }

  /**
   * `POST /api/location-report` — shares this node's own current position
   * (body `{ lat, lon, accuracy? }`) via `NomadNode.shareLocation()`. Gated
   * on `allowServiceCalls` like `POST /api/messages` — works on **any**
   * gateway a phone is paired to, not just a dedicated registry node (it's
   * the sender's side of the exchange, unrelated to `exposeLocationRegistry`,
   * which only gates *reading* a registry back). `lat`/`lon`/`accuracy`'s
   * actual range validation happens inside `shareLocation()` itself — this
   * only checks they're numbers before calling it, same split as
   * `handleCreateGroup()`'s shallow shape check before `createGroup()`'s own
   * deeper validation.
   */
  private async handleShareLocation(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.allowServiceCalls || !this.networkPassword) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!this.authorize(req, res, this.networkPassword)) return;

    let raw: Buffer;
    try {
      raw = await readRequestBody(req, MAX_MESSAGE_BODY_BYTES, MAX_CALL_BODY_READ_MS);
    } catch (err) {
      if (res.writableEnded || res.destroyed) return; // connection already gone — nothing to answer
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "request body too large" });
      } else if (err instanceof Error && err.message.includes("timed out")) {
        sendJson(res, 408, { error: "timed out waiting for the request body" });
      } else {
        sendJson(res, 400, { error: "failed to read request body" });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "malformed JSON body" });
      return;
    }

    const body = parsed as { lat?: unknown; lon?: unknown; accuracy?: unknown } | null;
    if (typeof body?.lat !== "number" || typeof body?.lon !== "number") {
      sendJson(res, 400, { error: "'lat' and 'lon' must be numbers" });
      return;
    }
    if (body.accuracy !== undefined && typeof body.accuracy !== "number") {
      sendJson(res, 400, { error: "'accuracy' must be a number" });
      return;
    }

    try {
      await this.node.shareLocation({ lat: body.lat, lon: body.lon, accuracy: body.accuracy });
      sendJson(res, 200, { ok: true });
    } catch (err) {
      // shareLocation()'s own throws are either its own input validation (out-of-range lat/lon/accuracy,
      // always prefixed "shareLocation:", 400) or "no registry discovered"/"encryption key not known
      // yet" (both effectively "can't reach a registry right now") — mapped to 404, the same
      // convention handleSendMessage()/handleCreateGroup() already use for an unreachable recipient.
      const message = (err as Error).message;
      sendJson(res, message.startsWith("shareLocation:") ? 400 : 404, { error: message });
    }
  }

  /**
   * Shared Bearer-token check for every endpoint gated behind the network password — callers must first confirm
   * `expectedPassword` is set (the `!this.allowServiceCalls || !this.networkPassword` guard each of them already has) so
   * TypeScript narrows it to `string` here. Sends the failure response itself and returns false: `429` with
   * `Retry-After` for an address blocked by the attempt limit (docs/security.md voce #143: checked BEFORE the password,
   * so a blocked address cannot keep guessing — and only on these protected endpoints, never on the public ones), `401`
   * otherwise. Only a presented-and-wrong `Authorization` counts as a failed attempt; a missing header does not.
   */
  private authorize(req: IncomingMessage, res: ServerResponse, expectedPassword: string): boolean {
    const authHeader = req.headers.authorization;
    const presented = typeof authHeader === "string";
    if (this.authThrottle && presented) {
      const wait = this.authThrottle.lockedForSeconds(req.socket.remoteAddress);
      if (wait > 0) {
        res.setHeader("Retry-After", String(wait));
        sendJson(res, 429, { error: "too many failed attempts, try again later" });
        return false;
      }
    }
    const provided = presented && authHeader.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
    const ok = provided !== undefined && timingSafeStringEqual(provided, expectedPassword);
    if (this.authThrottle && presented) {
      // a success clears the address's count: whoever already holds the password has nothing left to guess
      if (ok) this.authThrottle.recordSuccess(req.socket.remoteAddress);
      else this.authThrottle.recordFailure(req.socket.remoteAddress);
    }
    if (!ok) sendJson(res, 401, { error: "missing or invalid network password" });
    return ok;
  }
}

/** Mirrors the definition `/api/status`'s own `services` count already uses ("known to this node and currently marked available") — the same bar `POST /api/call` requires a `serviceId` to clear before `callService()` is ever invoked. */
function isKnownAvailableService(node: NomadNode, serviceId: string): boolean {
  return node.listKnownServices().some((announcement) => announcement.serviceId === serviceId && announcement.availability);
}

const MAX_CALL_BODY_BYTES = 262_144; // generous for a service call payload, nowhere near CHUNK_SIZE
const MAX_CALL_BODY_READ_MS = 10_000; // bounds how long a slow/trickling body is tolerated (loopback-http-server.ts), well under Node's own 300s default
/** Lunghezza massima di `idempotencyKey` in `POST /api/drops` (un UUID ne usa 36). */
const MAX_IDEMPOTENCY_KEY_LENGTH = 100;
const MAX_MESSAGE_BODY_BYTES = 65_536; // a chat message's JSON body is tiny compared to a service call's
const DELIVERY_STATUS_AWAIT_MS = 1500; // generous for local async I/O to settle; see awaitDeliveryStatus()'s own doc comment for the timeout default
const DEFAULT_CALL_TIMEOUT_MS = 5000;
const MAX_CALL_TIMEOUT_MS = 15000; // caps how long a single POST /api/call can hold a connection open

/** Pure so it's unit-testable without actually waiting out a timeout (see tests/unit/web-ui.test.ts) — a positive number is honored up to `MAX_CALL_TIMEOUT_MS`; anything else (missing, non-number, zero, negative) falls back to `DEFAULT_CALL_TIMEOUT_MS`. Exported for that reason, not because callers outside this module have any other use for it. */
export function resolveCallTimeoutMs(requestedTimeoutMs: unknown): number {
  const requested = typeof requestedTimeoutMs === "number" && requestedTimeoutMs > 0 ? requestedTimeoutMs : DEFAULT_CALL_TIMEOUT_MS;
  return Math.min(requested, MAX_CALL_TIMEOUT_MS);
}

/** Constant-time string comparison for the network password — a naive `===` would leak how many leading bytes matched through response timing. Different lengths are rejected before the timing-safe compare, since `timingSafeEqual` requires equal-length buffers and leaking the password's length is an accepted, far smaller risk than leaking its bytes. */
function timingSafeStringEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// Crockford's Base32 alphabet: digits 0-9 plus the 22 letters left after excluding I, L, O, U —
// not 0/O/1/I/L as a naive reading might suggest. Excluding I/L/O (rather than also dropping 0/1)
// is what makes this work out to exactly 32 symbols (36 alphanumerics minus 4), which is what makes
// `randomBytes()[i] % NETWORK_PASSWORD_ALPHABET.length` free of modulo bias (256 divides evenly by
// 32); a 0/O/1/I/L-style exclusion removes 5 characters, leaving 31, which does NOT divide 256
// evenly and re-introduces exactly the bias this alphabet exists to avoid. The digits 0 and 1 stay
// in — with O and I gone, neither is visually confusable with anything else in the set anymore.
const NETWORK_PASSWORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Generates a short, typeable network password (e.g. `K7XM-2QRT`) — the
 * same spirit as a Wi-Fi router's default WPA key printed on its sticker:
 * easy to read off a screen and type on a phone once, not a maximally
 * strong secret. 8 symbols from a 32-symbol alphabet (`NETWORK_PASSWORD_ALPHABET`,
 * chosen so 256 divides evenly into 32 — no modulo bias from
 * `randomBytes()`) is exactly 40 bits of entropy, comfortably enough for a
 * LAN-local pairing secret that a network operator regenerates per node
 * restart (`cli.ts`), not for defending against a sustained remote
 * attacker with unlimited guesses.
 */
export function generateNetworkPassword(): string {
  const bytes = randomBytes(8);
  let chars = "";
  for (let i = 0; i < bytes.length; i++) chars += NETWORK_PASSWORD_ALPHABET[bytes[i] % NETWORK_PASSWORD_ALPHABET.length];
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}
