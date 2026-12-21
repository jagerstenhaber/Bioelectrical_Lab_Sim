import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BreadboardModel } from '../js/breadboard.js';
import { analyzeCircuit } from '../js/connectivity.js';
import {
  createDefaultFgenConfig,
  computeWaveformMetrics
} from '../js/sim/linearAlgebra.js';
import { createDefaultSimConfig } from '../js/sim/circuitElements.js';
import { solveDcCircuit } from '../js/sim/dcSolver.js';
import { solveTransientCircuit } from '../js/sim/transientSolver.js';
import { solveBodeSweep } from '../js/sim/acSolver.js';
import { createDefaultArbConfig, getArbChannelSamples } from '../js/sim/arbModel.js';
import { HARDWARE_MODULES } from '../js/sim/hardwareRegistry.js';
import { analyzeCircuitIsolation } from '../js/sim/isolationAnalyzer.js';
import { evaluateLabCheck } from '../js/sim/labEvaluator.js';
import { createArduinoRunner } from '../js/sim/arduinoRuntime.js';
import { computeAutoscale } from '../js/ui/scopePanel.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function loadFullCatalog() {
  const partsDir = path.join(REPO_ROOT, 'parts');
  const manifest = JSON.parse(fs.readFileSync(path.join(partsDir, 'manifest.json'), 'utf8'));
  const map = new Map();
  for (const id of manifest.parts) {
    map.set(id, JSON.parse(fs.readFileSync(path.join(partsDir, id, 'part.json'), 'utf8')));
  }
  return map;
}

async function waitFor(predicate, timeoutMs = 4000, pollMs = 15) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return Boolean(predicate());
}

const CATALOG = loadFullCatalog();

test('A. Cross-module contracts & UI-vs-model range parity (no mocked solver shapes)', () => {
  // 1. Real solveBodeSweep() -> labEvaluator bode-cutoff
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
  const bodeResult = solveBodeSweep({
    breadboard: bb,
    placedParts,
    wires,
    catalogMap: CATALOG,
    bodeConfig: { startFreqHz: 100, stopFreqHz: 20000, stepsPerDecade: 20, inputSource: 'AI0', outputSource: 'AI1' }
  });
  assert.equal(bodeResult.valid, true);
  assert.equal(
    evaluateLabCheck({ id: 'b1', type: 'bode-cutoff', minHz: 1400, maxHz: 1800 }, { simConfig: { powered: true }, bodeResult }).passed,
    true
  );

  // 2. Real solveTransientCircuit() + computeWaveformMetrics() -> labEvaluator scope-signal & AC Autoscale
  const sim = solveTransientCircuit({
    breadboard: bb,
    placedParts: [],
    wires: [{ id: 'w_fgen_ai0', holeA: 'ELV_33A', holeB: 'ELV_1A', colorName: 'Yellow' }],
    catalogMap: CATALOG,
    simConfig: {
      powered: true,
      fgen: { enabled: true, waveform: 'sine', frequencyHz: 100, amplitudeVpp: 0.1, dcOffsetV: 2.5 }
    },
    totalDurationSec: 0.03,
    numSamples: 300
  });
  const metrics = computeWaveformMetrics(sim.getChannelTrace({ type: 'AI0' }).samples, sim.dt);
  assert.ok(Number.isFinite(metrics.vRms));
  assert.equal(
    evaluateLabCheck(
      { id: 's1', type: 'scope-signal', channel: 'ch0', minVpp: 0.08, maxVpp: 0.12, minRms: 2.4 },
      { simConfig: { powered: true }, scopeMetrics: { ch0: metrics } }
    ).passed,
    true
  );
  const autoAc = computeAutoscale({ ch0Metrics: metrics, ch1Metrics: null, fgenFreqHz: 100, ch0Coupling: 'AC' });
  assert.ok(autoAc.ch0VoltsPerDiv <= 0.05, `Expected fine AC scale <= 50 mV/div, got ${autoAc.ch0VoltsPerDiv}`);
  assert.equal(autoAc.triggerLevel, 0);

  // 3. FGEN UI HTML min/max attributes match createDefaultFgenConfig() clamps
  const fgenPanelSrc = fs.readFileSync(path.join(REPO_ROOT, 'js', 'ui', 'fgenPanel.js'), 'utf8');
  for (const attr of ['data-fgen-duty-range', 'data-fgen-duty-input']) {
    const tagMatch = new RegExp(`<input[^>]*${attr}[^>]*>`).exec(fgenPanelSrc);
    assert.ok(tagMatch, `Missing ${attr} input in fgenPanel.js`);
    const min = Number(/min="([^"]+)"/.exec(tagMatch[0])?.[1]);
    const max = Number(/max="([^"]+)"/.exec(tagMatch[0])?.[1]);
    assert.equal(createDefaultFgenConfig({ dutyCycle: min }).dutyCycle, min, `${attr} min mismatch`);
    assert.equal(createDefaultFgenConfig({ dutyCycle: max }).dutyCycle, max, `${attr} max mismatch`);
  }

  // 4. All HARDWARE_MODULES range controls round-trip min/max cleanly through createDefaultSimConfig()
  for (const mod of HARDWARE_MODULES) {
    for (const ctrl of mod.controls || []) {
      if (ctrl.type !== 'range') continue;
      for (const target of [ctrl.min, ctrl.max]) {
        const cfg = createDefaultSimConfig(ctrl.patch(target));
        assert.equal(ctrl.get(cfg), target, `Control ${mod.id}.${ctrl.id} failed round-trip at ${target}`);
      }
    }
  }
});

test('B. First-principles physics & DSP invariants (FIR impulse/Nyquist, ppg-arterial, rail sat, unpowered IC, forward PD)', async () => {
  // 1. Causal FIR impulse response [1, -2, 3, -4] & Nyquist null [1, 2, 1]
  const firRunner = createArduinoRunner({ clockScale: 20 });
  const firSketch = `
    #include <FIR.h>
    FIR<float, 4> fAsym;
    FIR<float, 3> fNyq;
    void setup() {
      Serial.begin(9600);
      float c1[4] = {1.0, -2.0, 3.0, -4.0};
      fAsym.setFilterCoeffs(c1);
      fAsym.setGain(1.0);
      float imp[5] = {1.0, 0.0, 0.0, 0.0, 0.0};
      Serial.print("IMP:");
      for (int i = 0; i < 5; i++) {
        Serial.print(fAsym.processReading(imp[i]));
        if (i < 4) Serial.print(",");
      }
      Serial.println();
      float c2[3] = {1.0, 2.0, 1.0};
      fNyq.setFilterCoeffs(c2);
      float alt[6] = {-1.0, 1.0, -1.0, 1.0, -1.0, 1.0};
      float last = 9.0;
      for (int i = 0; i < 6; i++) last = fNyq.processReading(alt[i]);
      Serial.print("NYQ:");
      Serial.println(last, 4);
    }
    void loop() { while (true) {}; }
  `;
  assert.equal(firRunner.start(firSketch).ok, true);
  assert.equal(await waitFor(() => firRunner.getState().serialLines.length >= 2), true);
  const firLines = firRunner.getState().serialLines;
  firRunner.stop();
  assert.equal(firLines[0], 'IMP:1,-2,3,-4,0');
  assert.equal(firLines[1], 'NYQ:0.0000');

  // 2. ppg-arterial zero DC mean & unclipped single peak <= 0.5
  const arbCfg = createDefaultArbConfig({ running: true, ao0: { enabled: true, waveformId: 'ppg-arterial', gain: 1, offsetV: 0 } });
  const ppgSamples = Array.from(getArbChannelSamples(arbCfg.ao0).samples);
  const mean = ppgSamples.reduce((a, b) => a + b, 0) / ppgSamples.length;
  const maxV = Math.max(...ppgSamples);
  assert.ok(Math.abs(mean) < 1e-5, `ppg-arterial mean ${mean}`);
  assert.ok(maxV <= 0.5 + 1e-6);
  assert.equal(ppgSamples.filter((v) => Math.abs(v - maxV) < 1e-6).length, 1);

  // 3. Rail-saturated op-amp mutes AC Bode gain (< -40 dB)
  const bb = new BreadboardModel({ elvisMode: true });
  const satRes = solveBodeSweep({
    breadboard: bb,
    placedParts: [
      { id: 'op1', partId: 'opamp-dual-dip8', anchorHoleId: 'e20', rotation: 90 },
      { id: 'rf', partId: 'resistor-10k-1pct', pinHoles: { P1: 'g20', P2: 'g21' } },
      { id: 'rg', partId: 'resistor-1k-1pct', pinHoles: { P1: 'h21', P2: 'h30' } }
    ],
    wires: [
      { id: 'w_vcc', holeA: 'ELV_51A', holeB: 'a20', colorName: 'Red' },
      { id: 'w_vee', holeA: 'ELV_52A', holeB: 'j23', colorName: 'Blue' },
      { id: 'w_gnd', holeA: 'ELV_49A', holeB: 'j30', colorName: 'Black' },
      { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'j22', colorName: 'Yellow' },
      { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'i22', colorName: 'Green' },
      { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'j20', colorName: 'Blue' }
    ],
    catalogMap: CATALOG,
    simConfig: { powered: true, fgen: { enabled: true, waveform: 'sine', frequencyHz: 1000, amplitudeVpp: 0.2, dcOffsetV: 5.0 } },
    bodeConfig: { startFreqHz: 100, stopFreqHz: 10000, stepsPerDecade: 10, inputSource: 'AI0', outputSource: 'AI1' }
  });
  assert.ok(satRes.valid && satRes.passbandGainDb < -40, `Expected < -40 dB, got ${satRes.passbandGainDb}`);

  // 4. Unpowered op-amp causes < 1% loading on 1 MΩ / 1 MΩ divider
  const megaCat = new Map(CATALOG);
  megaCat.set('res-1m', { ...CATALOG.get('resistor-1k-1pct'), id: 'res-1m', value: 1e6 });
  const unloadSim = solveTransientCircuit({
    breadboard: bb,
    placedParts: [
      { id: 'r1', partId: 'res-1m', pinHoles: { P1: 'a10', P2: 'a15' } },
      { id: 'r2', partId: 'res-1m', pinHoles: { P1: 'b15', P2: 'b18' } },
      { id: 'op_off', partId: 'opamp-dual-dip8', anchorHoleId: 'e20', rotation: 90 }
    ],
    wires: [
      { id: 'w_top', holeA: 'ELV_54A', holeB: 'e10', colorName: 'Red' },
      { id: 'w_bot', holeA: 'ELV_49A', holeB: 'e18', colorName: 'Black' },
      { id: 'w_mid', holeA: 'e15', holeB: 'j22', colorName: 'Green' }
    ],
    catalogMap: megaCat,
    simConfig: { powered: true },
    totalDurationSec: 0.002,
    numSamples: 20,
    probeHoles: ['c15']
  });
  const vMid = unloadSim.getHoleTrace('c15').samples.at(-1);
  assert.ok(Math.abs(vMid - 2.5) < 0.025, `Expected ~2.5 V unloaded midpoint, got ${vMid}`);

  // 5. Forward-biased Pulse-Ox photodiode clamps near 0.65 V & shunts AC (< -20 dB)
  const poxBb = new BreadboardModel({ elvisMode: true, pulseOxMode: true });
  const poxParts = [{ id: 'rSer', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } }];
  const poxDc = solveDcCircuit({
    breadboard: poxBb,
    placedParts: poxParts,
    wires: [
      { id: 'w_vcc', holeA: 'ELV_54A', holeB: 'e10', colorName: 'Red' },
      { id: 'w_pda', holeA: 'e14', holeB: 'POX_PD_A_A', colorName: 'Orange' },
      { id: 'w_pdk', holeA: 'POX_PD_K_A', holeB: 'ELV_49A', colorName: 'Black' }
    ],
    catalogMap: CATALOG,
    simConfig: { powered: true }
  });
  assert.equal(poxDc.pulseOxResult?.pdForwardBiased, true);
  assert.ok(Math.abs(poxDc.getHoleVoltage('c14') - 0.65) < 0.15);
  const poxBode = solveBodeSweep({
    breadboard: poxBb,
    placedParts: poxParts,
    wires: [
      { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
      { id: 'w_ai0', holeA: 'ELV_1A', holeB: 'd10', colorName: 'Green' },
      { id: 'w_ai1', holeA: 'ELV_3A', holeB: 'd14', colorName: 'Blue' },
      { id: 'w_pda', holeA: 'e14', holeB: 'POX_PD_A_A', colorName: 'Orange' },
      { id: 'w_pdk', holeA: 'POX_PD_K_A', holeB: 'ELV_49A', colorName: 'Black' }
    ],
    catalogMap: CATALOG,
    simConfig: { powered: true, fgen: { enabled: true, waveform: 'sine', frequencyHz: 1000, amplitudeVpp: 0.1, dcOffsetV: 5.0 } },
    bodeConfig: { startFreqHz: 100, stopFreqHz: 10000, stepsPerDecade: 10, inputSource: 'AI0', outputSource: 'AI1' }
  });
  assert.ok(poxBode.valid && poxBode.passbandGainDb < -20);
});

test('C. IEC 60601 adversarial 7-fault matrix (every fault fails its check and never reports safe)', () => {
  const buildBase = (elvisMode = false) => {
    const breadboard = new BreadboardModel({ elvisMode, emgMode: true, sensorPosition: 'right' });
    const rot = elvisMode ? 90 : 0;
    const placedParts = [
      { id: 'nano1', partId: 'arduino-nano', anchorHoleId: 'd2', rotation: rot },
      { id: 'ad620', partId: 'inamp-ad620', anchorHoleId: 'e28', rotation: rot },
      { id: 'rg100', partId: 'resistor-100-1pct', pinHoles: { P1: 'a28', P2: 'j28' } },
      { id: 'c_hpf', partId: 'cap-1uf', pinHoles: { P1: 'c30', P2: 'c35' } },
      { id: 'r_hpf', partId: 'resistor-10k-1pct', pinHoles: { P1: 'd35', P2: 'd39' } }
    ];
    const wires = [
      { id: 'w_vcc', holeA: 'j13', holeB: 'BP13', colorName: 'Red' },
      { id: 'w_gnd', holeA: 'j15', holeB: 'BN15', colorName: 'Black' },
      { id: 'w_vs_pos', holeA: 'BP29', holeB: 'a29', colorName: 'Red' },
      { id: 'w_vs_neg', holeA: 'j31', holeB: 'BN31', colorName: 'Black' },
      { id: 'w_emg_p', holeA: 'EMG_RED1_A', holeB: 'g30', colorName: 'Red' },
      { id: 'w_emg_n', holeA: 'EMG_RED2_A', holeB: 'g29', colorName: 'Orange' },
      { id: 'w_emg_ref', holeA: 'EMG_BLK_A', holeB: 'BN27', colorName: 'Black' },
      { id: 'w_hpf_gnd', holeA: 'e39', holeB: 'BN39', colorName: 'Black' },
      { id: 'w_out_a0', holeA: 'a35', holeB: 'j5', colorName: 'Green' }
    ];
    return { breadboard, placedParts, wires, simConfig: { usbIsolatorEnabled: true } };
  };

  const cases = [
    {
      name: '1. Missing ADuM3160 USB isolator',
      expectedCheck: 'galvanic-host-isolation',
      setup: () => {
        const b = buildBase(false);
        b.simConfig.usbIsolatorEnabled = false;
        return b;
      }
    },
    {
      name: '2. Nano GND bridged to ELVIS GROUND',
      expectedCheck: 'galvanic-host-isolation',
      setup: () => {
        const b = buildBase(true);
        b.wires.push({ id: 'w_fault', holeA: 'i15', holeB: 'ELV_53A', colorName: 'Black' });
        return b;
      }
    },
    {
      name: '3. Nano A0 bridged to ELVIS AI 0+',
      expectedCheck: 'galvanic-host-isolation',
      setup: () => {
        const b = buildBase(true);
        b.wires.push({ id: 'w_fault', holeA: 'j5', holeB: 'ELV_1A', colorName: 'Green' });
        return b;
      }
    },
    {
      name: '4. ELVIS-powered AD620 bridging mains rail to isolated EMG/Nano',
      expectedCheck: 'galvanic-host-isolation',
      setup: () => {
        const b = buildBase(true);
        b.wires = b.wires.filter((w) => w.id !== 'w_vs_pos');
        b.wires.push({ id: 'w_fault', holeA: 'ELV_51A', holeB: 'a29', colorName: 'Red' });
        return b;
      }
    },
    {
      name: '5. Bypassed HPF capacitor',
      expectedCheck: 'secondary-highpass-blocking',
      setup: () => {
        const b = buildBase(false);
        b.wires.push({ id: 'w_fault', holeA: 'b30', holeB: 'b35', colorName: 'Yellow' });
        return b;
      }
    },
    {
      name: '6. Reference electrode EMG_BLK shorted to +5V rail',
      expectedCheck: 'patient-rail-fault',
      setup: () => {
        const b = buildBase(false);
        b.wires = b.wires.filter((w) => w.id !== 'w_emg_ref');
        b.wires.push({ id: 'w_fault', holeA: 'EMG_BLK_A', holeB: 'BP21', colorName: 'Red' });
        return b;
      }
    },
    {
      name: '7. Active ELVIS FGEN shorted to EMG_RED1',
      expectedCheck: 'patient-rail-fault',
      setup: () => {
        const b = buildBase(true);
        b.simConfig.fgen = { enabled: true };
        b.wires.push({ id: 'w_fault', holeA: 'ELV_33A', holeB: 'EMG_RED1_B', colorName: 'Yellow' });
        return b;
      }
    }
  ];

  // Confirm unmodified baseline is actually 'safe'
  assert.equal(analyzeCircuitIsolation({ ...buildBase(false), catalogMap: CATALOG }).level, 'safe');

  for (const tc of cases) {
    const scenario = tc.setup();
    const res = analyzeCircuitIsolation({ ...scenario, catalogMap: CATALOG });
    assert.notEqual(res.level, 'safe', `${tc.name} must NOT evaluate as safe`);
    const chk = res.checks.find((c) => c.id === tc.expectedCheck);
    assert.equal(chk?.status, 'fail', `${tc.name} must fail ${tc.expectedCheck}`);
  }
});

test('D. Arduino transpiler & ATmega328P hardware edge-case guard', async () => {
  const runner = createArduinoRunner({
    clockScale: 20,
    readPinVoltage: (pinId) => (pinId === 'A0' ? 2.5 : 0)
  });
  runner.sendSerialInput('Z');
  const sketch = `
    void setup() {
      Serial.begin(9600);
      int a = 120, b = 10;
      Serial.println((byte)((a + b) * 2));
      int flags = 0;
      bitSet(flags, 1);
      bitWrite(flags, 3, 1);
      bitClear(flags, 1);
      Serial.println(flags);
      int q = 5 / 2;
      Serial.println(q);
      digitalWrite(13, HIGH);
      Serial.println(analogRead(13));
      Serial.println(Serial.read());
      Serial.println(Serial.read());
    }
    void loop() { while (true) {}; }
  `;
  assert.equal(runner.start(sketch).ok, true);
  assert.equal(await waitFor(() => runner.getState().serialLines.length >= 6), true);
  const state = runner.getState();
  runner.stop();
  assert.deepEqual(state.serialLines.slice(0, 6), ['4', '8', '2', '0', '90', '-1']);
  assert.equal(state.pinStates.D13.mode, 'INPUT_PULLUP');
  assert.equal(state.ledBuiltIn, false);
  assert.ok(state.warnings.some((w) => /analogRead/i.test(w) && /D13/.test(w)));
});
