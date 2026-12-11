/**
 * `npm run tracker-airtime` — stampa le tabelle di airtime/duty-cycle del Tracker Mode
 * (tabelle riportate in `docs/scenario-simulation.md` §21). Nessun input: i parametri sono
 * quelli della specifica (`docs/beacon.md`).
 */
import { EU868_G1, EU868_G3, SPREADING_FACTORS, type RegulatoryProfile } from "./model.js";
import {
  alohaSuccessProbability,
  compactWireFormat,
  jsonWireFormat,
  trackerTable,
  updateAirtimeS,
  type TrackerWireFormat,
} from "./tracker.js";

const SOS_RESERVE_SHARE = 0.5; // quota di duty-cycle riservata all'SOS (parametro di progetto, da tarare)
const trackerShare = 1 - SOS_RESERVE_SHARE;

const fmt = (n: number, d = 2) => n.toFixed(d).replace(".", ",");
const pct = (x: number) => `${fmt(x * 100, x < 0.001 ? 3 : 2)}%`;
const secs = (s: number) => (s >= 10 ? fmt(s, 0) : fmt(s, 2));

const formats: TrackerWireFormat[] = [jsonWireFormat(), compactWireFormat(8), compactWireFormat(1)];
const out: string[] = [];

out.push("### Formati sul filo\n");
out.push("| Formato | Byte del messaggio | Frame radio (byte) |");
out.push("|---|---:|---|");
for (const f of formats) out.push(`| ${f.name} | ${f.messageBytes} | ${f.frames.join(" + ")} |`);

function tableFor(f: TrackerWireFormat, reg: RegulatoryProfile) {
  out.push(`\n### ${f.name} — ${reg.name} (riserva SOS ${SOS_RESERVE_SHARE * 100}%, quota Tracker ${trackerShare * 100}% del duty-cycle)\n`);
  out.push("| SF | Airtime/aggiornamento (s) | Duty a 5 min | Entra a 5 min? | Intervallo minimo (s) | Perdita di percorso max (dB) |");
  out.push("|---:|---:|---:|:---:|---:|---:|");
  for (const r of trackerTable(f, reg, trackerShare)) {
    out.push(`| ${r.sf} | ${fmt(r.airtimeS, 3)} | ${pct(r.dutyAt5min)} | ${r.fitsAt5min ? "sì" : "**NO**"} | ${secs(r.minIntervalS)} | ${fmt(r.maxPathLossDb, 1)} |`);
  }
}
for (const f of formats) tableFor(f, EU868_G1);
tableFor(formats[0], EU868_G3);
tableFor(formats[1], EU868_G3);

out.push("\n### Modalità «spostamenti veloci»: intervallo più corto che entra nella quota Tracker (EU868 g1, formato compatto +8 B)\n");
out.push("| SF | Intervallo minimo con riserva SOS 50% (s) | Con riserva SOS 30% (s) | Con tutto il duty-cycle (s) |");
out.push("|---:|---:|---:|---:|");
for (const sf of SPREADING_FACTORS) {
  const a = updateAirtimeS(formats[1], sf);
  out.push(`| ${sf} | ${secs(a / (EU868_G1.dutyCycle * 0.5))} | ${secs(a / (EU868_G1.dutyCycle * 0.7))} | ${secs(a / EU868_G1.dutyCycle)} |`);
}

out.push("\n### Contesa del canale: probabilità che un aggiornamento NON collida (ALOHA puro, un canale, un SF, formato compatto +8 B, intervallo 5 min)\n");
out.push("| Tracker nella stessa area | SF7 | SF9 | SF12 |");
out.push("|---:|---:|---:|---:|");
for (const n of [5, 20, 50, 100]) {
  const cells = ([7, 9, 12] as const).map((sf) => pct(alohaSuccessProbability(n, updateAirtimeS(formats[1], sf), 300)));
  out.push(`| ${n} | ${cells.join(" | ")} |`);
}
out.push("\nStessa tabella con intervallo di 60 s (modalità veloce):\n");
out.push("| Tracker nella stessa area | SF7 | SF9 | SF12 |");
out.push("|---:|---:|---:|---:|");
for (const n of [5, 20, 50, 100]) {
  const cells = ([7, 9, 12] as const).map((sf) => pct(alohaSuccessProbability(n, updateAirtimeS(formats[1], sf), 60)));
  out.push(`| ${n} | ${cells.join(" | ")} |`);
}

console.log(out.join("\n"));
