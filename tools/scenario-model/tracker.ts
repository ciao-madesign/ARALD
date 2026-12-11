/**
 * Tracker Mode — analisi di airtime, duty-cycle e contesa del canale (`docs/beacon.md`,
 * "Tracker Mode — specifica"; risultati in `docs/scenario-simulation.md`, §21).
 *
 * Funzioni pure sopra `loraTimeOnAir()`/i profili regolatori di `model.ts`. Non simula la
 * mesh: risponde a una domanda stretta — «quanto del budget di duty-cycle consuma un
 * aggiornamento di posizione, nei due formati sul filo candidati, e cosa resta all'SOS?».
 *
 * La dimensione del pacchetto JSON **non è scritta a mano**: è misurata costruendo un
 * `Packet` reale con `node/src/packet.ts` e frammentandolo come fa il driver
 * `lora-serial-sx1262.ts` (MTU 200, intestazione radio da 8 byte) — così la cifra segue il
 * codice se l'involucro cambia.
 */
import { createPacket, encodePacket, MessageType, Priority } from "../../node/src/packet.js";
import { TRACK_FRAME_BYTES } from "../../node/src/position-track.js";
import { DEFAULT_MTU, RADIO_HEADER_BYTES } from "../../node/src/transports/lora-serial-sx1262.js";
import {
  DEFAULT_PHY,
  SPREADING_FACTORS,
  SX1262_SENSITIVITY_125K,
  loraTimeOnAir,
  type LoraPhy,
  type RegulatoryProfile,
  type SpreadingFactor,
} from "./model.js";

/** Letti dal driver SX1262 (i due driver LoRa seriali hanno gli stessi valori: un test lo verifica), così il modello segue il codice. */
export const DRIVER_MTU_BYTES = DEFAULT_MTU;
export const DRIVER_RADIO_HEADER_BYTES = RADIO_HEADER_BYTES;

export interface TrackerWireFormat {
  name: string;
  /** Byte trasmessi da ciascun frame radio (payload LoRa), in ordine. */
  frames: number[];
  /** Byte del messaggio prima della frammentazione (solo informativo). */
  messageBytes: number;
}

/** Frammenta `messageBytes` come i driver LoRa seriali: porzioni da (MTU − intestazione) byte, ciascuna con l'intestazione radio. */
export function fragmentFrames(messageBytes: number, mtu = DRIVER_MTU_BYTES, header = DRIVER_RADIO_HEADER_BYTES): number[] {
  const usable = Math.max(1, mtu - header);
  const total = Math.max(1, Math.ceil(messageBytes / usable));
  const frames: number[] = [];
  for (let i = 0; i < total; i++) {
    const chunk = Math.min(usable, messageBytes - i * usable);
    frames.push(header + Math.max(0, chunk));
  }
  return frames;
}

/**
 * Formato di partenza (stato attuale): il frame del Tracker (33 byte, base64) dentro un `Packet`
 * JSON reale — UUID, tipo, source da 64 caratteri, ecc. — frammentato dal driver. È un
 * pacchetto **minimo e sintetico** (un solo campo): nessun pacchetto Tracker JSON esiste
 * davvero, e uno reale avrebbe almeno tag/contatore/tipo nel payload, quindi la cifra è un
 * **limite inferiore** del costo del JSON.
 */
export function jsonWireFormat(): TrackerWireFormat {
  const packet = createPacket({
    type: MessageType.DATA,
    source: "a".repeat(64),
    priority: Priority.MESSAGING,
    payload: { t: Buffer.alloc(TRACK_FRAME_BYTES, 1).toString("base64") },
  });
  const messageBytes = Buffer.byteLength(encodePacket(packet));
  return { name: "Packet JSON (attuale)", frames: fragmentFrames(messageBytes), messageBytes };
}

/**
 * Formato A (proposto): un solo frame radio compatto dedicato. `framingBytes` è il costo del
 * marcatore di tipo/intestazione radio: default 8 (stessa intestazione del driver — stima
 * prudente, un frame singolo ne richiederebbe meno), 1 = solo un byte di tipo.
 */
export function compactWireFormat(framingBytes = DRIVER_RADIO_HEADER_BYTES): TrackerWireFormat {
  const total = TRACK_FRAME_BYTES + framingBytes;
  return { name: `Frame compatto (+${framingBytes} B di framing)`, frames: [total], messageBytes: total };
}

/** Airtime totale (s) di un aggiornamento: somma dei suoi frame radio. */
export function updateAirtimeS(format: TrackerWireFormat, sf: SpreadingFactor, phy: LoraPhy = DEFAULT_PHY): number {
  return format.frames.reduce((sum, bytes) => sum + loraTimeOnAir(bytes, sf, phy), 0);
}

/** Frazione di duty-cycle consumata da un aggiornamento ogni `intervalS` secondi (0.01 = 1% del tempo). */
export function dutyFraction(airtimeS: number, intervalS: number): number {
  return airtimeS / intervalS;
}

/**
 * Intervallo minimo (s) tra due aggiornamenti perché il Tracker resti dentro la quota
 * `trackerShare` (0-1) del duty-cycle legale — il resto è la riserva SOS.
 */
export function minIntervalS(airtimeS: number, reg: RegulatoryProfile, trackerShare = 1): number {
  const allowed = reg.dutyCycle * trackerShare;
  return allowed > 0 ? airtimeS / allowed : Infinity;
}

/** Quanti aggiornamenti per ora entrano nella quota del Tracker. */
export function updatesPerHour(airtimeS: number, reg: RegulatoryProfile, trackerShare = 1): number {
  return airtimeS > 0 ? Math.floor((reg.dutyCycle * trackerShare * 3600) / airtimeS) : Infinity;
}

/**
 * Perdita di percorso massima tollerabile (dB) a un dato SF: ERP massimo della sotto-banda
 * meno sensibilità del ricevitore. **Non è una portata**: niente guadagni d'antenna, perdite
 * di cavo né margine di fading, e mescola ERP con un budget che di norma si scrive in EIRP.
 * Va letta solo come **differenza relativa tra SF** (quanto link si perde scendendo di SF
 * per risparmiare airtime); per un link vero usare `evaluateLora()` di `model.ts`.
 * Sensibilità: valori tipici ricostruiti, non verificati qui (`SX1262_SENSITIVITY_125K`).
 */
export function maxPathLossDb(reg: RegulatoryProfile, sf: SpreadingFactor): number {
  return reg.maxErpDbm - SX1262_SENSITIVITY_125K[sf];
}

/**
 * ALOHA puro su un canale e un SF condivisi da `devices` tracker non coordinati, ciascuno
 * con un aggiornamento ogni `intervalS`: probabilità che un aggiornamento NON collida con
 * nessun altro, e^(−2G) con G = carico offerto dagli *altri* dispositivi. Modello volutamente
 * pessimista (un solo canale e un solo SF; in pratica EU868 ha più canali e gli SF sono
 * quasi ortogonali) e senza effetto cattura.
 */
export function alohaSuccessProbability(devices: number, airtimeS: number, intervalS: number): number {
  const others = Math.max(0, devices - 1);
  const g = (others * airtimeS) / intervalS;
  return Math.exp(-2 * g);
}

export interface TrackerRow {
  sf: SpreadingFactor;
  airtimeS: number;
  dutyAt5min: number;
  fitsAt5min: boolean;
  /** Intervallo minimo con il Tracker limitato alla quota `trackerShare` del duty-cycle. */
  minIntervalS: number;
  maxPathLossDb: number;
}

export function trackerTable(format: TrackerWireFormat, reg: RegulatoryProfile, trackerShare: number, phy: LoraPhy = DEFAULT_PHY): TrackerRow[] {
  return SPREADING_FACTORS.map((sf) => {
    const airtimeS = updateAirtimeS(format, sf, phy);
    const dutyAt5min = dutyFraction(airtimeS, 300);
    return {
      sf,
      airtimeS,
      dutyAt5min,
      fitsAt5min: dutyAt5min <= reg.dutyCycle * trackerShare,
      minIntervalS: minIntervalS(airtimeS, reg, trackerShare),
      maxPathLossDb: maxPathLossDb(reg, sf),
    };
  });
}
