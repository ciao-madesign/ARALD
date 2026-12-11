import { TrackFlags, type PositionTrackPoint } from "./position-track.js";
import {
  TRACKER_SOS_DURATION_MS,
  TrackerRunner,
  TrackerSession,
  FAST_MODE_WARNINGS,
  type PositionSource,
  type StartResult,
  type TrackerNotice,
  type TrackerSessionOptions,
} from "./tracker-session.js";

/**
 * Età massima della posizione spinta dal telefono prima che la sorgente conti come persa. Più larga dei
 * 2 minuti di default del runner: una WebView in background non spinge ogni 30 s (Android/iOS rallentano
 * i timer a schermo spento); un vero tracker in background richiede un plugin nativo di geolocalizzazione
 * in background (limite noto, `docs/next-steps.md`).
 */
const PHONE_POSITION_MAX_AGE_MS = 10 * 60_000;
const MAX_NOTICES_KEPT = 20;
const DEFAULT_TICK_MS = 5000;

export interface TrackerControllerOptions {
  /** Pubblica un frame (di norma `(p) => node.publishPositionTrack(p)`). */
  publish: (point: PositionTrackPoint) => Promise<unknown>;
  session?: Partial<TrackerSessionOptions> & { airtimeS: number };
  tickMs?: number;
  /** Airtime in secondi di un frame radio da `bytes` byte, con i parametri LoRa configurati: serve a contare il traffico altrui (`recordRadioTransmit()`). */
  airtimeForBytes?: (bytes: number) => number;
  now?: () => number;
}

export interface TrackerStatus {
  active: boolean;
  fastMode: boolean;
  sos: boolean;
  endsAt: number | null;
  effectiveIntervalMs: number;
  fastModeWarnings: readonly string[];
  notices: Array<{ id: number; at: number; notice: TrackerNotice }>;
}

/**
 * Collega `TrackerSession`/`TrackerRunner` a un nodo: la posizione arriva dal telefono abbinato
 * (`pushPosition()`, `POST /api/tracker`), un timer fa girare il runner, gli avvisi restano
 * consultabili da chi fa polling (lista limitata). Il timer non parte finché non c'è una sessione.
 */
export class TrackerController {
  readonly session: TrackerSession;
  private readonly runner: TrackerRunner;
  private readonly now: () => number;
  private readonly tickMs: number;
  private readonly airtimeForBytes: ((bytes: number) => number) | undefined;
  private lastPosition: { lat: number; lon: number; timestamp: number } | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private notices: Array<{ id: number; at: number; notice: TrackerNotice }> = [];
  private nextNoticeId = 1;

  constructor(options: TrackerControllerOptions) {
    this.now = options.now ?? Date.now;
    this.airtimeForBytes = options.airtimeForBytes;
    this.tickMs = Number.isFinite(options.tickMs) && (options.tickMs as number) > 0 ? (options.tickMs as number) : DEFAULT_TICK_MS;
    this.session = new TrackerSession({ now: this.now, dutyCycle: 0.01, ...options.session, airtimeS: options.session?.airtimeS ?? 0.1, radioAirtimeIncludesOwn: options.airtimeForBytes !== undefined });
    const source: PositionSource = { getPosition: async () => this.lastPosition };
    this.runner = new TrackerRunner({ session: this.session, source, publish: options.publish, now: this.now, maxPositionAgeMs: PHONE_POSITION_MAX_AGE_MS });
  }

  /**
   * Un frame radio trasmesso dal nodo (evento `radio:tx`, da ogni transport, tentativi falliti compresi): TUTTO il
   * tempo radio reale, frame del tracker inclusi, conta contro il limite di duty-cycle complessivo (la quota propria
   * del tracker resta addebitata da `markSent()`). Con due radio sulla stessa sotto-banda ogni trasmissione conta.
   */
  recordRadioTransmit(frameBytes: number): void {
    if (!this.airtimeForBytes) return;
    if (!Number.isFinite(frameBytes) || frameBytes <= 0) return;
    this.session.recordOtherAirtime(this.airtimeForBytes(frameBytes));
  }

  /** Posizione dal telefono. Valori non numerici o fuori range sono rifiutati (mai memorizzati). */
  pushPosition(lat: unknown, lon: unknown, timestamp?: unknown): boolean {
    if (typeof lat !== "number" || typeof lon !== "number" || !Number.isFinite(lat) || !Number.isFinite(lon)) return false;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return false;
    const now = this.now();
    // Il timestamp del telefono si tiene (una consegna ritardata non deve sembrare fresca), mai nel futuro
    // e mai più vecchio di quello già memorizzato (una push fuori ordine non sovrascrive).
    const ts = typeof timestamp === "number" && Number.isFinite(timestamp) ? Math.min(timestamp, now) : now;
    if (this.lastPosition && ts < this.lastPosition.timestamp) return true;
    this.lastPosition = { lat, lon, timestamp: ts };
    return true;
  }

  start(options: { durationMs: number; fastMode?: boolean; acknowledgedFastModeWarnings?: boolean }): StartResult {
    const result = this.session.start(options);
    this.afterChange();
    return result;
  }

  startFromSos(): void {
    this.session.startFromSos();
    this.afterChange();
  }

  stop(): void {
    this.session.stop("manual");
    this.afterChange();
  }

  /** Un giro del runner (anche per i test); il timer lo chiama ogni `tickMs`. */
  async tick(): Promise<void> {
    await this.runner.tick();
    this.collectNotices();
    if (!this.session.isActive) this.stopTimer();
  }

  status(): TrackerStatus {
    this.collectNotices();
    return {
      active: this.session.isActive,
      fastMode: this.session.isFastMode,
      sos: (this.session.flags & TrackFlags.SOS) !== 0,
      endsAt: this.session.isActive ? (this.session.endsAtMs ?? null) : null,
      effectiveIntervalMs: this.session.effectiveIntervalMs,
      fastModeWarnings: FAST_MODE_WARNINGS,
      notices: [...this.notices],
    };
  }

  /** Ferma timer e sessione (spegnimento del nodo): niente giri su un nodo già fermo. */
  close(): void {
    this.stopTimer();
    this.session.stop("manual");
  }

  private afterChange(): void {
    this.collectNotices();
    if (this.session.isActive) {
      if (!this.timer) {
        this.timer = setInterval(() => void this.tick(), this.tickMs);
        this.timer.unref?.();
      }
      void this.tick(); // il primo frame non aspetta il prossimo giro
    } else {
      this.stopTimer();
    }
  }

  private collectNotices(): void {
    for (const notice of this.session.drainNotices()) {
      this.notices.push({ id: this.nextNoticeId++, at: this.now(), notice });
    }
    if (this.notices.length > MAX_NOTICES_KEPT) this.notices = this.notices.slice(-MAX_NOTICES_KEPT);
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

export { TRACKER_SOS_DURATION_MS };
