import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BreadboardModel } from '../js/breadboard.js';
import { analyzeCircuit } from '../js/connectivity.js';
import { solveDcCircuit } from '../js/sim/dcSolver.js';
import { createLiveCircuitStepper, solveTransientCircuit } from '../js/sim/transientSolver.js';
import { solveBodeSweep } from '../js/sim/acSolver.js';
import { computeWaveformMetrics } from '../js/sim/linearAlgebra.js';
import { analyzeCircuitIsolation } from '../js/sim/isolationAnalyzer.js';
import { validateAndParseLabJson, evaluateLab } from '../js/sim/labEvaluator.js';
import { ARDUINO_EXAMPLE_SKETCHES, createArduinoRunner } from '../js/sim/arduinoRuntime.js';
import { buildPresetCircuit } from '../js/presets.js';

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

function loadLab(fileName) {
  const raw = fs.readFileSync(path.join(REPO_ROOT, 'labs', fileName), 'utf8');
  const parsed = validateAndParseLabJson(raw);
  assert.equal(parsed.ok, true, `Failed to parse ${fileName}: ${parsed.error}`);
  return parsed.lab;
}

function findCheckResult(evaluation, checkId) {
  for (const step of evaluation.steps) {
    for (const chk of step.checks) {
      if (chk.id === checkId) return chk;
    }
  }
  return null;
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

test('Lab 1 E2E (lab1-dc-divider.json): real DC solver passes full lab and catches reverse LED, wrong probe, and power off', () => {
  const lab = loadLab('lab1-dc-divider.json');
  const breadboard = new BreadboardModel(lab.initialBoard);

  // Nano at d2 (rot 0): 5V=h13 (f13..j13), GND_BOT=h15 (f15..j15)
  const buildParts = (reverseLed = false) => [
    { id: 'nano1', partId: 'arduino-nano', anchorHoleId: 'd2', rotation: 0 },
    { id: 'r330', partId: 'resistor-330-1pct', pinHoles: { P1: 'g22', P2: 'g26' } },
    reverseLed
      ? { id: 'led1', partId: 'led-red', pinHoles: { P1: 'i30', P2: 'i26' } }
      : { id: 'led1', partId: 'led-red', pinHoles: { P1: 'i26', P2: 'i30' } },
    { id: 'rA', partId: 'resistor-10k-1pct', pinHoles: { P1: 'g35', P2: 'g39' } },
    { id: 'rB', partId: 'resistor-10k-1pct', pinHoles: { P1: 'h39', P2: 'h43' } }
  ];
  const wires = [
    { id: 'w_5v', holeA: 'j13', holeB: 'BP13', colorName: 'Red' },
    { id: 'w_gnd', holeA: 'j15', holeB: 'BN15', colorName: 'Black' },
    { id: 'w_led_p', holeA: 'BP22', holeB: 'j22', colorName: 'Red' },
    { id: 'w_led_n', holeA: 'j30', holeB: 'BN30', colorName: 'Black' },
    { id: 'w_div_p', holeA: 'BP35', holeB: 'j35', colorName: 'Red' },
    { id: 'w_div_n', holeA: 'j43', holeB: 'BN43', colorName: 'Black' }
  ];

  // Passing student build
  const placedParts = buildParts(false);
  const connectivity = analyzeCircuit(breadboard, placedParts, wires, CATALOG);
  const simConfig = { powered: true };
  const dcResult = solveDcCircuit({
    breadboard,
    connectivity,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig
  });
  assert.equal(dcResult.converged, true);
  const dmmReading = dcResult.getHoleVoltage('i39') - dcResult.getHoleVoltage('BN39');

  const evalPass = evaluateLab(lab, {
    breadboard,
    connectivity,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig,
    dcResult,
    visibleInstruments: new Set(['dmm']),
    dmmState: { mode: 'VDC', running: true },
    dmmReading
  });
  assert.equal(evalPass.allPassed, true, JSON.stringify(evalPass, null, 2));
  assert.equal(evalPass.completedSteps, 4);
  assert.equal(evalPass.passedChecks, evalPass.totalChecks);

  // Negative 1: Reverse-biased LED fails c-led
  const revParts = buildParts(true);
  const revConn = analyzeCircuit(breadboard, revParts, wires, CATALOG);
  const revDc = solveDcCircuit({
    breadboard,
    connectivity: revConn,
    placedParts: revParts,
    wires,
    catalogMap: CATALOG,
    simConfig
  });
  const revEval = evaluateLab(lab, {
    breadboard,
    connectivity: revConn,
    placedParts: revParts,
    wires,
    catalogMap: CATALOG,
    simConfig,
    dcResult: revDc,
    visibleInstruments: new Set(['dmm']),
    dmmState: { mode: 'VDC', running: true },
    dmmReading: revDc.getHoleVoltage('i39') - revDc.getHoleVoltage('BN39')
  });
  assert.equal(findCheckResult(revEval, 'c-led')?.passed, false);

  // Negative 2: Probing GND instead of divider midpoint fails c-dmm-val
  const wrongProbeEval = evaluateLab(lab, {
    breadboard,
    connectivity,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig,
    dcResult,
    visibleInstruments: new Set(['dmm']),
    dmmState: { mode: 'VDC', running: true },
    dmmReading: dcResult.getHoleVoltage('BN39') - dcResult.getHoleVoltage('BN39')
  });
  assert.equal(findCheckResult(wrongProbeEval, 'c-dmm-val')?.passed, false);

  // Negative 3: Power OFF fails c-pwr
  const offEval = evaluateLab(lab, {
    breadboard,
    connectivity,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig: { powered: false },
    dcResult,
    visibleInstruments: new Set(['dmm']),
    dmmState: { mode: 'VDC', running: true },
    dmmReading: 0
  });
  assert.equal(findCheckResult(offEval, 'c-pwr')?.passed, false);
});

test('Lab 2 E2E (lab2-rc-filter-bode.json): real Bode & Transient solvers pass full lab and catch 1 µF cutoff shift', () => {
  const lab = loadLab('lab2-rc-filter-bode.json');
  const breadboard = new BreadboardModel(lab.initialBoard);
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_ai0p', holeA: 'ELV_1A', holeB: 'd10', colorName: 'Green' },
    { id: 'w_ai0n', holeA: 'ELV_2A', holeB: 'ELV_18A', colorName: 'Black' },
    { id: 'w_ai1p', holeA: 'ELV_3A', holeB: 'd14', colorName: 'Blue' },
    { id: 'w_ai1n', holeA: 'ELV_4A', holeB: 'ELV_18B', colorName: 'Black' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' }
  ];
  const simConfig = {
    powered: true,
    fgen: {
      enabled: true,
      waveform: 'sine',
      frequencyHz: 1592,
      amplitudeVpp: 4.0,
      dcOffsetV: 0.0,
      dutyCycle: 50
    }
  };

  const evaluateWithCap = (capPartId) => {
    const placedParts = [
      { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
      { id: 'c1', partId: capPartId, pinHoles: { P1: 'b14', P2: 'b18' } }
    ];
    const connectivity = analyzeCircuit(breadboard, placedParts, wires, CATALOG);
    const dcResult = solveDcCircuit({
      breadboard,
      connectivity,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig
    });
    const bodeResult = solveBodeSweep({
      breadboard,
      connectivity,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig,
      bodeConfig: {
        startFreqHz: 10,
        stopFreqHz: 100000,
        stepsPerDecade: 20,
        inputSource: 'AI0',
        outputSource: 'AI1'
      }
    });
    const transient = solveTransientCircuit({
      breadboard,
      connectivity,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig,
      totalDurationSec: 4 / 1592,
      numSamples: 400,
      warmupCycles: 3
    });
    const ch0Trace = transient.getChannelTrace({ type: 'AI0' });
    const ch1Trace = transient.getChannelTrace({ type: 'AI1' });
    const scopeMetrics = {
      ch0: computeWaveformMetrics(ch0Trace.samples, transient.dt),
      ch1: computeWaveformMetrics(ch1Trace.samples, transient.dt)
    };
    const evaluation = evaluateLab(
      lab,
      {
        breadboard,
        connectivity,
        placedParts,
        wires,
        catalogMap: CATALOG,
        simConfig,
        dcResult,
        bodeResult,
        scopeMetrics,
        visibleInstruments: new Set(['bode', 'scope', 'fgen'])
      },
      { 'step-reflect::c-manual': true }
    );
    return { bodeResult, scopeMetrics, evaluation };
  };

  // Passing 100 nF build (~1.59 kHz cutoff, ~2.83 Vpp output at 1592 Hz)
  const passRun = evaluateWithCap('cap-100nf');
  assert.equal(passRun.bodeResult.valid, true);
  assert.ok(passRun.bodeResult.cutoffHz >= 1350 && passRun.bodeResult.cutoffHz <= 1850);
  assert.ok(passRun.scopeMetrics.ch1.vpp >= 2.4 && passRun.scopeMetrics.ch1.vpp <= 3.2);
  assert.equal(passRun.evaluation.allPassed, true, JSON.stringify(passRun.evaluation, null, 2));
  assert.equal(passRun.evaluation.completedSteps, 4);

  // Negative: swapping to 1 µF shifts fc down 10× (~159 Hz) and fails c-bode-fc
  const swapRun = evaluateWithCap('cap-1uf');
  assert.equal(swapRun.bodeResult.valid, true);
  assert.ok(
    swapRun.bodeResult.cutoffHz > 140 && swapRun.bodeResult.cutoffHz < 180,
    `Expected ~159 Hz cutoff with 1 µF, got ${swapRun.bodeResult.cutoffHz}`
  );
  assert.equal(findCheckResult(swapRun.evaluation, 'c-bode-fc')?.passed, false);
});

test('Lab 3 E2E (lab3-optical-ppg.json): real LED+LDR PPG solver & ppg-ldr-plotter sketch pass full lab and fail without LED power', async () => {
  const lab = loadLab('lab3-optical-ppg.json');
  const breadboard = new BreadboardModel(lab.initialBoard);
  const wires = [
    { id: 'w_5v', holeA: 'j13', holeB: 'BP13', colorName: 'Red' },
    { id: 'w_gnd', holeA: 'j15', holeB: 'BN15', colorName: 'Black' },
    { id: 'w_led_p', holeA: 'BP22', holeB: 'j22', colorName: 'Red' },
    { id: 'w_led_n', holeA: 'j30', holeB: 'BN30', colorName: 'Black' },
    { id: 'w_ldr_p', holeA: 'BP35', holeB: 'j35', colorName: 'Red' },
    { id: 'w_r10k_n', holeA: 'j43', holeB: 'BN43', colorName: 'Black' },
    { id: 'w_a0', holeA: 'i39', holeB: 'j5', colorName: 'Green' }
  ];
  const simConfig = { powered: true };
  const placedParts = [
    { id: 'nano1', partId: 'arduino-nano', anchorHoleId: 'd2', rotation: 0 },
    { id: 'r330', partId: 'resistor-330-1pct', pinHoles: { P1: 'g22', P2: 'g26' } },
    { id: 'led1', partId: 'led-red', pinHoles: { P1: 'i26', P2: 'i30' } },
    {
      id: 'ldr1',
      partId: 'photoresistor',
      pinHoles: { P1: 'g35', P2: 'g39' },
      props: { lightMode: 'led-ppg', fingerPresent: true, bpm: 72, perfusion: 0.5 }
    },
    { id: 'r10k', partId: 'resistor-10k-1pct', pinHoles: { P1: 'h39', P2: 'h43' } }
  ];
  const connectivity = analyzeCircuit(breadboard, placedParts, wires, CATALOG);
  const dcResult = solveDcCircuit({
    breadboard,
    connectivity,
    placedParts,
    wires,
    catalogMap: CATALOG,
    simConfig
  });
  assert.equal(dcResult.converged, true);
  assert.equal(dcResult.partResults.get('ldr1')?.pulseActive, true);

  const ppgSketch = ARDUINO_EXAMPLE_SKETCHES.find((s) => s.id === 'ppg-ldr-plotter');
  assert.ok(ppgSketch);
  let sampleIdx = 0;
  const runner = createArduinoRunner({
    clockScale: 20,
    readPinVoltage(pinId) {
      if (pinId !== 'A0') return 0;
      const tSec = sampleIdx * 0.02;
      sampleIdx += 1;
      const liveDc = solveDcCircuit({
        breadboard,
        connectivity,
        placedParts,
        wires,
        catalogMap: CATALOG,
        simConfig,
        timeSec: tSec
      });
      return liveDc.getHoleVoltage('j5') - liveDc.getHoleVoltage('j15');
    }
  });
  const startRes = runner.start(ppgSketch.code);
  assert.equal(startRes.ok, true, startRes.error);
  const streamed = await waitFor(() => runner.getState().serialLines.length >= 6);
  const arduinoState = runner.getState();
  runner.stop();
  assert.equal(streamed, true, 'Expected ppg-ldr-plotter sketch to stream >= 6 lines');

  const evalPass = evaluateLab(
    lab,
    {
      breadboard,
      connectivity,
      placedParts,
      wires,
      catalogMap: CATALOG,
      simConfig,
      dcResult,
      arduinoState,
      arduinoCode: ppgSketch.code,
      visibleInstruments: new Set(['arduino'])
    },
    { 'step-plot::c-manual': true }
  );
  assert.equal(evalPass.allPassed, true, JSON.stringify(evalPass, null, 2));
  assert.equal(evalPass.completedSteps, 4);

  // Negative: removing 330 Ω resistor kills LED light and disables PPG pulseActive
  const darkParts = placedParts.filter((p) => p.id !== 'r330');
  const darkConn = analyzeCircuit(breadboard, darkParts, wires, CATALOG);
  const darkDc = solveDcCircuit({
    breadboard,
    connectivity: darkConn,
    placedParts: darkParts,
    wires,
    catalogMap: CATALOG,
    simConfig
  });
  assert.equal(darkDc.partResults.get('led1')?.ledBrightness, 0);
  assert.equal(darkDc.partResults.get('ldr1')?.pulseActive, false);
  const darkEval = evaluateLab(lab, {
    breadboard,
    connectivity: darkConn,
    placedParts: darkParts,
    wires,
    catalogMap: CATALOG,
    simConfig,
    dcResult: darkDc,
    arduinoState,
    arduinoCode: ppgSketch.code
  });
  assert.equal(findCheckResult(darkEval, 'c-led')?.passed, false);
});

test('Lab 4 E2E (lab4-isolated-emg-fir.json): real isolation, live capacitor stepper & FIR.h pass full lab and catch faults', async () => {
  const lab = loadLab('lab4-isolated-emg-fir.json');
  const preset = buildPresetCircuit('emg-isolated-safe');
  const breadboard = new BreadboardModel(preset.boardConfig);
  const connectivity = analyzeCircuit(breadboard, preset.placedParts, preset.wires, CATALOG);
  const dcResult = solveDcCircuit({
    breadboard,
    connectivity,
    placedParts: preset.placedParts,
    wires: preset.wires,
    catalogMap: CATALOG,
    simConfig: preset.simConfig
  });
  const isolationResult = analyzeCircuitIsolation({
    breadboard,
    placedParts: preset.placedParts,
    wires: preset.wires,
    catalogMap: CATALOG,
    connectivity,
    simConfig: preset.simConfig,
    dcResult
  });

  const stepper = createLiveCircuitStepper({
    breadboard,
    connectivity,
    placedParts: preset.placedParts,
    wires: preset.wires,
    catalogMap: CATALOG,
    simConfig: preset.simConfig
  });

  const emgSketch = ARDUINO_EXAMPLE_SKETCHES.find((s) => s.id === 'fir-emg-filter');
  assert.ok(emgSketch);
  let sampleIdx = 0;
  const nano = preset.placedParts.find((p) => p.partId === 'arduino-nano');
  const a0Hole = connectivity.getPinHole(nano.id, 'A0');
  const gndHole = connectivity.getPinHole(nano.id, 'GND_BOT');
  const findNetId = (stripId) => {
    for (const [netId, net] of connectivity.nets.entries()) {
      if (net.strips.has(stripId)) return netId;
    }
    return null;
  };
  const a0Net = findNetId(a0Hole.stripId);
  const gndNet = findNetId(gndHole.stripId);
  const runner = createArduinoRunner({
    clockScale: 20,
    readPinVoltage(pinId) {
      if (pinId !== 'A0') return 0;
      const snap = stepper.stepToTime(sampleIdx * 0.01);
      sampleIdx += 1;
      const vA0 = a0Net ? snap.nodeVoltages.get(a0Net) ?? 0 : 0;
      const vGnd = gndNet ? snap.nodeVoltages.get(gndNet) ?? 0 : 0;
      return vA0 - vGnd;
    }
  });
  const startRes = runner.start(emgSketch.code);
  assert.equal(startRes.ok, true, startRes.error);
  const streamed = await waitFor(() => runner.getState().serialLines.length >= 6);
  const arduinoState = runner.getState();
  runner.stop();
  assert.equal(streamed, true, 'Expected fir-emg-filter sketch to stream >= 6 lines');

  const evalPass = evaluateLab(lab, {
    breadboard,
    connectivity,
    placedParts: preset.placedParts,
    wires: preset.wires,
    catalogMap: CATALOG,
    simConfig: preset.simConfig,
    dcResult,
    isolationResult,
    arduinoState,
    arduinoCode: emgSketch.code,
    visibleInstruments: new Set(['arduino'])
  });
  assert.equal(evalPass.allPassed, true, JSON.stringify(evalPass, null, 2));
  assert.equal(evalPass.completedSteps, 4);

  // Negative 1: disabling ADuM3160 fails c-iso-safe
  const noIsoCfg = { ...preset.simConfig, usbIsolatorEnabled: false };
  const noIsoRes = analyzeCircuitIsolation({
    breadboard,
    placedParts: preset.placedParts,
    wires: preset.wires,
    catalogMap: CATALOG,
    connectivity,
    simConfig: noIsoCfg,
    dcResult
  });
  const noIsoEval = evaluateLab(lab, {
    breadboard,
    connectivity,
    placedParts: preset.placedParts,
    wires: preset.wires,
    catalogMap: CATALOG,
    simConfig: noIsoCfg,
    dcResult,
    isolationResult: noIsoRes,
    arduinoState,
    arduinoCode: emgSketch.code
  });
  assert.equal(findCheckResult(noIsoEval, 'c-iso-safe')?.passed, false);

  // Negative 2: bypassing 1 µF HPF capacitor fails c-iso-safe
  const bypassWires = [
    ...preset.wires,
    { id: 'w_bypass_hpf', holeA: 'b30', holeB: 'a35', colorName: 'Yellow' }
  ];
  const bypassConn = analyzeCircuit(breadboard, preset.placedParts, bypassWires, CATALOG);
  const bypassIso = analyzeCircuitIsolation({
    breadboard,
    placedParts: preset.placedParts,
    wires: bypassWires,
    catalogMap: CATALOG,
    connectivity: bypassConn,
    simConfig: preset.simConfig,
    dcResult
  });
  const bypassEval = evaluateLab(lab, {
    breadboard,
    connectivity: bypassConn,
    placedParts: preset.placedParts,
    wires: bypassWires,
    catalogMap: CATALOG,
    simConfig: preset.simConfig,
    dcResult,
    isolationResult: bypassIso,
    arduinoState,
    arduinoCode: emgSketch.code
  });
  assert.equal(findCheckResult(bypassEval, 'c-iso-safe')?.passed, false);

  // Negative 3: stripping #include <FIR.h> fails c-ard-fir
  const noFirEval = evaluateLab(lab, {
    breadboard,
    connectivity,
    placedParts: preset.placedParts,
    wires: preset.wires,
    catalogMap: CATALOG,
    simConfig: preset.simConfig,
    dcResult,
    isolationResult,
    arduinoState,
    arduinoCode: emgSketch.code.replace('#include <FIR.h>', '')
  });
  assert.equal(findCheckResult(noFirEval, 'c-ard-fir')?.passed, false);
});
