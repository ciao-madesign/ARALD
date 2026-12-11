// ARALD mobile client (Passo 1, Wi-Fi/TCP — docs/next-steps.md Opzione H). Plain JS, no
// framework, same discipline as node/src/web-ui.ts's own page: every value from the network goes
// through textContent (never innerHTML), because a peer's declared content name, service id, or
// capability list is untrusted input this app renders, exactly like the desktop status page does.
// Icons referenced via iconEl() point at static <symbol> ids defined once in index.html — never
// built from network data, so they carry no such risk.

const STORAGE_KEY_URL = "arald.gatewayUrl";
const STORAGE_KEY_PASSWORD = "arald.networkPassword";
const STORAGE_KEY_TRACKER_TOKEN = "arald.trackerToken"; // token dedicato al tracker (docs/security.md #158), mai la password di rete
const STORAGE_KEY_CONTACT_NAMES = "arald.contactNames";
const STORAGE_KEY_INTRO_SEEN = "arald.introSeen";
// Bivio di primo avvio (docs/next-steps.md, "Wizard di primo avvio per chi scarica solo l'app e/o
// acquista una Card") — risposto una sola volta per dispositivo, mai più ripresentato dopo
// (#welcome-screen/showWelcomeScreen() in fondo a questo file). STORAGE_KEY_HAS_CARD non gate
// alcuna funzionalità di questo file oggi (il canale SOS via Bluetooth funziona identicamente per
// chiunque) — serve solo a personalizzare la guida iniziale, quando verrà costruita.
const STORAGE_KEY_WELCOME_DONE = "arald.welcomeDone";
const STORAGE_KEY_HAS_CARD = "arald.hasCard";
// Guida iniziale (docs/next-steps.md, "Guida iniziale all'utilizzo dell'app") — mostrata una sola
// volta in assoluto, indipendente da STORAGE_KEY_WELCOME_DONE: quest'ultimo segna solo che il bivio
// Card/gateway è stato risposto, non che il tour è stato visto (vedi startTour()/finishTour() più
// sotto, agganciati ai due soli punti di primo ingresso reale nella dashboard).
const STORAGE_KEY_TOUR_SEEN = "arald.tourSeen";
const MAX_CONTACT_NAME_LENGTH = 40;

/**
 * Nicknames for other people (docs/security.md — "Rubrica locale") — a UX-audit fix for every nodeId
 * shown as a person being an unreadable technical id (e.g. "NODE-a3f92b1c"). Deliberately a *local*
 * rubrica, never a protocol change: a nickname is assigned by, saved on, and only ever shown on THIS
 * device — never transmitted, never synced with the mesh, exactly like a phone's own contact list.
 * This also sidesteps a real risk a broadcast nickname would introduce: packet.source (and therefore
 * any peer/author id) is never cryptographically authenticated (CLAUDE.md, "Binding crittografico"),
 * so a name declared over the network could impersonate anyone; a name only ever chosen by the reader
 * carries no such risk.
 */
// In-memory cache of the parsed contactNames blob — getContactName() is called once per row for
// every peer/location-report/channel-or-group-message-author on every render pass, which the 3-5s
// periodic polls repeat continuously; without this, that's a redundant localStorage.getItem() +
// JSON.parse() of the *entire* map per row per tick (found by review). Safe to cache indefinitely:
// setContactName() below is the map's only writer anywhere in this file, and it keeps the cache in
// lockstep with every write, so there is no other code path that could make it go stale.
let contactNamesCache = null;

function loadContactNames() {
  if (contactNamesCache) return contactNamesCache;
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CONTACT_NAMES);
    const parsed = raw ? JSON.parse(raw) : {};
    contactNamesCache = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    contactNamesCache = {};
  }
  return contactNamesCache;
}

/** The nickname this device's user assigned to `nodeId`, or `fallback` (the technical id) if none. */
function getContactName(nodeId, fallback) {
  const name = loadContactNames()[nodeId];
  return typeof name === "string" && name.length > 0 ? name : fallback;
}

/** Saves (or, given an empty/whitespace-only name, clears) this device's own nickname for `nodeId`. */
function setContactName(nodeId, name) {
  const names = loadContactNames();
  const trimmed = (name || "").trim().slice(0, MAX_CONTACT_NAME_LENGTH);
  if (trimmed) names[nodeId] = trimmed;
  else delete names[nodeId];
  contactNamesCache = names;
  try {
    localStorage.setItem(STORAGE_KEY_CONTACT_NAMES, JSON.stringify(names));
  } catch {
    // Storage full or unavailable (e.g. private browsing) — the rename just doesn't persist this
    // time, not worth surfacing as an error for a purely cosmetic, non-destructive local preference.
  }
}

const STORAGE_KEY_REMOTE_CONTACTS = "arald.remoteContacts";

/**
 * "Internet come trasporto opzionale tra nodi mesh lontani" (docs/next-steps.md) — la rubrica
 * *privata* dei nodeId salvati da questo utente (separata dalla rubrica pubblica, che vive sul
 * servizio di discovery stesso e arriva via GET /api/discovery-directory, mai salvata qui). Un
 * array di nodeId puro: il NOME visualizzato riusa `contactNamesCache`/`getContactName()` già
 * esistente (generico, non legato ai soli vicini — vedi sopra), perché questa struttura serve solo
 * a rispondere a "quali nodeId sono miei contatti", non "come si chiamano". Locale, mai
 * trasmessa/sincronizzata — stessa postura di contactNamesCache, nessun limite artificiale di
 * dimensione: alimentata solo da un click esplicito di questo utente, mai dalla rete.
 */
let remoteContactsCache = null;

function loadRemoteContacts() {
  if (remoteContactsCache) return remoteContactsCache;
  try {
    const raw = localStorage.getItem(STORAGE_KEY_REMOTE_CONTACTS);
    const parsed = raw ? JSON.parse(raw) : [];
    remoteContactsCache = Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string" && id.length > 0) : [];
  } catch {
    remoteContactsCache = [];
  }
  return remoteContactsCache;
}

function saveRemoteContacts(ids) {
  remoteContactsCache = ids;
  try {
    localStorage.setItem(STORAGE_KEY_REMOTE_CONTACTS, JSON.stringify(ids));
  } catch {
    // Storage piena/non disponibile — stessa postura non bloccante di setContactName().
  }
}

function addRemoteContact(nodeId) {
  const ids = loadRemoteContacts();
  if (!ids.includes(nodeId)) saveRemoteContacts(ids.concat([nodeId]));
}

function removeRemoteContact(nodeId) {
  saveRemoteContacts(loadRemoteContacts().filter((id) => id !== nodeId));
}

const STORAGE_KEY_ACTIVITY_LOG = "arald.activityLog";
const MAX_ACTIVITY_LOG_ENTRIES = 50;

/**
 * "Le mie attività" (docs/security.md voce #86, UX/UI audit) — a purely local, user-authored log of
 * every outbound send made from this device (message, external delivery, drop, channel post, SOS),
 * never synced or transmitted. Same in-memory cache + try/catch persistence pattern as
 * contactNamesCache/loadContactNames() above. `status` is one of:
 *   - "sent" / "queued" — from the gateway's own response body for a unicast send (message, external
 *     delivery): whether NomadNode.floodExcept() handed the packet to a neighbor or had to queue it
 *     locally (no reachable peer yet). Never "delivered" — this mesh has no end-to-end delivery
 *     confirmation for these packet types (only the unused MessageType.ACK/DATA pair does), so showing
 *     anything stronger than "left this device" would be showing something false.
 *   - "published" — Bacheca/Canali: a broadcast, pull-based publish that always succeeds locally the
 *     moment the call returns (NomadNode.publishContent()), no "queued" concept applies the same way.
 *   - "sent" for a phone-originated BLE SOS (ble-client.js) — a Bluetooth broadcast burst, never
 *     routed through this gateway at all, so there is no HTTP response to read a status from.
 */
let activityLogCache = null;

function loadActivityLog() {
  if (activityLogCache) return activityLogCache;
  try {
    const raw = localStorage.getItem(STORAGE_KEY_ACTIVITY_LOG);
    const parsed = raw ? JSON.parse(raw) : [];
    activityLogCache = Array.isArray(parsed) ? parsed : [];
  } catch {
    activityLogCache = [];
  }
  return activityLogCache;
}

/**
 * `ref` (opzionale) lega la voce a qualcosa che può cambiare stato dopo — oggi il `queueId` di un drop
 * in coda (drop-queue.js): `updateActivity()` lo ritrova e ne aggiorna lo stato quando il Box lo
 * accetta, lo rifiuta o la voce scade. Le voci senza `ref` non cambiano mai.
 */
function recordActivity(type, label, status, ref) {
  const entries = loadActivityLog();
  entries.unshift({ type, label, status, ref, timestamp: Date.now() });
  entries.length = Math.min(entries.length, MAX_ACTIVITY_LOG_ENTRIES);
  activityLogCache = entries;
  persistActivityLog();
  renderActivityLog();
}

function persistActivityLog() {
  try {
    localStorage.setItem(STORAGE_KEY_ACTIVITY_LOG, JSON.stringify(activityLogCache));
  } catch {
    // Storage full or unavailable — same accepted degradation as setContactName() above: the entry
    // still renders for this page view, it just won't survive a reload.
  }
}

/** Aggiorna lo stato della voce con questo `ref`, se è ancora nel registro (può essere uscita dalle ultime MAX_ACTIVITY_LOG_ENTRIES). */
function updateActivity(ref, status) {
  if (!ref) return;
  const entry = loadActivityLog().find((e) => e && e.ref === ref);
  if (!entry || entry.status === status) return;
  entry.status = status;
  persistActivityLog();
  renderActivityLog();
}

const ACTIVITY_TYPE_LABELS = { message: "Messaggio", "external-delivery": "Invio a un'organizzazione", drop: "Bacheca", channel: "Canale", sos: "SOS" };
const ACTIVITY_STATUS_TEXT = { sent: "Inviato", queued: "In coda — verrà inoltrato appena c'è un vicino nelle vicinanze", published: "Pubblicato" };
/** Overrides ACTIVITY_STATUS_TEXT for a (type, status) pair that reads better as its own dedicated phrase than as a generic verb + type label (docs/security.md voce #87, Fase 2 dell'audit UX/UI; "queued" aggiunto dalla coda SOS persistente, docs/next-steps.md voci #106/#107) — "SOS trasmesso" è una conferma diretta e rassicurante per l'unica azione dove conta di più, invece del generico "Inviato"; "in attesa di trasmissione" nomina esplicitamente il comportamento automatico della coda multi-canale (gateway o Bluetooth, il primo che funziona) invece del testo generico pensato per un pacchetto unicast già instradato. */
const ACTIVITY_STATUS_TEXT_OVERRIDE = {
  sos: { sent: "SOS trasmesso", queued: "In attesa di trasmissione — verrà inviato appena un canale sarà disponibile (gateway o Bluetooth)" },
  drop: {
    queued: "In attesa del Box — verrà pubblicata appena il Box sarà raggiungibile",
    published: "Pubblicata",
    failed: "Non pubblicata — il Box l'ha rifiutata",
    expired: "Scaduta prima di poter essere pubblicata",
  },
};

function activityStatusText(type, status) {
  const override = ACTIVITY_STATUS_TEXT_OVERRIDE[type];
  return (override && override[status]) || ACTIVITY_STATUS_TEXT[status] || status;
}

/** Renders the current activityLogCache — called once from recordActivity() right after a send, never on the periodic refreshAll() poll: this list only ever changes because of something this device itself just did, not because of new network state arriving. */
function renderActivityLog() {
  const list = document.getElementById("activity-log");
  if (!list) return;
  const entries = loadActivityLog();
  document.getElementById("activity-count").textContent = entries.length > 0 ? String(entries.length) : "";
  if (renderEmptyIfNeeded(list, entries, "Non hai ancora inviato nulla.", "send")) return;
  for (const entry of entries) {
    const typeLabel = ACTIVITY_TYPE_LABELS[entry.type] || entry.type;
    const li = el("li", null, [
      el("div", { className: "row" }, [
        el("span", { className: "row-title", textContent: entry.label ? typeLabel + " — " + entry.label : typeLabel }),
        el("span", { className: "muted", textContent: timeAgo(entry.timestamp) }),
      ]),
      el("div", { className: "tags" }, [el("span", { className: "tag", textContent: activityStatusText(entry.type, entry.status) })]),
    ]);
    list.append(li);
  }
}

// A serviceId no real service will ever register (real ones are always "service://..." per spec
// §35-37) — used only to probe whether a network password is accepted by POST /api/call without
// actually invoking anything. handleCall() (node/src/web-ui.ts) checks the password before it looks
// at serviceId, so the response to this probe is 401 for a wrong password and something else (404,
// since this id is obviously unknown) for a correct one — that's the only distinction this reads.
const PROBE_SERVICE_ID = "__arald_setup_probe__";

// Matches the URI node/src/web-ui.ts's GET /api/pairing builds and QR-encodes (buildPairingUri()) —
// keep in sync if that format ever changes.
const PAIRING_URI_PREFIX = "arald://pair?";

/**
 * Parses a scanned QR payload back into {host, password}, or null if it isn't one of ours. The `n`
 * (network name) param the QR also carries is cosmetic only — nothing in this app displays it
 * mid-scan, so it's intentionally not extracted here rather than kept as unused parsed state; add it
 * back if a "hai scansionato: <nome>" confirmation step is ever built. Never trusts the content
 * beyond this — the caller still runs it through the exact same validateNetworkPassword() probe as
 * manually-typed credentials before saving anything, since a QR is just a faster way to fill the
 * form, not a bypass of the checks that apply to filling it by hand.
 */
function parsePairingUri(text) {
  if (typeof text !== "string" || !text.startsWith(PAIRING_URI_PREFIX)) return null;
  const params = new URLSearchParams(text.slice(PAIRING_URI_PREFIX.length));
  const host = params.get("h");
  const password = params.get("p");
  if (!host || !password) return null;
  return { host, password };
}

const TRUST_LABELS = {
  UNKNOWN: "Sconosciuto",
  SEEN: "Visto",
  VERIFIED: "Verificato",
  TRUSTED: "Fidato",
  ADMIN: "Admin",
};

let gatewayUrl = localStorage.getItem(STORAGE_KEY_URL) || "";
let networkPassword = localStorage.getItem(STORAGE_KEY_PASSWORD) || "";
let refreshTimer;
/** This node's own node id, from the last /api/status response — set by renderStats(), read by renderChannelMessages() to tell a group channel message this device sent apart from one authored by someone else. */
let myNodeId = null;

// Read calls get a shorter client-side budget than POST /api/call, whose own server-side cap
// (MAX_CALL_TIMEOUT_MS, node/src/web-ui.ts) is 15s — set a bit above that so the server's own
// timeout has a chance to produce a clean error first in the common case, while still guaranteeing
// this app never hangs forever if the connection itself dies (e.g. the phone loses Wi-Fi mid-call).
const READ_TIMEOUT_MS = 10000;
const CALL_TIMEOUT_MS = 20000;

function normalizeGatewayUrl(input) {
  const trimmed = input.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return "http://" + trimmed;
}

function apiUrl(path) {
  return gatewayUrl + path;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } catch (err) {
    if (err.name === "AbortError") throw new Error("richiesta scaduta, controlla la connessione");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(path) {
  const res = await fetchWithTimeout(apiUrl(path), undefined, READ_TIMEOUT_MS);
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

/** POST /api/call (node/src/web-ui.ts) — the one write endpoint, gated by the network password entered during setup. Rejects with `err.status` set when the gateway answered (as opposed to a network/timeout failure), so callers can react to e.g. a wrong network password (401) specifically. */
async function callService(serviceId, payload) {
  const res = await fetchWithTimeout(
    apiUrl("/api/call"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify({ serviceId, payload }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return body.result;
}

/**
 * GET /api/messages?peer=... (node/src/web-ui.ts) — unlike fetchJson()'s other callers, this needs
 * the network-password Authorization header: message text is "Private messages" (spec §56), not
 * public mesh state like /api/peers/services/content, so it's gated the same way POST /api/call is.
 */
async function fetchMessages(peer) {
  const res = await fetchWithTimeout(
    apiUrl("/api/messages?peer=" + encodeURIComponent(peer)),
    { headers: { Authorization: "Bearer " + networkPassword } },
    READ_TIMEOUT_MS,
  );
  if (res.status === 401) {
    handlePasswordRejected();
    throw new Error("password di rete non valida");
  }
  if (!res.ok) throw new Error("HTTP " + res.status);
  const body = await res.json();
  return body.messages;
}

/** POST /api/messages (node/src/web-ui.ts) — sends a 1:1 encrypted chat message. Mirrors callService()'s err.status convention so callers can react to a rejected password the same way. */
async function sendChatMessage(to, text) {
  const res = await fetchWithTimeout(
    apiUrl("/api/messages"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify({ to, text }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return { id: body.id, status: body.status };
}

/**
 * GET /api/channel-messages?channel=... (node/src/web-ui.ts) — unlike fetchMessages() above, this
 * needs no Authorization header at all: a public channel's contents are public mesh state by
 * definition (docs/next-steps.md Opzione J), not "Private messages" (spec §56), so it's the same
 * always-readable tier as fetchJson()'s other callers (/api/peers, /api/content, ...).
 */
async function fetchChannelMessages(channel) {
  const body = await fetchJson("/api/channel-messages?channel=" + encodeURIComponent(channel));
  return body.messages;
}

/** POST /api/channel-messages (node/src/web-ui.ts) — publishes a message to a public channel. Same auth/err.status convention as sendChatMessage() — posting, unlike reading, still needs the network password. */
async function sendChannelMessage(channel, text) {
  const res = await fetchWithTimeout(
    apiUrl("/api/channel-messages"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify({ channel, text }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return body.message;
}

/** GET /api/groups (node/src/web-ui.ts) — the encrypted groups this device is a member of. Authenticated, same tier as fetchMessages(): a group's name/membership is private (spec §56), not public mesh state like a channel's. */
async function fetchGroups() {
  const res = await fetchWithTimeout(apiUrl("/api/groups"), { headers: { Authorization: "Bearer " + networkPassword } }, READ_TIMEOUT_MS);
  if (res.status === 401) {
    handlePasswordRejected();
    throw new Error("password di rete non valida");
  }
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

/** GET /api/group-messages?groupId=... (node/src/web-ui.ts) — the decrypted message history for a group this device is a member of. Same auth as fetchGroups(). */
async function fetchGroupMessages(groupId) {
  const res = await fetchWithTimeout(
    apiUrl("/api/group-messages?groupId=" + encodeURIComponent(groupId)),
    { headers: { Authorization: "Bearer " + networkPassword } },
    READ_TIMEOUT_MS,
  );
  if (res.status === 401) {
    handlePasswordRejected();
    throw new Error("password di rete non valida");
  }
  if (!res.ok) throw new Error("HTTP " + res.status);
  const body = await res.json();
  return body.messages;
}

/** POST /api/group-messages (node/src/web-ui.ts) — sends a message to a group this device is already a member of. Same err.status convention as sendChatMessage()/sendChannelMessage(). */
async function sendGroupMessage(groupId, text) {
  const res = await fetchWithTimeout(
    apiUrl("/api/group-messages"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify({ groupId, text }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return body.message;
}

/** POST /api/groups (node/src/web-ui.ts) — creates a new encrypted group with a fixed membership decided now (no add/remove-member in this v1, see groups.ts). Same err.status convention as the others above. */
async function createGroup(name, members) {
  const res = await fetchWithTimeout(
    apiUrl("/api/groups"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify({ name, members }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return body.group;
}

/**
 * POST /api/drops (node/src/web-ui.ts) — publishes a drop (a location-tagged public notice,
 * docs/next-steps.md; concept credited to BitChat's mesh-local BoardManager, Unlicense/public domain —
 * see node/src/drops.ts's own doc comment). `lat`/`lon` are always the caller's own current position
 * (see createDropFromHere()'s doc comment below), never typed in by hand.
 */
function newDropKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return "d-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
}

async function createDrop({ text, lat, lon, label, kind, expiresInMs, idempotencyKey, createdAt }) {
  const res = await fetchWithTimeout(
    apiUrl("/api/drops"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      // `expiresInMs` solo per un drop uscito dalla coda (drop-queue.js): riporta al nodo la vita
      // residua, così un drop pubblicato dopo ore di attesa non vive di nuovo per il tempo pieno.
      // `idempotencyKey` (= queueId) e `createdAt`: il Box non pubblica due volte la stessa chiave e
      // data il drop all'ora in cui è stato scritto, non a quella in cui esce dalla coda (voce #150).
      body: JSON.stringify({ text, lat, lon, label, kind, expiresInMs, idempotencyKey, createdAt }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return body.drop;
}

/**
 * GET /api/discovery-directory (node/src/web-ui.ts) — sempre pubblico, mai richiede la password di
 * rete (la rubrica pubblica del servizio di discovery è per costruzione non sensibile). A differenza
 * di fetchJson(), non rilancia mai: un operatore che ha configurato un servizio di discovery ora
 * irraggiungibile non deve far fallire l'intero refreshAll() (lo stesso Promise.all di decine di
 * altre fetch) solo per questa voce facoltativa — stessa postura di grado-degradazione già usata da
 * fetchRelayRegistry()/fetchLocationRegistry() per un 404.
 *
 * Restituisce `null` specificamente su un 502 ("servizio di discovery configurato ma irraggiungibile
 * al momento", NomadNode.getDiscoveryDirectory()) — distinto da `[]` ("nessun servizio configurato",
 * o "servizio raggiungibile ma rubrica vuota"). Trovato dalla revisione: confondere i due casi
 * nasconderebbe all'operatore un segnale diagnostico reale (il SUO servizio è giù) dietro una lista
 * pubblica che sembra identica a una genuinamente vuota — renderDiscoveryDirectory() sotto mostra un
 * messaggio distinto per questo caso.
 */
async function fetchDiscoveryDirectory() {
  try {
    const res = await fetchWithTimeout(apiUrl("/api/discovery-directory"), undefined, READ_TIMEOUT_MS);
    if (res.status === 502) return null;
    if (!res.ok) return [];
    return await res.json();
  } catch {
    return [];
  }
}

/**
 * POST /api/discover-peer (node/src/web-ui.ts) — "Internet come trasporto opzionale tra nodi mesh
 * lontani" (docs/next-steps.md): chiede a questo gateway di risolvere `nodeId` tramite il servizio
 * di discovery configurato e connettersi davvero. Stesso err.status convention di createDrop() —
 * il chiamante decide cosa fare di un 401/404/502 (vedi il click handler del pannello "Collega un
 * nodo remoto"), mai gestito qui dentro.
 */
async function discoverPeer(nodeId) {
  const res = await fetchWithTimeout(
    apiUrl("/api/discover-peer"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify({ nodeId }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return body.peerId;
}

/**
 * POST /api/emergency-beacons (node/src/web-ui.ts, voce #107) — il canale "gateway" della coda SOS
 * persistente (`mobile/www/sos-queue.js`/`ble-client.js`, voci #106/#107): se il telefono è appaiato e
 * il gateway è raggiungibile via Wi-Fi/LAN, chiede a quel `NomadNode` di originare l'SOS con la *propria*
 * identità — un canale indipendente dal burst Bluetooth (`ble-client.js`'s `tryBleSosBurst()`), più
 * veloce quando disponibile e che raggiunge la mesh (ed eventualmente Internet, se quel gateway ce l'ha
 * — nessun canale "internet" separato, è la stessa propagazione mesh di qualunque altro contenuto) senza
 * aspettare alcun peer Bluetooth.
 *
 * A differenza di ogni altro helper POST di questo file, **non chiama mai `handlePasswordRejected()`**
 * su un 401 — rilancia e basta, lasciando al chiamante (`ble-client.js`'s orchestrazione multi-canale)
 * decidere: un fallimento di *questo* canale (password cambiata nel frattempo, gateway irraggiungibile,
 * qualunque errore) non deve mai interrompere il pairing solo perché un tentativo SOS in background non
 * è andato a buon fine — un altro canale deve comunque avere la sua occasione, e il pairing stesso resta
 * valido per tutto il resto dell'app.
 */
async function trySendEmergencyBeaconViaGateway({ message, lat, lon }) {
  if (!gatewayUrl || !networkPassword) throw new Error("nessun gateway appaiato");
  const res = await fetchWithTimeout(
    apiUrl("/api/emergency-beacons"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword, ...trackerTokenHeader() },
      body: JSON.stringify({ message, lat, lon }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
  }
  if (!res.ok) throw new Error(body.error || "HTTP " + res.status);
  if (body.trackerStarted === false) {
    // L'SOS è partito, ma il tracker del nodo no (token mancante o scaduto): mai un silenzio.
    localStorage.removeItem(STORAGE_KEY_TRACKER_TOKEN);
    setTrackerError("SOS inviato, ma il tracker NON è partito: inserisci di nuovo il token del tracker (stampato all'avvio del nodo) e avvialo a mano.");
    const panel = document.getElementById("tracker-panel");
    if (panel) panel.open = true;
  }
  return body.beaconContentId;
}

/**
 * POST /api/node-append (node/src/web-ui.ts) — deposits content on a specific node (`targetNodeId`,
 * typically a relay picked from the Relay panel's own list), via `NomadNode.appendToNode()`
 * (`docs/beacon.md`, "Directed Content Delivery + Node Append"). Unlike `createDrop()`, there is no
 * position involved and no local record kept here of what was sent — a successful call only means
 * "sent", not "accepted" (see `appendToNode()`'s own doc comment for why acceptance is a separate,
 * receiver-side decision this gateway has no visibility into).
 */
async function createNodeAppend({ targetNodeId, text, label, kind }) {
  const res = await fetchWithTimeout(
    apiUrl("/api/node-append"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify({ targetNodeId, text, label, kind }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
}

/**
 * POST /api/external-delivery (node/src/web-ui.ts) — "Consegna esterna differita"
 * (`docs/service-catalog.md`). `boxNodeId`/`destinationId`/`publicKeyHex` are never typed by hand —
 * they come straight from whichever entry of GET /api/external-delivery-destinations the operator
 * picked in the `<select>` (see `renderExternalDeliveryDestinations()` below); `password` is the one
 * field the operator genuinely types, only when that entry's `requiresPassword` was true. Real E2E
 * sealing to the destination happens server-side (`NomadNode.sendExternalDelivery()`) — this gateway
 * only ever forwards the raw file as base64, over the same already-authenticated connection every
 * other write on this page uses.
 */
async function sendExternalDelivery({ boxNodeId, destinationId, publicKeyHex, dataBase64, password }) {
  const res = await fetchWithTimeout(
    apiUrl("/api/external-delivery"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify({ boxNodeId, destinationId, publicKeyHex, dataBase64, password: password || undefined }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return { status: body.status };
}

/**
 * GET /api/location-registry (node/src/web-ui.ts) — every currently-shared position this gateway
 * knows about. Only ever populated on a *dedicated* location-registry node with `exposeLocationRegistry`
 * turned on (docs/next-steps.md Opzione J) — an ordinary gateway 404s here, which this treats as "not
 * offered here" (returns null), same graceful-degradation posture already used for /api/pairing's QR
 * fields, rather than an error worth surfacing. A rejected password (401) is still surfaced via
 * handlePasswordRejected(), same as every other authenticated read below.
 */
async function fetchLocationRegistry() {
  const res = await fetchWithTimeout(apiUrl("/api/location-registry"), { headers: { Authorization: "Bearer " + networkPassword } }, READ_TIMEOUT_MS);
  if (res.status === 404) return null;
  if (res.status === 401) {
    handlePasswordRejected();
    throw new Error("password di rete non valida");
  }
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

/**
 * POST /api/location-report (node/src/web-ui.ts) — shares this device's current position with
 * whatever `service://location-registry` the currently-paired gateway can discover on the mesh.
 * Works on any ordinary gateway (unlike fetchLocationRegistry() above, gated only on the same
 * network password every other write endpoint needs) — sharing is the sender's side of the exchange,
 * unrelated to whether *this* gateway itself is a dedicated registry. Same err.status convention as
 * sendChatMessage()/createGroup().
 */
async function shareLocationReport(lat, lon, accuracy) {
  const res = await fetchWithTimeout(
    apiUrl("/api/location-report"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify({ lat, lon, accuracy }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return body;
}

/**
 * GET /api/relays (node/src/web-ui.ts) — every registered physical relay this gateway knows about,
 * static fields plus current online/last-seen state. Same graceful-degradation posture as
 * fetchLocationRegistry() above (only offered on a node with `exposeRelayRegistry` on — 404 there
 * means "not offered here", returned as null) and the same 401 handling.
 */
async function fetchRelayRegistry() {
  const res = await fetchWithTimeout(apiUrl("/api/relays"), { headers: { Authorization: "Bearer " + networkPassword } }, READ_TIMEOUT_MS);
  if (res.status === 404) return null;
  if (res.status === 401) {
    handlePasswordRejected();
    throw new Error("password di rete non valida");
  }
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

/**
 * POST /api/relays (node/src/web-ui.ts) — registers or updates a physical relay's static fields.
 * Unlike shareLocationReport()/createDrop(), this is an install-time operator action gated on the
 * same `exposeRelayRegistry` flag as the read side (see WebUiOptions.exposeRelayRegistry's own doc
 * comment for why writing isn't split onto `allowServiceCalls` the way sharing a position is) — the
 * form that calls this is only ever shown once fetchRelayRegistry() above has already proven this
 * gateway offers the feature at all.
 */
async function submitRelayRegistration(fields) {
  const res = await fetchWithTimeout(
    apiUrl("/api/relays"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify(fields),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return body;
}

/**
 * POST /api/relay-command (node/src/web-ui.ts) — sends a remote command (currently only "reboot")
 * to a relay. Same auth/gating as submitRelayRegistration() above (both live behind
 * exposeRelayRegistry) — a caller of this function is expected to have already confirmed the
 * action with the user (window.confirm(), same pattern as hub-control.js's Stop/Restart buttons),
 * since unlike registering a relay this actually shuts down a remote process.
 */
async function sendRelayCommand(targetNodeId, command) {
  const res = await fetchWithTimeout(
    apiUrl("/api/relay-command"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword },
      body: JSON.stringify({ targetNodeId, command }),
    },
    CALL_TIMEOUT_MS,
  );
  let body;
  try {
    body = await res.json();
  } catch {
    const err = new Error("risposta non valida dal gateway (HTTP " + res.status + ")");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(body.error || "HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  return body;
}

/**
 * GET /api/position-tracks (node/src/web-ui.ts) — Tracker Mode history (docs/beacon.md). 404 = not
 * offered on this gateway (null), same graceful degradation as fetchEmergencyBeacons() below.
 */
async function fetchPositionTracks() {
  const res = await fetchWithTimeout(apiUrl("/api/position-tracks"), { headers: { Authorization: "Bearer " + networkPassword } }, READ_TIMEOUT_MS);
  if (res.status === 404) return null;
  if (res.status === 401) {
    handlePasswordRejected();
    throw new Error("password di rete non valida");
  }
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

/**
 * GET /api/tracker (node/src/web-ui.ts) — stato del proprio Tracker Mode (docs/beacon.md). 404 = non
 * offerto da questo gateway (null), stessa degradazione di fetchPositionTracks().
 */
function trackerTokenHeader() {
  const token = localStorage.getItem(STORAGE_KEY_TRACKER_TOKEN);
  return token ? { "X-Tracker-Token": token } : {};
}

async function fetchTrackerStatus() {
  const res = await fetchWithTimeout(apiUrl("/api/tracker"), { headers: { Authorization: "Bearer " + networkPassword, ...trackerTokenHeader() } }, READ_TIMEOUT_MS);
  if (res.status === 404) return null;
  const errBody = res.ok ? null : await res.clone().json().catch(() => ({}));
  if (res.status === 401 && errBody.reason === "tracker-token") {
    // Token assente o scaduto (il nodo ne genera uno nuovo a ogni avvio): si toglie quello salvato, così i prossimi
    // sondaggi non lo ripresentano e non vengono contati come tentativi sbagliati.
    localStorage.removeItem(STORAGE_KEY_TRACKER_TOKEN);
    return { needsToken: true };
  }
  if (res.status === 401) {
    handlePasswordRejected();
    throw new Error("password di rete non valida");
  }
  // Pannello facoltativo: un errore qui (429, 5xx) non deve far fallire tutto il refresh della dashboard.
  if (!res.ok) return null;
  return res.json();
}

async function postTracker(body) {
  const res = await fetchWithTimeout(
    apiUrl("/api/tracker"),
    { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + networkPassword, ...trackerTokenHeader() }, body: JSON.stringify(body) },
    READ_TIMEOUT_MS,
  );
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.reason !== "tracker-token") {
    handlePasswordRejected();
    throw new Error("password di rete non valida");
  }
  if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
  return data;
}

/**
 * GET /api/emergency-beacons (node/src/web-ui.ts) — every locally-known SOS sighting, the Emergency
 * Node view (docs/beacon.md). Same graceful-degradation posture as fetchRelayRegistry() above (only
 * offered on a node with `exposeEmergencyBeacons` on — 404 there means "not offered here", returned
 * as null) and the same 401 handling. No corresponding submit*() function — unlike the relay
 * registry, there is nothing to write here: a SOS only ever arrives from the mesh itself.
 */
async function fetchEmergencyBeacons() {
  const res = await fetchWithTimeout(
    apiUrl("/api/emergency-beacons"),
    { headers: { Authorization: "Bearer " + networkPassword } },
    READ_TIMEOUT_MS,
  );
  if (res.status === 404) return null;
  if (res.status === 401) {
    handlePasswordRejected();
    throw new Error("password di rete non valida");
  }
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

/**
 * Reads this device's current position — the Capacitor native plugin when running inside the native
 * app shell (`window.Capacitor.Plugins.Geolocation`, added to mobile/package.json specifically for
 * this: unlike QR scanning, there is no reasonable way to read hardware GPS without either it or the
 * browser's own Geolocation API), falling back to the standard `navigator.geolocation` — a real,
 * non-experimental Web API (unlike `BarcodeDetector`), which is also what makes this testable via
 * Playwright's geolocation mocking in this sandbox (no native Android build available here, see
 * mobile/README.md). Rejects with a message meant to be shown to the user as-is (permission denied,
 * position unavailable, timed out, or "not supported at all").
 */
async function getCurrentPosition() {
  const nativeGeolocation = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Geolocation;
  if (nativeGeolocation && typeof nativeGeolocation.getCurrentPosition === "function") {
    const pos = await nativeGeolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 10000 });
    const result = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy ?? undefined };
    myLastKnownPosition = result;
    myLastKnownPositionAt = Date.now();
    return result;
  }
  if (!navigator.geolocation) throw new Error("Geolocalizzazione non disponibile su questo dispositivo.");
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const result = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy ?? undefined };
        myLastKnownPosition = result;
        myLastKnownPositionAt = Date.now();
        resolve(result);
      },
      (err) => reject(new Error(err.message || "Impossibile ottenere la posizione")),
      { enableHighAccuracy: true, timeout: 10000 },
    );
  });
}

/**
 * Last position `getCurrentPosition()` actually resolved with, this session only — never persisted,
 * never sampled on its own (this app only ever reads GPS in direct response to a tap, same "never
 * automatic" posture as location sharing itself, docs/next-steps.md). Used only to show a rough
 * "distance from me" on bacheca drops (`renderDrops()`) without forcing a fresh GPS read just to
 * render a list; `null` until the user has shared their position or created a drop at least once.
 */
let myLastKnownPosition = null;
/** `Date.now()` dell'ultima volta in cui `myLastKnownPosition` è stata aggiornata — serve a sapere quanto è vecchia (vedi targetDistanceLabel()). */
let myLastKnownPositionAt = 0;
/** Oltre questa età la mia posizione non basta più per dare una *direzione* (ci si è mossi da allora) — la distanza resta, come sempre, ma senza il punto cardinale. */
const POSITION_DIRECTION_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * Etichetta "distanza + direzione" ("850 m NE") dalla mia ultima posizione nota verso un punto, per le
 * liste Bacheca/SOS — `undefined` (nessun tag) se la posizione propria non è nota o il punto non è
 * valido. La logica vive in geo-core.js (ARALD GEO CORE, docs/security.md voce #141); direzione
 * geografica verso una coordinata dichiarata, mai radiogoniometria. Una posizione più vecchia di
 * POSITION_DIRECTION_MAX_AGE_MS dà solo la distanza, mai la direzione: geo-core.js omette comunque la
 * direzione quando l'accuratezza del fix è peggiore di metà distanza.
 *
 * geo-core.js è un modulo ES deferred (gira dopo questo script classico): qui lo si legge solo a tempo
 * di render, mai a livello di script, e un render che lo precedesse si ripara da solo al giro di
 * refreshAll() successivo. Se invece il modulo non si carica mai, il tag sparirebbe in silenzio — per
 * questo un solo console.warn (solo a pagina completa, mai per un semplice ritardo di caricamento).
 */
let geoCoreMissingWarned = false;
function targetDistanceLabel(lat, lon) {
  if (!myLastKnownPosition) return undefined;
  if (typeof window.AraldGeoCore === "undefined") {
    // Prima che la pagina sia "complete" il modulo deferred può semplicemente non aver ancora girato —
    // non è un guasto (il giro di refreshAll() successivo ripara da solo). Solo dopo è un caricamento fallito.
    if (document.readyState === "complete" && !geoCoreMissingWarned) {
      geoCoreMissingWarned = true;
      console.warn("geo-core.js non caricato: distanza/direzione non mostrate");
    }
    return undefined;
  }
  const ageMs = Date.now() - myLastKnownPositionAt;
  const withDirection = ageMs <= POSITION_DIRECTION_MAX_AGE_MS;
  const described = window.AraldGeoCore.describeTarget(myLastKnownPosition, { lat, lon }, { withDirection });
  if (!described) return undefined;
  if (withDirection) return { label: described.label, description: described.description };
  // Posizione vecchia: la distanza resta (era già così) ma ora dice da quanto è calcolata — prima
  // era indistinguibile da una misura fresca.
  const ageText = ageMs < 3600000 ? Math.round(ageMs / 60000) + " min" : Math.round(ageMs / 3600000) + " h";
  return { label: described.label + " (da " + ageText + ")", description: described.description + ", calcolata dalla tua posizione di " + ageText + " fa" };
}

/** Tag distanza/direzione con una descrizione estesa ("458 metri, direzione geografica verso nord-est") per tooltip e screen reader — "O" da solo sarebbe ambiguo (ovest o zero?). */
function distanceTag(target) {
  const tag = el("span", { className: "tag", textContent: target.label, title: target.description });
  // role="img" così l'aria-label viene davvero letto (su uno <span> senza ruolo gli screen reader mobile lo
  // ignorano e leggerebbero il testo visibile "458 m O"); il title da solo non appare mai su touch.
  tag.setAttribute("role", "img");
  tag.setAttribute("aria-label", target.description);
  return tag;
}

/**
 * Probes whether `password` is accepted by `baseUrl`'s POST /api/call, without invoking any real
 * service (see PROBE_SERVICE_ID above) — used during setup so a wrong network password is caught
 * with a clear error immediately, instead of only surfacing the first time the user taps "Chiama".
 * Returns true/false for a definite answer; throws (network/timeout failure, not a password verdict)
 * when the gateway couldn't be reached at all — callers should treat that as "couldn't verify", not
 * as "wrong password".
 */
async function validateNetworkPassword(baseUrl, password) {
  const res = await fetchWithTimeout(
    baseUrl + "/api/call",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + password },
      body: JSON.stringify({ serviceId: PROBE_SERVICE_ID }),
    },
    READ_TIMEOUT_MS,
  );
  return res.status !== 401;
}

function el(tag, props, children) {
  const e = document.createElement(tag);
  if (props) {
    for (const k in props) {
      if (k === "className") e.className = props[k];
      else if (k === "textContent") e.textContent = props[k];
      else if (k === "type") e.type = props[k];
      else if (k === "placeholder") e.placeholder = props[k];
      else if (k === "value") e.value = props[k];
      else if (k === "title") e.title = props[k];
    }
  }
  if (children) for (const c of children) e.append(c);
  return e;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** Builds a <svg class="icon [extraClass]"><use href="#icon-name"></use></svg> referencing the static sprite in index.html. `name` is always a hardcoded literal at call sites, never network data. */
function iconEl(name, extraClass) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", extraClass ? "icon " + extraClass : "icon");
  svg.setAttribute("viewBox", "0 0 24 24"); // without this the <use>'d path (drawn in 24x24 units) renders unscaled and gets clipped by the smaller rendered box instead of fitting it
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", "#icon-" + name);
  svg.append(use);
  return svg;
}

/**
 * True while a contactNameEl() rename is actively focused/being typed into somewhere on the page —
 * checked by the periodic render functions (renderPeers/renderLocationReports/renderChannelMessages/
 * renderGroupMessages) so a mid-edit rename is never yanked out from under the user by the next poll
 * tick. Found by review: every renderXxx() this app has always done `list.textContent = ""` and
 * rebuilt unconditionally on every 3-5s poll — with no guard, that blurs a focused rename <input>
 * mid-keystroke, forcing a premature save of whatever partial text had been typed so far.
 * Deliberately keyed off `document.activeElement`, not just "does a .contact-name-input exist in the
 * DOM": the input is still momentarily present (just no longer focused) during the blur handler's own
 * commit + refreshAll() call below, and that refresh must be allowed to proceed and actually replace
 * it with the freshly-saved name — checking focus rather than mere presence is what tells the two
 * situations apart.
 */
function isRenamePending() {
  const active = document.activeElement;
  return !!active && active.classList && active.classList.contains("contact-name-input");
}

/**
 * A person's name (nickname if this device's user assigned one, otherwise `fallback` — the technical
 * id already shown before this feature existed) plus a small pencil affordance to assign/change that
 * nickname — the single place this UI builds that pairing, reused by every render function that shows
 * a person (peers list, chat/channel/group message authors, location reports) so a rename made from
 * any one of them is reflected everywhere the same nodeId appears, via the next refreshAll(). Inline
 * text-edit on tap (no dialog/prompt — kept consistent with the rest of this app's custom-styled
 * controls, never a native browser prompt()). For a spot with no room for the pencil (e.g. the chat
 * panel's own title, or the compact group-member picker), call getContactName(nodeId, fallback)
 * directly instead of this.
 */
function contactNameEl(nodeId, fallback) {
  const custom = getContactName(nodeId, null);
  const wrap = el("span", { className: "row-title contact-name-row" });
  const nameSpan = el("span", { className: custom ? "contact-name" : "contact-name mono", textContent: custom || fallback, title: custom ? nodeId : fallback });
  const renameButton = el("button", { className: "icon-button contact-rename", type: "button" }, [iconEl("edit")]);
  renameButton.setAttribute("aria-label", custom ? "Rinomina questa persona" : "Dai un nome a questa persona");
  wrap.append(nameSpan, renameButton);

  renameButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation(); // never trigger a parent row/summary's own click handler (e.g. a <details> toggle)
    const input = el("input", { type: "text", value: custom || "", placeholder: "Nome per te, es. Marco" });
    input.className = "contact-name-input";
    input.maxLength = MAX_CONTACT_NAME_LENGTH;
    wrap.textContent = "";
    wrap.append(input);
    input.focus();
    input.select();

    let cancelled = false;
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        input.blur();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cancelled = true;
        input.blur();
      }
    });
    input.addEventListener("blur", () => {
      if (!cancelled) setContactName(nodeId, input.value);
      refreshAll().catch(() => {});
    });
  });

  return wrap;
}

function renderEmptyIfNeeded(list, items, message, iconName) {
  list.textContent = "";
  if (items.length === 0) {
    const empty = el("div", { className: "empty" }, [el("span", { textContent: message })]);
    if (iconName) empty.prepend(iconEl(iconName));
    list.append(el("li", null, [empty]));
    return true;
  }
  return false;
}

/**
 * Shows a brief auto-dismissing toast (bottom pill) — used for confirmations that don't warrant a
 * persistent banner, e.g. "connessione ristabilita" after a transient gateway error clears. Ignored
 * entirely under prefers-reduced-motion at the CSS level (animation-duration collapses to ~0), so no
 * JS branching is needed here for that.
 */
// Two timers are in flight while a toast is showing (the 2600ms "start fading" one, then the 220ms
// "actually hide" one) — both must be tracked and cleared on a new call, or a toast shown while the
// previous one is still mid-fade can get cut short by the first toast's stale "now hide" timer.
let toastHideTimer;
let toastLeaveTimer;
function showToast(message, iconName) {
  const toast = document.getElementById("toast");
  clearTimeout(toastHideTimer);
  clearTimeout(toastLeaveTimer);
  toast.classList.remove("is-leaving");
  toast.textContent = "";
  if (iconName) toast.append(iconEl(iconName));
  toast.append(el("span", { textContent: message }));
  toast.hidden = false;
  toastHideTimer = setTimeout(() => {
    toast.classList.add("is-leaving");
    toastLeaveTimer = setTimeout(() => {
      toast.hidden = true;
    }, 220);
  }, 2600);
}

/** Best-effort haptic feedback (Vibration API — Chrome/Android WebView; silently a no-op elsewhere, e.g. iOS Safari/WebView which never implements it). Never throws: some embedders (including sandboxed iframes) expose the method but reject the call. */
function vibrate(pattern) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch {
    // best-effort only
  }
}

function formatBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return Math.round(n / 1024) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}

function timeAgo(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "adesso";
  const m = Math.round(s / 60);
  if (m < 60) return "da " + m + " min";
  const h = Math.round(m / 60);
  if (h < 24) return "da " + h + " h";
  return "da " + Math.round(h / 24) + " g";
}

// ---------- setup screen ----------

// True once a gateway address is already known (from a previous successful pairing) — in that case
// the address field stays collapsed by default and only the password is asked for, the same
// "network already joined, just re-enter the password" experience a phone gives when a Wi-Fi
// router's password changes but the network itself is the same one you joined before. A brand-new
// install (no address stored yet) has no such shortcut: the address really is needed once.
function addressFieldNeeded() {
  return !gatewayUrl;
}

/**
 * True until the user picks a path on the "come vuoi connetterti?" wizard screen (`#setup-choice`,
 * docs/ux-ui-design-system.md) — only meaningful while `addressFieldNeeded()` is also true (a
 * returning user, address already known, always skips straight to the password-only form, same as
 * before this voice). Reset to `false` by each choice card's own handler and by `goToSetupChoice()`;
 * reset back to `true` whenever the gateway is forgotten (`#forget-network`) so a fresh setup shows
 * the wizard again instead of remembering a choice from a previous, now-irrelevant pairing.
 */
let setupChoiceDismissed = false;

function showWelcomeScreen() {
  document.getElementById("setup-screen").hidden = true;
  document.getElementById("dashboard-screen").hidden = true;
  document.getElementById("welcome-screen").hidden = false;
}

/**
 * Guida iniziale (docs/next-steps.md) — 3 o 4 passi icona-prima, contenuto fisso in testa più un
 * passo opzionale sulla Card (solo se STORAGE_KEY_HAS_CARD) e un ultimo passo che cambia in base alla
 * modalità raggiunta (piena vs ridotta) — deciso una volta da buildTourSteps(), mai ricalcolato a
 * metà tour. Un solo markup in index.html (#tour-screen), nessuna sezione duplicata per passo.
 */
const TOUR_STEP_CARD = {
  icon: "icon-plug",
  title: "La tua Card",
  text: "Quando è nelle vicinanze e il Bluetooth è attivo, verrà usata automaticamente per inoltrare i messaggi — niente da abbinare o configurare.",
};

function buildTourSteps(reduced) {
  const steps = [
    {
      icon: "icon-waypoint",
      title: "Benvenuto in ARALD",
      text: "Una rete locale che funziona anche senza internet: condividi contenuti, messaggi e aiuto con chi è vicino.",
    },
    {
      icon: "icon-alert-circle",
      title: "SOS sempre a portata di mano",
      text: "Il bottone rosso in alto invia una richiesta di soccorso su ogni canale disponibile — anche solo via Bluetooth, senza bisogno di un gateway.",
    },
  ];
  if (localStorage.getItem(STORAGE_KEY_HAS_CARD) === "1") {
    steps.push(TOUR_STEP_CARD);
  }
  steps.push(
    reduced
      ? {
          icon: "icon-wifi",
          title: "Collega un gateway quando vuoi",
          text: "Appena un Box o un Portable sarà nei paraggi, trovi l'invito a collegarti proprio qui nella dashboard.",
        }
      : {
          icon: "icon-waypoint",
          title: "Esplora la rete",
          text: "Da qui puoi leggere contenuti, scrivere in bacheca o in chat, vedere la mappa e chiamare i servizi disponibili.",
        },
  );
  return steps;
}

let tourSteps = [];
let tourIndex = 0;
let tourOnDone = null;

function renderTourStep() {
  const step = tourSteps[tourIndex];
  document.getElementById("tour-icon-use").setAttribute("href", "#" + step.icon);
  document.getElementById("tour-title").textContent = step.title;
  document.getElementById("tour-text").textContent = step.text;
  const dots = document.getElementById("tour-dots");
  dots.textContent = "";
  tourSteps.forEach((_, i) => {
    const dot = document.createElement("span");
    dot.className = "tourdot" + (i < tourIndex ? " done" : i === tourIndex ? " on" : "");
    dots.appendChild(dot);
  });
  document.getElementById("tour-next").textContent = tourIndex === tourSteps.length - 1 ? "Inizia" : "Avanti";
}

/**
 * Agganciata solo ai due punti di primo ingresso reale nella dashboard (#welcome-continue con "No" al
 * gateway, showSetupSuccess()/#setup-success-continue dopo un pairing riuscito) — mai al boot diretto
 * di un dispositivo già configurato, stessa disciplina di #welcome-screen (voce #110). onDone è sempre
 * showDashboard(), passata esplicitamente invece di chiamata qui dentro per rendere ovvio dalla firma
 * che questa funzione non decide da sé come continuare.
 */
function startTour(reduced, onDone) {
  tourSteps = buildTourSteps(reduced);
  tourIndex = 0;
  tourOnDone = onDone;
  document.getElementById("welcome-screen").hidden = true;
  document.getElementById("setup-screen").hidden = true;
  document.getElementById("setup-success").hidden = true;
  document.getElementById("dashboard-screen").hidden = true;
  document.getElementById("tour-screen").hidden = false;
  renderTourStep();
}

function finishTour() {
  try {
    localStorage.setItem(STORAGE_KEY_TOUR_SEEN, "1");
  } catch {
    // Storage piena/non disponibile — il tour si ripresenterebbe al prossimo primo-ingresso, non blocca l'uso ora.
  }
  document.getElementById("tour-screen").hidden = true;
  const onDone = tourOnDone;
  tourOnDone = null;
  if (onDone) onDone();
}

document.getElementById("tracker-token-save").addEventListener("click", () => {
  const value = document.getElementById("tracker-token-input").value.trim();
  document.getElementById("tracker-token-input").value = "";
  if (!value) return;
  localStorage.setItem(STORAGE_KEY_TRACKER_TOKEN, value);
  void (async () => {
    // Verifica subito: un token sbagliato non resta salvato (e non finisce negli header degli SOS) e si dice perché.
    const status = await fetchTrackerStatus().catch(() => null);
    if (status && status.needsToken) setTrackerError("Token non valido: controlla di averlo copiato per intero dal terminale del nodo.");
    else setTrackerError("");
    void refreshAll();
  })();
});
document.getElementById("tracker-start").addEventListener("click", startTracker);
document.getElementById("tracker-stop").addEventListener("click", stopTracker);
document.getElementById("tracker-fast").addEventListener("change", (e) => {
  document.getElementById("tracker-fast-box").hidden = !e.target.checked;
  if (!e.target.checked) document.getElementById("tracker-fast-ack").checked = false;
});
document.getElementById("tour-skip").addEventListener("click", finishTour);
document.getElementById("tour-next").addEventListener("click", () => {
  if (tourIndex < tourSteps.length - 1) {
    tourIndex++;
    renderTourStep();
  } else {
    finishTour();
  }
});

/** Punto unico da cui entrambi i trigger del tour decidono se mostrarlo o saltare dritto a onDone. */
function maybeShowTour(reduced, onDone) {
  if (localStorage.getItem(STORAGE_KEY_TOUR_SEEN) === "1") {
    onDone();
  } else {
    startTour(reduced, onDone);
  }
}

function wireWelcomeToggle(yesId, noId) {
  const yes = document.getElementById(yesId);
  const no = document.getElementById(noId);
  const select = (chosen, other) => {
    chosen.setAttribute("aria-pressed", "true");
    other.setAttribute("aria-pressed", "false");
    updateWelcomeContinueEnabled();
  };
  yes.addEventListener("click", () => select(yes, no));
  no.addEventListener("click", () => select(no, yes));
}
wireWelcomeToggle("welcome-card-si", "welcome-card-no");
wireWelcomeToggle("welcome-gateway-si", "welcome-gateway-no");

function updateWelcomeContinueEnabled() {
  const answered = (id) => document.getElementById(id).getAttribute("aria-pressed") === "true";
  const cardAnswered = answered("welcome-card-si") || answered("welcome-card-no");
  const gatewayAnswered = answered("welcome-gateway-si") || answered("welcome-gateway-no");
  document.getElementById("welcome-continue").disabled = !(cardAnswered && gatewayAnswered);
}

document.getElementById("welcome-continue").addEventListener("click", () => {
  const hasCard = document.getElementById("welcome-card-si").getAttribute("aria-pressed") === "true";
  const wantsGateway = document.getElementById("welcome-gateway-si").getAttribute("aria-pressed") === "true";
  try {
    localStorage.setItem(STORAGE_KEY_HAS_CARD, hasCard ? "1" : "0");
    localStorage.setItem(STORAGE_KEY_WELCOME_DONE, "1");
  } catch {
    // Storage piena/non disponibile — il bivio si ripresenterebbe al prossimo avvio, non blocca l'uso ora.
  }
  if (wantsGateway) {
    showSetupScreen();
  } else {
    maybeShowTour(true, showDashboard);
  }
});

function showSetupScreen(errorMessage) {
  document.getElementById("welcome-screen").hidden = true;
  document.getElementById("setup-screen").hidden = false;
  document.getElementById("dashboard-screen").hidden = true;
  document.getElementById("setup-success").hidden = true;
  clearTimeout(setupSuccessTimer);
  clearInterval(refreshTimer);
  closeChatPanel();
  closeChannelPanel();
  closeGroupPanel();

  const needsAddress = addressFieldNeeded();
  const showChoice = needsAddress && !setupChoiceDismissed;
  document.getElementById("setup-choice").hidden = !showChoice;
  document.getElementById("setup-form").hidden = showChoice;
  // Never left open across a fresh showSetupScreen() call — this function is never invoked while
  // that panel is the active, in-progress view (its own flow has its own status text, never routes
  // back through here), so unconditionally closing it here is always safe, not just when resetting.
  document.getElementById("wifi-provisioning-panel").hidden = true;

  document.getElementById("address-field").hidden = !needsAddress;
  document.getElementById("gateway-input").required = needsAddress;
  document.getElementById("change-address").hidden = needsAddress;
  document.getElementById("choice-back").hidden = !needsAddress;
  if (!needsAddress) {
    document.getElementById("gateway-input").value = gatewayUrl.replace(/^https?:\/\//, "");
  }

  document.getElementById("password-input").value = "";
  document.getElementById("password-input").type = "password";
  setPasswordToggleState(false);

  const errorEl = document.getElementById("setup-error");
  if (errorMessage) {
    errorEl.textContent = "";
    errorEl.append(iconEl("alert-circle"), el("span", { textContent: errorMessage }));
    errorEl.hidden = false;
  } else {
    errorEl.hidden = true;
  }
  setConnectSubmitBusy(false);

  // Focus the first field the user actually needs to fill — helps keyboard/screen-reader users land
  // ready to type instead of having to find the input themselves, and matters more here than on a
  // typical form because this runs every time setup re-appears (e.g. after a password rejection).
  // Skipped while the choice screen itself is showing — there is nothing to type yet.
  if (!showChoice) {
    const target = document.getElementById(needsAddress ? "gateway-input" : "password-input");
    if (document.activeElement !== target) target.focus({ preventScroll: true });
  }
}

/** Shared by "Cambia metodo" (both inside the manual form and inside the Bluetooth Wi-Fi panel) — returns to the wizard's first screen instead of leaving the user on a blank card with nothing visible. */
function goToSetupChoice() {
  setupChoiceDismissed = false;
  showSetupScreen();
}

function setPasswordToggleState(showing) {
  const btn = document.getElementById("toggle-password");
  btn.setAttribute("aria-pressed", String(showing));
  btn.setAttribute("aria-label", showing ? "Nascondi password" : "Mostra password");
  btn.textContent = "";
  btn.append(iconEl(showing ? "eye-off" : "eye"));
}

function setConnectSubmitBusy(busy) {
  const btn = document.getElementById("connect-submit");
  btn.disabled = busy;
  btn.querySelector(".btn-label").textContent = busy ? "Connessione..." : "Connetti";
  btn.querySelector(".btn-spinner").hidden = !busy;
  // "Cambia metodo" torna al wizard via goToSetupChoice() -> showSetupScreen(), che ricalcola
  // showChoice da addressFieldNeeded() — ma il submit handler ha già mutato gatewayUrl al candidato
  // PRIMA di questo await (found by code-review): un tap qui mentre quella richiesta è ancora in
  // volo farebbe rimbalzare la UI al wizard mentre la richiesta scade comunque in background, per poi
  // far saltare l'utente alla dashboard per una connessione da cui era appena tornato indietro, o
  // scrivere un errore su un #setup-error ormai nascosto. Disabilitato per tutta la stessa finestra
  // del bottone "Connetti", stesso principio già usato per setSendExternalDeliveryBusy()/
  // gatewaySosAttempt altrove in questo file — mai due percorsi che toccano lo stesso stato di rete
  // in corsa tra loro.
  document.getElementById("choice-back").disabled = busy;
}

document.getElementById("toggle-password").addEventListener("click", () => {
  const input = document.getElementById("password-input");
  const showing = input.type === "text";
  input.type = showing ? "password" : "text";
  setPasswordToggleState(!showing);
  input.focus({ preventScroll: true });
});

document.getElementById("change-address").addEventListener("click", () => {
  document.getElementById("address-field").hidden = false;
  document.getElementById("gateway-input").required = true;
  document.getElementById("change-address").hidden = true;
  document.getElementById("gateway-input").focus({ preventScroll: true });
});

document.getElementById("choice-manual").addEventListener("click", () => {
  setupChoiceDismissed = true;
  document.getElementById("setup-choice").hidden = true;
  document.getElementById("setup-form").hidden = false;
  document.getElementById("choice-back").hidden = false;
  document.getElementById("gateway-input").focus({ preventScroll: true });
});

document.getElementById("choice-back").addEventListener("click", goToSetupChoice);

/**
 * "Connesso!" (docs/ux-ui-design-system.md §8 applicato al pairing) — una schermata di conferma
 * breve tra "Connetti" riuscito e la dashboard vera e propria, invece di saltare direttamente da un
 * modulo a tutt'altra schermata densa senza alcun feedback intermedio. Si chiude da sola dopo
 * SETUP_SUCCESS_AUTO_CONTINUE_MS, o subito se l'utente tocca "Vai alla rete" — entrambe le vie
 * finiscono nello stesso showDashboard() già esistente, nessuna duplicazione della logica reale.
 */
const SETUP_SUCCESS_AUTO_CONTINUE_MS = 1800;
let setupSuccessTimer = null;
// Guardia contro il doppio avvio (trovato dalla revisione): clearTimeout() su un timer già scaduto è
// un no-op, quindi un tap su "Vai alla rete" nello stesso istante in cui il timer scade potrebbe far
// girare entrambi i percorsi — il primo a eseguire vince, imposta questo flag, l'altro trova il flag
// già vero e non fa nulla (mai un doppio startTour()/showDashboard()).
let setupSuccessContinued = false;

function showSetupSuccess(networkName) {
  document.getElementById("setup-screen").hidden = true;
  document.getElementById("setup-success-network").textContent = networkName;
  document.getElementById("setup-success").hidden = false;
  setupSuccessContinued = false;
  clearTimeout(setupSuccessTimer);
  setupSuccessTimer = setTimeout(continueFromSetupSuccess, SETUP_SUCCESS_AUTO_CONTINUE_MS);
}

function continueFromSetupSuccess() {
  if (setupSuccessContinued) return;
  setupSuccessContinued = true;
  clearTimeout(setupSuccessTimer);
  document.getElementById("setup-success").hidden = true;
  maybeShowTour(false, showDashboard);
}

document.getElementById("setup-success-continue").addEventListener("click", continueFromSetupSuccess);

document.getElementById("setup-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const addressVisible = !document.getElementById("address-field").hidden;
  const candidateUrl = addressVisible ? normalizeGatewayUrl(document.getElementById("gateway-input").value) : gatewayUrl;
  const candidatePassword = document.getElementById("password-input").value.trim();
  setConnectSubmitBusy(true);

  const previousUrl = gatewayUrl;
  gatewayUrl = candidateUrl;
  let status;
  try {
    status = await fetchJson("/api/status");
  } catch (err) {
    gatewayUrl = previousUrl;
    showSetupScreen("Impossibile raggiungere il gateway a " + candidateUrl + ": " + err.message);
    return;
  }
  // /api/status only ever includes networkName when the gateway was started with
  // --allow-service-calls (node/src/web-ui.ts buildStatus()) — without this check, a gateway with
  // pairing disabled entirely answers every POST /api/call with 404 regardless of Authorization,
  // which validateNetworkPassword() below would otherwise misread as "any password is accepted"
  // (it only distinguishes 401 from everything else).
  if (!status.networkName) {
    gatewayUrl = previousUrl;
    showSetupScreen("Questo gateway non supporta ancora l'app mobile (nessuna password di rete configurata).");
    return;
  }

  let passwordOk;
  try {
    passwordOk = await validateNetworkPassword(candidateUrl, candidatePassword);
  } catch (err) {
    gatewayUrl = previousUrl;
    showSetupScreen("Impossibile verificare la password: " + err.message);
    return;
  }
  if (!passwordOk) {
    gatewayUrl = previousUrl;
    showSetupScreen("Password di rete errata.");
    return;
  }

  networkPassword = candidatePassword;
  localStorage.setItem(STORAGE_KEY_URL, gatewayUrl);
  localStorage.setItem(STORAGE_KEY_PASSWORD, networkPassword);
  vibrate(12);
  showSetupSuccess(status.networkName);
});

// ---------- QR scanner ----------
//
// Uses the browser's native BarcodeDetector API (Shape Detection API) — zero dependencies, ships in
// Chrome/Android WebView (which is what a Capacitor app on Android actually runs on) since Chrome
// 83, but not in Firefox or Safari, so the button is only ever shown when the API is actually
// present. This app has no way to verify BarcodeDetector's live decode path in this development
// environment (the sandboxed headless Chromium used for automated verification here doesn't
// implement it either — confirmed directly, not assumed), so this is the same class of "written to
// spec, can't fully verify end-to-end in this environment" limitation as the native Android build
// itself (see mobile/README.md) — parsePairingUri() above is covered by feeding it synthetic input
// directly, independent of whether a camera or detector is present.
const hasBarcodeDetector = "BarcodeDetector" in window;
if (hasBarcodeDetector) document.getElementById("choice-qr").hidden = false;

let scannerStream = null;
let scannerRafId = null;
// Bumped by stopScanner() every time it runs (including the very first "annulla" tap before any
// camera was ever granted). getUserMedia() can take a while to resolve (the OS permission prompt,
// slow hardware init) — without this, tapping "Annulla" while that's still pending was a no-op (both
// scannerStream and scannerRafId are still null then), so the camera would be attached and the scan
// loop started anyway the moment getUserMedia() finally resolved, well after the user cancelled.
let scannerSessionId = 0;

function stopScanner() {
  scannerSessionId++;
  if (scannerRafId !== null) cancelAnimationFrame(scannerRafId);
  scannerRafId = null;
  if (scannerStream) {
    scannerStream.getTracks().forEach((track) => track.stop());
    scannerStream = null;
  }
  document.getElementById("scanner-overlay").hidden = true;
}

function applyScannedPairing(pairing) {
  // Reveals the manual form (prefilled, normally skipped by the QR path) and marks the wizard's
  // choice step dismissed *before* submitting — found necessary while wiring this up: without it, a
  // failed connection attempt (wrong/stale QR, gateway unreachable) would call showSetupScreen() with
  // an error, which recomputes showChoice from setupChoiceDismissed and would bounce the user back to
  // "come vuoi connetterti?" instead of showing the error on the prefilled form where they can see
  // and fix what went wrong.
  setupChoiceDismissed = true;
  document.getElementById("setup-choice").hidden = true;
  document.getElementById("setup-form").hidden = false;
  document.getElementById("choice-back").hidden = false;
  document.getElementById("address-field").hidden = false;
  document.getElementById("gateway-input").required = true;
  document.getElementById("change-address").hidden = true;
  document.getElementById("gateway-input").value = pairing.host;
  document.getElementById("password-input").value = pairing.password;
  // Goes through the exact same submit handler (reachability + password probe) as manual entry —
  // see parsePairingUri()'s doc comment above for why this never shortcuts that validation.
  document.getElementById("setup-form").requestSubmit();
}

async function startScanner() {
  const overlay = document.getElementById("scanner-overlay");
  const video = document.getElementById("scanner-video");
  const errorEl = document.getElementById("scanner-error");
  errorEl.hidden = true;
  overlay.hidden = false;

  const mySessionId = ++scannerSessionId;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
  } catch (err) {
    if (mySessionId !== scannerSessionId) return; // cancelled while the permission prompt was still up
    errorEl.textContent = "Impossibile accedere alla fotocamera: " + err.message;
    errorEl.hidden = false;
    return;
  }
  if (mySessionId !== scannerSessionId) {
    // Cancelled while getUserMedia() was still pending — the user already dismissed the scanner,
    // so don't attach a camera stream or start polling it; just release what we were just granted.
    stream.getTracks().forEach((track) => track.stop());
    return;
  }
  scannerStream = stream;
  video.srcObject = scannerStream;

  const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
  const scanLoop = async () => {
    if (!scannerStream) return; // stopScanner() already ran — don't schedule another frame
    let codes = [];
    try {
      codes = await detector.detect(video);
    } catch {
      // Transient decode failures (e.g. the video frame isn't ready yet) are normal — keep polling.
    }
    const match = codes.map((code) => parsePairingUri(code.rawValue)).find((parsed) => parsed !== null);
    if (match) {
      stopScanner();
      applyScannedPairing(match);
      return;
    }
    scannerRafId = requestAnimationFrame(() => {
      scanLoop().catch(() => {});
    });
  };
  scanLoop().catch(() => {});
}

document.getElementById("choice-qr").addEventListener("click", () => {
  startScanner().catch(() => {});
});
document.getElementById("scanner-cancel").addEventListener("click", stopScanner);

// Provisioning Wi-Fi via Bluetooth per il Box (docs/next-steps.md) — feature-gated sulla presenza del
// plugin Bluetooth, stesso schema già usato per #ble-relay-panel/#sos-button in ble-client.js (qui
// però sulla schermata di setup, non nella dashboard: questo flusso serve *prima* che il telefono si
// sia mai collegato a un gateway). Logica reale in ble-wifi-provisioning.js — vedi il suo header per
// cosa è verificato qui (nulla, contro hardware vero) e perché.
function bleWifiProvisioningPlugin() {
  return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.BluetoothLe;
}

if (bleWifiProvisioningPlugin()) {
  document.getElementById("choice-wifi-provisioning").hidden = false;
}

document.getElementById("choice-wifi-provisioning").addEventListener("click", () => {
  setupChoiceDismissed = true;
  document.getElementById("setup-choice").hidden = true;
  document.getElementById("wifi-provisioning-panel").hidden = false;
  document.getElementById("wifi-provisioning-status").classList.remove("error");
  document.getElementById("wifi-provisioning-status").textContent = "";
  document.getElementById("wifi-provisioning-ssid").focus();
});

// "Cambia metodo" sul pannello Bluetooth — torna al wizard invece di limitarsi a nascondere il
// pannello (che prima di questa voce lasciava l'utente su una card vuota, senza alcuna via visibile
// per riprovare con un metodo diverso).
document.getElementById("wifi-provisioning-cancel").addEventListener("click", goToSetupChoice);

document.getElementById("wifi-provisioning-send").addEventListener("click", async () => {
  const ssidInput = document.getElementById("wifi-provisioning-ssid");
  const passwordInput = document.getElementById("wifi-provisioning-password");
  const sendButton = document.getElementById("wifi-provisioning-send");
  const status = document.getElementById("wifi-provisioning-status");

  const ssid = ssidInput.value.trim();
  const password = passwordInput.value;
  if (!ssid || !password) {
    status.classList.add("error");
    status.textContent = "Inserisci nome rete e password.";
    return;
  }

  sendButton.disabled = true;
  status.classList.remove("error");
  try {
    const result = await window.AraldBleWifiProvisioning.provisionWifiOverBluetooth(
      { ssid, password },
      { onStatus: (text) => { status.textContent = text; } },
    );
    if (result.status === "connected") {
      status.textContent = "Il Box si è collegato alla rete Wi-Fi.";
      vibrate(15);
      showToast("Wi-Fi del Box configurato", "wifi");
      passwordInput.value = "";
    } else {
      status.classList.add("error");
      status.textContent = "Il Box non si è collegato: " + result.reason;
    }
  } catch (err) {
    status.classList.add("error");
    status.textContent = "Errore: " + err.message;
  } finally {
    sendButton.disabled = false;
  }
});

document.getElementById("forget-network").addEventListener("click", () => {
  stopTrackerPush();
  localStorage.removeItem(STORAGE_KEY_URL);
  localStorage.removeItem(STORAGE_KEY_PASSWORD);
  localStorage.removeItem(STORAGE_KEY_TRACKER_TOKEN);
  gatewayUrl = "";
  networkPassword = "";
  document.getElementById("gateway-input").value = ""; // showSetupScreen() only writes this field when an address is already known — a full reset has none, so it must be cleared here explicitly or a stale address would linger from before the reset
  setupChoiceDismissed = false; // una rete dimenticata è un setup da zero — mostra di nuovo "come vuoi connetterti?", non l'ultimo metodo scelto per una rete che non esiste più
  // Mai il bivio "hai una Card?/hai un gateway?" (quello si mostra una sola volta in assoluto) — ma
  // nemmeno la dashboard ridotta: "Cambia rete" è una richiesta esplicita di riconfigurare il gateway,
  // non di rinunciarci, quindi riporta dritto al wizard, come già prima di questa voce (trovato dalla
  // revisione: un utente che ha sempre usato un gateway e tocca "Cambia rete" per passare a un Box
  // diverso non deve incontrare un passaggio in più dalla dashboard ridotta per arrivarci).
  showSetupScreen();
});

/**
 * Called when a live service call comes back 401 (the network password was rejected — e.g. the
 * gateway restarted and cli.ts generated a fresh one, per node/src/cli.ts). Bounces back to the
 * setup screen in "just re-enter the password" mode (the address stays remembered) instead of
 * leaving the user stuck with a dead dashboard — the same experience a phone gives when a known
 * Wi-Fi network's password changes: it asks you to rejoin, it doesn't forget the network itself.
 */
function handlePasswordRejected() {
  stopTrackerPush();
  networkPassword = "";
  localStorage.removeItem(STORAGE_KEY_PASSWORD);
  showSetupScreen("La password di rete non è più valida. Reinseriscila.");
}

// ---------- dashboard ----------

// Skeleton placeholders shown between showDashboard() and the first successful refreshAll() —
// distinguishes "still loading" from "genuinely empty" (an empty peers list and a not-yet-fetched
// one used to look identical). Cleared for good once the first real render happens; the periodic 5s
// refresh never shows skeletons again, even if a later refresh is slow, so live data never flashes
// away mid-session.
let firstLoadDone = false;

/**
 * Approximate, honestly-labelled network-health reading derived only from the number of reachable
 * peers — the only "how connected am I" signal /api/status actually exposes (no latency/loss
 * measurement exists in this prototype, spec §22). Never claims false precision: only two `tone`
 * values exist ("off"/"signal") because that is genuinely all this prototype can distinguish — no
 * fabricated third "degraded" state, same transparency principle as the self-declared
 * "Internet: OFFLINE" on the desktop status page (node/src/web-ui.ts).
 */
function gaugeReading(peers) {
  if (peers === 0) return { label: "Isolato", tone: "off" };
  if (peers === 1) return { label: "Debole", tone: "signal" };
  return { label: "Solido", tone: "signal" };
}

function renderStatSkeletons() {
  const bar = document.getElementById("statusbar");
  bar.setAttribute("aria-busy", "true");
  document.getElementById("statusbar-dot").className = "statusbar-dot statusbar-dot-off";
  document.getElementById("statusbar-title").textContent = "";
  document.getElementById("statusbar-title").append(el("span", { className: "skel skel-line w-60" }));
  document.getElementById("statusbar-sub").textContent = "";
  document.getElementById("statusbar-sub").append(el("span", { className: "skel skel-line w-80" }));
  document.getElementById("chip-peers-value").textContent = "";
  document.getElementById("chip-relay-value").textContent = "";
}

function listSkeleton(list, rows) {
  list.textContent = "";
  list.setAttribute("aria-busy", "true");
  for (let i = 0; i < rows; i++) {
    list.append(el("li", { className: "skel-row" }, [el("div", { className: "skel skel-line w-60" }), el("div", { className: "skel skel-line w-40" })]));
  }
}

function renderSkeletons() {
  renderStatSkeletons();
  listSkeleton(document.getElementById("peers"), 2);
  listSkeleton(document.getElementById("services"), 3);
  listSkeleton(document.getElementById("content"), 3);
  listSkeleton(document.getElementById("channels"), 2);
  listSkeleton(document.getElementById("groups"), 2);
}

/**
 * Il tab-shelf della Home icona-prima (docs/ux-ui-design-system.md, bozza "MobileDopo" approvata,
 * sostituisce la vecchia barra di navigazione a 4 voci Home/Comunica/Attività/Mappa, Fase 4
 * dell'audit UX/UI): 6 viste dentro #full-home, toggled here. "Mappa" resta deliberatamente fuori da
 * questo elenco — è un link secondario che apre #map-overlay direttamente (vedi mapview.js's
 * #nav-map click listener), mai una vista di questo tab-shelf.
 */
const TAB_NAMES = ["vicini", "remoto", "canali", "gruppi", "relay", "scopri"];

function switchTab(tabName) {
  for (const name of TAB_NAMES) {
    document.getElementById("tab-" + name).hidden = name !== tabName;
    const navButton = document.getElementById("tab-btn-" + name);
    navButton.classList.toggle("is-active", name === tabName);
    if (name === tabName) navButton.setAttribute("aria-current", "page");
    else navButton.removeAttribute("aria-current");
  }
  // #dashboard-main has no overflow/height rule of its own (the page/window scrolls, not this
  // element) — scrolling it directly would be a no-op, found by review.
  window.scrollTo(0, 0);
}

for (const name of TAB_NAMES) {
  document.getElementById("tab-btn-" + name).addEventListener("click", () => switchTab(name));
}

/**
 * `#ble-relay-panel` vive normalmente dentro `#diagnostics-overlay` (un dettaglio tecnico, dietro un
 * tap in più — corretto quando contenuti/servizi/chat sono il punto principale della dashboard). In
 * modalità ridotta (nessun gateway) è invece l'unica cosa utile oltre all'SOS, quindi questa funzione
 * *sposta* lo stesso nodo DOM (mai una copia — un solo pannello, una sola logica in ble-client.js,
 * mai due toggle da tenere sincronizzati) dentro `#reduced-relay-slot`, e lo riporta dentro
 * `#diagnostics-overlay` quando si torna alla dashboard piena. `blePanelHomeParent` cattura il
 * genitore originale una sola volta, al caricamento dello script — prima che questa funzione possa
 * mai essere chiamata la prima volta.
 */
const blePanelHomeParent = document.getElementById("ble-relay-panel").parentElement;

function placeBleRelayPanelForMode(reduced) {
  const panel = document.getElementById("ble-relay-panel");
  const target = reduced ? document.getElementById("reduced-relay-slot") : blePanelHomeParent;
  if (panel.parentElement !== target) target.appendChild(panel);
}

function showDashboard() {
  document.getElementById("welcome-screen").hidden = true;
  document.getElementById("setup-screen").hidden = true;
  document.getElementById("dashboard-screen").hidden = false;
  closeChatPanel();
  closeChannelPanel();
  closeGroupPanel();

  // Dashboard ridotta (docs/next-steps.md): nessun flag separato persistito — ricalcolata da
  // gatewayUrl/networkPassword ogni volta che questa funzione gira, così "Collega un gateway"
  // dalla dashboard ridotta e "Cambia rete" dalla dashboard piena si limitano a cambiare quei due
  // valori e richiamare showDashboard(), senza dover anche gestire un terzo stato a parte.
  const reduced = !gatewayUrl || !networkPassword;
  document.getElementById("full-home").hidden = reduced;
  document.getElementById("reduced-home").hidden = !reduced;
  placeBleRelayPanelForMode(reduced);

  // Emergency State Screen (docs/ux-ui-design-system.md §8, definita in ble-client.js, caricato dopo
  // questo script — stessa guardia `typeof` già usata altrove in questo file per una dipendenza
  // dall'ordine di caricamento): mostra automaticamente un'emergenza persistita non ancora conclusa a
  // ogni ingresso nella dashboard, piena o ridotta (l'SOS funziona in entrambe — vedi sotto, questa
  // chiamata precede deliberatamente il ramo `if (reduced)`). Copre SOLO una chiamata a showDashboard()
  // successiva al caricamento iniziale della pagina (es. un nuovo pairing in questa stessa sessione,
  // quando ble-client.js ha già finito di girare per forza) — la primissima chiamata sincrona al boot
  // (dispositivo già appaiato) precede l'esecuzione di ble-client.js, quindi questa guardia trova
  // `openEmergencyScreen` ancora non definita e non fa nulla: per quel caso specifico se ne occupa
  // invece il piccolo `<script type="module">` in fondo a index.html (vedi il suo commento per il
  // perché un modulo, non un controllo qui o alla fine di ble-client.js stesso, è l'unico punto in cui
  // window.AraldEmergencyState è garantito pronto).
  if (typeof openEmergencyScreen === "function") openEmergencyScreen();

  const main = document.getElementById("dashboard-main");

  if (reduced) {
    clearInterval(refreshTimer); // nessun gateway da interrogare — refreshAll() fallirebbe a ogni giro
    main.focus({ preventScroll: true });
    return;
  }

  firstLoadDone = false;
  peerSeenIds = new Set();
  serviceSeenIds = new Set();
  contentSeenIds = new Set();
  lastContentQuery = null;
  channelSeenNames = new Set();
  groupSeenIds = new Set();
  switchTab("vicini");
  renderSkeletons();
  updateIntroBanner(false);
  // "Le mie attività" is purely local (localStorage), never refreshed by refreshAll()'s network
  // polling — without this call the persisted log from a previous session stayed invisible until the
  // next send, defeating the point of persisting it across reloads (found by review).
  renderActivityLog();
  // Stessa ragione di renderActivityLog() sopra: la rubrica privata (localStorage) non dipende da
  // refreshAll(), quindi senza questa chiamata resterebbe vuota a video finché l'utente non tocca
  // "Salva"/"Aggiungi" almeno una volta in questa sessione.
  renderRemoteContacts();
  main.focus({ preventScroll: true }); // announces the screen change to screen-reader users
  refreshAll();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(refreshAll, 5000);
}

document.getElementById("reduced-connect-gateway").addEventListener("click", () => {
  showSetupScreen();
});

/**
 * Shows #intro-banner (a plain-language "what can I do here" card) automatically once, the first
 * time this device ever reaches the dashboard — never again on its own after that (STORAGE_KEY_INTRO_SEEN
 * in localStorage), but always re-openable via the "?" button in the header (`forceShow`). Never an
 * overlay: it's rendered as an ordinary panel at the top of the scrollable dashboard, so it can be
 * scrolled past exactly like any other card, not something that has to be dismissed to proceed.
 */
function updateIntroBanner(forceShow) {
  const alreadySeen = localStorage.getItem(STORAGE_KEY_INTRO_SEEN) === "1";
  document.getElementById("intro-banner").hidden = !forceShow && alreadySeen;
}

document.getElementById("show-intro").addEventListener("click", () => {
  updateIntroBanner(true);
  document.getElementById("intro-banner").scrollIntoView({ behavior: "smooth", block: "start" });
});

document.getElementById("close-intro").addEventListener("click", () => {
  try {
    localStorage.setItem(STORAGE_KEY_INTRO_SEEN, "1");
  } catch {
    // Storage full/unavailable — the banner just reappears next launch, not worth surfacing an error for.
  }
  document.getElementById("intro-banner").hidden = true;
});

// Tracks whether the dashboard is currently showing a "gateway non raggiungibile" banner, so
// clearing it can offer a small "connessione ristabilita" confirmation instead of just silently
// removing the error — otherwise a flaky connection recovering is invisible unless the user happens
// to be looking at the (now-empty) error area at that exact moment.
let dashboardHadError = false;

function setDashboardError(message) {
  const wrap = document.getElementById("dashboard-error-wrap");
  const el = document.getElementById("dashboard-error");
  if (message) {
    el.textContent = "";
    el.append(iconEl("alert-triangle"), document.createTextNode(message));
    wrap.hidden = false;
    dashboardHadError = true;
  } else {
    wrap.hidden = true;
    if (dashboardHadError && firstLoadDone) showToast("Connessione ristabilita", "check-circle");
    dashboardHadError = false;
  }
}

document.getElementById("retry-refresh").addEventListener("click", () => {
  refreshAll().catch(() => {});
});

/**
 * Popola la status-bar icona-prima (sostituisce il vecchio anello radiale #stats, Home icona-prima
 * — vedi il commento su gaugeReading() sopra) + i due chip "vicini"/"relay" sotto. Il titolo è solo
 * la `label` di gaugeReading() senza il prefisso "Rete" che una prima versione di questa scritta
 * aveva: "Rete" è femminile, ma le tre label ("Isolato"/"Debole"/"Solido") sono forme maschili —
 * "Rete isolato" è un errore di concordanza di genere, trovato prima del commit. Niente percentuale
 * di cache qui (si legge già nel tab Scopri, dentro "Contenuti della rete") né batteria del telefono
 * (nessuna lettura reale esiste oggi — vedi lo stesso principio già applicato a #reduced-home).
 */
function renderStats(s) {
  myNodeId = s.nodeId; // needed by renderChannelMessages() to tell "my own message" apart from another author's
  document.getElementById("statusbar").removeAttribute("aria-busy");
  const { label, tone } = gaugeReading(s.peers);
  document.getElementById("statusbar-dot").className = "statusbar-dot statusbar-dot-" + tone;
  document.getElementById("statusbar-dot").querySelector("use").setAttribute("href", tone === "off" ? "#icon-alert-triangle" : "#icon-wifi");
  document.getElementById("statusbar-title").textContent = label;
  const peersPhrase = s.peers === 0 ? "Nessun vicino raggiungibile" : s.peers === 1 ? "1 vicino raggiungibile" : s.peers + " vicini raggiungibili";
  // "Internet assente" (docs/security.md voce #87) — a plain-language answer to "does this work
  // without internet?", never the raw "Internet: OFFLINE" wording the desktop status page uses for
  // an operator audience. Independent of the vicini-based reading above: this is about whether
  // *this gateway* has real internet, not about mesh connectivity.
  const internetPhrase = s.internet === "ONLINE" ? "Internet raggiungibile" : "Internet assente";
  const sub = peersPhrase + " · " + internetPhrase;
  document.getElementById("statusbar-sub").textContent = sub;
  document.getElementById("statusbar").setAttribute("aria-label", "Stato della rete: " + label + ". " + sub);
  document.getElementById("chip-peers-value").textContent = String(s.peers);
  document.getElementById("chip-relay-value").textContent = s.relaying ? "attivo" : "fermo";
  document.getElementById("node-label").textContent = "Connesso a: " + (s.networkName || s.displayName);
}

/**
 * Diagnostica (Fase 4 dell'audit UX/UI, docs/next-steps.md): ID nodo completo, dettaglio cache,
 * stato relay, fiducia dei vicini — tutti dati che GET /api/status e GET /api/peers già espongono
 * altrove, solo non a colpo d'occhio nella Home. Aggiornata a ogni refreshAll(), non solo quando
 * l'overlay è aperto — stesso principio già seguito da ogni altro pannello nascosto dietro un
 * <details> (es. renderPeers()): i dati sotto restano sempre correnti quando l'utente la apre.
 * Nessun campo "versione": GET /api/status non ne espone una a livello di nodo/app (solo versioni
 * per-servizio, un concetto diverso — vedi node/src/web-ui.ts) e questo progetto non presenta mai
 * un'informazione non verificata come se fosse reale (vedi CLAUDE.md).
 */
function renderDiagnostics(status, peers) {
  if (isRenamePending()) return; // never yank an in-progress rename out from under the user — see isRenamePending()
  document.getElementById("diagnostics-node-id").textContent = status.nodeId;
  document.getElementById("diagnostics-cache").textContent = status.cachedContentPercent + "% dei contenuti conosciuti dalla rete";
  document.getElementById("diagnostics-relay").textContent = status.relaying ? "Attivo — questo dispositivo inoltra pacchetti per altri" : "Fermo";

  const list = document.getElementById("diagnostics-trust-list");
  if (renderEmptyIfNeeded(list, peers, "Nessun vicino connesso al momento.", "users")) return;
  for (const p of peers) {
    list.append(
      el("li", null, [
        el("div", { className: "row" }, [
          contactNameEl(p.nodeId, p.shortLabel),
          el("span", { className: "tag", textContent: TRUST_LABELS[p.trustLevel] || p.trustLevel }),
        ]),
      ]),
    );
  }
}

function openDiagnostics() {
  document.getElementById("diagnostics-overlay").hidden = false;
}

function closeDiagnostics() {
  document.getElementById("diagnostics-overlay").hidden = true;
}

document.getElementById("open-diagnostics").addEventListener("click", openDiagnostics);
document.getElementById("diagnostics-close").addEventListener("click", closeDiagnostics);

let peerSeenIds = new Set();

function renderPeers(peers) {
  if (isRenamePending()) return; // never yank an in-progress rename out from under the user — see isRenamePending()
  const list = document.getElementById("peers");
  list.removeAttribute("aria-busy");
  document.getElementById("peers-count").textContent = peers.length > 0 ? String(peers.length) : "";
  if (renderEmptyIfNeeded(list, peers, "Nessun vicino connesso al momento.", "users")) {
    peerSeenIds = new Set();
    return;
  }
  const nextSeen = new Set();
  for (const p of peers) {
    nextSeen.add(p.nodeId);
    const li = el("li", null, [
      el("div", { className: "row" }, [
        contactNameEl(p.nodeId, p.shortLabel),
        el("span", { className: "muted", textContent: timeAgo(p.connectedAt) }),
      ]),
      el(
        "div",
        { className: "tags" },
        [el("span", { className: "tag", textContent: TRUST_LABELS[p.trustLevel] || p.trustLevel })].concat(
          // deviceClass is entirely self-declared by the peer itself ("Node Capabilities", planned
          // 10 settembre 2026 — display-only, never used to decide anything) — shown as a plain tag,
          // same precedent already used for relay type/battery in renderRelays() below (self-declared
          // but not visually flagged beyond a code comment).
          p.deviceClass ? [el("span", { className: "tag", textContent: p.deviceClass })] : [],
        ),
      ),
    ]);
    li.dataset.peerId = p.nodeId;
    // canMessage lags a moment behind the connection itself (identity sync, not instant) — the
    // button simply isn't there yet for a peer that just connected, same gating style as services'
    // own "Chiama" button below.
    if (p.canMessage && networkPassword) {
      const messageButton = el("button", { className: "call-button", textContent: "Messaggia" });
      messageButton.addEventListener("click", () => openChatPanel(p.nodeId, getContactName(p.nodeId, p.shortLabel)));
      li.append(messageButton);
    }
    if (openChatPeer === p.nodeId) li.classList.add("is-open");
    if (!peerSeenIds.has(p.nodeId)) li.classList.add("enter");
    list.append(li);
  }
  peerSeenIds = nextSeen;
  renderGroupMemberPicker(peers);
}

let channelSeenNames = new Set();

function renderChannels(channels) {
  const list = document.getElementById("channels");
  list.removeAttribute("aria-busy");
  document.getElementById("channels-count").textContent = channels.length > 0 ? String(channels.length) : "";
  if (renderEmptyIfNeeded(list, channels, "Nessun canale conosciuto ancora. Aprine uno qui sopra.", "message-circle")) {
    channelSeenNames = new Set();
    return;
  }
  const nextSeen = new Set();
  for (const c of channels) {
    nextSeen.add(c.channel);
    const li = el("li", null, [
      el("div", { className: "row" }, [
        el("span", { className: "row-title mono", textContent: "#" + c.channel, title: c.channel }),
        el("span", { className: "muted", textContent: timeAgo(c.lastActivity) }),
      ]),
      el("div", { className: "tags" }, [el("span", { className: "tag", textContent: c.messageCount === 1 ? "1 messaggio" : c.messageCount + " messaggi" })]),
    ]);
    li.dataset.channel = c.channel;
    if (networkPassword) {
      const openButton = el("button", { className: "call-button", textContent: "Apri" });
      openButton.addEventListener("click", () => openChannelPanel(c.channel));
      li.append(openButton);
    }
    if (openChannel === c.channel) li.classList.add("is-open");
    if (!channelSeenNames.has(c.channel)) li.classList.add("enter");
    list.append(li);
  }
  channelSeenNames = nextSeen;
}

let groupSeenIds = new Set();

function renderGroups(groups) {
  const list = document.getElementById("groups");
  list.removeAttribute("aria-busy");
  document.getElementById("groups-count").textContent = groups.length > 0 ? String(groups.length) : "";
  if (renderEmptyIfNeeded(list, groups, "Nessun gruppo ancora. Creane uno qui sopra.", "lock")) {
    groupSeenIds = new Set();
    return;
  }
  const nextSeen = new Set();
  for (const g of groups) {
    nextSeen.add(g.groupId);
    const memberCount = g.members.length + 1; // + this device itself, not listed among its own members
    const li = el("li", null, [
      el("div", { className: "row" }, [
        el("span", { className: "row-title", textContent: g.name, title: g.name }),
        el("span", { className: "muted", textContent: memberCount === 2 ? "2 membri" : memberCount + " membri" }),
      ]),
    ]);
    li.dataset.groupId = g.groupId;
    const openButton = el("button", { className: "call-button", textContent: "Apri" });
    openButton.addEventListener("click", () => openGroupPanel(g.groupId, g.name));
    li.append(openButton);
    if (openGroup === g.groupId) li.classList.add("is-open");
    if (!groupSeenIds.has(g.groupId)) li.classList.add("enter");
    list.append(li);
  }
  groupSeenIds = nextSeen;
}

/**
 * Rebuilds the checkbox list inside #create-group-form from the currently known peers — only those
 * with `canMessage` (an encryption key already known), the same bar `createGroup()` itself (node.ts)
 * enforces before it will invite anyone. Rebuilt on every peers refresh (not cached from the moment
 * the panel was opened) so a peer that connects while the "Gruppi" section happens to be open
 * becomes selectable without needing to re-open the section.
 */
function renderGroupMemberPicker(peers) {
  const picker = document.getElementById("group-member-picker");
  const previouslyChecked = new Set(Array.from(picker.querySelectorAll("input:checked")).map((input) => input.value));
  picker.textContent = "";
  const eligible = peers.filter((p) => p.canMessage);
  if (eligible.length === 0) {
    picker.append(el("div", { className: "empty muted", textContent: "Nessun vicino raggiungibile ancora — connettiti a qualcuno prima di creare un gruppo." }));
    return;
  }
  for (const p of eligible) {
    const checkbox = el("input", { type: "checkbox" });
    checkbox.value = p.nodeId;
    checkbox.id = "group-member-" + p.nodeId;
    checkbox.checked = previouslyChecked.has(p.nodeId);
    const label = el("label", { className: "group-member-option" }, [checkbox, el("span", { textContent: getContactName(p.nodeId, p.shortLabel) })]);
    label.htmlFor = checkbox.id;
    picker.append(label);
  }
}

// ---------- location sharing (docs/next-steps.md Opzione J) ----------

let locationReportSeenIds = new Set();

/**
 * `reports` is `null` when GET /api/location-registry 404s on this gateway — this device isn't
 * paired to a dedicated registry node with `exposeLocationRegistry` on (node/src/web-ui.ts), the
 * ordinary case for most gateways. The whole panel stays hidden in that case (never an empty
 * "nessuna posizione" panel on every gateway that simply doesn't offer this), same graceful
 * degradation already used for /api/pairing's optional QR fields.
 */
function renderLocationReports(reports) {
  const panel = document.getElementById("location-registry-panel");
  if (reports === null) {
    panel.hidden = true;
    locationReportSeenIds = new Set();
    return;
  }
  panel.hidden = false;
  if (isRenamePending()) return; // never yank an in-progress rename out from under the user — see isRenamePending()
  const list = document.getElementById("location-registry");
  list.removeAttribute("aria-busy");
  document.getElementById("location-registry-count").textContent = reports.length > 0 ? String(reports.length) : "";
  if (renderEmptyIfNeeded(list, reports, "Nessuna posizione condivisa ancora.", "map-pin")) {
    locationReportSeenIds = new Set();
    return;
  }
  const nextSeen = new Set();
  for (const r of reports) {
    nextSeen.add(r.reporterId);
    const tags = [el("span", { className: "tag mono", textContent: r.lat.toFixed(4) + ", " + r.lon.toFixed(4) })];
    if (r.accuracy !== undefined) tags.push(el("span", { className: "tag", textContent: "±" + Math.round(r.accuracy) + " m" }));
    const li = el("li", null, [
      el("div", { className: "row" }, [
        contactNameEl(r.reporterId, "NODE-" + r.reporterId.slice(0, 8)),
        el("span", { className: "muted", textContent: timeAgo(r.timestamp) }),
      ]),
      el("div", { className: "tags" }, tags),
    ]);
    if (!locationReportSeenIds.has(r.reporterId)) li.classList.add("enter");
    list.append(li);
  }
  locationReportSeenIds = nextSeen;
}

// ---------- relay registry (docs/beacon.md "Fixed Relay e Registro dei relay") ----------

let relaySeenIds = new Set();

/**
 * The full list from the latest GET /api/relays, kept independently of whether the offline map
 * overlay (mapview.js) happens to be open — mapview.js's renderMapRelays() reads this global to draw
 * relay pins without app.js needing to know anything about map/tile coordinate space. `null` when
 * this gateway doesn't offer the feature (see renderRelays() below).
 */
let knownRelays = [];

/**
 * relayId -> "pending" | "sent", surviving across renderRelays() re-renders — found by review:
 * refreshAll()'s periodic GET /api/relays (every few seconds) rebuilds the whole relay list from
 * scratch, including brand-new "Riavvia" button elements, which would otherwise silently discard an
 * in-flight or just-confirmed reboot command's disabled/"Comando inviato" state (the DOM-only state a
 * naive version of this button relied on) — the same class of bug isRenamePending() already guards
 * against for a nickname rename, applied here to a per-relay button instead of a single global one.
 */
const relayCommandStatus = new Map();
/** How long a "Comando inviato" reboot button stays disabled before its relayCommandStatus entry is cleared — long enough to discourage an accidental immediate re-click, short enough not to lock the button forever (found by review — a first version never reset it at all). */
const RELAY_COMMAND_STATUS_RESET_MS = 60000;

/**
 * `relays` is `null` when GET /api/relays 404s on this gateway — this device isn't paired to a node
 * with `exposeRelayRegistry` on (node/src/web-ui.ts), the ordinary case for most gateways. The whole
 * panel stays hidden in that case, same graceful-degradation posture as renderLocationReports() above.
 */
/**
 * Repopulates the "Invia a un nodo" form's target `<select>` from the current relay list —
 * `docs/beacon.md`, "Directed Content Delivery + Node Append": an operator picks a *known* relay as
 * the target rather than typing a raw node id by hand. Preserves the currently-selected value across
 * a background refresh (`refreshAll()` runs every few seconds) if that relay is still in the list —
 * rebuilding the option list unconditionally would otherwise reset an in-progress selection out from
 * under the user, the same class of bug `isRenamePending()` guards against for renames elsewhere.
 */
function renderNodeAppendTargets(relays) {
  const select = document.getElementById("send-node-append-target");
  const previousValue = select.value;
  const placeholder = select.options[0];
  select.textContent = "";
  select.append(placeholder);
  for (const r of relays) {
    select.append(el("option", { value: r.relayId, textContent: r.operator || "NODE-" + r.relayId.slice(0, 8) }));
  }
  if ([...select.options].some((o) => o.value === previousValue)) select.value = previousValue;
}

function renderRelays(relays) {
  const panel = document.getElementById("relays-panel");
  knownRelays = relays || [];
  renderMapRelays();
  if (relays === null) {
    panel.hidden = true;
    relaySeenIds = new Set();
    return;
  }
  panel.hidden = false;
  renderNodeAppendTargets(knownRelays);
  if (isRenamePending()) return; // never yank an in-progress rename out from under the user — see isRenamePending()
  const list = document.getElementById("relays");
  document.getElementById("relays-count").textContent = relays.length > 0 ? String(relays.length) : "";
  if (renderEmptyIfNeeded(list, relays, "Nessun relay registrato ancora.", "wifi")) {
    relaySeenIds = new Set();
    return;
  }
  const nextSeen = new Set();
  for (const r of relays) {
    nextSeen.add(r.relayId);
    const tags = [
      el("span", { className: "pill " + (r.online ? "good" : "off"), textContent: r.online ? "online" : "offline" }),
      el("span", { className: "tag", textContent: r.type === "fixed" ? "Fisso" : "Mobile" }),
    ];
    if (r.radio && r.radio.ble) tags.push(el("span", { className: "tag", textContent: "BLE" }));
    if (r.radio && r.radio.lora) tags.push(el("span", { className: "tag", textContent: "LoRa" }));
    // batteryPercent is entirely self-declared by the relay (spec §51, no real hardware sensors in
    // this prototype — see relay-policy.ts) and optional: undefined means this relay has never sent
    // telemetry (--report-relay-telemetry-interval-ms/--battery-percent not configured on it), not
    // "battery unknown/dead" — distinguished from a real 0% reading, which does render.
    if (typeof r.batteryPercent === "number") {
      const batteryClass = r.batteryPercent < 15 ? "bad" : r.batteryPercent < 30 ? "warn" : "good";
      tags.push(el("span", { className: "pill " + batteryClass, textContent: Math.round(r.batteryPercent) + "%" }));
    }
    const li = el("li", null, [
      el("div", { className: "row" }, [
        el("span", { className: "row-title", textContent: r.operator || "NODE-" + r.relayId.slice(0, 8), title: r.relayId }),
        el("span", { className: "muted", textContent: r.lastSeenAt ? timeAgo(r.lastSeenAt) : "mai visto online" }),
      ]),
      el("div", { className: "tags" }, tags),
    ]);
    // Status restored from relayCommandStatus (not just "always start at Riavvia/enabled") — see
    // that map's own comment for why: a periodic re-render must not resurrect a button whose command
    // is already pending or was already sent.
    const commandStatus = relayCommandStatus.get(r.relayId);
    const rebootButton = el("button", {
      className: "call-button",
      textContent: commandStatus === "sent" ? "Comando inviato" : commandStatus === "pending" ? "Invio..." : "Riavvia",
    });
    // el()'s props whitelist has no "disabled" entry (found while writing this) — set the property
    // directly instead of relying on it silently doing nothing.
    rebootButton.disabled = commandStatus === "sent" || commandStatus === "pending";
    rebootButton.addEventListener("click", async () => {
      const name = r.operator || "NODE-" + r.relayId.slice(0, 8);
      if (!window.confirm('Riavviare il relay "' + name + '"? Resterà irraggiungibile finché non si riavvia.')) return;
      relayCommandStatus.set(r.relayId, "pending");
      rebootButton.disabled = true;
      rebootButton.textContent = "Invio...";
      try {
        await sendRelayCommand(r.relayId, "reboot");
        relayCommandStatus.set(r.relayId, "sent");
        rebootButton.textContent = "Comando inviato";
        // Found by review: without this, "sent" never clears and the button stays permanently
        // disabled for the rest of the page session — even once the relay has long since rebooted
        // and might need it again. RELAY_COMMAND_STATUS_RESET_MS gives enough time to discourage an
        // accidental immediate re-click (the relay really is unreachable while it restarts) without
        // locking the button forever; the next periodic renderRelays() after this fires picks the
        // cleared status up automatically, no manual re-render needed here.
        setTimeout(() => relayCommandStatus.delete(r.relayId), RELAY_COMMAND_STATUS_RESET_MS);
      } catch (err) {
        relayCommandStatus.delete(r.relayId);
        rebootButton.disabled = false;
        rebootButton.textContent = "Riavvia";
        window.alert("Riavvio non riuscito: " + err.message);
      }
    });
    li.append(rebootButton);
    if (!relaySeenIds.has(r.relayId)) li.classList.add("enter");
    list.append(li);
  }
  relaySeenIds = nextSeen;
}

function setCreateRelayBusy(submit, busy) {
  submit.disabled = busy;
  submit.textContent = busy ? "Invio..." : "Registra relay";
}

document.getElementById("create-relay-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const idInput = document.getElementById("create-relay-id");
  const typeInput = document.getElementById("create-relay-type");
  const bleInput = document.getElementById("create-relay-ble");
  const loraInput = document.getElementById("create-relay-lora");
  const operatorInput = document.getElementById("create-relay-operator");
  const status = document.getElementById("create-relay-status");
  const relayId = idInput.value.trim();
  if (!relayId) return;
  const operator = operatorInput.value.trim();
  const submit = event.target.querySelector("button[type=submit]");
  setCreateRelayBusy(submit, true);
  status.classList.remove("error");
  status.textContent = "Individuazione della posizione...";
  try {
    const { lat, lon } = await getCurrentPosition();
    status.textContent = "Registrazione in corso...";
    await submitRelayRegistration({
      relayId,
      type: typeInput.value,
      lat,
      lon,
      radio: { ble: bleInput.checked, lora: loraInput.checked },
      operator: operator || undefined,
    });
    idInput.value = "";
    operatorInput.value = "";
    status.textContent = "Relay registrato.";
    vibrate(10);
    showToast("Relay registrato", "wifi");
    refreshAll().catch(() => {});
  } catch (err) {
    if (err.status === 401) {
      handlePasswordRejected();
      return;
    }
    status.classList.add("error");
    status.textContent = "Errore: " + err.message;
    vibrate([12, 40, 12]);
  } finally {
    setCreateRelayBusy(submit, false);
  }
});

function setSendNodeAppendBusy(submit, busy) {
  submit.disabled = busy;
  submit.textContent = busy ? "Invio..." : "Invia al nodo";
}

document.getElementById("send-node-append-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const targetInput = document.getElementById("send-node-append-target");
  const labelInput = document.getElementById("send-node-append-label");
  const textInput = document.getElementById("send-node-append-text");
  const kindInput = document.getElementById("send-node-append-kind");
  const status = document.getElementById("send-node-append-status");
  const targetNodeId = targetInput.value;
  if (!targetNodeId) return;
  const text = textInput.value.trim();
  if (!text) return;
  const label = labelInput.value.trim();
  const kind = kindInput.value;
  const submit = event.target.querySelector("button[type=submit]");
  setSendNodeAppendBusy(submit, true);
  status.classList.remove("error");
  status.textContent = "Invio in corso...";
  try {
    await createNodeAppend({ targetNodeId, text, label: label || undefined, kind });
    textInput.value = "";
    labelInput.value = "";
    kindInput.value = "info";
    targetInput.value = "";
    status.textContent = "Inviato al nodo.";
    vibrate(kind === "emergency" ? [15, 40, 15] : kind === "hazard" ? [12, 30] : 10);
    showToast("Messaggio inviato al nodo", "inbox");
  } catch (err) {
    if (err.status === 401) {
      handlePasswordRejected();
      return;
    }
    status.classList.add("error");
    status.textContent = "Errore: " + err.message;
    vibrate([12, 40, 12]);
  } finally {
    setSendNodeAppendBusy(submit, false);
  }
});

// ---------- consegna esterna differita (docs/service-catalog.md — node/src/external-delivery.ts) ----------

/**
 * The full list from the latest GET /api/external-delivery-destinations — always an array (this
 * endpoint is unauthenticated and offered on every gateway, like GET /api/drops/GET /api/node-appends,
 * never a 404), but can be empty until at least one Box/Portable has published a directory and it has
 * propagated here via content:// sync (`considerExternalDeliveryDirectory()`, `node/src/node.ts`).
 * Read by the destination `<select>`'s change listener below to look up `requiresPassword`/
 * `boxNodeId`/`publicKeyHex` for the currently-selected entry without a second fetch.
 */
let knownExternalDeliveryDestinations = [];

/**
 * Repopulates the "Invia a un'organizzazione" form's destination `<select>` — same
 * preserve-the-current-selection-across-a-background-refresh shape as `renderNodeAppendTargets()`
 * above. Shows only the friendly `label`, never `boxNodeId`/`publicKeyHex` (those travel invisibly
 * with the selection, see the submit handler below) — the operator is never expected to recognize or
 * type a technical address (`docs/service-catalog.md`, "Consegna esterna differita").
 */
function renderExternalDeliveryDestinations(destinations) {
  knownExternalDeliveryDestinations = destinations || [];
  const select = document.getElementById("send-external-delivery-destination");
  const previousValue = select.value;
  const placeholder = select.options[0];
  select.textContent = "";
  select.append(placeholder);
  for (const d of knownExternalDeliveryDestinations) {
    select.append(el("option", { value: d.destinationId, textContent: d.label }));
  }
  if ([...select.options].some((o) => o.value === previousValue)) select.value = previousValue;
  updateExternalDeliveryPasswordVisibility();
}

// ---------- Collega un nodo remoto (discovery, docs/next-steps.md) ----------

let discoverActiveTab = "public";
let discoveryPublicSeenIds = new Set();
let remoteContactsSeenIds = new Set();

/**
 * Click handler shared by both liste del pannello "Collega un nodo remoto" — un solo posto per la
 * logica "tenta la connessione, mostra l'esito", invece di duplicarla in renderDiscoveryDirectory()
 * e renderRemoteContacts(). Disabilita il bottone durante il tentativo (stessa postura di
 * setSendExternalDeliveryBusy()) così un doppio tap non avvia due connessioni in parallelo.
 */
async function handleDiscoverPeerClick(button, nodeId, displayLabel) {
  const status = document.getElementById("discover-status");
  button.disabled = true;
  status.classList.remove("error");
  status.textContent = "Connessione a " + displayLabel + " in corso...";
  try {
    await discoverPeer(nodeId);
    status.textContent = "Connesso a " + displayLabel + ".";
    vibrate(10);
    showToast("Connesso a " + displayLabel, "wifi");
    refreshAll().catch(() => {});
  } catch (err) {
    if (err.status === 401) {
      handlePasswordRejected();
      return;
    }
    status.classList.add("error");
    status.textContent = "Errore: " + err.message;
  } finally {
    button.disabled = false;
  }
}

/**
 * Rubrica *pubblica* (GET /api/discovery-directory) — voci auto-pubblicate da chi gestisce un nodo e
 * sceglie di farsi trovare (`discoveryPublicLabel`, node/src/node.ts), mai verificate per
 * costruzione salvo la spunta esplicita di un admin (vedi `discovery-service/server.ts`). La spunta
 * **non è mai un'autorità globale** — significa solo "chi gestisce questo specifico servizio di
 * discovery garantisce per questo contatto" — mostrata qui onestamente con quel testo, mai come un
 * generico "verificato" senza contesto.
 */
function renderDiscoveryDirectory(entries) {
  const list = document.getElementById("discover-public-list");
  if (entries === null) {
    // Servizio di discovery configurato ma irraggiungibile ora (502, vedi fetchDiscoveryDirectory())
    // — distinto da una rubrica genuinamente vuota, mai silenziato.
    renderEmptyIfNeeded(list, [], "Servizio di discovery configurato ma non raggiungibile al momento.", "alert-circle");
    discoveryPublicSeenIds = new Set();
    return;
  }
  const safeEntries = entries || [];
  if (renderEmptyIfNeeded(list, safeEntries, "Nessun contatto pubblico su questo servizio di discovery.", "wifi")) {
    discoveryPublicSeenIds = new Set();
    return;
  }
  const nextSeen = new Set();
  for (const entry of safeEntries) {
    nextSeen.add(entry.nodeId);
    const tags = [el("span", { className: "tag mono", textContent: entry.nodeId.slice(0, 12) + "…", title: entry.nodeId })];
    if (entry.verified) {
      tags.push(el("span", { className: "pill good", title: "Verificato da chi gestisce questo servizio di discovery — mai un'autorità globale" }, [iconEl("check-circle"), document.createTextNode(" Verificato")]));
    }
    const li = el("li", null, [el("div", { className: "row" }, [el("span", { className: "row-title", textContent: entry.label })]), el("div", { className: "tags" }, tags)]);
    li.dataset.nodeId = entry.nodeId;
    const connectButton = el("button", { className: "call-button", textContent: "Connetti" });
    connectButton.addEventListener("click", () => handleDiscoverPeerClick(connectButton, entry.nodeId, entry.label));
    const saveButton = el("button", { className: "icon-button", type: "button", title: "Salva nei miei contatti" }, [iconEl("edit")]);
    saveButton.addEventListener("click", () => {
      addRemoteContact(entry.nodeId);
      setContactName(entry.nodeId, entry.label);
      showToast("Salvato nei tuoi contatti", "check-circle");
      renderRemoteContacts();
    });
    li.append(connectButton, saveButton);
    if (!discoveryPublicSeenIds.has(entry.nodeId)) li.classList.add("enter");
    list.append(li);
  }
  discoveryPublicSeenIds = nextSeen;
}

/**
 * Rubrica *privata* (localStorage, mai sulla rete) — i nodeId che questo utente ha scelto di
 * salvare, via "Salva" sopra o il form "Aggiungi" (nessun contatto pubblico pre-esistente
 * richiesto: per un contatto privato — famiglia, un box che un amico ti ha dettato — niente da
 * verificare, solo da ricordare). Riusa `contactNameEl()` per il nome, esattamente come
 * `renderPeers()`: lo stesso tocca-per-rinominare, la stessa rubrica di nomi.
 */
function renderRemoteContacts() {
  if (isRenamePending()) return; // never yank an in-progress rename out from under the user — see isRenamePending()
  const list = document.getElementById("discover-private-list");
  const ids = loadRemoteContacts();
  if (renderEmptyIfNeeded(list, ids, "Nessun contatto salvato. Aggiungine uno qui sotto, o salvane uno dai contatti pubblici.", "users")) {
    remoteContactsSeenIds = new Set();
    return;
  }
  const nextSeen = new Set();
  for (const nodeId of ids) {
    nextSeen.add(nodeId);
    const li = el("li", null, [el("div", { className: "row" }, [contactNameEl(nodeId, nodeId)])]);
    li.dataset.nodeId = nodeId;
    const connectButton = el("button", { className: "call-button", textContent: "Connetti" });
    connectButton.addEventListener("click", () => handleDiscoverPeerClick(connectButton, nodeId, getContactName(nodeId, nodeId)));
    const removeButton = el("button", { className: "icon-button", type: "button", title: "Rimuovi dai contatti" }, [iconEl("x")]);
    removeButton.addEventListener("click", () => {
      removeRemoteContact(nodeId);
      renderRemoteContacts();
    });
    li.append(connectButton, removeButton);
    if (!remoteContactsSeenIds.has(nodeId)) li.classList.add("enter");
    list.append(li);
  }
  remoteContactsSeenIds = nextSeen;
}

for (const tabButton of document.querySelectorAll(".discover-subtab")) {
  tabButton.addEventListener("click", () => {
    discoverActiveTab = tabButton.dataset.discoverTab;
    for (const b of document.querySelectorAll(".discover-subtab")) {
      b.classList.toggle("is-active", b === tabButton);
      b.setAttribute("aria-selected", b === tabButton ? "true" : "false");
    }
    document.getElementById("discover-public-list").hidden = discoverActiveTab !== "public";
    document.getElementById("discover-private-list").hidden = discoverActiveTab !== "private";
    document.getElementById("add-remote-contact-form").hidden = discoverActiveTab !== "private";
  });
}

document.getElementById("add-remote-contact-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const nodeIdInput = document.getElementById("add-remote-contact-nodeid");
  const labelInput = document.getElementById("add-remote-contact-label");
  const nodeId = nodeIdInput.value.trim();
  if (!nodeId) return;
  addRemoteContact(nodeId);
  if (labelInput.value.trim()) setContactName(nodeId, labelInput.value);
  nodeIdInput.value = "";
  labelInput.value = "";
  renderRemoteContacts();
  vibrate(10);
});

/** Shows the password field only when the currently-selected destination's `requiresPassword` is true (`docs/service-catalog.md`'s per-destination lightweight authorization) — hidden and cleared otherwise, so a stale password never rides along to an unprotected destination by accident. */
function updateExternalDeliveryPasswordVisibility() {
  const select = document.getElementById("send-external-delivery-destination");
  const passwordInput = document.getElementById("send-external-delivery-password");
  const selected = knownExternalDeliveryDestinations.find((d) => d.destinationId === select.value);
  const requiresPassword = Boolean(selected && selected.requiresPassword);
  passwordInput.hidden = !requiresPassword;
  if (!requiresPassword) passwordInput.value = "";
}
document.getElementById("send-external-delivery-destination").addEventListener("change", updateExternalDeliveryPasswordVisibility);

/**
 * Reads a `File` or `Blob` into a base64 string (no `data:...;base64,` prefix) for `POST
 * /api/external-delivery`'s `dataBase64` field — no multipart upload exists anywhere in this
 * codebase (`CLAUDE.md`, "niente di nuovo senza necessità reale"), same JSON-body convention every
 * other write on this page already uses. Also the encoding path for a typed text message (see the
 * submit handler below): wrapping it in `new Blob([text], {type: "text/plain"})` reuses this exact,
 * already-tested reader instead of a second UTF-8-to-base64 implementation.
 */
function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    reader.onerror = () => reject(new Error("impossibile leggere il file"));
    reader.readAsDataURL(file);
  });
}

/**
 * Locks all three ways to send from this panel together — the manual "Invia" submit and the two
 * quick-checkin buttons below share the same destination/password fields and the same status
 * paragraph, so only one can be in flight at a time (found by code review): without this, a manual
 * send finishing while a check-in's `getCurrentPosition()` was still pending could clear/re-hide the
 * password field out from under the check-in's still-pending request, sending it without a password
 * it needed and triggering a false `handlePasswordRejected()` reset mid check-in.
 */
function setSendExternalDeliveryBusy(busy) {
  const submit = document.querySelector("#send-external-delivery-form button[type=submit]");
  submit.disabled = busy;
  submit.textContent = busy ? "Invio..." : "Invia";
  document.getElementById("quick-checkin-ok").disabled = busy;
  document.getElementById("quick-checkin-help").disabled = busy;
}

document.getElementById("send-external-delivery-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const select = document.getElementById("send-external-delivery-destination");
  const passwordInput = document.getElementById("send-external-delivery-password");
  const textInput = document.getElementById("send-external-delivery-text");
  const fileInput = document.getElementById("send-external-delivery-file");
  const status = document.getElementById("send-external-delivery-status");
  const destinationId = select.value;
  const destination = knownExternalDeliveryDestinations.find((d) => d.destinationId === destinationId);
  const text = textInput.value.trim();
  const file = fileInput.files[0];
  if (!destination) return; // <select required> already stops this at the browser level
  // A typed message wins over an attached file when both are present, rather than silently picking
  // one or sending both — simplest rule for a form with two ways to provide the same "data" field.
  if (!text && !file) {
    // Neither field has a browser-native `required` (each is optional on its own — either one
    // suffices), so unlike a missing destination this has no built-in feedback: say so explicitly
    // instead of the button silently doing nothing (gap found by code review).
    status.classList.add("error");
    status.textContent = "Scrivi un messaggio o scegli un file da inviare.";
    return;
  }
  setSendExternalDeliveryBusy(true);
  status.classList.remove("error");
  status.textContent = "Invio in corso...";
  try {
    const dataBase64 = text ? await readFileAsBase64(new Blob([text], { type: "text/plain" })) : await readFileAsBase64(file);
    const { status: deliveryStatus } = await sendExternalDelivery({
      boxNodeId: destination.boxNodeId,
      destinationId: destination.destinationId,
      publicKeyHex: destination.publicKeyHex,
      dataBase64,
      password: passwordInput.hidden ? undefined : passwordInput.value,
    });
    recordActivity("external-delivery", destination.label, deliveryStatus);
    textInput.value = "";
    fileInput.value = "";
    passwordInput.value = "";
    select.value = "";
    updateExternalDeliveryPasswordVisibility();
    status.textContent = text
      ? "Messaggio inviato — verrà consegnato non appena la destinazione sarà raggiungibile."
      : "File inviato — verrà consegnato non appena la destinazione sarà raggiungibile.";
    vibrate(10);
    showToast(text ? "Messaggio inviato per la consegna" : "File inviato per la consegna", "cloud");
  } catch (err) {
    if (err.status === 401) {
      handlePasswordRejected();
      return;
    }
    status.classList.add("error");
    status.textContent = "Errore: " + err.message;
    vibrate([12, 40, 12]);
  } finally {
    setSendExternalDeliveryBusy(false);
  }
});

/**
 * Check-in rapido (docs/next-steps.md, "Pulsante dedicato 'Invia la mia posizione'") — compila
 * automaticamente un messaggio con la posizione GPS attuale (`getCurrentPosition()`, già usato per
 * SOS/drop/location-sharing) più uno stato rapido, e lo invia subito come "Consegna esterna
 * differita" verso la destinazione scelta nel form sopra — invece di dover scrivere a mano
 * "sono qui, tutto ok" nel campo testo esistente. Riusa `sendExternalDelivery()`/`readFileAsBase64()`
 * invariati: stesso percorso del form manuale, solo il testo è generato invece che digitato.
 *
 * A differenza del vero SOS (`#sos-button`, broadcast Bluetooth ripetuto verso dispositivi nelle
 * vicinanze, `ble-client.js`), questo è un singolo invio in coda verso UNA destinazione esterna
 * scelta esplicitamente — mai un allarme mesh-wide. Nessun `window.confirm()` per "Serve aiuto":
 * lo stesso testo digitato a mano nel campo esistente e inviato con "Invia" non richiederebbe
 * conferma oggi, e trattare le due strade in modo diverso sarebbe un'incoerenza, non una sicurezza
 * in più — la vera protezione da un tap accidentale resta la scelta esplicita della destinazione.
 *
 * La posizione è centrale allo scopo di questa funzione (a differenza del SOS, dove è facoltativa e
 * il messaggio ha comunque valore senza): se `getCurrentPosition()` fallisce, l'invio si ferma con un
 * errore chiaro invece di mandare un check-in senza la posizione che ne è il punto.
 */
async function sendQuickCheckin(statusLabel) {
  const select = document.getElementById("send-external-delivery-destination");
  const passwordInput = document.getElementById("send-external-delivery-password");
  const status = document.getElementById("send-external-delivery-status");

  const destination = knownExternalDeliveryDestinations.find((d) => d.destinationId === select.value);
  if (!destination) {
    status.classList.add("error");
    status.textContent = "Scegli prima una destinazione.";
    return;
  }

  setSendExternalDeliveryBusy(true);
  status.classList.remove("error");
  status.textContent = "Rilevamento posizione...";
  try {
    const { lat, lon, accuracy } = await getCurrentPosition();
    status.textContent = "Invio in corso...";
    const mapLink = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`;
    const accuracyText = accuracy !== undefined ? ` (precisione ±${Math.round(accuracy)}m)` : "";
    const text = `Check-in: ${statusLabel}\nPosizione: ${lat.toFixed(5)}, ${lon.toFixed(5)}${accuracyText}\n${mapLink}`;
    const dataBase64 = await readFileAsBase64(new Blob([text], { type: "text/plain" }));
    const { status: deliveryStatus } = await sendExternalDelivery({
      boxNodeId: destination.boxNodeId,
      destinationId: destination.destinationId,
      publicKeyHex: destination.publicKeyHex,
      dataBase64,
      password: passwordInput.hidden ? undefined : passwordInput.value,
    });
    // Lo stato ("Tutto ok"/"Serve aiuto") è appeso all'etichetta, non solo al testo del messaggio
    // inviato — trovato dalla revisione: senza questo, "Le mie attività" mostrava lo stesso identico
    // titolo ("Invio a un'organizzazione — <destinazione>") per un check-in "Serve aiuto" e per un
    // messaggio manuale qualunque, indistinguibili a colpo d'occhio proprio nel caso che più conta.
    recordActivity("external-delivery", `${destination.label} — ${statusLabel}`, deliveryStatus);
    status.textContent = "Posizione inviata — verrà consegnata non appena la destinazione sarà raggiungibile.";
    vibrate(10);
    showToast("Posizione inviata", "map-pin");
  } catch (err) {
    if (err.status === 401) {
      handlePasswordRejected();
      return;
    }
    status.classList.add("error");
    status.textContent = "Errore: " + err.message;
    vibrate([12, 40, 12]);
  } finally {
    setSendExternalDeliveryBusy(false);
  }
}

document.getElementById("quick-checkin-ok").addEventListener("click", () => sendQuickCheckin("Tutto ok"));
document.getElementById("quick-checkin-help").addEventListener("click", () => sendQuickCheckin("Serve aiuto"));

// ---------- emergency beacons (docs/beacon.md — the Emergency Node view) ----------

/**
 * The full list from the latest GET /api/emergency-beacons, kept independently of whether the
 * offline map overlay (mapview.js) happens to be open — mapview.js's renderMapBeacons() reads this
 * global to draw beacon pins without app.js needing to know anything about map/tile coordinate
 * space. `null` when this gateway doesn't offer the feature (see renderEmergencyBeacons() below).
 */
let knownBeacons = [];
let beaconSeenIds = new Set();

/**
 * `beacons` is `null` when GET /api/emergency-beacons 404s on this gateway — this device isn't
 * paired to a node with `exposeEmergencyBeacons` on (node/src/web-ui.ts), the ordinary case for most
 * gateways. The whole panel stays hidden in that case, same graceful-degradation posture as
 * renderRelays() above. "Rispondi" opens the same shared #chat-panel used for ordinary 1:1 chat
 * (openChatPanel(), already wired for peers) addressed to the beacon's own deviceId — the beacon's
 * encryption key travels inline with its announce (node/src/node.ts, ContentAnnouncePayload.senderAnnouncement),
 * so this works even though the phone paired to this gateway never connected to the beacon itself.
 */
function renderEmergencyBeacons(beacons) {
  const panel = document.getElementById("emergency-beacons-panel");
  knownBeacons = beacons || [];
  renderMapBeacons();
  if (beacons === null) {
    panel.hidden = true;
    beaconSeenIds = new Set();
    return;
  }
  panel.hidden = false;
  if (isRenamePending()) return; // never yank an in-progress rename out from under the user — see isRenamePending()
  const list = document.getElementById("emergency-beacons");
  document.getElementById("emergency-beacons-count").textContent = beacons.length > 0 ? String(beacons.length) : "";
  if (renderEmptyIfNeeded(list, beacons, "Nessun SOS ricevuto.", "alert-circle")) {
    beaconSeenIds = new Set();
    return;
  }
  const sorted = [...beacons].sort((a, b) => b.observedAt - a.observedAt);
  const nextSeen = new Set();
  for (const b of sorted) {
    nextSeen.add(b.beaconContentId);
    const tags = [];
    const beaconDistance = targetDistanceLabel(b.lat, b.lon);
    if (beaconDistance) tags.push(distanceTag(beaconDistance));
    if (b.receivedFrom) tags.push(el("span", { className: "tag", textContent: "via " + getContactName(b.receivedFrom, "NODE-" + b.receivedFrom.slice(0, 8)) }));
    const li = el("li", null, [
      el("div", { className: "row" }, [
        el("span", { className: "row-title", textContent: getContactName(b.deviceId, "NODE-" + b.deviceId.slice(0, 8)) }),
        el("span", { className: "muted", textContent: timeAgo(b.observedAt) }),
      ]),
    ]);
    li.classList.add("is-urgent");
    if (b.message) li.append(el("div", { textContent: b.message }));
    if (tags.length > 0) li.append(el("div", { className: "tags" }, tags));
    const replyButton = el("button", { className: "call-button", textContent: "Rispondi" });
    replyButton.addEventListener("click", () => openChatPanel(b.deviceId, getContactName(b.deviceId, "NODE-" + b.deviceId.slice(0, 8))));
    li.append(replyButton);
    if (!beaconSeenIds.has(b.beaconContentId)) li.classList.add("enter");
    list.append(li);
  }
  beaconSeenIds = nextSeen;
}

// ---------- Tracker Mode (docs/beacon.md) ----------

let knownTracks = [];
let trackSeenIds = new Set();

/**
 * `tracks` is `null` when GET /api/position-tracks 404s (this gateway doesn't expose Tracker history) —
 * the panel stays hidden, same posture as renderEmergencyBeacons(). "Visto X fa" uses `heardAgeMs`, the
 * time since the gateway last *received* a frame (its own clock), so neither a tracker nor a phone with a
 * wrong clock shows nonsense. The name is only a group-level tag, never proof of identity.
 */
function renderPositionTracks(tracks) {
  const panel = document.getElementById("position-tracks-panel");
  knownTracks = tracks || [];
  renderMapTracks();
  if (tracks === null) {
    panel.hidden = true;
    trackSeenIds = new Set();
    return;
  }
  panel.hidden = false;
  if (isRenamePending()) return;
  const list = document.getElementById("position-tracks");
  document.getElementById("position-tracks-count").textContent = tracks.length > 0 ? String(tracks.length) : "";
  if (renderEmptyIfNeeded(list, tracks, "Nessun tracker attivo.", "map-pin")) {
    trackSeenIds = new Set();
    return;
  }
  const nextSeen = new Set();
  for (const t of tracks) {
    nextSeen.add(t.senderTag);
    const latest = t.latest;
    const tags = [el("span", { className: "tag mono", textContent: latest.lat.toFixed(4) + ", " + latest.lon.toFixed(4) })];
    if (latest.batteryPercent !== null) tags.push(el("span", { className: "tag", textContent: "batteria " + latest.batteryPercent + "%" }));
    if (latest.fastMode) tags.push(el("span", { className: "tag", textContent: "modalità veloce" }));
    tags.push(el("span", { className: "tag", textContent: t.pointCount + (t.pointCount === 1 ? " punto" : " punti") }));
    const distance = targetDistanceLabel(latest.lat, latest.lon);
    if (distance) tags.push(distanceTag(distance));
    const li = el("li", null, [
      el("div", { className: "row" }, [
        el("span", { className: "row-title", textContent: (latest.sos ? "SOS · " : "") + "NODE-" + t.senderTag.slice(0, 8) }),
        el("span", { className: "muted", textContent: "visto " + timeAgo(Date.now() - t.heardAgeMs) }),
      ]),
      el("div", { className: "tags" }, tags),
    ]);
    if (latest.sos) li.classList.add("is-urgent");
    if (!trackSeenIds.has(t.senderTag)) li.classList.add("enter");
    list.append(li);
  }
  trackSeenIds = nextSeen;
}

// ---------- Il mio Tracker (docs/beacon.md, decisioni 2-4) ----------

const TRACKER_POSITION_PUSH_MS = 30_000;
let trackerPushTimer = null;

/** Testo italiano per ogni avviso del tracker: la persona deve sempre sapere perché si è fermato o ha cambiato frequenza. */
function trackerNoticeText(n) {
  switch (n.kind) {
    case "started": return "Tracker avviato" + (n.fastMode ? " in modalità veloce" : "") + (n.sos ? " (SOS)" : "") + ".";
    case "sos-joined": return "SOS inviato: il tracker trasmette subito e resta attivo almeno 6 ore.";
    case "stopped":
      if (n.reason === "position-source-lost") return "Tracker FERMATO: posizione del telefono non disponibile (Bluetooth o GPS caduti). Riattivalo a mano.";
      if (n.reason === "expired") return "Tracker terminato: durata scaduta.";
      return "Tracker fermato.";
    case "fast-mode-suspended": return "Modalità veloce sospesa: tempo radio esaurito, si torna a un invio ogni 5 minuti.";
    case "interval-limited": return "Frequenza limitata a un invio ogni " + Math.round(n.effectiveMs / 1000) + " s: è il minimo sostenibile con la radio attuale.";
    case "budget-exhausted": return "Tempo radio esaurito per ora: gli invii riprendono appena si libera.";
    case "send-failing": return "Gli invii non vanno a buon fine: la posizione NON sta arrivando a nessuno.";
    default: return "Avviso del tracker.";
  }
}

function stopTrackerPush() {
  if (trackerPushTimer) clearInterval(trackerPushTimer);
  trackerPushTimer = null;
}

function setTrackerError(text) {
  const box = document.getElementById("tracker-error");
  box.textContent = text;
  box.hidden = !text;
}

/** Legge il GPS e lo spinge al nodo; lancia se non riesce (chi avvia a mano deve vederlo subito). */
async function pushTrackerPositionStrict() {
  const { lat, lon } = await getCurrentPosition();
  await postTracker({ action: "position", lat, lon });
}

async function pushTrackerPosition() {
  try {
    await pushTrackerPositionStrict();
  } catch {
    // dal timer: il nodo se ne accorge da solo e ferma il tracker con un avviso
  }
}

function renderTracker(status) {
  const panel = document.getElementById("tracker-panel");
  if (status === null) {
    panel.hidden = true;
    stopTrackerPush();
    return;
  }
  panel.hidden = false;
  const needsToken = status.needsToken === true;
  document.getElementById("tracker-token-box").hidden = !needsToken;
  document.getElementById("tracker-actions").hidden = needsToken;
  if (needsToken) {
    stopTrackerPush();
    document.getElementById("tracker-state").textContent = "Serve il token";
    return;
  }
  document.getElementById("tracker-state").textContent = status.active
    ? "Attivo" + (status.fastMode ? " (veloce)" : "") + " fino alle " + new Date(status.endsAt).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" })
    : "Spento";
  document.getElementById("tracker-start").hidden = status.active;
  document.getElementById("tracker-stop").hidden = !status.active;
  document.getElementById("tracker-config").hidden = status.active;
  const warnings = document.getElementById("tracker-fast-warnings");
  if (warnings.childElementCount === 0) for (const w of status.fastModeWarnings) warnings.append(el("li", { textContent: w }));
  const list = document.getElementById("tracker-notices");
  list.replaceChildren();
  for (const item of status.notices.slice(-5).reverse()) {
    const li = el("li", { textContent: trackerNoticeText(item.notice) });
    if (item.notice.kind === "stopped" && item.notice.reason === "position-source-lost") li.classList.add("is-urgent");
    list.append(li);
  }
  if (status.active && !trackerPushTimer) {
    void pushTrackerPosition();
    trackerPushTimer = setInterval(pushTrackerPosition, TRACKER_POSITION_PUSH_MS);
  } else if (!status.active) {
    stopTrackerPush();
  }
}

async function startTracker() {
  const fast = document.getElementById("tracker-fast").checked;
  const ack = document.getElementById("tracker-fast-ack").checked;
  const hours = Number(document.getElementById("tracker-duration").value);
  setTrackerError("");
  if (fast && !ack) {
    setTrackerError("Per la modalità veloce conferma di aver letto gli avvisi.");
    return;
  }
  const startButton = document.getElementById("tracker-start");
  startButton.disabled = true;
  try {
    try {
      await pushTrackerPositionStrict(); // senza posizione non si parte: errore chiaro invece di un avvio che si spegne subito
    } catch {
      setTrackerError("Posizione non disponibile: controlla che il GPS sia attivo e il permesso concesso, poi riprova.");
      return;
    }
    renderTracker(await postTracker({ action: "start", durationMs: hours * 3600_000, fastMode: fast, acknowledgedFastModeWarnings: ack }));
  } catch (err) {
    setTrackerError("Impossibile avviare il tracker: " + err.message);
  } finally {
    startButton.disabled = false;
  }
}

async function stopTracker() {
  setTrackerError("");
  try {
    renderTracker(await postTracker({ action: "stop" }));
  } catch (err) {
    setTrackerError("Impossibile fermare il tracker: " + err.message);
  }
}

// ---------- bacheca / drops (docs/next-steps.md — concept credited to BitChat's mesh-local
// BoardManager, Unlicense/public domain; see node/src/drops.ts's own doc comment) ----------

let dropSeenIds = new Set();

/**
 * The full list from the latest GET /api/drops, kept independently of whether the offline map
 * overlay (mapview.js) happens to be open — mapview.js's renderMapPins() reads this global to draw
 * drop pins without app.js needing to know anything about map/tile coordinate space.
 */
let knownDrops = [];

// ---------- bacheca del nodo / node appends (docs/beacon.md, "Directed Content Delivery + Node
// Append") — content deposited specifically on THIS node, read-only here (sending happens from the
// Relay panel below, targeting a chosen relay) ----------

let nodeAppendSeenIds = new Set();

/** Severity ranking for a drop's `kind` — higher sorts first in `renderDrops()`. Mirrors `node/src/node.ts`'s `dropKindPriority()` ordering (emergency > hazard > info), kept independent since this file has no access to `Priority`. */
function dropKindRank(kind) {
  if (kind === "emergency") return 2;
  if (kind === "hazard") return 1;
  return 0;
}

/**
 * `drops` is always an array (GET /api/drops is unauthenticated and offered on every gateway,
 * unlike the location registry) — the panel itself is always visible, never capability-gated.
 * Drops are sorted by severity, most severe first (Array.prototype.sort is stable, so within each
 * group the server's own newest-first order, node/src/drops.ts's Drops.list(), is preserved).
 */
function renderDrops(drops) {
  knownDrops = drops;
  renderMapPins();
  const list = document.getElementById("drops");
  document.getElementById("drops-count").textContent = drops.length > 0 ? String(drops.length) : "";
  if (renderEmptyIfNeeded(list, drops, "Nessuna segnalazione ancora.", "alert-triangle")) {
    dropSeenIds = new Set();
    return;
  }
  const sorted = [...drops].sort((a, b) => dropKindRank(b.kind) - dropKindRank(a.kind));
  const nextSeen = new Set();
  for (const d of sorted) {
    nextSeen.add(d.dropId);
    const tags = [];
    if (d.kind === "emergency") tags.push(el("span", { className: "tag urgent", textContent: "Emergenza" }));
    else if (d.kind === "hazard") tags.push(el("span", { className: "tag hazard", textContent: "Pericolo" }));
    const dropDistance = targetDistanceLabel(d.lat, d.lon);
    if (dropDistance) tags.push(distanceTag(dropDistance));
    if (d.receivedFrom) tags.push(el("span", { className: "tag", textContent: "via " + getContactName(d.receivedFrom, "NODE-" + d.receivedFrom.slice(0, 8)) }));
    const li = el("li", null, [
      el("div", { className: "row" }, [
        el("span", { className: "row-title", textContent: d.label || "Segnalazione", title: d.label || "Segnalazione" }),
        el("span", { className: "muted", textContent: timeAgo(d.timestamp) }),
      ]),
      el("div", { textContent: d.text }),
      el("div", { className: "tags" }, tags),
    ]);
    if (d.kind === "emergency") li.classList.add("is-urgent");
    else if (d.kind === "hazard") li.classList.add("is-hazard");
    if (!dropSeenIds.has(d.dropId)) li.classList.add("enter");
    list.append(li);
  }
  dropSeenIds = nextSeen;
}

/**
 * `nodeAppends` is always an array (GET /api/node-appends is unauthenticated and offered on every
 * node, like GET /api/drops) — the panel itself is always visible, never capability-gated. Unlike
 * the Bacheca above, this list is specific to THIS node only: it never shows what's on any other
 * node, so there is nothing to sync/merge across gateways. Sorted newest-first, same severity
 * ranking as `renderDrops()` (`dropKindRank()`).
 */
function renderNodeAppends(nodeAppends) {
  const list = document.getElementById("node-appends");
  document.getElementById("node-appends-count").textContent = nodeAppends.length > 0 ? String(nodeAppends.length) : "";
  if (renderEmptyIfNeeded(list, nodeAppends, "Nessun messaggio depositato qui.", "inbox")) {
    nodeAppendSeenIds = new Set();
    return;
  }
  const sorted = [...nodeAppends].sort((a, b) => dropKindRank(b.kind) - dropKindRank(a.kind));
  const nextSeen = new Set();
  for (const a of sorted) {
    nextSeen.add(a.appendId);
    const tags = [];
    if (a.kind === "emergency") tags.push(el("span", { className: "tag urgent", textContent: "Emergenza" }));
    else if (a.kind === "hazard") tags.push(el("span", { className: "tag hazard", textContent: "Pericolo" }));
    tags.push(el("span", { className: "tag", textContent: "da " + getContactName(a.author, "NODE-" + a.author.slice(0, 8)) }));
    const li = el("li", null, [
      el("div", { className: "row" }, [
        el("span", { className: "row-title", textContent: a.label || "Messaggio", title: a.label || "Messaggio" }),
        el("span", { className: "muted", textContent: timeAgo(a.timestamp) }),
      ]),
      el("div", { textContent: a.text }),
      el("div", { className: "tags" }, tags),
    ]);
    if (a.kind === "emergency") li.classList.add("is-urgent");
    else if (a.kind === "hazard") li.classList.add("is-hazard");
    if (!nodeAppendSeenIds.has(a.appendId)) li.classList.add("enter");
    list.append(li);
  }
  nodeAppendSeenIds = nextSeen;
}

/**
 * Un solo giro di invio alla volta: `refreshAll()` (ogni 5 s) la chiama a fine ciclo, e un invio lento
 * non deve mai poterne far partire un secondo sulle stesse voci (pubblicherebbe ogni drop due volte —
 * stessa classe di bug di `gatewaySosAttempt`, ble-client.js, e di `externalDeliveryAttemptInFlight`,
 * node.ts).
 */
let dropFlushInFlight = false;

/**
 * Ritenta i drop rimasti in coda sul telefono (drop-queue.js, docs/test-protocol.md T1.5). Chiamata da
 * `refreshAll()` solo dopo un ciclo che ha raggiunto il Box: quel successo è il segnale più economico
 * che il Box è tornato — nessun timer nuovo, stessa scelta della coda SOS. Dalla più vecchia alla più
 * recente; al primo errore ritentabile (Box di nuovo irraggiungibile, 429, 401) si ferma e lascia
 * tutto com'è. Un rifiuto definitivo del nodo (4xx) toglie solo quella voce e lo dice all'utente.
 * Non lancia mai e non blocca mai il refresh della dashboard.
 */
async function tryFlushPendingDrops() {
  const queue = window.AraldDropQueue;
  if (!queue || dropFlushInFlight || !gatewayUrl || !networkPassword) return;
  dropFlushInFlight = true;
  try {
    // Ordine, arresto e classificazione degli errori vivono in drop-queue.js (unit-testati): qui solo
    // l'invio vero e ciò che l'utente vede. Le voci di un altro Box non si toccano.
    const result = await queue.flushPendingDrops({
      gateway: gatewayUrl,
      send: (entry, expiresInMs) =>
        createDrop({ text: entry.text, lat: entry.lat, lon: entry.lon, label: entry.label, kind: entry.kind, expiresInMs, idempotencyKey: entry.queueId, createdAt: entry.queuedAt }),
      onPublished: (entry) => updateActivity(entry.queueId, "published"),
      onExpired: (entry) => updateActivity(entry.queueId, "expired"),
      onDiscarded: (entry, err) => {
        updateActivity(entry.queueId, "failed");
        showToast("Il Box ha rifiutato una segnalazione in attesa: " + err.message, "alert-triangle");
      },
      // La password non è più valida: le voci restano in coda e ripartono da sole dopo il nuovo pairing.
      onReauth: () => handlePasswordRejected(),
    });
    if (result.published > 0) {
      vibrate(10);
      showToast(result.published === 1 ? "Segnalazione in attesa pubblicata" : result.published + " segnalazioni in attesa pubblicate", "alert-triangle");
      refreshAll().catch(() => {});
    }
  } finally {
    dropFlushInFlight = false;
  }
}

function setCreateDropBusy(submit, busy) {
  submit.disabled = busy;
  submit.textContent = busy ? "Invio..." : "Segnala qui";
}

document.getElementById("create-drop-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const labelInput = document.getElementById("create-drop-label");
  const textInput = document.getElementById("create-drop-text");
  const kindInput = document.getElementById("create-drop-kind");
  const status = document.getElementById("create-drop-status");
  const text = textInput.value.trim();
  if (!text) return;
  const label = labelInput.value.trim();
  const kind = kindInput.value;
  const submit = event.target.querySelector("button[type=submit]");
  setCreateDropBusy(submit, true);
  status.classList.remove("error");
  status.textContent = "Individuazione della posizione...";
  const clearCreateDropForm = () => {
    textInput.value = "";
    labelInput.value = "";
    kindInput.value = "info";
  };
  try {
    const { lat, lon } = await getCurrentPosition();
    status.textContent = "Invio in corso...";
    // Chiave generata PRIMA del primo invio, indipendente dal modulo della coda: se la risposta si
    // perde e il drop finisce in coda, il ritentativo porta la stessa chiave e il Box non lo
    // pubblica due volte. `createdAt` NON si manda in un invio diretto (l'orologio del telefono può
    // essere sbagliato: il Box data da sé il drop), solo per quelli usciti dalla coda.
    const dropKey = newDropKey();
    const createdAt = Date.now();
    try {
      await createDrop({ text, lat, lon, label: label || undefined, kind, idempotencyKey: dropKey });
    } catch (sendErr) {
      // Box non raggiungibile (o in errore transitorio): la posizione è già stata presa, il testo è
      // già scritto — salvarli sul telefono invece di farli riscrivere (docs/test-protocol.md T1.5).
      // Una password rifiutata (401) e un rifiuto del nodo (400, ...) NON si accodano: il primo si
      // gestisce qui sotto, il secondo darebbe lo stesso errore a ogni ritentativo.
      const queue = window.AraldDropQueue;
      if (!queue || !queue.shouldQueueOnSubmit(sendErr)) throw sendErr;
      // Prima di contare lo spazio, chiudi le voci scadute: restituite da loadPendingDrops() e
      // segnate "Scaduta" in "Le mie attività", così non occupano posto né restano "in attesa".
      for (const gone of queue.loadPendingDrops().expired) updateActivity(gone.queueId, "expired");
      const queued = queue.enqueuePendingDrop({ text, lat, lon, label: label || undefined, kind, gateway: gatewayUrl, queueId: dropKey }, undefined, createdAt);
      if (!queued) {
        throw new Error("Il Box non risponde e la segnalazione non si può salvare sul telefono (coda piena o memoria non disponibile): " + sendErr.message);
      }
      recordActivity("drop", label || undefined, "queued", queued.queueId);
      clearCreateDropForm();
      status.textContent = "Il Box non risponde: segnalazione salvata sul telefono, verrà pubblicata appena possibile.";
      vibrate([12, 30]);
      showToast("Segnalazione in attesa del Box", "send");
      return;
    }
    recordActivity("drop", label || undefined, "published");
    clearCreateDropForm();
    status.textContent = "Segnalazione pubblicata.";
    // Three-tier tactile feedback (info < hazard < emergency), same "intensity mirrors severity"
    // posture as the previous two-tier urgent/non-urgent scheme.
    vibrate(kind === "emergency" ? [15, 40, 15] : kind === "hazard" ? [12, 30] : 10);
    showToast("Segnalazione pubblicata", "alert-triangle");
    // Same "fire and let the dashboard catch up" posture as createGroup()'s submit handler —
    // the panel would otherwise wait for the next periodic 5s refreshAll() tick.
    refreshAll().catch(() => {});
  } catch (err) {
    if (err.status === 401) {
      handlePasswordRejected();
      return;
    }
    status.classList.add("error");
    status.textContent = "Errore: " + err.message;
    vibrate([12, 40, 12]);
  } finally {
    setCreateDropBusy(submit, false);
  }
});

document.getElementById("share-location-button").addEventListener("click", async () => {
  const button = document.getElementById("share-location-button");
  const status = document.getElementById("share-location-status");
  button.disabled = true;
  status.classList.remove("error");
  status.textContent = "Individuazione della posizione...";
  try {
    const { lat, lon, accuracy } = await getCurrentPosition();
    status.textContent = "Condivisione in corso...";
    await shareLocationReport(lat, lon, accuracy);
    status.textContent = "Posizione condivisa.";
    vibrate(15);
    showToast("Posizione condivisa", "map-pin");
    // Best-effort refresh of the read panel — only ever shows anything if this same device also
    // happens to be paired to a registry node (unusual but harmless); failure here is silently
    // ignored, same posture as every other background poll in this file.
    fetchLocationRegistry().then(renderLocationReports).catch(() => {});
  } catch (err) {
    status.classList.add("error");
    status.textContent = "Errore: " + err.message;
  } finally {
    button.disabled = false;
  }
});

function setCallSubmitBusy(submit, busy, idleLabel, idleIcon) {
  submit.disabled = busy;
  submit.textContent = "";
  if (busy) {
    submit.append(el("span", { className: "mini-spinner" }), el("span", { textContent: "Invio..." }));
  } else {
    submit.append(iconEl(idleIcon || "send"), el("span", { textContent: idleLabel || "Invia" }));
  }
}

/** Mirrors gateway/local-services/translate-gateway.ts's SUPPORTED_LANGUAGES — kept in sync by hand, same accepted situation as SERVICE_ICONS/SERVICE_LABELS below (mobile/www and gateway/local-services are separate runtimes with no shared import path). */
const TRANSLATE_LANGUAGES = { it: "Italiano", en: "Inglese", de: "Tedesco", fr: "Francese", es: "Spagnolo" };

/** Content-types this app knows how to name for a human instead of showing a raw MIME string. */
const FRIENDLY_MIME_NAMES = { "application/xml": "feed RSS/Atom", "text/plain": "testo semplice" };

/**
 * Renders a service://news result (`{ headlines, digest? }`) as a readable digest paragraph plus a
 * title/source/date list — added after a UX audit found this service falling into the generic
 * "JSON.stringify the response" path, unreadable to a non-technical user. Only title/source/date are
 * shown (never the full article text): `NewsHeadline` only carries `articleContentId`, a pointer to
 * fetch the body separately, and web-ui.ts has no endpoint that serves arbitrary content bytes over
 * HTTP yet (only metadata, see docs/security.md voce #46) — reading the full article inline is a
 * larger, separate feature, not something this pass can add without touching node/src/.
 */
function renderNewsResult(container, value) {
  container.textContent = "";
  if (value && typeof value.digest === "string" && value.digest) {
    container.append(el("p", { className: "news-digest", textContent: value.digest }));
  }
  const headlines = Array.isArray(value && value.headlines) ? value.headlines : [];
  if (headlines.length === 0) {
    container.append(el("p", { className: "muted", textContent: "Nessuna notizia disponibile al momento." }));
    return;
  }
  const list = el("ul", { className: "news-headline-list" });
  for (const h of headlines) {
    if (!h || typeof h.title !== "string") continue;
    const publishedMs = typeof h.publishedAt === "string" ? Date.parse(h.publishedAt) : NaN;
    const metaParts = [typeof h.source === "string" ? h.source : null, Number.isFinite(publishedMs) ? timeAgo(publishedMs) : null].filter(Boolean);
    const rowChildren = [el("div", { className: "news-headline-title", textContent: h.title })];
    if (metaParts.length > 0) rowChildren.push(el("div", { className: "muted", textContent: metaParts.join(" · ") }));
    list.append(el("li", null, rowChildren));
  }
  container.append(list);
}

/** Renders a service://flatnotes-search result (`{ results: [{title}] }` — notes are addressed by title, not a "path") as a readable list instead of raw JSON — same reasoning as renderNewsResult() above. */
function renderNoteSearchResult(container, value) {
  container.textContent = "";
  const results = Array.isArray(value && value.results) ? value.results : [];
  if (results.length === 0) {
    container.append(el("p", { className: "muted", textContent: "Nessuna nota trovata." }));
    return;
  }
  const list = el("ul", { className: "news-headline-list" });
  for (const r of results) {
    if (!r || typeof r.title !== "string") continue;
    list.append(el("li", null, [el("div", { className: "news-headline-title", textContent: r.title })]));
  }
  container.append(list);
}

function buildCallForm(service) {
  const isAi = service.serviceId === "service://ai";
  const isTranslate = service.serviceId === "service://translation";
  const isNews = service.serviceId === "service://news";
  const isInternetFetch = service.serviceId === "service://internet-fetch";
  const isFlatnotesSearch = service.serviceId === "service://flatnotes-search";
  const isFlatnotesCreate = service.serviceId === "service://flatnotes-create";
  const isGuided = isAi || isTranslate || isNews || isInternetFetch || isFlatnotesSearch || isFlatnotesCreate;

  let input, languageSelect, internetKindSelect, internetUrlInput, noteTitleInput, noteContentInput;
  if (isTranslate) {
    input = el("textarea", { placeholder: "Scrivi il testo da tradurre..." });
    languageSelect = el("select", { className: "translate-language-select" });
    for (const [code, label] of Object.entries(TRANSLATE_LANGUAGES)) {
      const option = el("option", { textContent: label });
      option.value = code;
      languageSelect.append(option);
    }
  } else if (isAi) {
    input = el("textarea", { placeholder: "Scrivi una domanda..." });
  } else if (isInternetFetch) {
    internetKindSelect = el("select", { className: "translate-language-select" });
    internetKindSelect.append(
      Object.assign(el("option", { textContent: "Feed RSS" }), { value: "rss" }),
      Object.assign(el("option", { textContent: "Pagina di testo" }), { value: "text" }),
    );
    internetUrlInput = el("input", { type: "text", placeholder: "Indirizzo, es. https://esempio.it/notizie.xml" });
    internetUrlInput.autocomplete = "off";
    internetUrlInput.autocapitalize = "off";
    internetUrlInput.spellcheck = false;
  } else if (isFlatnotesSearch) {
    input = el("input", { type: "text", placeholder: "Cerca nelle note..." });
  } else if (isFlatnotesCreate) {
    noteTitleInput = el("input", { type: "text", placeholder: "Titolo (facoltativo)" });
    noteContentInput = el("textarea", { placeholder: "Scrivi qui la tua nota..." });
  } else if (!isNews) {
    // Fallback for a service this app has no dedicated form for — a custom gateway an operator
    // registered locally, or a future service not yet in the four branches above. Kept working (never
    // just hidden) but clearly labeled as not meant for a casual user, per the same UX audit.
    input = el("textarea", { placeholder: "Payload JSON, es. {}", value: "{}" });
  }

  const submitLabel = isNews ? "Vedi le notizie" : isFlatnotesSearch ? "Cerca" : isFlatnotesCreate ? "Salva nota" : "Invia";
  const submitIcon = isNews ? "newspaper" : isFlatnotesSearch ? "search" : isFlatnotesCreate ? "edit" : "send";
  const submit = el("button", { className: "call-submit" });
  setCallSubmitBusy(submit, false, submitLabel, submitIcon);
  const result = el("div", { className: "call-result", textContent: "" });
  result.hidden = true;
  result.setAttribute("role", "status");
  result.setAttribute("aria-live", "polite");

  submit.addEventListener("click", async () => {
    let payload;
    if (isTranslate) {
      payload = { text: input.value, targetLanguage: languageSelect.value };
    } else if (isAi) {
      payload = { prompt: input.value };
    } else if (isNews) {
      payload = {};
    } else if (isInternetFetch) {
      const url = internetUrlInput.value.trim();
      if (!url) {
        result.hidden = false;
        result.className = "call-result is-error";
        result.textContent = "Inserisci un indirizzo.";
        return;
      }
      payload = { kind: internetKindSelect.value, url };
    } else if (isFlatnotesSearch) {
      const q = input.value.trim();
      if (!q) {
        result.hidden = false;
        result.className = "call-result is-error";
        result.textContent = "Scrivi qualcosa da cercare.";
        return;
      }
      payload = { q };
    } else if (isFlatnotesCreate) {
      const content = noteContentInput.value.trim();
      if (!content) {
        result.hidden = false;
        result.className = "call-result is-error";
        result.textContent = "Scrivi qualcosa prima di salvare.";
        return;
      }
      const title = noteTitleInput.value.trim();
      payload = title ? { title, content } : { content };
    } else {
      try {
        payload = JSON.parse(input.value || "{}");
      } catch {
        result.hidden = false;
        result.className = "call-result is-error";
        result.textContent = "Il payload deve essere JSON valido.";
        return;
      }
    }
    setCallSubmitBusy(submit, true, submitLabel, submitIcon);
    try {
      const value = await callService(service.serviceId, payload);
      result.hidden = false;
      result.className = "call-result";
      if (isNews) {
        renderNewsResult(result, value);
      } else if (isInternetFetch && value && typeof value.contentId === "string") {
        result.textContent = "";
        const kindLabel = FRIENDLY_MIME_NAMES[value.mimeType] || value.mimeType || "";
        result.append(
          el("p", { textContent: "Scaricato e salvato su questa rete" + (kindLabel ? " (" + kindLabel + (typeof value.size === "number" ? ", " + formatBytes(value.size) : "") + ")" : "") + "." }),
          el("p", { className: "muted", textContent: "Puoi trovarlo tra i \"Contenuti della rete\"." }),
        );
      } else if (isAi && value && typeof value.response === "string") {
        result.textContent = value.response;
      } else if (isTranslate && value && typeof value.translatedText === "string") {
        result.textContent = value.translatedText;
      } else if (isFlatnotesSearch) {
        renderNoteSearchResult(result, value);
      } else if (isFlatnotesCreate && value && typeof value.title === "string") {
        result.textContent = "";
        result.append(
          el("p", { textContent: "Nota salvata." }),
          el("p", { className: "muted", textContent: "La trovi tra i \"Contenuti della rete\"." }),
        );
        noteTitleInput.value = "";
        noteContentInput.value = "";
      } else {
        result.textContent = JSON.stringify(value, null, 2);
      }
      vibrate(10);
    } catch (err) {
      if (err.status === 401) {
        handlePasswordRejected();
        return;
      }
      result.hidden = false;
      result.className = "call-result is-error";
      result.textContent = err.message;
      vibrate([12, 40, 12]);
    } finally {
      setCallSubmitBusy(submit, false, submitLabel, submitIcon);
    }
  });

  const children = [];
  if (!isGuided) children.push(el("p", { className: "call-form-advanced-warning" }, [iconEl("alert-circle"), el("span", { textContent: "Questo servizio non ha un modulo semplificato — il testo qui sotto va scritto in formato tecnico (JSON)." })]));
  if (isTranslate) children.push(input, languageSelect);
  else if (isInternetFetch) children.push(internetKindSelect, internetUrlInput);
  else if (isFlatnotesCreate) children.push(noteTitleInput, noteContentInput);
  else if (input) children.push(input);
  children.push(submit, result);
  return el("div", { className: "call-form" }, children);
}

// Tracks which service currently has an open call form. The form itself lives in a single shared
// #service-call-panel below the card grid (not inside the card) — per explicit user feedback that
// the tiles must all stay the same size, a card can no longer grow to host its own form. This also
// means renderServices() no longer needs to preserve/reuse a DOM node across the periodic 5s
// refresh (the earlier "reuse the open <li>" dance): the panel is untouched by re-rendering the
// list, so a fresh rebuild every refresh is fine — only the matching card's .is-open highlight and
// the panel's own visibility need to survive.
let openCallServiceId = null;

function closeServiceCallForm() {
  openCallServiceId = null;
  const panel = document.getElementById("service-call-panel");
  panel.hidden = true;
  panel.textContent = "";
  document.querySelectorAll("#services .service-card.is-open").forEach((li) => li.classList.remove("is-open"));
}

/** Opens (or scrolls to, if already open) the shared call form for `svc`. */
function openServiceCallForm(svc) {
  if (openCallServiceId !== svc.serviceId) {
    openCallServiceId = svc.serviceId;
    const panel = document.getElementById("service-call-panel");
    panel.textContent = "";
    const closeButton = el("button", { className: "icon-button", type: "button" }, [iconEl("x")]);
    closeButton.setAttribute("aria-label", "Chiudi");
    closeButton.addEventListener("click", closeServiceCallForm);
    panel.append(
      el("div", { className: "call-panel-header" }, [
        el("div", { className: "call-panel-title" }, [iconEl(SERVICE_ICONS[svc.serviceId] || DEFAULT_SERVICE_ICON), el("span", { textContent: serviceLabel(svc.serviceId) })]),
        closeButton,
      ]),
      buildCallForm(svc),
    );
    panel.hidden = false;
    document.querySelectorAll("#services .service-card").forEach((li) => {
      li.classList.toggle("is-open", li.dataset.serviceId === svc.serviceId);
    });
  }
  document.getElementById("service-call-panel").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// ---------- chat 1:1 (docs/next-steps.md Opzione J) ----------
//
// Same shared-panel pattern as #service-call-panel above (one conversation open at a time, panel
// lives outside any collapsible container so it survives "Vicini connessi" being re-collapsed) —
// deliberately does NOT auto-close when the peer disconnects, unlike closeServiceCallForm()'s own
// availability check: a private message is delay-tolerant (store-and-forward queues it until the
// peer reconnects, node.ts), so an offline conversation is still meaningful to read and write to,
// not a dead end the way an unavailable service call would be.

let openChatPeer = null;
let chatPollTimer = null;

function closeChatPanel() {
  openChatPeer = null;
  clearInterval(chatPollTimer);
  chatPollTimer = null;
  const panel = document.getElementById("chat-panel");
  panel.hidden = true;
  panel.textContent = "";
  document.querySelectorAll("#peers li.is-open").forEach((li) => li.classList.remove("is-open"));
}

function renderChatMessages(list, messages) {
  const wasScrolledToBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  if (renderEmptyIfNeeded(list, messages, "Nessun messaggio ancora. Scrivine uno.")) return;
  for (const m of messages) {
    list.append(
      el("li", { className: "chat-message " + (m.direction === "sent" ? "is-sent" : "is-received") }, [
        el("div", { className: "chat-bubble", textContent: m.text }),
        el("div", { className: "chat-timestamp muted", textContent: timeAgo(m.timestamp) }),
      ]),
    );
  }
  // Only auto-scroll if the user was already at (or near) the bottom — otherwise the periodic poll
  // below would yank someone scrolling up to read older messages back down every few seconds.
  if (wasScrolledToBottom) list.scrollTop = list.scrollHeight;
}

async function refreshChatMessages(peer, list) {
  try {
    const messages = await fetchMessages(peer);
    if (openChatPeer !== peer) return; // panel closed/switched while this was in flight
    renderChatMessages(list, messages);
  } catch {
    // Best-effort background poll — the main dashboard error banner (refreshAll()) already surfaces
    // a persistently unreachable gateway; no need for this poll to also spam its own error each tick.
  }
}

/** Opens (or scrolls to, if already open) the shared chat panel for a 1:1 conversation with `peer`. */
function openChatPanel(peer, label) {
  if (openChatPeer === peer) {
    document.getElementById("chat-panel").scrollIntoView({ behavior: "smooth", block: "nearest" });
    return;
  }
  closeChatPanel();
  openChatPeer = peer;
  const panel = document.getElementById("chat-panel");
  panel.textContent = "";

  const closeButton = el("button", { className: "icon-button", type: "button" }, [iconEl("x")]);
  closeButton.setAttribute("aria-label", "Chiudi");
  closeButton.addEventListener("click", closeChatPanel);

  const list = el("ul", { className: "chat-messages" });
  list.setAttribute("aria-live", "polite");
  listSkeleton(list, 2);

  const input = el("input", { type: "text", placeholder: "Scrivi un messaggio..." });
  input.autocomplete = "off";
  const submit = el("button", { className: "call-submit", type: "submit" }, [iconEl("send"), el("span", { textContent: "Invia" })]);
  const form = el("form", { className: "chat-compose" }, [input, submit]);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.disabled = true;
    submit.disabled = true;
    try {
      const { status: messageStatus } = await sendChatMessage(peer, text);
      recordActivity("message", label, messageStatus);
      input.value = "";
      vibrate(10);
      await refreshChatMessages(peer, list);
    } catch (err) {
      if (err.status === 401) {
        handlePasswordRejected();
        return;
      }
      showToast(err.message, "alert-circle");
      vibrate([12, 40, 12]);
    } finally {
      input.disabled = false;
      submit.disabled = false;
      input.focus({ preventScroll: true });
    }
  });

  panel.append(
    el("div", { className: "call-panel-header" }, [
      el("div", { className: "call-panel-title" }, [iconEl("users"), el("span", { textContent: label })]),
      closeButton,
    ]),
    list,
    form,
  );
  panel.hidden = false;
  document.querySelectorAll("#peers li").forEach((li) => li.classList.toggle("is-open", li.dataset.peerId === peer));
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });

  refreshChatMessages(peer, list);
  // A dedicated, lighter-weight poll independent of refreshAll()'s 5s cycle — only runs while a
  // conversation is actually open, and /api/messages needs the Authorization header refreshAll()'s
  // other calls don't, so piggybacking on that cycle isn't a natural fit here.
  chatPollTimer = setInterval(() => refreshChatMessages(peer, list), 3000);
}

// ---------- public channels (docs/next-steps.md Opzione J) — shares the #chat-panel styling
// (.chat-messages/.chat-bubble/.chat-compose) but its own #channel-panel container, since a channel
// stays open independently of any 1:1 conversation that might also be open. ----------

let openChannel = null;
let channelPollTimer = null;

function closeChannelPanel() {
  openChannel = null;
  clearInterval(channelPollTimer);
  channelPollTimer = null;
  const panel = document.getElementById("channel-panel");
  panel.hidden = true;
  panel.textContent = "";
  document.querySelectorAll("#channels li.is-open").forEach((li) => li.classList.remove("is-open"));
}

function renderChannelMessages(list, messages) {
  if (isRenamePending()) return; // never yank an in-progress rename out from under the user — see isRenamePending()
  const wasScrolledToBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  if (renderEmptyIfNeeded(list, messages, "Nessun messaggio ancora. Scrivine uno.")) return;
  for (const m of messages) {
    const isMine = m.author === myNodeId;
    const bubbleChildren = [el("div", { className: "chat-bubble", textContent: m.text })];
    // A group channel needs the author visible (unlike 1:1 chat, where "sent"/"received" already
    // says who) — shown only for someone else's message, never this device's own.
    const children = isMine
      ? bubbleChildren
      : [el("div", { className: "chat-author muted" }, [contactNameEl(m.author, "NODE-" + m.author.slice(0, 8))]), ...bubbleChildren];
    children.push(el("div", { className: "chat-timestamp muted", textContent: timeAgo(m.timestamp) }));
    list.append(el("li", { className: "chat-message " + (isMine ? "is-sent" : "is-received") }, children));
  }
  if (wasScrolledToBottom) list.scrollTop = list.scrollHeight;
}

async function refreshChannelMessages(channel, list) {
  try {
    const messages = await fetchChannelMessages(channel);
    if (openChannel !== channel) return; // panel closed/switched while this was in flight
    renderChannelMessages(list, messages);
  } catch {
    // Best-effort background poll, same posture as refreshChatMessages() — the main dashboard error
    // banner already surfaces a persistently unreachable gateway.
  }
}

/** Opens (or scrolls to, if already open) the shared channel panel for `channel` — a channel need not already be known: opening one that's never been posted to just shows an empty thread ready for the first message, matching the content-centric "no channel-creation step" design (public-channels.ts). */
function openChannelPanel(channel) {
  if (openChannel === channel) {
    document.getElementById("channel-panel").scrollIntoView({ behavior: "smooth", block: "nearest" });
    return;
  }
  closeChannelPanel();
  openChannel = channel;
  const panel = document.getElementById("channel-panel");
  panel.textContent = "";

  const closeButton = el("button", { className: "icon-button", type: "button" }, [iconEl("x")]);
  closeButton.setAttribute("aria-label", "Chiudi");
  closeButton.addEventListener("click", closeChannelPanel);

  const list = el("ul", { className: "chat-messages" });
  list.setAttribute("aria-live", "polite");
  listSkeleton(list, 2);

  const input = el("input", { type: "text", placeholder: "Scrivi un messaggio..." });
  input.autocomplete = "off";
  const submit = el("button", { className: "call-submit", type: "submit" }, [iconEl("send"), el("span", { textContent: "Invia" })]);
  const form = el("form", { className: "chat-compose" }, [input, submit]);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.disabled = true;
    submit.disabled = true;
    try {
      await sendChannelMessage(channel, text);
      recordActivity("channel", channel, "published");
      input.value = "";
      vibrate(10);
      await refreshChannelMessages(channel, list);
    } catch (err) {
      if (err.status === 401) {
        handlePasswordRejected();
        return;
      }
      showToast(err.message, "alert-circle");
      vibrate([12, 40, 12]);
    } finally {
      input.disabled = false;
      submit.disabled = false;
      input.focus({ preventScroll: true });
    }
  });

  panel.append(
    el("div", { className: "call-panel-header" }, [
      el("div", { className: "call-panel-title" }, [iconEl("message-circle"), el("span", { textContent: "#" + channel })]),
      closeButton,
    ]),
    list,
    form,
  );
  panel.hidden = false;
  document.querySelectorAll("#channels li").forEach((li) => li.classList.toggle("is-open", li.dataset.channel === channel));
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });

  refreshChannelMessages(channel, list);
  channelPollTimer = setInterval(() => refreshChannelMessages(channel, list), 3000);
}

document.getElementById("join-channel-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = document.getElementById("join-channel-input");
  const channel = input.value.trim().toLowerCase();
  if (!channel) return;
  document.getElementById("channels-panel").open = true;
  openChannelPanel(channel);
  input.value = "";
});

// ---------- encrypted groups (docs/next-steps.md Opzione J) — same shared-panel pattern as public
// channels above, plus author labels like a channel (a group has more than one other member, unlike
// 1:1 chat) but never a public/unauthenticated read path (a group's contents ARE "Private messages",
// spec §56, unlike a public channel's). ----------

let openGroup = null;
let groupPollTimer = null;

function closeGroupPanel() {
  openGroup = null;
  clearInterval(groupPollTimer);
  groupPollTimer = null;
  const panel = document.getElementById("group-panel");
  panel.hidden = true;
  panel.textContent = "";
  document.querySelectorAll("#groups li.is-open").forEach((li) => li.classList.remove("is-open"));
}

function renderGroupMessages(list, messages) {
  if (isRenamePending()) return; // never yank an in-progress rename out from under the user — see isRenamePending()
  const wasScrolledToBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  if (renderEmptyIfNeeded(list, messages, "Nessun messaggio ancora. Scrivine uno.")) return;
  for (const m of messages) {
    const isMine = m.senderId === myNodeId;
    const bubbleChildren = [el("div", { className: "chat-bubble", textContent: m.text })];
    const children = isMine
      ? bubbleChildren
      : [el("div", { className: "chat-author muted" }, [contactNameEl(m.senderId, "NODE-" + m.senderId.slice(0, 8))]), ...bubbleChildren];
    children.push(el("div", { className: "chat-timestamp muted", textContent: timeAgo(m.timestamp) }));
    list.append(el("li", { className: "chat-message " + (isMine ? "is-sent" : "is-received") }, children));
  }
  if (wasScrolledToBottom) list.scrollTop = list.scrollHeight;
}

async function refreshGroupMessages(groupId, list) {
  try {
    const messages = await fetchGroupMessages(groupId);
    if (openGroup !== groupId) return; // panel closed/switched while this was in flight
    renderGroupMessages(list, messages);
  } catch {
    // Best-effort background poll, same posture as refreshChatMessages()/refreshChannelMessages().
  }
}

/** Opens (or scrolls to, if already open) the shared group panel for `groupId`. */
function openGroupPanel(groupId, name) {
  if (openGroup === groupId) {
    document.getElementById("group-panel").scrollIntoView({ behavior: "smooth", block: "nearest" });
    return;
  }
  closeGroupPanel();
  openGroup = groupId;
  const panel = document.getElementById("group-panel");
  panel.textContent = "";

  const closeButton = el("button", { className: "icon-button", type: "button" }, [iconEl("x")]);
  closeButton.setAttribute("aria-label", "Chiudi");
  closeButton.addEventListener("click", closeGroupPanel);

  const list = el("ul", { className: "chat-messages" });
  list.setAttribute("aria-live", "polite");
  listSkeleton(list, 2);

  const input = el("input", { type: "text", placeholder: "Scrivi un messaggio..." });
  input.autocomplete = "off";
  const submit = el("button", { className: "call-submit", type: "submit" }, [iconEl("send"), el("span", { textContent: "Invia" })]);
  const form = el("form", { className: "chat-compose" }, [input, submit]);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.disabled = true;
    submit.disabled = true;
    try {
      await sendGroupMessage(groupId, text);
      input.value = "";
      vibrate(10);
      await refreshGroupMessages(groupId, list);
    } catch (err) {
      if (err.status === 401) {
        handlePasswordRejected();
        return;
      }
      showToast(err.message, "alert-circle");
      vibrate([12, 40, 12]);
    } finally {
      input.disabled = false;
      submit.disabled = false;
      input.focus({ preventScroll: true });
    }
  });

  panel.append(
    el("div", { className: "call-panel-header" }, [
      el("div", { className: "call-panel-title" }, [iconEl("lock"), el("span", { textContent: name })]),
      closeButton,
    ]),
    list,
    form,
  );
  panel.hidden = false;
  document.querySelectorAll("#groups li").forEach((li) => li.classList.toggle("is-open", li.dataset.groupId === groupId));
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });

  refreshGroupMessages(groupId, list);
  groupPollTimer = setInterval(() => refreshGroupMessages(groupId, list), 3000);
}

function setCreateGroupBusy(submit, busy) {
  submit.disabled = busy;
  submit.textContent = busy ? "Creazione..." : "Crea gruppo cifrato";
}

document.getElementById("create-group-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const nameInput = document.getElementById("create-group-name");
  const name = nameInput.value.trim();
  if (!name) return;
  const members = Array.from(document.querySelectorAll("#group-member-picker input:checked")).map((input) => input.value);
  if (members.length === 0) {
    showToast("Seleziona almeno un vicino per il gruppo", "alert-circle");
    return;
  }
  const submit = event.target.querySelector("button[type=submit]");
  setCreateGroupBusy(submit, true);
  try {
    const group = await createGroup(name, members);
    nameInput.value = "";
    document.querySelectorAll("#group-member-picker input:checked").forEach((input) => (input.checked = false));
    vibrate(10);
    document.getElementById("groups-panel").open = true;
    openGroupPanel(group.groupId, group.name);
    // The sidebar list otherwise wouldn't show the new group until the next periodic 5s refreshAll()
    // tick — an unnecessary wait given the server already told us it exists (the createGroup()
    // response above). Not awaited: nothing here depends on it finishing, same "fire and let the
    // dashboard catch up" posture as the join-channel-form flow relies on refreshAll()'s own poll for.
    refreshAll().catch(() => {});
  } catch (err) {
    if (err.status === 401) {
      handlePasswordRejected();
      return;
    }
    showToast(err.message, "alert-circle");
    vibrate([12, 40, 12]);
  } finally {
    setCreateGroupBusy(submit, false);
  }
});

// Known serviceIds get a recognizable icon and a human-readable name; anything else (a service this
// app has never heard of, e.g. one an operator registered locally) still gets a card, just with a
// generic icon and a name derived from the raw id — "some card" beats "silently missing" for an
// unrecognized-but-available service.
const SERVICE_ICONS = { "service://ai": "sparkles", "service://kiwix-search": "book", "service://kiwix-fetch": "book", "service://news": "newspaper", "service://translation": "translate", "service://internet-fetch": "cloud", "service://flatnotes-search": "search", "service://flatnotes-fetch": "search", "service://flatnotes-create": "edit" };
const DEFAULT_SERVICE_ICON = "wrench";
const SERVICE_LABELS = { "service://ai": "Assistente AI", "service://kiwix-search": "Enciclopedia", "service://kiwix-fetch": "Apri articolo enciclopedia", "service://news": "Notizie", "service://translation": "Traduttore", "service://internet-fetch": "Pagine da internet", "service://flatnotes-search": "Cerca nelle note", "service://flatnotes-fetch": "Apri una nota", "service://flatnotes-create": "Scrivi una nota" };

/**
 * One-line, plain-language explanation shown under each service card — added after a UX audit found
 * that icon + name alone (plus a raw serviceId like "service://news", not helpful to a non-technical
 * reader) left a first-time user with no way to know what a service actually does before tapping
 * "Chiama". Deliberately absent for any serviceId not in this map (an operator's own custom service):
 * no description shown at all, rather than a placeholder/empty line — same "silence over noise"
 * posture already used elsewhere in this file (e.g. renderEmptyIfNeeded()'s callers).
 */
const SERVICE_DESCRIPTIONS = {
  "service://ai": "Fai una domanda e ricevi una risposta dall'intelligenza artificiale di questa rete.",
  "service://kiwix-search": "Cerca in un'enciclopedia scaricata, consultabile anche senza internet.",
  "service://kiwix-fetch": "Apri un articolo trovato con la ricerca (usa il percorso restituito da 'Enciclopedia').",
  "service://news": "Le ultime notizie raccolte da questa rete.",
  "service://translation": "Traduci un testo in un'altra lingua.",
  "service://internet-fetch": "Recupera una pagina o un feed da internet vero, se questa rete è collegata.",
  "service://flatnotes-search": "Cerca tra le note già scritte su questa rete.",
  "service://flatnotes-fetch": "Apri una nota trovata con la ricerca (usa il titolo restituito da 'Cerca nelle note').",
  "service://flatnotes-create": "Scrivi una nota nel quaderno condiviso — sarà leggibile da chiunque sia connesso.",
};

function serviceLabel(serviceId) {
  if (SERVICE_LABELS[serviceId]) return SERVICE_LABELS[serviceId];
  const name = serviceId.replace(/^service:\/\//, "").replace(/-/g, " ");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

let serviceSeenIds = new Set();

/**
 * Servizi are the first thing a user sees below the search bar (moved there, and the old
 * home-hero "quick links" row removed, per explicit user feedback: the small quick-link buttons
 * were unclear and duplicated this same panel — one prominent, actionable list of "what you can do"
 * beats a second, cramped shortcut row above it) — so each entry renders as a full card (icon, a
 * human-readable name, the raw serviceId as a de-emphasized subtitle, capability tags, and a
 * full-width primary "Chiama" button) instead of a compact data row. Every card is the same fixed
 * size (CSS grid + a shared min-height) regardless of content — tapping "Chiama" opens the actual
 * form in the shared #service-call-panel below the grid, never inside the card itself.
 */
function renderServices(services) {
  const list = document.getElementById("services");
  list.removeAttribute("aria-busy");
  document.getElementById("services-count").textContent = services.length > 0 ? String(services.length) : "";
  // Close the shared call panel not just when the open service disappears entirely, but also when it
  // merely becomes unavailable (e.g. its provider disconnected) — otherwise the card would show both
  // the .is-open highlight and the "non disponibile" pill at once, with a live form still open below
  // for a service the server will now reject the call for (node/src/web-ui.ts's availability check).
  if (openCallServiceId && !services.some((svc) => svc.serviceId === openCallServiceId && svc.availability)) closeServiceCallForm();

  if (renderEmptyIfNeeded(list, services, "Nessun servizio conosciuto.", "plug")) {
    serviceSeenIds = new Set();
    return;
  }
  const nextSeen = new Set();
  for (const svc of services) {
    nextSeen.add(svc.serviceId);
    const children = [
      el("div", { className: "service-card-icon" }, [iconEl(SERVICE_ICONS[svc.serviceId] || DEFAULT_SERVICE_ICON)]),
      el("div", { className: "service-card-name", textContent: serviceLabel(svc.serviceId) }),
    ];
    // The raw serviceId ("service://news") moves to a title attribute (still reachable on
    // hover/long-press) instead of always-visible text — it's noise for the audience this panel is
    // designed for, not information anyone needs to see by default. A one-line description takes its
    // place when one is known (SERVICE_DESCRIPTIONS above); silently omitted otherwise.
    if (SERVICE_DESCRIPTIONS[svc.serviceId]) children.push(el("div", { className: "service-card-desc muted", textContent: SERVICE_DESCRIPTIONS[svc.serviceId] }));
    children.push(el("div", { className: "tags" }, (Array.isArray(svc.capabilities) ? svc.capabilities : []).map((c) => el("span", { className: "tag", textContent: String(c) }))));
    const li = el("li", { className: "service-card", title: svc.serviceId }, children);
    li.dataset.serviceId = svc.serviceId;
    if (svc.serviceId === openCallServiceId) li.classList.add("is-open");
    if (svc.availability && networkPassword) {
      const callButton = el("button", { className: "call-button", textContent: "Chiama" });
      callButton.addEventListener("click", () => openServiceCallForm(svc));
      li.append(callButton);
    } else {
      li.append(el("span", { className: "pill off" }, [iconEl("circle"), el("span", { textContent: "non disponibile" })]));
    }
    if (!serviceSeenIds.has(svc.serviceId)) li.classList.add("enter");
    list.append(li);
  }
  serviceSeenIds = nextSeen;
}

let contentSeenIds = new Set();

function renderContent(entries, emptyMessage) {
  const list = document.getElementById("content");
  list.removeAttribute("aria-busy");
  document.getElementById("content-count").textContent = entries.length > 0 ? String(entries.length) : "";
  if (renderEmptyIfNeeded(list, entries, emptyMessage, "inbox")) {
    contentSeenIds = new Set();
    return;
  }
  const nextSeen = new Set();
  for (const c of entries) {
    nextSeen.add(c.contentId);
    const pill = el("span", { className: "pill " + (c.availableLocally ? "good" : "warn") }, [
      iconEl(c.availableLocally ? "check-circle" : "cloud"),
      el("span", { textContent: c.availableLocally ? "in cache" : "remoto" }),
    ]);
    const li = el("li", null, [
      el("div", { className: "row" }, [el("span", { className: "row-title", textContent: c.name, title: c.name }), pill]),
      el("div", { className: "muted", textContent: c.mimeType + " · " + formatBytes(c.size) }),
    ]);
    if (!contentSeenIds.has(c.contentId)) li.classList.add("enter");
    list.append(li);
  }
  contentSeenIds = nextSeen;
}

let contentRequestId = 0;
// Tracks the last query refreshContent() actually rendered for — a *changed* query is a new context
// (don't diff-animate its results against a previous, unrelated query's ids), but the periodic 5s
// refresh calls refreshContent() with the same (possibly empty) query every time, and that case must
// keep diffing normally or every row would replay its entrance animation on every tick.
let lastContentQuery = null;
async function refreshContent() {
  const requestId = ++contentRequestId;
  const q = document.getElementById("search-input").value.trim();
  const path = q.length === 0 ? "/api/content" : "/api/search?q=" + encodeURIComponent(q);
  const emptyMessage = q.length === 0 ? "Nessun contenuto conosciuto ancora." : 'Nessun risultato per "' + q + '".';
  document.getElementById("search-spinner").hidden = false;
  try {
    const entries = await fetchJson(path);
    if (requestId !== contentRequestId) return; // superseded by a newer request while this one was in flight
    const isNewQuery = q !== lastContentQuery;
    if (isNewQuery) contentSeenIds = new Set();
    lastContentQuery = q;
    renderContent(entries, emptyMessage);
    // "Contenuti" is collapsed by default (a more technical section — see #content-panel) but a
    // search is an explicit request to see results, so *starting* a non-empty search reveals them
    // rather than leaving them collapsed behind a toggle the user has no reason yet to know about.
    // Gated on isNewQuery (not just "query is non-empty"): the periodic 5s refresh calls this again
    // with the same unchanged query, and re-forcing `open = true` every cycle would silently snap
    // the section back open if the user had manually collapsed it again while still searching.
    if (isNewQuery && q.length > 0) document.getElementById("content-panel").open = true;
  } finally {
    if (requestId === contentRequestId) document.getElementById("search-spinner").hidden = true;
  }
}

let searchDebounce;
document.getElementById("search-input").addEventListener("input", () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => refreshContent().catch(() => {}), 250);
});
document.getElementById("search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  clearTimeout(searchDebounce);
  refreshContent().catch(() => {});
});

// The periodic 5s refresh can overlap with itself on a slow/flaky connection (one tick's fetch
// still in flight when the next tick starts) — this guards against the same "stale response
// applied after a newer one" problem contentRequestId solves for search, just for the rest of the
// dashboard: only the response belonging to the *latest* refreshAll() call is ever rendered.
let refreshCycleId = 0;

async function refreshAll() {
  const cycleId = ++refreshCycleId;
  try {
    const [
      status,
      peers,
      services,
      channels,
      drops,
      nodeAppends,
      groups,
      locationReports,
      relays,
      emergencyBeacons,
      positionTracks,
      trackerStatus,
      mapInfoResult,
      externalDeliveryDestinations,
      discoveryDirectory,
    ] = await Promise.all([
      fetchJson("/api/status"),
      fetchJson("/api/peers"),
      fetchJson("/api/services"),
      fetchJson("/api/channels"),
      fetchJson("/api/drops"),
      fetchJson("/api/node-appends"),
      fetchGroups(),
      fetchLocationRegistry(),
      fetchRelayRegistry(),
      fetchEmergencyBeacons(),
      fetchPositionTracks(),
      fetchTrackerStatus(),
      fetchMapInfo(),
      fetchJson("/api/external-delivery-destinations"),
      fetchDiscoveryDirectory(),
    ]);
    if (cycleId !== refreshCycleId) return; // superseded by a newer refresh while this one was in flight
    renderStats(status);
    renderPeers(peers);
    renderDiagnostics(status, peers);
    renderServices(services);
    renderChannels(channels);
    renderDrops(drops);
    renderNodeAppends(nodeAppends);
    renderGroups(groups);
    renderLocationReports(locationReports);
    renderRelays(relays);
    renderEmergencyBeacons(emergencyBeacons);
    renderPositionTracks(positionTracks);
    renderTracker(trackerStatus);
    renderMapAvailability(mapInfoResult);
    renderExternalDeliveryDestinations(externalDeliveryDestinations);
    renderDiscoveryDirectory(discoveryDirectory);
    await refreshContent();
    firstLoadDone = true;
    setDashboardError();
    // Coda SOS persistente, canale gateway (voce #107) — questo stesso ciclo che ha appena raggiunto
    // con successo il gateway è il segnale più economico che quel canale è di nuovo disponibile ORA:
    // nessun timer nuovo, si aggancia al polling già esistente invece di aggiungerne uno proprio
    // (stessa disciplina "scadenza pigra, mai uno sweep in background" di sos-queue.js, applicata qui
    // al ritentativo). Fire-and-forget — `tryFlushPendingSosViaGateway()` (ble-client.js) non lancia
    // mai e non deve mai bloccare il refresh della dashboard.
    if (typeof tryFlushPendingSosViaGateway === "function") tryFlushPendingSosViaGateway();
    // Stesso segnale per i drop in coda (drop-queue.js) — vedi tryFlushPendingDrops().
    tryFlushPendingDrops().catch(() => {});
  } catch (err) {
    if (cycleId !== refreshCycleId) return;
    setDashboardError("Gateway non raggiungibile: " + err.message);
  }
}

// ---------- boot ----------

// Il bivio "hai una Card?/hai un gateway?" si mostra una sola volta in assoluto, al primo avvio vero
// (mai più, nemmeno dopo un "dimentica rete" — vedi #forget-network sopra). Una volta superato,
// showDashboard() decide da sé pieno/ridotto in base a gatewayUrl/networkPassword correnti.
// Un dispositivo già appaiato PRIMA che questa voce esistesse (gatewayUrl/networkPassword già validi,
// STORAGE_KEY_WELCOME_DONE mai scritta perché la chiave non esisteva ancora) salta comunque il bivio:
// un setup già riuscito non ha bisogno di rispondere a "hai un gateway?" per scoprire che sì, ce l'ha
// già — trovato dalla revisione (senza questo controllo, ogni installazione precedente a questa voce
// si vedrebbe riproporre il bivio al primo avvio dopo l'aggiornamento, e rispondendo "Sì" dovrebbe pure
// ridigitare la password di rete di un gateway a cui è già connessa).
if (localStorage.getItem(STORAGE_KEY_WELCOME_DONE) === "1" || (gatewayUrl && networkPassword)) {
  try {
    localStorage.setItem(STORAGE_KEY_WELCOME_DONE, "1");
  } catch {
    // Storage piena/non disponibile — il bivio si ripresenterebbe al prossimo avvio, non blocca l'uso ora.
  }
  showDashboard();
} else {
  showWelcomeScreen();
}
