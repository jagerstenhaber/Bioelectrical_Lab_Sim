import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BreadboardModel } from '../js/breadboard.js';
import { analyzeCircuit } from '../js/connectivity.js';
import {
  DEFAULT_FGEN_CONFIG,
  createDefaultFgenConfig,
  evaluateWaveform,
  getWaveformDcMean,
  computeWaveformMetrics,
  findTriggerIndex
} from '../js/sim/linearAlgebra.js';
import { solveDcCircuit } from '../js/sim/dcSolver.js';
import { solveTransientCircuit } from '../js/sim/transientSolver.js';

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

test('1. Waveform evaluation, computeWaveformMetrics, and findTriggerIndex', () => {
  assert.equal(DEFAULT_FGEN_CONFIG.waveform, 'sine');
  const cfg = createDefaultFgenConfig({ waveform: 'square', dutyCycle: 25, amplitudeVpp: 4.0, dcOffsetV: 1.0 });
  assert.equal(cfg.dutyCycle, 25);

  // Sine waveform at quarter periods
  const sine = { waveform: 'sine', frequencyHz: 100, amplitudeVpp: 2.0, dcOffsetV: 0.5 };
  assertApprox(evaluateWaveform(sine, 0), 0.5, 1e-9, 'sine t=0');
  assertApprox(evaluateWaveform(sine, 0.0025), 1.5, 1e-9, 'sine peak');
  assertApprox(evaluateWaveform(sine, 0.0075), -0.5, 1e-9, 'sine trough');

  // Triangle waveform at quarter periods
  const tri = { waveform: 'triangle', frequencyHz: 100, amplitudeVpp: 4.0, dcOffsetV: 0.0 };
  assertApprox(evaluateWaveform(tri, 0), 0.0, 1e-9, 'tri t=0');
  assertApprox(evaluateWaveform(tri, 0.0025), 2.0, 1e-9, 'tri peak');
  assertApprox(evaluateWaveform(tri, 0.005), 0.0, 1e-6, 'tri mid');
  assertApprox(evaluateWaveform(tri, 0.0075), -2.0, 1e-9, 'tri trough');

  // Square waveform with 25% duty cycle
  const sq = { waveform: 'square', frequencyHz: 100, amplitudeVpp: 2.0, dcOffsetV: 1.0, dutyCycle: 25 };
  assertApprox(evaluateWaveform(sq, 0.001), 2.0, 1e-9, 'square high (<25%)');
  assertApprox(evaluateWaveform(sq, 0.003), 0.0, 1e-9, 'square low (>25%)');
  assertApprox(evaluateWaveform(sq, 0.009), 0.0, 1e-9, 'square low (90%)');

  // Metrics on a 500 Hz, 2 Vpp sine on +2.5 V DC offset over 5 periods (2000 samples)
  const numSamples = 2000;
  const duration = 5 / 500;
  const dt = duration / (numSamples - 1);
  const samples = new Float64Array(numSamples);
  const fgenTest = { waveform: 'sine', frequencyHz: 500, amplitudeVpp: 2.0, dcOffsetV: 2.5 };
  for (let i = 0; i < numSamples; i++) {
    samples[i] = evaluateWaveform(fgenTest, i * dt);
  }
  const metrics = computeWaveformMetrics(samples, dt);
  assertApprox(metrics.vMin, 1.5, 0.01, 'metrics vMin');
  assertApprox(metrics.vMax, 3.5, 0.01, 'metrics vMax');
  assertApprox(metrics.vpp, 2.0, 0.01, 'metrics vpp');
  assertApprox(metrics.vAvg, 2.5, 0.01, 'metrics vAvg');
  assertApprox(metrics.vRmsAc, 1 / Math.sqrt(2), 0.01, 'metrics vRmsAc');
  assertApprox(metrics.vRms, Math.sqrt(2.5 * 2.5 + 0.5), 0.01, 'metrics vRms');
  assertApprox(metrics.freqHz, 500, 1.0, 'metrics freqHz');

  // DC flat signal should return freqHz = null
  const dcSamples = new Float64Array(100).fill(3.3);
  assert.equal(computeWaveformMetrics(dcSamples, 1e-4).freqHz, null);

  // Trigger search: rising & falling crossings around 2.5 V
  const trigRise = findTriggerIndex(samples, { level: 2.5, slope: 'rising' });
  const trigFall = findTriggerIndex(samples, { level: 2.5, slope: 'falling' });
  assert.ok(trigRise > 0, 'rising trigger found');
  assert.ok(trigFall > 0, 'falling trigger found');
  assert.ok(samples[trigRise] >= 2.5 && samples[trigRise - 1] < 2.5, 'rising trigger edge');
  assert.ok(samples[trigFall] <= 2.5 && samples[trigFall - 1] > 2.5, 'falling trigger edge');
  assert.equal(findTriggerIndex(samples, { level: 10.0, slope: 'rising' }), -1);
});

test('2. RC Low-Pass Filter (1 kΩ + 100 nF, fc = 1591.5 Hz) frequency roll-off', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  // FGEN (ELV_33A) -> 1k (a10..a14) -> Vout (strip 14) -> 100nF (b14..b18) -> GND (ELV_49A)
  const placedParts = [
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];
  const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

  const runAtFreq = (frequencyHz) => {
    const duration = 3 / frequencyHz;
    const sim = solveTransientCircuit({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig: {
        powered: true,
        fgen: {
          enabled: true,
          waveform: 'sine',
          frequencyHz,
          amplitudeVpp: 2.0,
          dcOffsetV: 0.0
        }
      },
      totalDurationSec: duration,
      numSamples: 400,
      warmupCycles: 3,
      probeHoles: ['c14']
    });
    const inTrace = sim.getChannelTrace({ type: 'FGEN' });
    const outTrace = sim.getHoleTrace('c14');
    assert.equal(inTrace.valid, true);
    assert.equal(outTrace.valid, true);
    const inM = computeWaveformMetrics(inTrace.samples, sim.dt);
    const outM = computeWaveformMetrics(outTrace.samples, sim.dt);
    return outM.vpp / inM.vpp;
  };

  const ratioLow = runAtFreq(100);
  const ratioCutoff = runAtFreq(1592);
  const ratioHigh = runAtFreq(16000);

  assert.ok(ratioLow > 0.96, `100 Hz passband ratio expected > 0.96, got ${ratioLow}`);
  assertApprox(ratioCutoff, 0.707, 0.04, '1592 Hz -3dB cutoff ratio');
  assert.ok(ratioHigh < 0.14, `16 kHz stopband ratio expected < 0.14, got ${ratioHigh}`);
});

test('3. RC High-Pass Filter (100 nF + 1 kΩ) blocks +2.5 V DC offset and passes 10 kHz AC', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  // FGEN (ELV_33A) -> 100nF (a10..a14) -> Vout (strip 14) -> 1k (b14..b18) -> GND (ELV_49A)
  const placedParts = [
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];
  const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

  // Also check DC solver stamps FGEN dcOffsetV = +2.5V with 50 ohm source impedance
  const dcSim = solveDcCircuit({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig: {
      powered: true,
      fgen: { enabled: true, waveform: 'sine', frequencyHz: 10000, amplitudeVpp: 2.0, dcOffsetV: 2.5 }
    }
  });
  assertApprox(dcSim.getHoleVoltage('ELV_33A'), 2.5, 0.01, 'DC solver FGEN dcOffsetV');

  const frequencyHz = 10000;
  const sim = solveTransientCircuit({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig: {
      powered: true,
      fgen: {
        enabled: true,
        waveform: 'sine',
        frequencyHz,
        amplitudeVpp: 2.0,
        dcOffsetV: 2.5
      }
    },
    totalDurationSec: 3 / frequencyHz,
    numSamples: 400,
    warmupCycles: 4,
    probeHoles: ['c14']
  });

  const outTrace = sim.getHoleTrace('c14');
  assert.equal(outTrace.valid, true);
  const metrics = computeWaveformMetrics(outTrace.samples, sim.dt);
  assert.ok(Math.abs(metrics.vAvg) < 0.1, `Expected DC offset blocked (|vAvg| < 0.1), got ${metrics.vAvg}`);
  assert.ok(metrics.vpp > 1.85, `Expected 10 kHz AC passed (vpp > 1.85), got ${metrics.vpp}`);
});

test('4. Half-Wave Diode Rectifier (FGEN 4 Vpp 200 Hz sine -> 1N4007 -> 1 kΩ -> GND)', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  const placedParts = [
    { id: 'd1', partId: 'diode-1n4007', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];
  const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

  const frequencyHz = 200;
  const sim = solveTransientCircuit({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig: {
      powered: true,
      fgen: {
        enabled: true,
        waveform: 'sine',
        frequencyHz,
        amplitudeVpp: 4.0,
        dcOffsetV: 0.0
      }
    },
    totalDurationSec: 2 / frequencyHz,
    numSamples: 400,
    warmupCycles: 1,
    probeHoles: ['c14']
  });

  const outTrace = sim.getHoleTrace('c14');
  assert.equal(outTrace.valid, true);
  const metrics = computeWaveformMetrics(outTrace.samples, sim.dt);
  // With 2V peak and 50 ohm FGEN + 2 ohm diode + 0.68 Vf into 1k: Vpeak ≈ (2 - 0.68) * 1000 / 1052 ≈ 1.255V
  assertApprox(metrics.vMax, 1.32, 0.15, 'half-wave positive peak');
  assert.ok(metrics.vMin >= -0.05, `negative cycle should clip near 0V (>= -0.05), got ${metrics.vMin}`);
});

test('5. Dual Op-Amp Non-Inverting Amplifier (G=11) & ±15V Rail Clipping', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  // Op-amp at e20 (rot=90): VCC=e20, OUT1=f20, IN1-=f21, IN1+=f22, GND=f23
  const placedParts = [
    { id: 'op1', partId: 'opamp-dual-dip8', anchorHoleId: 'e20', rotation: 90 },
    { id: 'rf', partId: 'resistor-10k-1pct', pinHoles: { P1: 'g20', P2: 'g21' } },
    { id: 'rg', partId: 'resistor-1k-1pct', pinHoles: { P1: 'h21', P2: 'h30' } }
  ];
  const wires = [
    { id: 'w_vcc', holeA: 'ELV_51A', holeB: 'a20', colorName: 'Red' },
    { id: 'w_vee', holeA: 'ELV_52A', holeB: 'j23', colorName: 'Blue' },
    { id: 'w_gnd', holeA: 'ELV_49A', holeB: 'j30', colorName: 'Black' },
    { id: 'w_vin', holeA: 'ELV_33A', holeB: 'j22', colorName: 'Yellow' }
  ];
  const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

  // 5a. Linear region: 1.0 Vpp -> 11.0 Vpp
  {
    const sim = solveTransientCircuit({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig: {
        powered: true,
        fgen: { enabled: true, waveform: 'sine', frequencyHz: 100, amplitudeVpp: 1.0, dcOffsetV: 0.0 }
      },
      totalDurationSec: 0.02,
      numSamples: 400,
      warmupCycles: 1,
      probeHoles: ['j20']
    });
    const outM = computeWaveformMetrics(sim.getHoleTrace('j20').samples, sim.dt);
    assertApprox(outM.vpp, 11.0, 0.4, 'non-inverting G=11 Vpp');
  }

  // 5b. Rail clipping: 4.0 Vpp -> 44 Vpp ideal, clipped to ±14.5 V (or Vss+0.05..Vcc-0.5)
  {
    const sim = solveTransientCircuit({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig: {
        powered: true,
        fgen: { enabled: true, waveform: 'sine', frequencyHz: 100, amplitudeVpp: 4.0, dcOffsetV: 0.0 }
      },
      totalDurationSec: 0.02,
      numSamples: 400,
      warmupCycles: 1,
      probeHoles: ['j20']
    });
    const outM = computeWaveformMetrics(sim.getHoleTrace('j20').samples, sim.dt);
    assertApprox(outM.vpp, 29.0, 0.6, 'rail-clipped Vpp');
    assert.ok(outM.vMax <= 14.6, `expected vMax <= 14.6, got ${outM.vMax}`);
    assert.ok(outM.vMin >= -15.05, `expected vMin >= -15.05, got ${outM.vMin}`);
  }
});

test('6. Channel source resolution (AI0 diff vs single-ended fallback, FGEN, PROBE, unwired AI0) & performance', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  const placedParts = [
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const baseWires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];

  // 6a. Unwired AI 0 -> valid: false with helpful reason
  {
    const conn = analyzeCircuit(bb, placedParts, baseWires, CATALOG);
    const sim = solveTransientCircuit({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires: baseWires,
      catalogMap: CATALOG,
      simConfig: { powered: true, fgen: { enabled: true, frequencyHz: 500, amplitudeVpp: 2.0 } },
      totalDurationSec: 0.004,
      numSamples: 400
    });
    const ai0 = sim.getChannelTrace({ type: 'AI0' });
    assert.equal(ai0.valid, false);
    assert.match(ai0.reason, /AI 0\+/);

    // PROBE source works directly
    const probe = sim.getChannelTrace({ type: 'PROBE', holeId: 'c14' });
    assert.equal(probe.valid, true);
    assert.equal(probe.samples.length, 400);

    // Floating hole PROBE gives valid: false
    const floatingProbe = sim.getChannelTrace({ type: 'PROBE', holeId: 'a55' });
    assert.equal(floatingProbe.valid, false);
  }

  // 6b. AI 0+ wired without AI 0- -> single-ended fallback
  {
    const wires = [...baseWires, { id: 'w_ai0p', holeA: 'ELV_1A', holeB: 'c14', colorName: 'Blue' }];
    const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);
    const sim = solveTransientCircuit({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig: { powered: true, fgen: { enabled: true, frequencyHz: 500, amplitudeVpp: 2.0 } },
      totalDurationSec: 0.004,
      numSamples: 400
    });
    const ai0 = sim.getChannelTrace({ type: 'AI0' });
    assert.equal(ai0.valid, true);
    assert.equal(ai0.singleEndedFallback, true);
    const m = computeWaveformMetrics(ai0.samples, sim.dt);
    assert.ok(m.vpp > 1.7);
  }

  // 6c. AI 0+ and AI 0- both wired -> differential measurement (across resistor R1: input - output)
  {
    const wires = [
      ...baseWires,
      { id: 'w_ai0p', holeA: 'ELV_1A', holeB: 'c10', colorName: 'Blue' },
      { id: 'w_ai0n', holeA: 'ELV_2A', holeB: 'c14', colorName: 'Green' }
    ];
    const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

    const tStart = performance.now();
    const sim = solveTransientCircuit({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig: { powered: true, fgen: { enabled: true, frequencyHz: 1592, amplitudeVpp: 2.0 } },
      totalDurationSec: 0.002,
      numSamples: 400
    });
    const elapsedMs = performance.now() - tStart;

    const ai0 = sim.getChannelTrace({ type: 'AI0' });
    assert.equal(ai0.valid, true);
    assert.equal(ai0.singleEndedFallback, false);
    const diffM = computeWaveformMetrics(ai0.samples, sim.dt);
    // Across R at cutoff fc: |Vr| / |Vin| ≈ 0.707 -> ~1.41 Vpp
    assertApprox(diffM.vpp, 1.414, 0.12, 'differential AI0 across R at fc');
    assert.ok(elapsedMs < 150, `Expected 400-sample transient solve < 150 ms, took ${elapsedMs.toFixed(1)} ms`);
  }
});

test('7. RC Low-Pass Filter maintains accurate -3 dB attenuation at coarse 40 ms window (2 ms/div, 600 samples) via sub-stepping', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  const placedParts = [
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];
  const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

  const sim = solveTransientCircuit({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig: {
      powered: true,
      fgen: {
        enabled: true,
        waveform: 'sine',
        frequencyHz: 1592,
        amplitudeVpp: 4.0,
        dcOffsetV: 0.0
      }
    },
    totalDurationSec: 0.04,
    numSamples: 600,
    warmupCycles: 3,
    probeHoles: ['c14']
  });

  const inTrace = sim.getChannelTrace({ type: 'FGEN' });
  const outTrace = sim.getHoleTrace('c14');
  assert.equal(inTrace.valid, true);
  assert.equal(outTrace.valid, true);

  const inM = computeWaveformMetrics(inTrace.samples, sim.dt);
  const outM = computeWaveformMetrics(outTrace.samples, sim.dt);
  assertApprox(outM.vpp / inM.vpp, 0.707, 0.05, '40ms coarse window -3dB ratio');
});

test('8. getWaveformDcMean computes accurate DC mean for asymmetric square wave (dutyCycle = 75%)', () => {
  const fgen = createDefaultFgenConfig({
    enabled: true,
    waveform: 'square',
    frequencyHz: 1000,
    amplitudeVpp: 4.0,
    dcOffsetV: 1.0,
    dutyCycle: 75
  });
  // High (75%): 1.0 + 2.0 = +3.0 V; Low (25%): 1.0 - 2.0 = -1.0 V -> mean = 0.75*3 + 0.25*(-1) = +2.0 V
  assertApprox(getWaveformDcMean(fgen), 2.0, 1e-9, '75% duty square DC mean');

  // Verify symmetric sine/triangle/50%-square keep dcOffsetV
  assertApprox(getWaveformDcMean({ waveform: 'sine', amplitudeVpp: 4.0, dcOffsetV: 1.25 }), 1.25, 1e-9);
  assertApprox(getWaveformDcMean({ waveform: 'triangle', amplitudeVpp: 4.0, dcOffsetV: -0.75 }), -0.75, 1e-9);
  assertApprox(
    getWaveformDcMean({ waveform: 'square', amplitudeVpp: 4.0, dcOffsetV: 1.0, dutyCycle: 50 }),
    1.0,
    1e-9
  );
});

test('9. Asymmetric square wave (4 Vpp, 0 V offset, 75% duty) RC LPF settles around +1.0 V DC mean (no double shift)', () => {
  const bb = new BreadboardModel({ elvisMode: true });
  // FGEN (ELV_33A) -> 10k (a10..a14) -> Vout (strip 14) -> 10uF (b14..b18) -> GND (ELV_49A)
  // fc = 1 / (2*pi*10k*10uF) ≈ 1.59 Hz; at f = 500 Hz the LPF strongly averages to true DC mean (+1.0 V)
  const placedParts = [
    { id: 'r1', partId: 'resistor-10k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'c1', partId: 'cap-10uf', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];
  const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);

  const frequencyHz = 500;
  const sim = solveTransientCircuit({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig: {
      powered: true,
      fgen: {
        enabled: true,
        waveform: 'square',
        frequencyHz,
        amplitudeVpp: 4.0,
        dcOffsetV: 0.0,
        dutyCycle: 75
      }
    },
    totalDurationSec: 3 / frequencyHz,
    numSamples: 400,
    warmupCycles: 2,
    probeHoles: ['c14']
  });

  const outTrace = sim.getHoleTrace('c14');
  assert.equal(outTrace.valid, true);
  const metrics = computeWaveformMetrics(outTrace.samples, sim.dt);
  // True DC mean = 0.75*(+2.0) + 0.25*(-2.0) = +1.0 V (NOT +2.0 V)
  assertApprox(metrics.vAvg, 1.0, 0.15, '75% duty square RC LPF DC mean');
});

test('10. Arduino PWM on D9 (dutyCycle: 128, 490 Hz) generates 5.0 Vpp square wave and RC LPF (10 kΩ + 100 nF) smooths toward ~2.5 V', () => {
  const bb = new BreadboardModel();
  const baseParts = [{ id: 'nano_1', partId: 'arduino-nano', anchorHoleId: 'd2', rotation: 0 }];
  const baseConn = analyzeCircuit(bb, baseParts, [], CATALOG);
  const d9Hole = baseConn.getPinHole('nano_1', 'D9');
  const gndTopHole = baseConn.getPinHole('nano_1', 'GND_TOP');

  // D9 -> 10 kΩ -> Vout (strip 25) -> 100 nF -> GND_TOP (fc = 159.15 Hz)
  const placedParts = [
    ...baseParts,
    { id: 'r1', partId: 'resistor-10k-1pct', pinHoles: { P1: `a${d9Hole.col}`, P2: 'a25' } },
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'b25', P2: `b${gndTopHole.col}` } }
  ];
  const conn = analyzeCircuit(bb, placedParts, [], CATALOG);

  const freqHz = 490;
  const sim = solveTransientCircuit({
    breadboard: bb,
    connectivity: conn,
    placedParts,
    wires: [],
    catalogMap: CATALOG,
    simConfig: {
      powered: true,
      arduinoPinStates: {
        nano_1: {
          D9: { mode: 'PWM', dutyCycle: 128, freqHz }
        }
      }
    },
    totalDurationSec: 4 / freqHz,
    numSamples: 400,
    warmupCycles: 3,
    probeHoles: [d9Hole.id, 'c25']
  });

  const d9Trace = sim.getHoleTrace(d9Hole.id);
  const lpfTrace = sim.getHoleTrace('c25');
  assert.equal(d9Trace.valid, true);
  assert.equal(lpfTrace.valid, true);

  const d9Metrics = computeWaveformMetrics(d9Trace.samples, sim.dt);
  assertApprox(d9Metrics.vMin, 0.0, 0.05, 'D9 PWM vMin');
  assertApprox(d9Metrics.vMax, 5.0, 0.05, 'D9 PWM vMax');
  assertApprox(d9Metrics.vpp, 5.0, 0.08, 'D9 PWM 5.0 Vpp');
  assertApprox(d9Metrics.vAvg, 5.0 * (128 / 255), 0.12, 'D9 PWM vAvg');
  assertApprox(d9Metrics.freqHz, freqHz, 15, 'D9 PWM freqHz');

  const lpfMetrics = computeWaveformMetrics(lpfTrace.samples, sim.dt);
  assertApprox(lpfMetrics.vAvg, 5.0 * (128 / 255), 0.12, 'RC LPF smoothed DC average (~2.51 V)');
  // Exact 490 Hz square-wave RC ripple: 5 * tanh(T / (4 * RC)) ≈ 2.35 Vpp (< 5.0 Vpp input)
  assertApprox(lpfMetrics.vpp, 2.35, 0.15, 'RC LPF attenuated square-wave ripple (~2.35 Vpp)');
});

test('11. Dual Op-Amp GBW (1 MHz) time-domain closed-loop -3 dB roll-off vs gain (G=101 vs G=11)', () => {
  const buildNonInvertingCircuit = (rfPartId) => {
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
      { id: 'w_vin', holeA: 'ELV_33A', holeB: 'j22', colorName: 'Yellow' }
    ];
    const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);
    return { bb, placedParts, wires, conn };
  };

  const measureTransientGain = (circuit, frequencyHz, amplitudeVpp) => {
    const sim = solveTransientCircuit({
      breadboard: circuit.bb,
      connectivity: circuit.conn,
      placedParts: circuit.placedParts,
      wires: circuit.wires,
      catalogMap: CATALOG,
      simConfig: {
        powered: true,
        fgen: {
          enabled: true,
          waveform: 'sine',
          frequencyHz,
          amplitudeVpp,
          dcOffsetV: 0.0
        }
      },
      totalDurationSec: 3 / frequencyHz,
      numSamples: 400,
      warmupCycles: 3,
      probeHoles: ['j22', 'j20']
    });
    const inTrace = sim.getHoleTrace('j22');
    const outTrace = sim.getHoleTrace('j20');
    assert.equal(inTrace.valid, true);
    assert.equal(outTrace.valid, true);
    const inM = computeWaveformMetrics(inTrace.samples, sim.dt);
    const outM = computeWaveformMetrics(outTrace.samples, sim.dt);
    return outM.vpp / inM.vpp;
  };

  // High-gain stage: G = 1 + 100k/1k = 101 -> fc ≈ 1 MHz / 101 ≈ 9.90 kHz
  const highGain = buildNonInvertingCircuit('resistor-100k-1pct');
  const g101Low = measureTransientGain(highGain, 1000, 0.1);
  const g101Cutoff = measureTransientGain(highGain, 9901, 0.1);
  const g101High = measureTransientGain(highGain, 40000, 0.1);

  assertApprox(g101Low, 101.0, 2.5, 'G=101 passband gain at 1 kHz');
  assertApprox(g101Cutoff / g101Low, Math.SQRT1_2, 0.04, 'G=101 -3 dB normalized roll-off at 9.9 kHz');
  assert.ok(
    g101High / g101Low < 0.28,
    `G=101 should attenuate strongly at 40 kHz (< 0.28), got ${(g101High / g101Low).toFixed(3)}`
  );

  // Lower-gain stage: G = 1 + 10k/1k = 11 -> fc ≈ 1 MHz / 11 ≈ 90.9 kHz
  const lowGain = buildNonInvertingCircuit('resistor-10k-1pct');
  const g11Low = measureTransientGain(lowGain, 1000, 0.5);
  const g11At40k = measureTransientGain(lowGain, 40000, 0.5);

  assertApprox(g11Low, 11.0, 0.3, 'G=11 passband gain at 1 kHz');
  // At 40 kHz, G=11 is still well below its 90.9 kHz cutoff: 1 / sqrt(1 + (40/90.9)^2) ≈ 0.915
  assertApprox(g11At40k / g11Low, 0.915, 0.05, 'G=11 normalized gain at 40 kHz (> -1 dB)');
  assert.ok(
    g11At40k / g11Low > (g101High / g101Low) * 3,
    'Lower closed-loop gain must maintain proportionally higher bandwidth at 40 kHz'
  );
});

test('12. Unpowered IC does not load divider; AD620 GBW rolls off at 50 kHz; coarse stepper RC & dynamic optical coupling', async () => {
  const { createLiveCircuitStepper } = await import('../js/sim/transientSolver.js');

  // 12a. Unpowered op-amp must NOT load a 1 MΩ + 1 MΩ voltage divider (Vmid must stay ≈ 2.5 V)
  {
    const bb = new BreadboardModel({ elvisMode: true });
    const megaCatalog = new Map(CATALOG);
    megaCatalog.set('res-1m', { ...CATALOG.get('resistor-1k-1pct'), id: 'res-1m', value: 1e6 });
    const placedParts = [
      { id: 'r1', partId: 'res-1m', pinHoles: { P1: 'a10', P2: 'a15' } },
      { id: 'r2', partId: 'res-1m', pinHoles: { P1: 'b15', P2: 'b18' } },
      // Unpowered op-amp with IN1+ wired directly to divider midpoint (strip 15)
      { id: 'op_off', partId: 'opamp-dual-dip8', anchorHoleId: 'e20', rotation: 90 }
    ];
    const wires = [
      { id: 'w_top', holeA: 'ELV_54A', holeB: 'e10', colorName: 'Red' },
      { id: 'w_bot', holeA: 'ELV_49A', holeB: 'e18', colorName: 'Black' },
      { id: 'w_mid', holeA: 'e15', holeB: 'j22', colorName: 'Green' }
    ];
    const sim = solveTransientCircuit({
      breadboard: bb,
      placedParts,
      wires,
      catalogMap: megaCatalog,
      simConfig: { powered: true },
      totalDurationSec: 0.005,
      numSamples: 50,
      probeHoles: ['c15']
    });
    const mid = sim.getHoleTrace('c15');
    assert.equal(mid.valid, true);
    assertApprox(mid.samples[mid.samples.length - 1], 2.5, 0.02, 'Unpowered op-amp must not load 1 MΩ divider');
  }

  // 12b. High-gain AD620 (G=1001 -> fc ≈ 12 kHz) attenuates 50 kHz relative to 100 Hz in transient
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
      { id: 'w_vin', holeA: 'ELV_33A', holeB: 'j30', colorName: 'Yellow' }
    ];
    const measureIaGain = (frequencyHz) => {
      const sim = solveTransientCircuit({
        breadboard: bb,
        placedParts,
        wires,
        catalogMap: adCatalog,
        simConfig: {
          powered: true,
          fgen: { enabled: true, waveform: 'sine', frequencyHz, amplitudeVpp: 0.004, dcOffsetV: 0 }
        },
        totalDurationSec: 3 / frequencyHz,
        numSamples: 300,
        warmupCycles: 3,
        probeHoles: ['j30', 'a30']
      });
      const inM = computeWaveformMetrics(sim.getHoleTrace('j30').samples, sim.dt);
      const outM = computeWaveformMetrics(sim.getHoleTrace('a30').samples, sim.dt);
      return outM.vpp / inM.vpp;
    };
    const gLow = measureIaGain(100);
    const gHigh = measureIaGain(50000);
    assertApprox(gLow, 1001, 40, 'AD620 100 Hz transient gain');
    assert.ok(gHigh / gLow < 0.35, `Expected AD620 50 kHz gain ratio < 0.35, got ${(gHigh / gLow).toFixed(3)}`);
  }

  // 12c. createLiveCircuitStepper tracks RC step charging across coarse 10 ms steps within 1%
  {
    const bb = new BreadboardModel({ elvisMode: true });
    // R = 10 kΩ, C = 1 µF -> tau = 10 ms
    const rcCatalog = new Map(CATALOG);
    rcCatalog.set('cap-1uf-t', { ...CATALOG.get('cap-10uf'), id: 'cap-1uf-t', value: 1e-6 });
    const placedParts = [
      { id: 'r1', partId: 'resistor-10k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
      { id: 'c1', partId: 'cap-1uf-t', pinHoles: { P1: 'b14', P2: 'b18' } }
    ];
    const wires = [
      { id: 'w_in', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
      { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
    ];
    const conn = analyzeCircuit(bb, placedParts, wires, rcCatalog);
    // Start with FGEN off (0 V) so cap starts discharged, then step with square pulse high (5 V)
    const stepper = createLiveCircuitStepper({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires,
      catalogMap: rcCatalog,
      simConfig: {
        powered: true,
        fgen: { enabled: true, waveform: 'square', frequencyHz: 1, amplitudeVpp: 5.0, dcOffsetV: 2.5, dutyCycle: 50 }
      }
    });
    const outHole = bb.getHole('c14');
    const findNet = (stripId) => {
      for (const [id, net] of conn.nets.entries()) {
        if (net.strips.has(stripId)) return id;
      }
      return null;
    };
    const outNet = findNet(outHole.stripId);
    const s0 = stepper.stepToTime(0.0);
    const v0 = s0.nodeVoltages.get(outNet);
    const s1 = stepper.stepToTime(0.01); // 1 tau = 10 ms (dt = 0.01 > 0.005)
    const v1 = s1.nodeVoltages.get(outNet);
    // Expected exact from v0 toward 5.0 V: v0 + (5 - v0) * (1 - e^-1),
    // and 8-substep Backward Euler: v0 + (5 - v0) * (1 - (1 / 1.125)^8)
    const expectedExact = v0 + (5.0 - v0) * (1 - Math.exp(-1));
    const expectedBe8 = v0 + (5.0 - v0) * (1 - Math.pow(1 / 1.125, 8));
    assertApprox(v1, expectedBe8, 0.02, 'Coarse 10 ms live stepper uses >=8 sub-steps');
    assertApprox(v1, expectedExact, 0.1, 'Coarse 10 ms live stepper within 2% of analytical 5 V');
  }

  // 12d. Dynamic LED-to-photodiode optical coupling in transient simulation
  {
    const bb = new BreadboardModel({ elvisMode: true, pulseOxMode: true });
    const placedParts = [
      { id: 'rRed', partId: 'resistor-220-1pct', pinHoles: { P1: 'a5', P2: 'a8' } },
      { id: 'rPd', partId: 'resistor-10k-1pct', pinHoles: { P1: 'c12', P2: 'c18' } }
    ];
    const wires = [
      // Drive Red LED via FGEN 0..5 V square wave at 10 Hz
      { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e5', colorName: 'Yellow' },
      { id: 'w_red_a', holeA: 'e8', holeB: 'POX_RED_A_A', colorName: 'Red' },
      { id: 'w_led_k', holeA: 'POX_LED_K_A', holeB: 'ELV_49A', colorName: 'Black' },
      // Reverse-bias photodiode: PD_K -> +5V, PD_A -> 10k -> GND
      { id: 'w_pdk', holeA: 'POX_PD_K_A', holeB: 'ELV_54A', colorName: 'Red' },
      { id: 'w_pda', holeA: 'POX_PD_A_A', holeB: 'e12', colorName: 'Blue' },
      { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49B', colorName: 'Black' }
    ];
    const sim = solveTransientCircuit({
      breadboard: bb,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig: {
        powered: true,
        fgen: { enabled: true, waveform: 'square', frequencyHz: 10, amplitudeVpp: 5.0, dcOffsetV: 2.5, dutyCycle: 50 },
        pulseOx: { fingerPresent: true, bpm: 72, spo2: 98, perfusion: 0.5 }
      },
      totalDurationSec: 0.2,
      numSamples: 120,
      probeHoles: ['d12']
    });
    const pdMetrics = computeWaveformMetrics(sim.getHoleTrace('d12').samples, sim.dt);
    assert.ok(
      pdMetrics.vpp > 0.001,
      `Expected pulsed Red LED to modulate coupled PD node dynamically, got vpp=${pdMetrics.vpp}`
    );
  }
});

test('13. ELVIS_AI_CHANNELS matches BreadboardModel rows 1-16 and transient solver resolves AI 2-AI 7 across all modes', async () => {
  const { ELVIS_AI_CHANNELS } = await import('../js/sim/circuitElements.js');

  const bb = new BreadboardModel({ elvisMode: true });
  assert.equal(ELVIS_AI_CHANNELS.length, 8);
  for (let i = 0; i < 8; i += 1) {
    const ch = ELVIS_AI_CHANNELS[i];
    assert.equal(ch.id, `AI${i}`);
    assert.equal(ch.index, i);
    assert.equal(ch.label, `AI ${i}`);
    const posHole = bb.getHole(ch.posHole);
    const negHole = bb.getHole(ch.negHole);
    assert.ok(posHole, `Missing posHole ${ch.posHole}`);
    assert.ok(negHole, `Missing negHole ${ch.negHole}`);
    assert.equal(posHole.stripId, ch.posStrip);
    assert.equal(negHole.stripId, ch.negStrip);
    assert.equal(posHole.elvisLabel, `AI ${i}+`);
    assert.equal(negHole.elvisLabel, `AI ${i}-`);
  }

  const placedParts = [
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const baseWires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];

  // 13a. Non-ELVIS mode fails with NI ELVIS II mode reason for AI 2-AI 7
  {
    const bbNoElvis = new BreadboardModel({ elvisMode: false });
    const sim = solveTransientCircuit({
      breadboard: bbNoElvis,
      placedParts,
      wires: [],
      catalogMap: CATALOG,
      simConfig: { powered: true },
      totalDurationSec: 0.002,
      numSamples: 60
    });
    for (let i = 2; i <= 7; i += 1) {
      const tr = sim.getChannelTrace({ type: `AI${i}` });
      assert.equal(tr.valid, false);
      assert.match(tr.reason, /NI ELVIS II mode/);
    }
  }

  // 13b. Unwired AI 2-AI 7 report "Nothing wired to ELVIS AI <n>+"
  {
    const conn = analyzeCircuit(bb, placedParts, baseWires, CATALOG);
    const sim = solveTransientCircuit({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires: baseWires,
      catalogMap: CATALOG,
      simConfig: { powered: true, fgen: { enabled: true, frequencyHz: 1592, amplitudeVpp: 2.0 } },
      totalDurationSec: 0.002,
      numSamples: 120
    });
    for (let i = 2; i <= 7; i += 1) {
      const tr = sim.getChannelTrace({ type: `AI${i}` });
      assert.equal(tr.valid, false);
      assert.equal(tr.reason, `Nothing wired to ELVIS AI ${i}+`);
    }
  }

  // 13c. Single-ended fallback using column D (e.g., ELV_5D, ELV_7D..ELV_15D)
  {
    const wires = [...baseWires];
    for (let i = 2; i <= 7; i += 1) {
      const ch = ELVIS_AI_CHANNELS[i];
      wires.push({ id: `w_se_${i}`, holeA: `ELV_${ch.posRow}D`, holeB: 'c10', colorName: 'Blue' });
    }
    const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);
    const sim = solveTransientCircuit({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig: { powered: true, fgen: { enabled: true, frequencyHz: 1592, amplitudeVpp: 2.0 } },
      totalDurationSec: 0.002,
      numSamples: 200
    });
    for (let i = 2; i <= 7; i += 1) {
      const tr = sim.getChannelTrace({ type: `AI${i}` });
      assert.equal(tr.valid, true, `AI${i} single-ended should be valid`);
      assert.equal(tr.singleEndedFallback, true, `AI${i} should report singleEndedFallback`);
      const m = computeWaveformMetrics(tr.samples, sim.dt);
      assertApprox(m.vpp, 2.0, 0.15, `AI${i} single-ended Vpp`);
    }
  }

  // 13d. Differential measurement across R1 for each channel AI 2-AI 7
  for (let i = 2; i <= 7; i += 1) {
    const ch = ELVIS_AI_CHANNELS[i];
    const wires = [
      ...baseWires,
      { id: `w_p_${i}`, holeA: `ELV_${ch.posRow}B`, holeB: 'c10', colorName: 'Blue' },
      { id: `w_n_${i}`, holeA: `ELV_${ch.negRow}C`, holeB: 'c14', colorName: 'Green' }
    ];
    const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);
    const sim = solveTransientCircuit({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig: { powered: true, fgen: { enabled: true, frequencyHz: 1592, amplitudeVpp: 2.0 } },
      totalDurationSec: 0.002,
      numSamples: 200
    });
    const tr = sim.getChannelTrace({ type: ch.id });
    assert.equal(tr.valid, true, `${ch.id} differential should be valid`);
    assert.equal(tr.singleEndedFallback, false, `${ch.id} differential singleEndedFallback=false`);
    const m = computeWaveformMetrics(tr.samples, sim.dt);
    assertApprox(m.vpp, 1.414, 0.12, `${ch.id} differential across R at fc`);
  }

  // 13e. Floating AI <n>- returns floating-net error
  {
    const wires = [
      ...baseWires,
      { id: 'w_ai5p', holeA: 'ELV_11A', holeB: 'c10', colorName: 'Blue' },
      { id: 'w_ai5n', holeA: 'ELV_12A', holeB: 'a55', colorName: 'Green' }
    ];
    const conn = analyzeCircuit(bb, placedParts, wires, CATALOG);
    const sim = solveTransientCircuit({
      breadboard: bb,
      connectivity: conn,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig: { powered: true, fgen: { enabled: true, frequencyHz: 1592, amplitudeVpp: 2.0 } },
      totalDurationSec: 0.002,
      numSamples: 120
    });
    const tr = sim.getChannelTrace({ type: 'AI5' });
    assert.equal(tr.valid, false);
    assert.match(tr.reason, /AI 5- is connected to a floating net/);
  }
});





