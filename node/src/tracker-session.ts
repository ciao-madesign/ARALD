import { TrackFlags, TRACK_BATTERY_UNKNOWN, type PositionTrackPoint } from "./position-track.js";

/**
 * Tracker Mode lato mittente (`docs/beacon.md`, decisioni 2-4): sessione con durata obbligatoria,
 * frequenza fissa a 5 minuti, modalità veloce con avviso esplicito, budget di duty-cycle con
 * riserva per l'SOS, e comportamento in caso di perdita della sorgente di posizione (Bluetooth).
 *
 * Logica pura: nessun timer, nessun hardware, orologio iniettabile. Chi la pilota (app del telefono,
 * firmware della Card) chiama `tick()` periodicamente; nessuno sweep in background (convenzione del
 * progetto). Ogni cambiamento che l'utente deve sapere esce come `TrackerNotice` — **mai in silenzio**
 * (decisione 4): chi la usa li mostra (schermata del telefono, LED della Card).
 */

export const HOUR_MS = 3_600_000;
/** Durate preimpostate dell'interfaccia (decisione 3); la sessione accetta anche valori intermedi, ma mai oltre il massimo. */
export const TRACKER_DURATION_PRESETS_MS = [2, 6, 12, 24].map((h) => h * HOUR_MS);
export const TRACKER_MAX_DURATION_MS = 24 * HOUR_MS;
export const TRACKER_MIN_DURATION_MS = 60_000;
/** Durata della sessione avviata automaticamente da un SOS (decisione 3: «avvio automatico su SOS»). */
export const TRACKER_SOS_DURATION_MS = 6 * HOUR_MS;
export const TRACKER_NORMAL_INTERVAL_MS = 5 * 60_000;
/** Valore di partenza della modalità veloce — «da definire in fase di taratura» (decisione 4). */
export const TRACKER_FAST_INTERVAL_MS = 60_000;
/** Quota del duty-cycle riservata all'SOS (ipotesi di lavoro, `docs/scenario-simulation.md` §21). */
export const TRACKER_DEFAULT_SOS_RESERVE = 0.5;

/** Avviso da mostrare **prima** di attivare la modalità veloce (decisione 4) — l'attivazione richiede di averlo confermato. */
export const FAST_MODE_WARNINGS: readonly string[] = [
  "Consuma più batteria.",
  "Usa più tempo radio: lascia meno margine per un SOS.",
  "In zone affollate aumenta le collisioni con altri tracker.",
  "Si sospende da sola, con un avviso, se il budget di tempo radio si esaurisce.",
];

export type TrackerStopReason = "manual" | "expired" | "position-source-lost";

export type TrackerNotice =
  | { kind: "started"; endsAt: number; fastMode: boolean; sos: boolean }
  | { kind: "sos-joined" }
  | { kind: "stopped"; reason: TrackerStopReason }
  /** La modalità veloce è tornata a frequenza normale perché il budget di tempo radio non basta più. */
  | { kind: "fast-mode-suspended" }
  /** L'intervallo richiesto non è raggiungibile con questo SF dentro il duty-cycle: si usa `effectiveMs`. */
  | { kind: "interval-limited"; requestedMs: number; effectiveMs: number }
  /** Il budget di tempo radio della finestra è esaurito: nessun invio finché non si libera (modalità normale; in veloce c'è `fast-mode-suspended`). */
  | { kind: "budget-exhausted" }
  /** Gli invii falliscono (nessun trasporto ha accettato il frame, chiave mancante, posizione non valida): l'utente non deve credere che stia trasmettendo. */
  | { kind: "send-failing" };

export type StartResult =
  | { ok: true }
  | { ok: false; reason: "already-active" | "invalid-duration" | "fast-mode-not-acknowledged" | "unsustainable" };

export type TickResult =
  | { action: "idle" }
  | { action: "wait" }
  | { action: "stopped"; reason: TrackerStopReason }
  | { action: "send"; flags: number };

export interface TrackerSessionOptions {
  now?: () => number;
  normalIntervalMs?: number;
  fastIntervalMs?: number;
  /** Tempo radio di un aggiornamento in secondi (`loraAirtimeS(COMPACT_FRAME_TRACK_BYTES, sf)`). */
  airtimeS: number;
  /** Duty-cycle legale della sotto-banda (0.01 = 1%; 1 = nessun limite). */
  dutyCycle: number;
  sosReserve?: number;
  /**
   * `true` se `recordOtherAirtime()` riceve **tutto** il tempo radio realmente trasmesso, frame del tracker compresi
   * (contatore dei driver, `Transport.onTransmit`): il limite legale complessivo si controlla allora su quel solo
   * totale, senza sommarci di nuovo l'airtime proprio. Default `false`: `recordOtherAirtime()` è solo traffico altrui.
   */
  radioAirtimeIncludesOwn?: boolean;
  /** Finestra mobile del conteggio del tempo radio. Default 1 ora. */
  windowMs?: number;
}

const BUCKETS = 60;
/** Quanto una posizione può essere "nel futuro" rispetto a questo orologio prima di contare come lettura non valida (mai clamp silenzioso: stessa regola di `PositionTrackStore`). */
const MAX_FUTURE_SKEW_MS = 60_000;

/** Tempo radio speso nella finestra mobile (anello di 60 secchi: memoria costante, mai cresce con l'input). */
class AirtimeWindow {
  private readonly bucketMs: number;
  private readonly sums = new Map<number, number>();
  constructor(private readonly windowMs: number, private readonly now: () => number) {
    this.bucketMs = Math.max(1, Math.floor(windowMs / BUCKETS));
  }
  private prune(): void {
    const oldest = Math.floor((this.now() - this.windowMs) / this.bucketMs);
    for (const key of this.sums.keys()) if (key < oldest) this.sums.delete(key); // il secchio parziale conta per intero: prudente
  }
  add(seconds: number, max = Infinity): void {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    seconds = Math.min(seconds, max);
    this.prune();
    const key = Math.floor(this.now() / this.bucketMs);
    this.sums.set(key, (this.sums.get(key) ?? 0) + seconds);
  }
  total(): number {
    this.prune();
    let sum = 0;
    for (const v of this.sums.values()) sum += v;
    return sum;
  }
}

export class TrackerSession {
  private readonly now: () => number;
  private readonly normalIntervalMs: number;
  private readonly fastIntervalMs: number;
  private readonly airtimeS: number;
  private readonly dutyCycle: number;
  private readonly sosReserve: number;
  private readonly windowMs: number;
  private readonly airtime: AirtimeWindow;
  private readonly radioAirtimeIncludesOwn: boolean;
  private readonly otherAirtime: AirtimeWindow;
  private noticedBudgetExhausted = false;
  private noticedSendFailing = false;
  private readonly notices: TrackerNotice[] = [];

  private active = false;
  private endsAt = 0;
  private fastMode = false;
  private sos = false;
  private lastSentAt: number | undefined;
  private limitedNoticeFor: number | undefined;

  constructor(options: TrackerSessionOptions) {
    this.now = options.now ?? Date.now;
    const interval = (value: number | undefined, fallback: number) => (value !== undefined && Number.isFinite(value) ? Math.max(1000, value) : fallback);
    this.normalIntervalMs = interval(options.normalIntervalMs, TRACKER_NORMAL_INTERVAL_MS);
    this.fastIntervalMs = interval(options.fastIntervalMs, TRACKER_FAST_INTERVAL_MS);
    if (!Number.isFinite(options.airtimeS) || options.airtimeS <= 0) throw new Error("TrackerSession: airtimeS must be a positive number");
    if (!Number.isFinite(options.dutyCycle) || options.dutyCycle <= 0 || options.dutyCycle > 1) throw new Error("TrackerSession: dutyCycle must be in (0, 1]");
    this.airtimeS = options.airtimeS;
    this.dutyCycle = options.dutyCycle;
    const reserve = options.sosReserve ?? TRACKER_DEFAULT_SOS_RESERVE;
    this.sosReserve = Number.isFinite(reserve) && reserve >= 0 && reserve < 1 ? reserve : TRACKER_DEFAULT_SOS_RESERVE;
    this.windowMs = options.windowMs !== undefined && options.windowMs >= 60_000 ? options.windowMs : HOUR_MS;
    this.radioAirtimeIncludesOwn = options.radioAirtimeIncludesOwn === true;
    this.airtime = new AirtimeWindow(this.windowMs, this.now);
    this.otherAirtime = new AirtimeWindow(this.windowMs, this.now);
  }

  get isActive(): boolean {
    return this.active && this.now() < this.endsAt;
  }

  get isFastMode(): boolean {
    return this.isActive && this.fastMode;
  }

  get endsAtMs(): number | undefined {
    return this.active ? this.endsAt : undefined;
  }

  /** Flag da scrivere nel frame (`TrackFlags`). */
  get flags(): number {
    return (this.sos ? TrackFlags.SOS : 0) | (this.fastMode ? TrackFlags.FAST_MODE : 0);
  }

  /** Intervallo che la sessione userà davvero: quello richiesto, o il minimo che il duty-cycle consente se più lungo. */
  get effectiveIntervalMs(): number {
    return Math.max(this.requestedIntervalMs(), this.minimumIntervalMs());
  }

  /** Intervallo minimo sostenibile oltre il quale il tracker consumerebbe la riserva SOS (stato stabile). */
  minimumIntervalMs(): number {
    if (this.dutyCycle >= 1) return 0;
    const sends = this.sendsPerWindow();
    return sends >= 1 ? this.windowMs / sends : Infinity;
  }

  /** Quota di tempo radio della finestra che spetta al tracker (il resto è la riserva SOS). */
  private trackerCapS(): number {
    return this.dutyCycle * (this.windowMs / 1000) * (1 - this.sosReserve);
  }

  /** Quanti frame interi entrano nella quota del tracker in una finestra. */
  private sendsPerWindow(): number {
    return Math.floor(this.trackerCapS() / this.airtimeS + 1e-9);
  }

  /** Falso se nemmeno un frame entra nella quota (es. SF12 in una sotto-banda allo 0,1%): la sessione non potrebbe mai trasmettere. */
  get isSustainable(): boolean {
    return this.dutyCycle >= 1 || this.sendsPerWindow() >= 1;
  }

  private requestedIntervalMs(): number {
    return this.fastMode ? this.fastIntervalMs : this.normalIntervalMs;
  }

  /** Avvia una sessione manuale. La durata è obbligatoria; la modalità veloce richiede di aver confermato l'avviso (`FAST_MODE_WARNINGS`). */
  start(options: { durationMs: number; fastMode?: boolean; acknowledgedFastModeWarnings?: boolean }): StartResult {
    this.expireIfDue();
    if (this.isActive) return { ok: false, reason: "already-active" };
    if (!this.isSustainable) return { ok: false, reason: "unsustainable" };
    const { durationMs } = options;
    if (!Number.isFinite(durationMs) || durationMs < TRACKER_MIN_DURATION_MS || durationMs > TRACKER_MAX_DURATION_MS) return { ok: false, reason: "invalid-duration" };
    if (options.fastMode && options.acknowledgedFastModeWarnings !== true) return { ok: false, reason: "fast-mode-not-acknowledged" };
    this.begin(durationMs, options.fastMode === true, false);
    return { ok: true };
  }

  /**
   * Avvio automatico alla pressione SOS (decisione 3). Se non attivo parte una sessione a frequenza normale
   * (mai la modalità veloce: non è stata scelta né confermata); se già attivo si limita ad alzare il flag SOS
   * nei frame successivi. Idempotente.
   */
  startFromSos(): void {
    this.expireIfDue();
    if (this.isActive) {
      // Un SOS durante una sessione: il frame con il flag deve partire subito (non al prossimo giro) e la
      // sessione non deve scadere poco dopo mentre la persona è in difficoltà.
      this.endsAt = Math.max(this.endsAt, this.now() + TRACKER_SOS_DURATION_MS);
      this.lastSentAt = undefined;
      if (!this.sos) {
        this.sos = true;
        this.notices.push({ kind: "sos-joined" });
      }
      return;
    }
    this.begin(TRACKER_SOS_DURATION_MS, false, true);
  }

  /** Una sessione già oltre l'orizzonte ma non ancora vista da `tick()` va chiusa (con il suo avviso) prima di qualunque altra operazione. */
  private expireIfDue(): void {
    if (this.active && this.now() >= this.endsAt) this.stop("expired");
  }

  private begin(durationMs: number, fastMode: boolean, sos: boolean): void {
    this.active = true;
    this.endsAt = this.now() + durationMs;
    this.fastMode = fastMode;
    this.sos = sos;
    this.lastSentAt = undefined;
    this.limitedNoticeFor = undefined;
    this.noticedBudgetExhausted = false;
    this.noticedSendFailing = false;
    this.notices.push({ kind: "started", endsAt: this.endsAt, fastMode, sos });
  }

  stop(reason: TrackerStopReason = "manual"): void {
    if (this.active && reason === "manual" && this.now() >= this.endsAt) reason = "expired";
    if (!this.active) return;
    this.active = false;
    this.fastMode = false;
    this.sos = false;
    this.notices.push({ kind: "stopped", reason });
  }

  /** La sorgente di posizione (telefono via Bluetooth) è venuta meno: il tracker si ferma e lo segnala (decisione dell'utente, 11 dicembre 2026). Non riparte da solo. */
  positionSourceLost(): void {
    this.stop("position-source-lost");
  }

  /** Avvisi accumulati dall'ultima chiamata (svuota la coda). */
  drainNotices(): TrackerNotice[] {
    return this.notices.splice(0);
  }

  /**
   * Registra tempo radio speso da altro (SOS, inoltro). Il tracker non perde mai la propria quota per via
   * del traffico che sta dentro la riserva SOS; ma se il traffico altrui supera la riserva, il tracker cede
   * il resto del limite legale. Ogni registrazione è limitata al tetto legale della finestra (un valore
   * ostile non può bloccare il tracker oltre una finestra).
   */
  recordOtherAirtime(seconds: number): void {
    this.otherAirtime.add(seconds, this.dutyCycle * (this.windowMs / 1000));
  }

  /** Il chiamante (runner) segnala che l'invio è fallito: l'avviso esce una volta, finché un invio non riesce. */
  reportSendFailure(): void {
    if (this.noticedSendFailing) return;
    this.noticedSendFailing = true;
    this.notices.push({ kind: "send-failing" });
  }

  /** Da chiamare dopo che un frame è stato davvero trasmesso. */
  markSent(): void {
    this.lastSentAt = this.now();
    this.airtime.add(this.airtimeS);
    this.noticedSendFailing = false;
    this.noticedBudgetExhausted = false;
  }

  private budgetAllowsSend(): boolean {
    if (this.dutyCycle >= 1) return true;
    const trackerUsed = this.airtime.total();
    if (trackerUsed + this.airtimeS > this.trackerCapS() + 1e-9) return false; // mai oltre la propria quota
    const legalCap = this.dutyCycle * (this.windowMs / 1000);
    const used = this.radioAirtimeIncludesOwn ? this.otherAirtime.total() : trackerUsed + this.otherAirtime.total();
    return used + this.airtimeS <= legalCap + 1e-9; // né oltre il limite legale complessivo
  }

  tick(): TickResult {
    if (!this.active) return { action: "idle" };
    const now = this.now();
    if (now >= this.endsAt) {
      this.stop("expired");
      return { action: "stopped", reason: "expired" };
    }
    const requested = this.requestedIntervalMs();
    const effective = this.effectiveIntervalMs;
    if (effective > requested && this.limitedNoticeFor !== requested) {
      this.limitedNoticeFor = requested;
      this.notices.push({ kind: "interval-limited", requestedMs: requested, effectiveMs: Math.round(effective) });
    }
    if (this.lastSentAt !== undefined && now - this.lastSentAt < effective) return { action: "wait" };
    if (!this.budgetAllowsSend()) {
      if (this.fastMode) {
        this.fastMode = false;
        this.limitedNoticeFor = undefined;
        this.notices.push({ kind: "fast-mode-suspended" });
      } else if (!this.noticedBudgetExhausted) {
        this.noticedBudgetExhausted = true;
        this.notices.push({ kind: "budget-exhausted" });
      }
      return { action: "wait" };
    }
    return { action: "send", flags: this.flags };
  }
}

/** Sorgente di posizione astratta (decisione 2): oggi lo smartphone abbinato; un GPS integrato si aggiungerebbe come secondo provider. `undefined` = sorgente persa. */
export interface PositionSource {
  getPosition(): Promise<{ lat: number; lon: number; timestamp: number } | undefined>;
}

export interface TrackerRunnerOptions {
  session: TrackerSession;
  source: PositionSource;
  /** Invia il punto (tipicamente `node.publishPositionTrack()`); un rifiuto è un errore di trasmissione, non una sorgente persa. */
  publish: (point: PositionTrackPoint) => Promise<unknown>;
  getBatteryPercent?: () => number | undefined;
  now?: () => number;
  /** Una posizione più vecchia di così conta come sorgente persa. Default 2 minuti. */
  maxPositionAgeMs?: number;
  /** Tempo massimo di attesa di `getPosition()`: oltre, la lettura conta come fallita (un Bluetooth caduto non deve bloccare il tracker senza avviso). Default 15 s. */
  sourceTimeoutMs?: number;
  /** Letture fallite/vecchie consecutive prima di dichiarare la sorgente persa. Default 1 (comportamento approvato: si ferma e segnala). */
  lostAfterFailures?: number;
}

/** Collega sessione, sorgente di posizione e invio. `tick()` va chiamato periodicamente da chi la possiede. */
export class TrackerRunner {
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private readonly lostAfter: number;
  private readonly sourceTimeoutMs: number;
  private failures = 0;
  private ticking = false;

  constructor(private readonly options: TrackerRunnerOptions) {
    this.now = options.now ?? Date.now;
    this.maxAgeMs = options.maxPositionAgeMs ?? 120_000;
    this.lostAfter = Math.max(1, Math.floor(options.lostAfterFailures ?? 1));
    const timeout = options.sourceTimeoutMs;
    this.sourceTimeoutMs = timeout !== undefined && Number.isFinite(timeout) && timeout > 0 ? timeout : 15_000;
  }

  private readWithTimeout(): Promise<Awaited<ReturnType<PositionSource["getPosition"]>>> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), this.sourceTimeoutMs);
      this.options.source.getPosition().then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          clearTimeout(timer);
          resolve(undefined);
        },
      );
    });
  }

  async tick(): Promise<TickResult> {
    if (this.ticking) return { action: "wait" }; // mai due giri sovrapposti (stessa disciplina di attemptExternalDeliveries)
    this.ticking = true;
    try {
      const { session } = this.options;
      const result = session.tick();
      if (result.action !== "send") {
        if (!session.isActive) this.failures = 0; // un fallimento di una sessione conclusa non conta per la prossima
        return result;
      }

      const position = await this.readWithTimeout();
      // Durante l'attesa la sessione può essere stata fermata, essere scaduta o aver ricevuto un SOS: niente invio dopo uno stop.
      if (!session.isActive) return { action: "idle" };
      const skewOk = position !== undefined && position.timestamp - this.now() <= MAX_FUTURE_SKEW_MS;
      if (
        !position ||
        !Number.isFinite(position.lat) ||
        !Number.isFinite(position.lon) ||
        Math.abs(position.lat) > 90 ||
        Math.abs(position.lon) > 180 ||
        !skewOk ||
        !(this.now() - position.timestamp <= this.maxAgeMs)
      ) {
        if (++this.failures >= this.lostAfter) {
          this.failures = 0;
          session.positionSourceLost();
          return { action: "stopped", reason: "position-source-lost" };
        }
        return { action: "wait" };
      }
      this.failures = 0;
      const battery = this.options.getBatteryPercent?.();
      const point: PositionTrackPoint = {
        lat: position.lat,
        lon: position.lon,
        timestamp: Math.min(position.timestamp, this.now()),
        batteryPercent: battery !== undefined && Number.isInteger(battery) && battery >= 0 && battery <= 100 ? battery : TRACK_BATTERY_UNKNOWN,
        flags: session.flags, // riletti dopo l'attesa: un SOS arrivato durante la lettura è incluso
      };
      let delivered = false;
      try {
        const outcome = await this.options.publish(point);
        delivered = !(typeof outcome === "number" && outcome < 1); // `publishPositionTrack()` risolve col numero di trasporti raggiunti
      } catch {
        delivered = false;
      }
      if (!delivered) {
        session.reportSendFailure();
        return { action: "wait" };
      }
      session.markSent();
      return { action: "send", flags: point.flags };
    } finally {
      this.ticking = false;
    }
  }
}
