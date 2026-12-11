import { describe, expect, it } from "vitest";
import { DEFAULT_MTU as MTU_127, RADIO_HEADER_BYTES as HDR_127 } from "../../node/src/transports/lora-serial.js";
import { DEFAULT_MTU as MTU_1262, RADIO_HEADER_BYTES as HDR_1262 } from "../../node/src/transports/lora-serial-sx1262.js";
import { EU868_G1, EU868_G3, SPREADING_FACTORS } from "../../tools/scenario-model/model.js";
import {
  DRIVER_MTU_BYTES,
  DRIVER_RADIO_HEADER_BYTES,
  alohaSuccessProbability,
  compactWireFormat,
  dutyFraction,
  fragmentFrames,
  jsonWireFormat,
  maxPathLossDb,
  minIntervalS,
  trackerTable,
  updateAirtimeS,
  updatesPerHour,
} from "../../tools/scenario-model/tracker.js";

describe("tracker airtime model", () => {
  it("fragments like the LoRa drivers (MTU 200, 8-byte radio header)", () => {
    expect(fragmentFrames(1)).toEqual([9]);
    expect(fragmentFrames(192)).toEqual([200]);
    expect(fragmentFrames(193)).toEqual([200, 9]);
    expect(fragmentFrames(258)).toEqual([200, 74]);
  });

  it("takes MTU and radio header from the real drivers, and both LoRa serial drivers agree", () => {
    expect(DRIVER_MTU_BYTES).toBe(MTU_1262);
    expect(DRIVER_RADIO_HEADER_BYTES).toBe(HDR_1262);
    expect(MTU_127).toBe(MTU_1262);
    expect(HDR_127).toBe(HDR_1262);
  });

  it("measures the real JSON Packet: 33 bytes of data become two radio frames", () => {
    const json = jsonWireFormat();
    expect(json.messageBytes).toBeGreaterThan(200); // the finding that motivated this step
    expect(json.frames).toHaveLength(2);
    expect(json.frames.reduce((a, b) => a + b, 0)).toBe(json.messageBytes + 2 * 8);
  });

  it("compact formats are a single frame", () => {
    expect(compactWireFormat(8).frames).toEqual([41]);
    expect(compactWireFormat(1).frames).toEqual([34]);
  });

  it("airtime grows with SF, and the compact frame is always cheaper than the JSON packet", () => {
    const json = jsonWireFormat();
    const compact = compactWireFormat();
    let prevJson = 0;
    let prevCompact = 0;
    for (const sf of SPREADING_FACTORS) {
      const j = updateAirtimeS(json, sf);
      const c = updateAirtimeS(compact, sf);
      expect(j).toBeGreaterThan(prevJson);
      expect(c).toBeGreaterThan(prevCompact);
      expect(j / c).toBeGreaterThan(4.5); // documented as "about 5x" in docs/scenario-simulation.md §21
      expect(j / c).toBeLessThan(5.5);
      prevJson = j;
      prevCompact = c;
    }
  });

  it("JSON never fits a 5-minute cadence at SF12 on g1 even with the whole 1% budget; compact does", () => {
    const sf12Json = updateAirtimeS(jsonWireFormat(), 12);
    const sf12Compact = updateAirtimeS(compactWireFormat(), 12);
    expect(dutyFraction(sf12Json, 300)).toBeGreaterThan(EU868_G1.dutyCycle);
    expect(dutyFraction(sf12Compact, 300)).toBeLessThan(EU868_G1.dutyCycle);
  });

  it("with a 50% SOS reserve the compact frame fits 5 minutes up to SF11 on g1, but not SF12", () => {
    const rows = trackerTable(compactWireFormat(), EU868_G1, 0.5);
    for (const r of rows) expect(r.fitsAt5min, `SF${r.sf}`).toBe(r.sf <= 11);
  });

  it("the numbers quoted in docs/scenario-simulation.md §21 still hold", () => {
    const g1 = (share: number, sf: number) => minIntervalS(updateAirtimeS(compactWireFormat(), sf as 7), EU868_G1, share);
    expect(Math.round(g1(0.5, 12))).toBe(428); // SF12, 50% reserve
    expect(Math.round(g1(0.7, 12))).toBe(305); // SF12, 30% reserve: still just above 300 s
    expect(Math.round(g1(1, 12))).toBe(214);
    expect(Math.round(g1(0.5, 7))).toBe(17);
    expect(Math.round(g1(0.5, 9))).toBe(58);
    expect(Math.round(g1(0.5, 10))).toBe(107);
    // JSON with a 50% reserve fits 5 minutes only up to SF9
    for (const r of trackerTable(jsonWireFormat(), EU868_G1, 0.5)) expect(r.fitsAt5min, `SF${r.sf}`).toBe(r.sf <= 9);
    // contention figures quoted in §21
    const a12 = updateAirtimeS(compactWireFormat(), 12);
    expect(alohaSuccessProbability(50, a12, 300)).toBeCloseTo(0.497, 2);
    expect(alohaSuccessProbability(20, a12, 60)).toBeCloseTo(0.258, 2);
    expect(alohaSuccessProbability(50, a12, 60)).toBeCloseTo(0.030, 2);
  });

  it("g3 (10% duty) has room for every SF at 5 minutes in the compact format", () => {
    for (const r of trackerTable(compactWireFormat(), EU868_G3, 0.5)) expect(r.fitsAt5min).toBe(true);
  });

  it("minimum interval and updates/hour are consistent with the budget", () => {
    for (const sf of SPREADING_FACTORS) {
      const a = updateAirtimeS(compactWireFormat(), sf);
      const interval = minIntervalS(a, EU868_G1, 0.5);
      expect(dutyFraction(a, interval)).toBeCloseTo(EU868_G1.dutyCycle * 0.5, 10);
      expect(updatesPerHour(a, EU868_G1, 0.5) * a).toBeLessThanOrEqual(EU868_G1.dutyCycle * 0.5 * 3600 + 1e-9);
    }
    expect(minIntervalS(1, EU868_G1, 0)).toBe(Infinity);
  });

  it("link budget rises with SF (the price of dropping SF is range)", () => {
    expect(maxPathLossDb(EU868_G1, 7)).toBe(138);
    expect(maxPathLossDb(EU868_G1, 12)).toBe(151);
    for (let i = 1; i < SPREADING_FACTORS.length; i++) {
      expect(maxPathLossDb(EU868_G1, SPREADING_FACTORS[i])).toBeGreaterThan(maxPathLossDb(EU868_G1, SPREADING_FACTORS[i - 1]));
    }
  });

  it("ALOHA: a lone tracker never collides; more devices, longer airtime or shorter intervals only make it worse", () => {
    expect(alohaSuccessProbability(1, 2, 60)).toBe(1);
    expect(alohaSuccessProbability(0, 2, 60)).toBe(1);
    expect(alohaSuccessProbability(50, 0.1, 300)).toBeGreaterThan(alohaSuccessProbability(100, 0.1, 300));
    expect(alohaSuccessProbability(50, 0.1, 300)).toBeGreaterThan(alohaSuccessProbability(50, 2, 300));
    expect(alohaSuccessProbability(50, 0.1, 300)).toBeGreaterThan(alohaSuccessProbability(50, 0.1, 60));
  });
});
