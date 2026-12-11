/**
 * Minimal raster slippy-map viewer, written from scratch — no map library (Leaflet, MapLibre, ...):
 * this sandbox has no real internet access to fetch/vendor one, and mobile/www/ has never carried a
 * third-party runtime dependency besides @capacitor/geolocation (unavoidable hardware access) — see
 * docs/next-steps.md for the full discussion. Scope is deliberately narrow: pan (drag), zoom (buttons
 * + wheel), "center on my location" — no rotation, no vector overlays, no offline-region picker (a
 * gateway serves exactly one pre-baked MBTiles region, node/src/map-tiles.ts).
 *
 * Tiles come from GET /api/map-tiles/:z/:x/:y (unauthenticated, node/src/web-ui.ts) — plain <img>
 * elements positioned in world-pixel space, standard Web Mercator/"XYZ" tile math (same convention
 * as every other slippy map; node/src/map-tiles.ts flips MBTiles' own TMS row order to match this on
 * the server side, once, so nothing here needs to know MBTiles' on-disk convention at all).
 */

const TILE_SIZE = 256;

let mapInfo = null; // last GET /api/map-info result this device has seen, or null if never offered
let mapState = null; // { zoom, centerPx: {x,y} } while the overlay is open; null otherwise

function lonLatToWorldPx(lon, lat, zoom) {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * scale;
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function worldPxToLonLat(x, y, zoom) {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const lon = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lon, lat };
}

// A real raster tile set never goes anywhere near this deep (z22 is already sub-centimeter
// resolution) — this is a hard ceiling independent of whatever GET /api/map-info reports, found by
// review: mapInfo.maxzoom comes straight from the MBTiles file's own metadata table
// (node/src/map-tiles.ts), unauthenticated and served verbatim over plain HTTP, so an unusually
// large/malformed value there (a bad file, a compromised gateway, an on-path LAN attacker) must
// never be trusted as the client's own zoom ceiling. Without this, letting zoom climb high enough
// makes Math.pow(2, zoom) overflow to Infinity, and renderMapTiles()'s tile loop
// (`for (let tx = firstTileX; tx <= lastTileX; tx++)`) never terminates once its bounds are both
// Infinity — the same overflow class node/src/web-ui.ts's own z<=30 server-side cap exists to
// prevent, just needed here too since the client does its own independent zoom math.
const ABSOLUTE_MAX_ZOOM = 22;

function clampZoom(zoom) {
  const min = mapInfo && mapInfo.minzoom !== undefined ? mapInfo.minzoom : 0;
  const max = Math.min(mapInfo && mapInfo.maxzoom !== undefined ? mapInfo.maxzoom : 19, ABSOLUTE_MAX_ZOOM);
  return Math.max(min, Math.min(max, zoom));
}

/** Top-left corner of the viewport, in world-pixel space, for a given center/zoom — the one quantity both renderMapTiles() and the live drag transform (moveDrag()) need to agree on. */
function topLeftWorldPx(centerPx, viewport) {
  return { x: centerPx.x - viewport.clientWidth / 2, y: centerPx.y - viewport.clientHeight / 2 };
}

/**
 * GET /api/map-info (node/src/web-ui.ts) — `null` when this gateway doesn't offer map tiles (404,
 * same graceful-degradation posture as fetchLocationRegistry() for /api/location-registry). Never
 * authenticated — see WebUiOptions.mapTiles's own doc comment for why.
 */
async function fetchMapInfo() {
  const res = await fetchWithTimeout(apiUrl("/api/map-info"), undefined, READ_TIMEOUT_MS);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

/** Enables/disables the "Mappa" secondary link based on the latest fetchMapInfo() result — called every refreshAll() cycle, same as renderLocationReports(). Stesso degrado onesto da sempre (Fase 4 dell'audit UX/UI), solo rilocato dalla vecchia #bottom-nav a .secondary-links (Home icona-prima) — id #nav-map invariato, nessuna modifica a questo file. */
function renderMapAvailability(info) {
  mapInfo = info;
  document.getElementById("nav-map").disabled = info === null;
}

/**
 * Rebuilds the visible tile grid for the current mapState. Positions each tile `<img>` at its true
 * world-pixel coordinate (`tileIndex * TILE_SIZE`) and shifts the whole layer with one CSS
 * `transform` so the viewport's top-left corner lands on `topLeftWorldPx()` — the same transform
 * shape `moveDrag()` below adds a live pixel offset to during a drag, so a drag's end state lines up
 * exactly with what a fresh render would have produced.
 */
function renderMapTiles() {
  const layer = document.getElementById("map-tiles-layer");
  const pinsLayer = document.getElementById("map-pins-layer");
  const relaysLayer = document.getElementById("map-relays-layer");
  const beaconsLayer = document.getElementById("map-beacons-layer");
  const tracksLayer = document.getElementById("map-tracks-layer");
  layer.textContent = "";
  if (!mapState) {
    layer.style.transform = "";
    pinsLayer.style.transform = "";
    relaysLayer.style.transform = "";
    beaconsLayer.style.transform = "";
    tracksLayer.style.transform = "";
    renderMapPins();
    renderMapRelays();
    renderMapBeacons();
    renderMapTracks();
    return;
  }

  const viewport = document.getElementById("map-viewport");
  const { zoom, centerPx } = mapState;
  const topLeft = topLeftWorldPx(centerPx, viewport);
  const maxTileIndex = Math.pow(2, zoom) - 1;

  layer.style.transform = `translate(${-topLeft.x}px, ${-topLeft.y}px)`;
  pinsLayer.style.transform = layer.style.transform;
  relaysLayer.style.transform = layer.style.transform;
  beaconsLayer.style.transform = layer.style.transform;
  tracksLayer.style.transform = layer.style.transform;

  const firstTileX = Math.floor(topLeft.x / TILE_SIZE);
  const firstTileY = Math.floor(topLeft.y / TILE_SIZE);
  const lastTileX = Math.floor((topLeft.x + viewport.clientWidth) / TILE_SIZE);
  const lastTileY = Math.floor((topLeft.y + viewport.clientHeight) / TILE_SIZE);

  for (let tx = firstTileX; tx <= lastTileX; tx++) {
    if (tx < 0 || tx > maxTileIndex) continue;
    for (let ty = firstTileY; ty <= lastTileY; ty++) {
      if (ty < 0 || ty > maxTileIndex) continue;
      const img = document.createElement("img");
      img.alt = "";
      img.style.left = tx * TILE_SIZE + "px";
      img.style.top = ty * TILE_SIZE + "px";
      img.addEventListener("error", () => img.remove(), { once: true }); // missing tile → just leave a gap, never a broken-image icon
      img.src = apiUrl(`/api/map-tiles/${zoom}/${tx}/${ty}`);
      layer.append(img);
    }
  }
  renderMapPins();
  renderMapRelays();
  renderMapBeacons();
  renderMapTracks();
}

/**
 * Shared renderer for a position-based pin layer (ARALD GEO CORE, step 1 — docs/external-inspiration.md:
 * renderMapPins()/renderMapRelays()/renderMapBeacons() below used to repeat this same "clear layer →
 * bail if no mapState/items → world-pixel position → build a pin div" sequence three times, differing
 * only in which icon/class/title a given item gets. Consolidated here; each of the three kept its own
 * function (and its own doc comment on what the data source is and when it's populated) since callers
 * elsewhere in app.js/mapview.js still call them by name — only the body changed, not the public shape.
 *
 * `items` must be passed as `undefined` (not referenced bare) when the caller's own global hasn't been
 * declared yet — see the `typeof knownDrops === "undefined" ? undefined : knownDrops` pattern at each
 * call site below, preserving the original per-function `typeof` guard (mapview.js loads before app.js
 * declares `knownDrops`/`knownRelays`/`knownBeacons`, so referencing one bare before app.js has run
 * would throw a ReferenceError here, not just return early).
 */
function renderMapPinLayer(layerElementId, items, describe) {
  const layer = document.getElementById(layerElementId);
  layer.textContent = "";
  if (!mapState || typeof items === "undefined") return;
  for (const item of items) {
    if (typeof item.lat !== "number" || typeof item.lon !== "number") continue;
    const { x, y } = lonLatToWorldPx(item.lon, item.lat, mapState.zoom);
    const { className, icon, title } = describe(item);
    const pin = document.createElement("div");
    pin.className = className;
    pin.style.left = x + "px";
    pin.style.top = y + "px";
    pin.title = title;
    pin.innerHTML = `<svg viewBox="0 0 24 24" class="icon" aria-hidden="true"><use href="#icon-${icon}"></use></svg>`;
    layer.append(pin);
  }
}

/**
 * Draws known drops (docs/next-steps.md — bacheca, concept credited to BitChat's BoardManager,
 * Unlicense/public domain) as pins on the map, at the same world-pixel coordinates renderMapTiles()
 * positions tiles at — `knownDrops` is a global populated by app.js's renderDrops() on every
 * refreshAll() cycle, kept in sync independently of whether the map overlay happens to be open.
 * Emergency drops get the same accent color as their #drops list badge (var(--bad)); hazard drops
 * get the warn color (var(--warn), mirroring #drops's .tag.hazard); info drops are unstyled.
 */
function renderMapPins() {
  renderMapPinLayer("map-pins-layer", typeof knownDrops === "undefined" ? undefined : knownDrops, (d) => ({
    className: "map-pin" + (d.kind === "emergency" ? " is-urgent" : d.kind === "hazard" ? " is-hazard" : ""),
    icon: d.kind === "emergency" ? "alert-triangle" : d.kind === "hazard" ? "alert-circle" : "map-pin",
    title: d.label || d.text || "",
  }));
}

/**
 * Draws known relays (`docs/beacon.md` "Fixed Relay e Registro dei relay") as a second, independent
 * pin layer alongside renderMapPins() — same world-pixel positioning, `knownRelays` populated by
 * app.js's renderRelays() on every refreshAll() cycle. A relay currently offline gets a dimmed pin
 * (`.is-offline`) rather than being hidden outright — where it's installed is still useful to know
 * even when it isn't reachable right now.
 */
function renderMapRelays() {
  renderMapPinLayer("map-relays-layer", typeof knownRelays === "undefined" ? undefined : knownRelays, (r) => ({
    className: "map-pin map-pin-relay" + (r.online ? "" : " is-offline"),
    icon: "wifi",
    title: r.operator || r.relayId,
  }));
}

/**
 * Draws known emergency beacon sightings (`docs/beacon.md`, the Emergency Node view) as a third,
 * independent pin layer — same world-pixel positioning as renderMapPins()/renderMapRelays().
 * `knownBeacons` is populated by app.js's renderEmergencyBeacons() on every refreshAll() cycle, and
 * stays empty (never populated at all) on a gateway without `exposeEmergencyBeacons` on — same
 * graceful-degradation posture already used for `knownRelays`. Not every sighting has a position
 * (`docs/beacon.md`: a pure Beacon Mode device has no GPS of its own) — those without lat/lon simply
 * don't get a pin, same as an un-positioned drop.
 */
function renderMapBeacons() {
  renderMapPinLayer("map-beacons-layer", typeof knownBeacons === "undefined" ? undefined : knownBeacons, (b) => ({
    className: "map-pin map-pin-beacon",
    icon: "alert-circle",
    title: b.message || "SOS",
  }));
}

/**
 * Draws Tracker Mode paths (`knownTracks`, app.js's renderPositionTracks()) — polylines per sender in
 * world-pixel space plus a pin on the latest point. A silence longer than TRACK_GAP_MS between two points
 * breaks the line (never a straight segment across a reception gap). Same `typeof` guard as the other layers.
 */
const TRACK_GAP_MS = 30 * 60 * 1000;
function renderMapTracks() {
  const layer = document.getElementById("map-tracks-layer");
  layer.textContent = "";
  if (!mapState || typeof knownTracks === "undefined") return;
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("width", "1");
  svg.setAttribute("height", "1");
  svg.style.cssText = "position:absolute;left:0;top:0;overflow:visible";
  for (const t of knownTracks) {
    if (!t.points || t.points.length < 2) continue;
    const segments = [[]];
    let prev;
    for (const p of t.points) {
      if (prev && p.timestamp - prev.timestamp > TRACK_GAP_MS) segments.push([]);
      const { x, y } = lonLatToWorldPx(p.lon, p.lat, mapState.zoom);
      segments[segments.length - 1].push(x + "," + y);
      prev = p;
    }
    for (const seg of segments) {
      if (seg.length < 2) continue;
      const line = document.createElementNS(NS, "polyline");
      line.setAttribute("points", seg.join(" "));
      line.setAttribute("class", "map-track-line" + (t.latest && t.latest.sos ? " is-sos" : ""));
      svg.append(line);
    }
  }
  layer.append(svg);
  const pinHost = document.createElement("div");
  layer.append(pinHost);
  for (const t of knownTracks) {
    if (!t.latest) continue;
    const { x, y } = lonLatToWorldPx(t.latest.lon, t.latest.lat, mapState.zoom);
    const pin = document.createElement("div");
    pin.className = "map-pin map-pin-track" + (t.latest.sos ? " is-urgent" : "");
    pin.style.left = x + "px";
    pin.style.top = y + "px";
    pin.title = "NODE-" + t.senderTag.slice(0, 8) + " · visto " + timeAgo(Date.now() - t.heardAgeMs);
    pin.innerHTML = '<svg viewBox="0 0 24 24" class="icon" aria-hidden="true"><use href="#icon-map-pin"></use></svg>';
    pinHost.append(pin);
  }
}

function setZoom(newZoom) {
  if (!mapState) return;
  const { lon, lat } = worldPxToLonLat(mapState.centerPx.x, mapState.centerPx.y, mapState.zoom);
  const zoom = clampZoom(newZoom);
  mapState = { zoom, centerPx: lonLatToWorldPx(lon, lat, zoom) };
  renderMapTiles();
}

function centerOn(lon, lat, zoom) {
  const z = clampZoom(zoom !== undefined ? zoom : mapState ? mapState.zoom : (mapInfo && mapInfo.maxzoom) || 12);
  mapState = { zoom: z, centerPx: lonLatToWorldPx(lon, lat, z) };
  renderMapTiles();
}

function openMapOverlay() {
  if (!mapInfo) return;
  document.getElementById("map-error").hidden = true;
  document.getElementById("map-attribution").textContent = mapInfo.attribution || mapInfo.name || "";
  document.getElementById("map-overlay").hidden = false;

  if (mapInfo.bounds) {
    const [minLon, minLat, maxLon, maxLat] = mapInfo.bounds;
    centerOn((minLon + maxLon) / 2, (minLat + maxLat) / 2, mapInfo.minzoom);
  } else {
    centerOn(0, 0, mapInfo.minzoom);
  }
}

function closeMapOverlay() {
  document.getElementById("map-overlay").hidden = true;
  mapState = null;
}

// ---------- drag panning ----------
//
// A live re-render (tile math + DOM rebuild + new <img> network requests) on every pointermove would
// be both janky and wasteful — instead the whole tile layer is translated via a cheap CSS transform
// while dragging (immediate visual feedback from tiles already on screen), and the actual tile grid
// is only recomputed/rebuilt once, when the drag ends.

let dragState = null;

function startDrag(event) {
  if (!mapState) return;
  const viewport = document.getElementById("map-viewport");
  viewport.classList.add("is-dragging");
  viewport.setPointerCapture(event.pointerId);
  dragState = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, baseCenterPx: mapState.centerPx };
}

function moveDrag(event) {
  if (!dragState || event.pointerId !== dragState.pointerId) return;
  const dx = event.clientX - dragState.startX;
  const dy = event.clientY - dragState.startY;
  const viewport = document.getElementById("map-viewport");
  const topLeft = topLeftWorldPx(dragState.baseCenterPx, viewport);
  const transform = `translate(${-topLeft.x + dx}px, ${-topLeft.y + dy}px)`;
  document.getElementById("map-tiles-layer").style.transform = transform;
  document.getElementById("map-pins-layer").style.transform = transform;
  document.getElementById("map-relays-layer").style.transform = transform;
  document.getElementById("map-beacons-layer").style.transform = transform;
}

function endDrag(event) {
  if (!dragState || event.pointerId !== dragState.pointerId) return;
  const dx = event.clientX - dragState.startX;
  const dy = event.clientY - dragState.startY;
  document.getElementById("map-viewport").classList.remove("is-dragging");
  mapState = { zoom: mapState.zoom, centerPx: { x: dragState.baseCenterPx.x - dx, y: dragState.baseCenterPx.y - dy } };
  dragState = null;
  renderMapTiles();
}

// ---------- wiring ----------

// Fase 4 dell'audit UX/UI: #open-map-button (Home) è stato sostituito dalla voce "Mappa" della
// barra di navigazione principale — stesso openMapOverlay(), che si auto-protegge già con
// `if (!mapInfo) return;` quando la mappa non è disponibile (il bottone è comunque disabled in quel caso, vedi renderMapAvailability() sopra).
document.getElementById("nav-map").addEventListener("click", openMapOverlay);
document.getElementById("map-close").addEventListener("click", closeMapOverlay);
document.getElementById("map-zoom-in").addEventListener("click", () => {
  if (mapState) setZoom(mapState.zoom + 1);
});
document.getElementById("map-zoom-out").addEventListener("click", () => {
  if (mapState) setZoom(mapState.zoom - 1);
});
document.getElementById("map-locate").addEventListener("click", async () => {
  if (!mapState) return;
  const errorEl = document.getElementById("map-error");
  errorEl.hidden = true;
  try {
    const { lat, lon } = await getCurrentPosition();
    centerOn(lon, lat, mapState.zoom);
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  }
});

const mapViewport = document.getElementById("map-viewport");
mapViewport.addEventListener("pointerdown", startDrag);
mapViewport.addEventListener("pointermove", moveDrag);
mapViewport.addEventListener("pointerup", endDrag);
mapViewport.addEventListener("pointercancel", endDrag);
mapViewport.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    if (mapState) setZoom(mapState.zoom + (event.deltaY < 0 ? 1 : -1));
  },
  { passive: false },
);
