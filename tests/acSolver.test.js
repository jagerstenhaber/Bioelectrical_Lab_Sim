import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BreadboardModel } from '../js/breadboard.js';
import { analyzeCircuit } from '../js/connectivity.js';
import {
  DEFAULT_BODE_CONFIG,
  createDefaultBodeConfig,
  findCutoffFrequencies,
  solveBodeSweep
} from '../js/sim/acSolver.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PARTS_DIR = path.resolve(__dirname, '../parts');

function loadFullCatalog() {
  const manifest = JSON.parse(fs.readFileSync(path.join(PARTS_DIR, 'manifest.json'), 'utf8'));
  const map = new Map();
  for (const partId of manifest.parts) {
    const def = JSON.parse(fs.readFileSync(path.join(PARTS_DIR, partId, 'part.json'), 'utf8'));
    map.set(partId, def);
  }
  return map;
}

const CATALOG = loadFullCatalog();

function assertApprox(actual, expected, tolerance, label = '') {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label ? `${label}: ` : ''}expected ${expected} ± ${tolerance}, got ${actual}`
  );
}

/**
 * Helper to log-interpolate magnitude/phase at an arbitrary frequency from sweep arrays.
 */
function interpolateAtFreq(freqsHz, values, targetFreqHz) {
  const logTarget = Math.log10(targetFreqHz);
  for (let i = 1; i < freqsHz.length; i++) {
    const f0 = freqsHz[i - 1];
    const f1 = freqsHz[i];
    if (targetFreqHz >= f0 && targetFreqHz <= f1) {
      const t = (logTarget - Math.log10(f0)) / (Math.log10(f1) - Math.log10(f0));
      return values[i - 1] + t * (values[i] - values[i - 1]);
    }
  }
  return null;
}

test('Helper APIs: DEFAULT_BODE_CONFIG, createDefaultBodeConfig, findCutoffFrequencies', () => {
  assert.equal(DEFAULT_BODE_CONFIG.startFreqHz, 10);
  assert.equal(DEFAULT_BODE_CONFIG.stopFreqHz, 100000);
  assert.equal(DEFAULT_BODE_CONFIG.stepsPerDecade, 20);
  assert.equal(DEFAULT_BODE_CONFIG.inputSource, 'AI0');
  assert.equal(DEFAULT_BODE_CONFIG.outputSource, 'AI1');

  const clamped = createDefaultBodeConfig({
    startFreqHz: 0.1,
    stopFreqHz: 5e6,
    stepsPerDecade: 100
  });
  assert.equal(clamped.startFreqHz, 1);
  assert.equal(clamped.stopFreqHz, 1e6);
  assert.equal(clamped.stepsPerDecade, 40);

  const invertedRange = createDefaultBodeConfig({
    startFreqHz: 5000,
    stopFreqHz: 1000
  });
  assert.ok(invertedRange.stopFreqHz > invertedRange.startFreqHz);

  const cutoffs = findCutoffFrequencies([10, 100, 1000, 10000], [-20, -3.0103, 0, -3.0103], 0);
  assert.equal(cutoffs.length, 2);
  assert.equal(cutoffs[0].direction, 'rising');
  assertApprox(cutoffs[0].freqHz, 100, 0.1);
  assert.equal(cutoffs[1].direction, 'falling');
  assertApprox(cutoffs[1].freqHz, 10000, 0.1);
});

test('1. RC Low-Pass Filter (1 kΩ + 100 nF, fc = 1591.5 Hz)', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  // FGEN (ELV_33A) -> e10 (also AI0+ ELV_1A) -> 1k (a10..a14) -> Vout (strip 14, AI1+ ELV_3A) -> 100nF (b14..b18) -> GND (ELV_49A)
  const placedParts = [
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'd10', colorName: 'Green' },
    { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'd14', colorName: 'Blue' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];
  const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

  const res = solveBodeSweep({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires,
    catalogMap: CATALOG,
    bodeConfig: {
      startFreqHz: 10,
      stopFreqHz: 100000,
      stepsPerDecade: 20,
      inputSource: 'AI0',
      outputSource: 'AI1'
    }
  });

  assert.equal(res.valid, true);
  assert.equal(res.powered, true);
  assert.equal(res.freqsHz.length, 81);
  assertApprox(res.passbandGainDb, 0, 0.1, 'RC LPF passbandGainDb');

  const falling = res.cutoffs.find((c) => c.direction === 'falling');
  assert.ok(falling, 'expected falling -3dB cutoff');
  assertApprox(falling.freqHz, 1591.55, 25, 'RC LPF -3dB cutoff');

  const gain15k9 = interpolateAtFreq(res.freqsHz, res.magDb, 15915.5);
  assertApprox(gain15k9, -20.0, 0.6, 'RC LPF gain at 10*fc (~15.9 kHz)');

  const phaseAtFc = interpolateAtFreq(res.freqsHz, res.phaseDeg, 1591.55);
  assertApprox(phaseAtFc, -45.0, 3.0, 'RC LPF phase at fc');
});

test('2. RC High-Pass Filter (100 nF + 1 kΩ, fc = 1591.5 Hz)', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  // FGEN (ELV_33A) -> e10 (AI0+) -> 100nF (a10..a14) -> Vout (strip 14, AI1+) -> 1k (b14..b18) -> GND (ELV_49A)
  const placedParts = [
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'd10', colorName: 'Green' },
    { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'd14', colorName: 'Blue' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];
  const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

  const res = solveBodeSweep({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires,
    catalogMap: CATALOG,
    bodeConfig: {
      startFreqHz: 10,
      stopFreqHz: 100000,
      stepsPerDecade: 20,
      inputSource: 'AI0',
      outputSource: 'AI1'
    }
  });

  assert.equal(res.valid, true);
  assertApprox(res.passbandGainDb, 0, 0.1, 'RC HPF passbandGainDb');

  const rising = res.cutoffs.find((c) => c.direction === 'rising');
  assert.ok(rising, 'expected rising -3dB cutoff');
  assertApprox(rising.freqHz, 1591.55, 25, 'RC HPF -3dB cutoff');

  const phaseAtFc = interpolateAtFreq(res.freqsHz, res.phaseDeg, 1591.55);
  assertApprox(phaseAtFc, 45.0, 3.0, 'RC HPF phase at fc');
});

test('3. Inverting Op-Amp (1 kΩ in, 10 kΩ feedback, ±15 V rails) gives flat +20 dB and |phase| ≈ 180°', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  // Op-amp at e20 (rotation 90):
  //   VCC -> e20, OUT1 -> f20, IN1- -> f21, IN1+ -> f22, GND (V-) -> f23
  const placedParts = [
    { id: 'op1', partId: 'opamp-dual-dip8', anchorHoleId: 'e20', rotation: 90 },
    { id: 'rin', partId: 'resistor-1k-1pct', pinHoles: { P1: 'g15', P2: 'g21' } },
    { id: 'rf', partId: 'resistor-10k-1pct', pinHoles: { P1: 'h21', P2: 'h20' } }
  ];
  const wires = [
    { id: 'w_vcc', holeA: 'ELV_51A', holeB: 'a20', colorName: 'Red' },   // +15V -> VCC
    { id: 'w_vee', holeA: 'ELV_52A', holeB: 'j23', colorName: 'Blue' },  // -15V -> GND (V-)
    { id: 'w_inp', holeA: 'ELV_49A', holeB: 'j22', colorName: 'Black' }, // GND -> IN1+
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'j15', colorName: 'Yellow' },
    { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'i15', colorName: 'Green' },
    { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'j20', colorName: 'Blue' }
  ];

  const res = solveBodeSweep({
    breadboard: bb,
    placedParts,
    wires,
    catalogMap: CATALOG,
    bodeConfig: {
      startFreqHz: 10,
      stopFreqHz: 10000,
      stepsPerDecade: 20,
      inputSource: 'AI0',
      outputSource: 'AI1'
    }
  });

  assert.equal(res.valid, true);
  assert.equal(res.cutoffs.length, 0, 'pure resistive inverting amp (G_n=11, fc≈90.9 kHz) has no cutoff <= 10 kHz');
  for (let i = 0; i < res.freqsHz.length; i++) {
    const f = res.freqsHz[i];
    assertApprox(res.magDb[i], 20.0, 0.2, `inverting amp gain at ${f.toFixed(1)} Hz`);
    if (f <= 1000) {
      assertApprox(
        Math.abs(res.phaseDeg[i]),
        180.0,
        2.0,
        `inverting amp |phase| at ${f.toFixed(1)} Hz`
      );
    }
  }
  // At 10 kHz with 1 MHz GBW and noise gain G_n = 11 (fc ≈ 90.9 kHz), phase lags ~6.3° from 180°
  const phaseAt10k = Math.abs(res.phaseDeg[res.phaseDeg.length - 1]);
  assertApprox(phaseAt10k, 180 - Math.atan(10000 / (1e6 / 11)) * (180 / Math.PI), 1.0, '10 kHz GBW phase lag');
});

test('4. Active Inverting RC Low-Pass Filter (1 kΩ in, 10 kΩ || 100 nF feedback -> 20 dB DC gain, fc = 159.15 Hz)', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  const placedParts = [
    { id: 'op1', partId: 'opamp-dual-dip8', anchorHoleId: 'e20', rotation: 90 },
    { id: 'rin', partId: 'resistor-1k-1pct', pinHoles: { P1: 'g15', P2: 'g21' } },
    { id: 'rf', partId: 'resistor-10k-1pct', pinHoles: { P1: 'h21', P2: 'h20' } },
    { id: 'cf', partId: 'cap-100nf', pinHoles: { P1: 'i21', P2: 'i20' } }
  ];
  const wires = [
    { id: 'w_vcc', holeA: 'ELV_51A', holeB: 'a20', colorName: 'Red' },
    { id: 'w_vee', holeA: 'ELV_52A', holeB: 'j23', colorName: 'Blue' },
    { id: 'w_inp', holeA: 'ELV_49A', holeB: 'j22', colorName: 'Black' },
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'j15', colorName: 'Yellow' },
    { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'i15', colorName: 'Green' },
    { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'j20', colorName: 'Blue' }
  ];

  const res = solveBodeSweep({
    breadboard: bb,
    placedParts,
    wires,
    catalogMap: CATALOG,
    bodeConfig: {
      startFreqHz: 1,
      stopFreqHz: 10000,
      stepsPerDecade: 20,
      inputSource: 'AI0',
      outputSource: 'AI1'
    }
  });

  assert.equal(res.valid, true);
  assertApprox(res.passbandGainDb, 20.0, 0.2, 'Active LPF passband gain');

  const falling = res.cutoffs.find((c) => c.direction === 'falling');
  assert.ok(falling, 'expected falling -3dB cutoff');
  assertApprox(falling.freqHz, 159.15, 8.0, 'Active LPF -3dB cutoff');
});

test('5. Power OFF and Unwired Output return { valid: false } with student-friendly reason', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  const placedParts = [
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } }
  ];
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'd10', colorName: 'Green' },
    { id: 'w_gnd', holeA: 'e14', holeB: 'ELV_49A', colorName: 'Black' }
    // AI1 intentionally left unwired
  ];

  // 5a. Power OFF
  const offRes = solveBodeSweep({
    breadboard: bb,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig: { powered: false }
  });
  assert.equal(offRes.valid, false);
  assert.equal(offRes.powered, false);
  assert.ok(typeof offRes.reason === 'string' && offRes.reason.toLowerCase().includes('power'));

  // 5b. Unwired AI1 output
  const unwiredOutRes = solveBodeSweep({
    breadboard: bb,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig: { powered: true },
    bodeConfig: { inputSource: 'AI0', outputSource: 'AI1' }
  });
  assert.equal(unwiredOutRes.valid, false);
  assert.equal(unwiredOutRes.powered, true);
  assert.ok(
    typeof unwiredOutRes.reason === 'string' && unwiredOutRes.reason.includes('AI 1+'),
    `expected AI 1+ mention in reason, got: ${unwiredOutRes.reason}`
  );

  // 5c. Missing FGEN stimulus
  const noFgenRes = solveBodeSweep({
    breadboard: bb,
    placedParts,
    wires: [{ id: 'w_gnd', holeA: 'e14', holeB: 'ELV_49A', colorName: 'Black' }],
    catalogMap: CATALOG,
    simConfig: { powered: true }
  });
  assert.equal(noFgenRes.valid, false);
  assert.ok(typeof noFgenRes.reason === 'string' && noFgenRes.reason.includes('FGEN'));
});

test('6. Performance check: 81-point Bode sweep completes in < 80 ms', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  const placedParts = [
    { id: 'op1', partId: 'opamp-dual-dip8', anchorHoleId: 'e20', rotation: 90 },
    { id: 'rin', partId: 'resistor-1k-1pct', pinHoles: { P1: 'g15', P2: 'g21' } },
    { id: 'rf', partId: 'resistor-10k-1pct', pinHoles: { P1: 'h21', P2: 'h20' } },
    { id: 'cf', partId: 'cap-100nf', pinHoles: { P1: 'i21', P2: 'i20' } }
  ];
  const wires = [
    { id: 'w_vcc', holeA: 'ELV_51A', holeB: 'a20', colorName: 'Red' },
    { id: 'w_vee', holeA: 'ELV_52A', holeB: 'j23', colorName: 'Blue' },
    { id: 'w_inp', holeA: 'ELV_49A', holeB: 'j22', colorName: 'Black' },
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'j15', colorName: 'Yellow' },
    { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'i15', colorName: 'Green' },
    { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'j20', colorName: 'Blue' }
  ];
  const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

  // Warm up JIT once
  solveBodeSweep({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires,
    catalogMap: CATALOG,
    bodeConfig: { startFreqHz: 10, stopFreqHz: 100000, stepsPerDecade: 20 }
  });

  const t0 = performance.now();
  const res = solveBodeSweep({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires,
    catalogMap: CATALOG,
    bodeConfig: { startFreqHz: 10, stopFreqHz: 100000, stepsPerDecade: 20 }
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(res.valid, true);
  assert.equal(res.freqsHz.length, 81);
  assert.ok(elapsedMs < 80, `81-point sweep took ${elapsedMs.toFixed(2)} ms (expected < 80 ms)`);
});

test('7. solveBodeSweep stamps EMG electrode impedances cleanly when emgMode is enabled alongside a filter', () => {
  const bb = new BreadboardModel({ elvisMode: true, emgMode: true });
  // FGEN (ELV_33A, AI0+ ELV_1A) -> 100nF (a10..a14) -> Vout (strip 14, AI1+ ELV_3A) -> EMG_RED1 (5 kΩ to EMG_BLK -> GND)
  // Also connect EMG_RED2 to strip 16 -> 1k -> GND so all EMG nodes participate in the MNA sweep cleanly
  const placedParts = [
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'r_load', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a16', P2: 'a18' } }
  ];
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'd10', colorName: 'Green' },
    { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'd14', colorName: 'Blue' },
    { id: 'w_emg_r1', holeA: 'EMG_RED1_A', holeB: 'e14', colorName: 'Red' },
    { id: 'w_emg_r2', holeA: 'EMG_RED2_A', holeB: 'e16', colorName: 'Red' },
    { id: 'w_emg_blk', holeA: 'EMG_BLK_A', holeB: 'ELV_49A', colorName: 'Black' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49B', colorName: 'Black' }
  ];
  const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

  const res = solveBodeSweep({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig: {
      powered: true,
      emg: { flexEffort: 0.5, burstMode: 'continuous', humMvpp: 0, electrodeMismatch: 0.05 }
    },
    bodeConfig: {
      startFreqHz: 10,
      stopFreqHz: 100000,
      stepsPerDecade: 20,
      inputSource: 'AI0',
      outputSource: 'AI1'
    }
  });

  assert.equal(res.valid, true, `Expected valid Bode sweep with emgMode, got reason: ${res.reason}`);
  assert.equal(res.freqsHz.length, 81);
  assertApprox(res.passbandGainDb, 0, 0.2, 'EMG HPF passbandGainDb');

  // fc = 1 / (2 * pi * 5000 Ω * 100 nF) ≈ 318.31 Hz (since EMG_RED1 impedance is 5 kΩ to BLK/GND)
  const rising = res.cutoffs.find((c) => c.direction === 'rising');
  assert.ok(rising, 'expected rising -3dB cutoff shaped by 5 kΩ EMG electrode impedance');
  assertApprox(rising.freqHz, 318.31, 15, 'EMG HPF -3dB cutoff via 5 kΩ electrode impedance');
});

test('8. Dual Op-Amp GBW (1 MHz) closed-loop -3 dB roll-off scales inversely with noise gain', () => {
  const runNonInvertingBode = (rfPartId, stopFreqHz) => {
    const bb = new BreadboardModel({ elvisMode: true });
    // Op-amp at e20 (rot=90): VCC=e20, OUT1=f20, IN1-=f21, IN1+=f22, GND=f23
    const placedParts = [
      { id: 'op1', partId: 'opamp-dual-dip8', anchorHoleId: 'e20', rotation: 90 },
      { id: 'rf', partId: rfPartId, pinHoles: { P1: 'g20', P2: 'g21' } },
      { id: 'rg', partId: 'resistor-1k-1pct', pinHoles: { P1: 'h21', P2: 'h30' } }
    ];
    const wires = [
      { id: 'w_vcc', holeA: 'ELV_51A', holeB: 'a20', colorName: 'Red' },
      { id: 'w_vee', holeA: 'ELV_52A', holeB: 'j23', colorName: 'Blue' },
      { id: 'w_gnd', holeA: 'ELV_49A', holeB: 'j30', colorName: 'Black' },
      { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'j22', colorName: 'Yellow' },
      { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'i22', colorName: 'Green' },
      { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'j20', colorName: 'Blue' }
    ];
    return solveBodeSweep({
      breadboard: bb,
      placedParts,
      wires,
      catalogMap: CATALOG,
      bodeConfig: {
        startFreqHz: 100,
        stopFreqHz,
        stepsPerDecade: 30,
        inputSource: 'AI0',
        outputSource: 'AI1'
      }
    });
  };

  // 8a. Non-inverting G = 1 + 10k/1k = 11 (+20.83 dB) -> fc = 1 MHz / 11 ≈ 90.91 kHz
  const resG11 = runNonInvertingBode('resistor-10k-1pct', 1e6);
  assert.equal(resG11.valid, true);
  assertApprox(resG11.passbandGainDb, 20 * Math.log10(11), 0.15, 'Non-inv G=11 passband gain');
  const fcG11 = resG11.cutoffs.find((c) => c.direction === 'falling');
  assert.ok(fcG11, 'expected falling -3dB cutoff for G=11');
  assertApprox(fcG11.freqHz, 1e6 / 11, 2500, 'Non-inv G=11 -3dB cutoff (~90.9 kHz)');
  assertApprox(
    interpolateAtFreq(resG11.freqsHz, resG11.phaseDeg, fcG11.freqHz),
    -45.0,
    3.0,
    'Non-inv G=11 phase at -3dB cutoff'
  );

  // 8b. Non-inverting G = 1 + 100k/1k = 101 (+40.09 dB) -> fc = 1 MHz / 101 ≈ 9.90 kHz
  const resG101 = runNonInvertingBode('resistor-100k-1pct', 1e6);
  assert.equal(resG101.valid, true);
  assertApprox(resG101.passbandGainDb, 20 * Math.log10(101), 0.15, 'Non-inv G=101 passband gain');
  const fcG101 = resG101.cutoffs.find((c) => c.direction === 'falling');
  assert.ok(fcG101, 'expected falling -3dB cutoff for G=101');
  assertApprox(fcG101.freqHz, 1e6 / 101, 300, 'Non-inv G=101 -3dB cutoff (~9.90 kHz)');
  assertApprox(
    interpolateAtFreq(resG101.freqsHz, resG101.phaseDeg, fcG101.freqHz),
    -45.0,
    3.0,
    'Non-inv G=101 phase at -3dB cutoff'
  );

  // Constant GBW product check: 11 * fc(G=11) ≈ 101 * fc(G=101) ≈ 1 MHz
  assertApprox(11 * fcG11.freqHz, 1e6, 30000, 'GBW product at G=11');
  assertApprox(101 * fcG101.freqHz, 1e6, 30000, 'GBW product at G=101');
  assert.ok(fcG11.freqHz > fcG101.freqHz * 8, 'Higher gain must yield proportionally lower bandwidth');

  // 8c. Inverting G = -100 (100k / 1k, noise gain G_n = 101) -> fc = 1 MHz / 101 ≈ 9.90 kHz
  const bbInv = new BreadboardModel({ elvisMode: true });
  const invParts = [
    { id: 'op1', partId: 'opamp-dual-dip8', anchorHoleId: 'e20', rotation: 90 },
    { id: 'rin', partId: 'resistor-1k-1pct', pinHoles: { P1: 'g15', P2: 'g21' } },
    { id: 'rf', partId: 'resistor-100k-1pct', pinHoles: { P1: 'h21', P2: 'h20' } }
  ];
  const invWires = [
    { id: 'w_vcc', holeA: 'ELV_51A', holeB: 'a20', colorName: 'Red' },
    { id: 'w_vee', holeA: 'ELV_52A', holeB: 'j23', colorName: 'Blue' },
    { id: 'w_inp', holeA: 'ELV_49A', holeB: 'j22', colorName: 'Black' },
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'j15', colorName: 'Yellow' },
    { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'i15', colorName: 'Green' },
    { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'j20', colorName: 'Blue' }
  ];
  const resInv100 = solveBodeSweep({
    breadboard: bbInv,
    placedParts: invParts,
    wires: invWires,
    catalogMap: CATALOG,
    bodeConfig: {
      startFreqHz: 100,
      stopFreqHz: 500000,
      stepsPerDecade: 30,
      inputSource: 'AI0',
      outputSource: 'AI1'
    }
  });
  assert.equal(resInv100.valid, true);
  assertApprox(resInv100.passbandGainDb, 40.0, 0.2, 'Inv G=-100 passband gain');
  const fcInv100 = resInv100.cutoffs.find((c) => c.direction === 'falling');
  assert.ok(fcInv100, 'expected falling -3dB cutoff for inverting G=-100');
  assertApprox(fcInv100.freqHz, 1e6 / 101, 350, 'Inv G=-100 -3dB cutoff governed by noise gain 101');
});

test('9. solveBodeSweep exposes cutoffHz, mutes saturated op-amp AC gain, and rolls off AD620 at high gain', () => {
  // 9a. RC LPF exposes top-level cutoffHz matching cutoffs[0].freqHz
  {
    const bb = new BreadboardModel({ elvisMode: true });
    const placedParts = [
      { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
      { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'b14', P2: 'b18' } }
    ];
    const wires = [
      { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
      { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'd10', colorName: 'Green' },
      { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'd14', colorName: 'Blue' },
      { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
    ];
    const res = solveBodeSweep({
      breadboard: bb,
      placedParts,
      wires,
      catalogMap: CATALOG,
      bodeConfig: { startFreqHz: 100, stopFreqHz: 20000, stepsPerDecade: 20, inputSource: 'AI0', outputSource: 'AI1' }
    });
    assert.equal(res.valid, true);
    assert.ok(Number.isFinite(res.cutoffHz));
    assert.equal(res.cutoffHz, res.cutoffs[0].freqHz);
    assertApprox(res.cutoffHz, 1591.5, 60, 'top-level cutoffHz');
  }

  // 9b. Saturated op-amp (DC input +5 V slamming non-inv G=11 to +14.5 V rail) has ~0 small-signal AC gain
  {
    const bb = new BreadboardModel({ elvisMode: true });
    const placedParts = [
      { id: 'op1', partId: 'opamp-dual-dip8', anchorHoleId: 'e20', rotation: 90 },
      { id: 'rf', partId: 'resistor-10k-1pct', pinHoles: { P1: 'g20', P2: 'g21' } },
      { id: 'rg', partId: 'resistor-1k-1pct', pinHoles: { P1: 'h21', P2: 'h30' } }
    ];
    const wires = [
      { id: 'w_vcc', holeA: 'ELV_51A', holeB: 'a20', colorName: 'Red' },
      { id: 'w_vee', holeA: 'ELV_52A', holeB: 'j23', colorName: 'Blue' },
      { id: 'w_gnd', holeA: 'ELV_49A', holeB: 'j30', colorName: 'Black' },
      { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'j22', colorName: 'Yellow' },
      { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'i22', colorName: 'Green' },
      { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'j20', colorName: 'Blue' }
    ];
    const resSat = solveBodeSweep({
      breadboard: bb,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig: {
        powered: true,
        fgen: { enabled: true, waveform: 'sine', frequencyHz: 1000, amplitudeVpp: 0.2, dcOffsetV: 5.0 }
      },
      bodeConfig: { startFreqHz: 100, stopFreqHz: 10000, stepsPerDecade: 10, inputSource: 'AI0', outputSource: 'AI1' }
    });
    assert.equal(resSat.valid, true);
    assert.ok(
      resSat.passbandGainDb < -40,
      `Expected rail-saturated op-amp AC gain < -40 dB, got ${resSat.passbandGainDb.toFixed(2)} dB`
    );
  }

  // 9c. AD620 GBW (12 MHz): with RG = 49.4 Ω -> G = 1001 (+60 dB) -> f_-3dB ≈ 12 kHz
  {
    const bb = new BreadboardModel({ elvisMode: true });
    const adCatalog = new Map(CATALOG);
    adCatalog.set('res-rg-494', { ...CATALOG.get('resistor-100-1pct'), id: 'res-rg-494', value: 49.4 });
    const placedParts = [
      { id: 'ia1', partId: 'inamp-ad620', anchorHoleId: 'e28', rotation: 90 },
      { id: 'rg1', partId: 'res-rg-494', pinHoles: { P1: 'a28', P2: 'j28' } }
    ];
    const wires = [
      { id: 'w_vsp', holeA: 'ELV_51A', holeB: 'a29', colorName: 'Red' },
      { id: 'w_vsn', holeA: 'ELV_52A', holeB: 'j31', colorName: 'Blue' },
      { id: 'w_ref', holeA: 'ELV_49A', holeB: 'a31', colorName: 'Black' },
      { id: 'w_inn', holeA: 'ELV_49B', holeB: 'j29', colorName: 'Black' },
      { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'j30', colorName: 'Yellow' },
      { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'i30', colorName: 'Green' },
      { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'a30', colorName: 'Blue' }
    ];
    const resIa = solveBodeSweep({
      breadboard: bb,
      placedParts,
      wires,
      catalogMap: adCatalog,
      bodeConfig: { startFreqHz: 100, stopFreqHz: 200000, stepsPerDecade: 30, inputSource: 'AI0', outputSource: 'AI1' }
    });
    assert.equal(resIa.valid, true);
    assertApprox(resIa.passbandGainDb, 20 * Math.log10(1001), 0.2, 'AD620 G=1001 passband gain');
    const fcIa = resIa.cutoffs.find((c) => c.direction === 'falling');
    assert.ok(fcIa, 'expected falling -3dB cutoff for AD620 G=1001');
    assertApprox(fcIa.freqHz, 12e6 / 1001, 500, 'AD620 G=1001 GBW cutoff ~12 kHz');
  }
});

test('10. Bode Analyzer exposes AI 0-AI 7 and solveBodeSweep resolves AI 2-AI 7 single-ended, differential, and error cases', async () => {
  const { ELVIS_AI_CHANNELS } = await import('../js/sim/circuitElements.js');
  const { BODE_INPUT_SOURCES, BODE_OUTPUT_SOURCES } = await import('../js/ui/bodePanel.js');

  const expectedAi = Array.from({ length: 8 }, (_, i) => ({
    value: `AI${i}`,
    label: `ELVIS AI ${i}`
  }));
  assert.deepEqual(
    BODE_INPUT_SOURCES.map((s) => ({ value: s.value, label: s.label })),
    [...expectedAi, { value: 'FGEN', label: 'ELVIS FGEN' }, { value: 'PROBE', label: 'Board Probe' }]
  );
  assert.deepEqual(
    BODE_OUTPUT_SOURCES.map((s) => ({ value: s.value, label: s.label })),
    [...expectedAi, { value: 'PROBE', label: 'Board Probe' }]
  );

  for (let i = 0; i <= 7; i += 1) {
    const src = `AI${i}`;
    const cfg = createDefaultBodeConfig({ inputSource: src, outputSource: src });
    assert.equal(cfg.inputSource, src);
    assert.equal(cfg.outputSource, src);
  }
  const invalid = createDefaultBodeConfig({ inputSource: 'AI8', outputSource: 'AI9' });
  assert.equal(invalid.inputSource, 'AI0');
  assert.equal(invalid.outputSource, 'AI1');

  const bb = new BreadboardModel({ elvisMode: true });
  const placedParts = [
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const baseWires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];

  // 10a. RC LPF using AI2..AI7 as input/output pairs across non-A columns
  for (let i = 2; i <= 7; i += 1) {
    const inCh = ELVIS_AI_CHANNELS[i];
    const outIdx = i === 7 ? 2 : i + 1;
    const outCh = ELVIS_AI_CHANNELS[outIdx];
    const wires = [
      ...baseWires,
      { id: `w_in_${i}`, holeA: `ELV_${inCh.posRow}B`, holeB: 'd10', colorName: 'Green' },
      { id: `w_out_${outIdx}`, holeA: `ELV_${outCh.posRow}D`, holeB: 'd14', colorName: 'Blue' }
    ];
    const res = solveBodeSweep({
      breadboard: bb,
      placedParts,
      wires,
      catalogMap: CATALOG,
      bodeConfig: {
        startFreqHz: 10,
        stopFreqHz: 100000,
        stepsPerDecade: 20,
        inputSource: inCh.id,
        outputSource: outCh.id
      }
    });
    assert.equal(res.valid, true, `Expected valid Bode sweep for ${inCh.id} -> ${outCh.id}, got ${res.reason}`);
    assertApprox(res.passbandGainDb, 0, 0.15, `${inCh.id} -> ${outCh.id} passband`);
    const falling = res.cutoffs.find((c) => c.direction === 'falling');
    assert.ok(falling, `Expected falling -3dB cutoff for ${inCh.id} -> ${outCh.id}`);
    assertApprox(falling.freqHz, 1591.55, 30, `${inCh.id} -> ${outCh.id} fc`);
    const phaseAtFc = interpolateAtFreq(res.freqsHz, res.phaseDeg, 1591.55);
    assertApprox(phaseAtFc, -45.0, 3.0, `${inCh.id} -> ${outCh.id} phase at fc`);
  }

  // 10b. Differential Bode output across R1 using AI4+ (Vin) and AI4- (Vout) yields high-pass response
  {
    const wires = [
      ...baseWires,
      { id: 'w_ai4p', holeA: 'ELV_9B', holeB: 'c10', colorName: 'Green' },
      { id: 'w_ai4n', holeA: 'ELV_10C', holeB: 'c14', colorName: 'Blue' }
    ];
    const res = solveBodeSweep({
      breadboard: bb,
      placedParts,
      wires,
      catalogMap: CATALOG,
      bodeConfig: {
        startFreqHz: 10,
        stopFreqHz: 100000,
        stepsPerDecade: 20,
        inputSource: 'FGEN',
        outputSource: 'AI4'
      }
    });
    assert.equal(res.valid, true, `Expected valid differential AI4 sweep, got ${res.reason}`);
    assertApprox(res.passbandGainDb, 0, 0.15, 'Differential AI4 HPF passband');
    const rising = res.cutoffs.find((c) => c.direction === 'rising');
    assert.ok(rising, 'Expected rising -3dB cutoff for differential AI4 across R1');
    assertApprox(rising.freqHz, 1591.55, 30, 'Differential AI4 HPF fc');
  }

  // 10c. Error diagnostics: non-ELVIS mode, unwired AI6+, floating AI5-
  {
    const bbNoElvis = new BreadboardModel({ elvisMode: false });
    const resNoElvis = solveBodeSweep({
      breadboard: bbNoElvis,
      placedParts,
      wires: [],
      catalogMap: CATALOG,
      simConfig: { powered: true, fgen: { enabled: true, probeHole: 'a10' } },
      bodeConfig: { inputSource: 'AI2', outputSource: 'PROBE', outputProbeHole: 'a14' }
    });
    assert.equal(resNoElvis.valid, false);
    assert.match(resNoElvis.reason, /NI ELVIS II mode/);
  }
  {
    const resUnwired = solveBodeSweep({
      breadboard: bb,
      placedParts,
      wires: baseWires,
      catalogMap: CATALOG,
      bodeConfig: { inputSource: 'FGEN', outputSource: 'AI6' }
    });
    assert.equal(resUnwired.valid, false);
    assert.match(resUnwired.reason, /AI 6\+/);
  }
  {
    const wires = [
      ...baseWires,
      { id: 'w_ai5p', holeA: 'ELV_11A', holeB: 'c10', colorName: 'Green' },
      { id: 'w_ai5n', holeA: 'ELV_12A', holeB: 'a55', colorName: 'Blue' }
    ];
    const resFloatNeg = solveBodeSweep({
      breadboard: bb,
      placedParts,
      wires,
      catalogMap: CATALOG,
      bodeConfig: { inputSource: 'FGEN', outputSource: 'AI5' }
    });
    assert.equal(resFloatNeg.valid, false);
    assert.match(resFloatNeg.reason, /AI 5-.*floating/i);
  }
});




