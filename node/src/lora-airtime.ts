/**
 * Time-on-air LoRa (secondi) — formula pubblica Semtech (AN1200.13 / datasheet SX126x). Copia di
 * `tools/scenario-model/model.ts`'s `loraTimeOnAir()` perché `node/src/` non può dipendere da `tools/`
 * (direzione delle dipendenze); un test (`tests/unit/tracker-session.test.ts`) verifica che le due
 * restino identiche su una griglia di SF/byte.
 */
export interface LoraAirtimePhy {
  bandwidthHz: number;
  codingRateDenom: number;
  preambleSymbols: number;
  explicitHeader: boolean;
  crc: boolean;
}

export const DEFAULT_LORA_AIRTIME_PHY: LoraAirtimePhy = { bandwidthHz: 125_000, codingRateDenom: 5, preambleSymbols: 8, explicitHeader: true, crc: true };

export function loraAirtimeS(payloadBytes: number, sf: number, phy: LoraAirtimePhy = DEFAULT_LORA_AIRTIME_PHY): number {
  const tSym = 2 ** sf / phy.bandwidthHz;
  const de = tSym > 0.016 ? 1 : 0; // low data rate optimize, obbligatorio sopra 16 ms/simbolo
  const ih = phy.explicitHeader ? 0 : 1;
  const crc = phy.crc ? 1 : 0;
  const cr = phy.codingRateDenom - 4;
  const num = 8 * payloadBytes - 4 * sf + 28 + 16 * crc - 20 * ih;
  const nPayload = 8 + Math.max(Math.ceil(num / (4 * (sf - 2 * de))) * (cr + 4), 0);
  return (phy.preambleSymbols + 4.25 + nPayload) * tSym;
}
