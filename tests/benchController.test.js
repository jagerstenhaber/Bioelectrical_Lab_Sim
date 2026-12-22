import test from 'node:test';
import assert from 'node:assert/strict';

import { BreadboardModel } from '../js/breadboard.js';
import { analyzeCircuit } from '../js/connectivity.js';
import { createBenchController, normalizeSimConfig } from '../js/controllers/benchController.js';
import { LAB_PRESETS } from '../js/presets.js';

function createFakeCatalogMap() {
  return new Map([
    ['arduino-nano', { id: 'arduino-nano', name: 'Arduino Nano', placement: 'footprint', pins: [] }],
    ['resistor-10k-1pct', { id: 'resistor-10k-1pct', name: '10k Resistor', placement: 'two-lead', pins: [] }],
    ['resistor-1k-1pct', { id: 'resistor-1k-1pct', name: '1k Resistor', placement: 'two-lead', pins: [] }],
    ['resistor-330-1pct', { id: 'resistor-330-1pct', name: '330 Resistor', placement: 'two-lead', pins: [] }],
    ['pot-side-turn', { id: 'pot-side-turn', name: 'Potentiometer', placement: 'footprint', pins: [] }],
    ['led-red', { id: 'led-red', name: 'Red LED', placement: 'two-lead', pins: [] }],
    ['cap-100nf', { id: 'cap-100nf', name: '100 nF Cap', placement: 'two-lead', pins: [] }],
    ['opamp-dual-dip8', { id: 'opamp-dual-dip8', name: 'Dual Op-Amp', placement: 'footprint', pins: [] }],
    ['inamp-ad620', { id: 'inamp-ad620', name: 'AD620', placement: 'footprint', pins: [] }]
  ]);
}

test('normalizeSimConfig clamps invalid values and preserves unknown future keys', () => {
  const normalized = normalizeSimConfig({
    powered: false,
    elvisSupplyPos: 99,
    elvisSupplyNeg: -99,
    loadCellForceGrams: 5000,
    futureBodeSetting: { startHz: 10, stopHz: 10000 },
    arduinoPinStates: { D2: true }
  });

  assert.equal(normalized.powered, false);
  assert.equal(normalized.elvisSupplyPos, 12);
  assert.equal(normalized.elvisSupplyNeg, -12);
  assert.equal(normalized.loadCellForceGrams, 1000);
  assert.deepEqual(normalized.arduinoPinStates, { D2: true });
  assert.deepEqual(normalized.futureBodeSetting, { startHz: 10, stopHz: 10000 });
});

test('BenchController handles probe picking, pruning, fast simulation tick, and persistence preservation', () => {
  const breadboard = new BreadboardModel({ elvisMode: true });
  const catalogMap = createFakeCatalogMap();
  let placedParts = [];
  let wires = [
    { id: 'w1', holeA: 'ELV_51D', holeB: 'a20', color: '#ef4444', colorName: 'Red' },
    { id: 'w2', holeA: 'ELV_53D', holeB: 'a21', color: '#1e293b', colorName: 'Black' }
  ];
  let connectivity = analyzeCircuit(breadboard, placedParts, wires, catalogMap);
  let interactionMode = 'probe-red';
  let saveCalls = 0;
  let warnCalls = 0;

  const bench = createBenchController({
    getBoardContext: () => ({
      breadboard,
      connectivity,
      placedParts,
      wires,
      catalogMap,
      runtimeOverlayLayer: null
    }),
    getInteractionMode: () => interactionMode,
    setInteractionMode: (mode) => {
      interactionMode = mode;
    },
    onWarningsAndStatusRefresh: () => {
      warnCalls++;
    },
    onSave: () => {
      saveCalls++;
    }
  });

  // Handle probe-red hole pick
  assert.equal(bench.handleProbeHolePicked('probe-red', { id: 'e20' }), true);
  assert.equal(bench.dmmState.probeRed, 'e20');
  assert.equal(interactionMode, 'build');
  assert.ok(bench.dcResult);
  assert.ok(Math.abs(bench.dcResult.getHoleVoltage('e20') - 15) < 1e-6);
  assert.equal(warnCalls, 1);
  assert.equal(saveCalls, 1);

  // Handle remaining probe modes
  assert.equal(bench.handleProbeHolePicked('probe-black', { id: 'e21' }), true);
  assert.equal(bench.dmmState.probeBlack, 'e21');
  assert.equal(bench.handleProbeHolePicked('probe-fgen', { id: 'f10' }), true);
  assert.equal(bench.simConfig.fgen.probeHole, 'f10');
  assert.equal(bench.handleProbeHolePicked('probe-arb-ao0', { id: 'f13' }), true);
  assert.equal(bench.simConfig.arb.ao0.probeHole, 'f13');
  assert.equal(bench.handleProbeHolePicked('probe-arb-ao1', { id: 'f14' }), true);
  assert.equal(bench.simConfig.arb.ao1.probeHole, 'f14');
  assert.equal(bench.handleProbeHolePicked('probe-scope-ch0', { id: 'f11' }), true);
  assert.equal(bench.scopeState.ch0.probeHole, 'f11');
  assert.equal(bench.handleProbeHolePicked('probe-scope-ch1', { id: 'f12' }), true);
  assert.equal(bench.scopeState.ch1.probeHole, 'f12');
  assert.equal(bench.handleProbeHolePicked('build', { id: 'a1' }), false);

  // Prune invalid probes when switching off ELVIS mode
  bench.dmmState.probeRed = 'ELV_51D';
  bench.simConfig.arb.ao0.probeHole = 'ELV_31A';
  breadboard.configure({ elvisMode: false });
  bench.pruneInvalidProbes();
  assert.equal(bench.dmmState.probeRed, null);
  assert.equal(bench.simConfig.arb.ao0.probeHole, null);

  // Unknown future keys survive applySimState -> getSimStateSnapshot round-trip
  bench.applySimState({
    simConfig: { powered: false, futureSimKey: 42 },
    futureIdeBuffer: 'void setup() {}',
    futureBodeConfig: { pointsPerDecade: 10 }
  });
  const snap = bench.getSimStateSnapshot();
  assert.equal(snap.simConfig.powered, false);
  assert.equal(snap.simConfig.futureSimKey, 42);
  assert.equal(snap.futureIdeBuffer, 'void setup() {}');
  assert.deepEqual(snap.futureBodeConfig, { pointsPerDecade: 10 });
});

test('BenchController loadPreset resets topology and loads preset state cleanly', () => {
  const breadboard = new BreadboardModel({ elvisMode: false });
  let resetPayload = null;
  const presetSelect = { value: '' };

  const bench = createBenchController({
    presetSelect,
    getBoardContext: () => ({ breadboard }),
    onCircuitTopologyReset: (payload) => {
      resetPayload = payload;
    }
  });

  bench.loadPreset(LAB_PRESETS[4].id); // rc-lowpass
  assert.ok(resetPayload);
  assert.equal(resetPayload.boardConfig.elvisMode, true);
  assert.equal(presetSelect.value, 'rc-lowpass');
  assert.equal(bench.simConfig.fgen.enabled, true);
  assert.equal(bench.simConfig.fgen.frequencyHz, 1592);
  bench.destroy();
});

test('BenchController persists arduinoState code, stops runner when power off or Nano removed, and cleans up on destroy()', () => {
  const breadboard = new BreadboardModel({ elvisMode: false });
  const catalogMap = createFakeCatalogMap();
  let placedParts = [];
  const wires = [];
  let connectivity = analyzeCircuit(breadboard, placedParts, wires, catalogMap);

  const bench = createBenchController({
    getBoardContext: () => ({
      breadboard,
      connectivity,
      placedParts,
      wires,
      catalogMap,
      runtimeOverlayLayer: null
    })
  });

  // Restore saved Arduino code via applySimState
  const customCode = 'void setup() { pinMode(13, OUTPUT); }\nvoid loop() { digitalWrite(13, HIGH); delay(50); }';
  bench.applySimState({
    simConfig: { powered: true },
    arduinoState: { code: customCode }
  });
  assert.equal(bench.arduinoCode, customCode);
  assert.equal(bench.arduinoRunner.getState().running, false);

  // Without a placed Arduino Nano, startArduinoSketch refuses to run
  const noNanoRes = bench.startArduinoSketch(customCode, { save: false });
  assert.equal(noNanoRes.ok, false);

  // With a placed Arduino Nano and power ON, startArduinoSketch runs and setSimPower(false) stops it
  placedParts = [{ id: 'nano_1', partId: 'arduino-nano', anchorHoleId: 'd2', rotation: 0 }];
  connectivity = analyzeCircuit(breadboard, placedParts, wires, catalogMap);
  const started = bench.startArduinoSketch(customCode, { save: false });
  assert.equal(started.ok, true);
  assert.equal(bench.arduinoRunner.getState().running, true);

  bench.setSimPower(false);
  assert.equal(bench.arduinoRunner.getState().running, false);

  // Removing Nano while running stops runner and clears arduinoPinStates
  bench.setSimPower(true);
  bench.startArduinoSketch(customCode, { save: false });
  assert.equal(bench.arduinoRunner.getState().running, true);
  placedParts = [];
  connectivity = analyzeCircuit(breadboard, placedParts, wires, catalogMap);
  bench.runSimulation();
  assert.equal(bench.arduinoRunner.getState().running, false);
  assert.deepEqual(bench.simConfig.arduinoPinStates, {});

  // getSimStateSnapshot always serializes empty arduinoPinStates: {} (Blocker #4)
  bench.simConfig.arduinoPinStates = { D9: { mode: 'PWM', dutyCycle: 128, freqHz: 490 } };
  const snap = bench.getSimStateSnapshot();
  assert.equal(snap.arduinoState.code, customCode);
  assert.deepEqual(snap.simConfig.arduinoPinStates, {});

  // Compile error clears arduinoPinStates cleanly
  placedParts = [{ id: 'nano_1', partId: 'arduino-nano', anchorHoleId: 'd2', rotation: 0 }];
  connectivity = analyzeCircuit(breadboard, placedParts, wires, catalogMap);
  bench.simConfig.arduinoPinStates = { D13: { mode: 'OUTPUT', voltage: 5 } };
  const badCompile = bench.startArduinoSketch('void setup() { bad syntax !!!', { save: false });
  assert.equal(badCompile.ok, false);
  assert.deepEqual(bench.simConfig.arduinoPinStates, {});

  // applySimState resets arduinoPinStates to {} even if saved state contained pin states
  bench.applySimState({
    simConfig: { powered: true, arduinoPinStates: { D13: { mode: 'OUTPUT', voltage: 5 } } },
    arduinoState: { code: customCode }
  });
  assert.deepEqual(bench.simConfig.arduinoPinStates, {});

  bench.destroy();
});

test('normalizeSimConfig preserves vpsEnabled and BenchController handles [V] shortcut & live EMG/FGEN readArduinoPinVoltage()', () => {
  assert.equal(normalizeSimConfig({}).vpsEnabled, true);
  assert.equal(normalizeSimConfig({ vpsEnabled: false }).vpsEnabled, false);

  const toggledTabs = [];
  const bb = new BreadboardModel({ elvisMode: true, emgMode: true, sensorPosition: 'right' });
  const catalogMap = new Map([
    [
      'arduino-nano',
      {
        id: 'arduino-nano',
        name: 'Arduino Nano',
        placement: 'footprint',
        pins: [
          { id: 'A0', label: 'A0', dx: 3, dy: 6, role: 'analog' },
          { id: 'D9', label: 'D9', dx: 4, dy: 6, role: 'digital' },
          { id: 'GND_BOT', label: 'GND', dx: 13, dy: 6, role: 'ground' }
        ],
        internalNets: []
      }
    ]
  ]);
  const placedParts = [{ id: 'nano_1', partId: 'arduino-nano', anchorHoleId: 'd2', rotation: 90 }];
  // Wire FGEN (ELV_33D) directly to A0 (j5) and Nano GND_BOT (j15) to ELVIS GROUND (ELV_53D)
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33D', holeB: 'j5', colorName: 'Orange' },
    { id: 'w_gnd', holeA: 'j15', holeB: 'ELV_53D', colorName: 'Black' }
  ];
  const connectivity = analyzeCircuit(bb, placedParts, wires, catalogMap);

  const bench = createBenchController({
    getBoardContext: () => ({
      breadboard: bb,
      connectivity,
      placedParts,
      wires,
      catalogMap,
      runtimeOverlayLayer: null
    })
  });
  bench.workspaceManager = {
    toggleDock(tabId) {
      toggledTabs.push(tabId);
    },
    isInstrumentVisible() {
      return false;
    }
  };

  assert.equal(bench.handleKeydownShortcut('v'), true);
  assert.equal(bench.handleKeydownShortcut('w'), true);
  assert.deepEqual(toggledTabs, ['vps', 'arb']);

  // Enable 1 Hz sine FGEN: 2.0 Vpp, +2.5 V DC offset -> at t=0 s, v = 2.5 V; at t=0.25 s, v = 3.5 V
  bench.simConfig.powered = true;
  bench.simConfig.fgen = {
    enabled: true,
    waveform: 'sine',
    frequencyHz: 1,
    amplitudeVpp: 2.0,
    dcOffsetV: 2.5,
    dutyCycle: 50,
    probeHole: null
  };

  let fakeElapsedMs = 0;
  let fakeRunning = true;
  bench.arduinoRunner = {
    getElapsedMs: () => fakeElapsedMs,
    getState: () => ({ running: fakeRunning, elapsedMs: fakeElapsedMs, pinStates: {} }),
    stop() {},
    reset() {}
  };

  // Decouple arduinoDcDirty from lastInstantSolve: readArduinoPinVoltage must NOT clear arduinoDcDirty
  bench.arduinoDcDirty = true;
  const vAt0 = bench.readArduinoPinVoltage('A0');
  assert.ok(Math.abs(vAt0 - 2.5) < 0.05, `Expected ~2.5 V at t=0 s, got ${vAt0}`);
  assert.equal(bench.arduinoDcDirty, true);

  fakeElapsedMs = 250; // 0.25 s -> +1.0 V peak -> 3.5 V
  const vAtQuarter = bench.readArduinoPinVoltage('A0');
  assert.ok(Math.abs(vAtQuarter - 3.5) < 0.05, `Expected ~3.5 V at t=0.25 s, got ${vAtQuarter}`);

  // Important #5: getArduinoPinVoltages uses lastInstantSolve.result when runner is active with EMG/FGEN
  const livePins = bench.getArduinoPinVoltages();
  assert.ok(Math.abs(livePins.A0 - 3.5) < 0.05, `Expected live Pin Monitor A0 ~3.5 V, got ${livePins.A0}`);

  // runFastArduinoTick clears arduinoDcDirty, re-solves dcResult, and invalidates lastInstantSolve
  bench.runFastArduinoTick();
  assert.equal(bench.arduinoDcDirty, false);
  assert.deepEqual(bench.lastInstantSolve, { tSec: null, result: null });
  assert.ok(bench.dcResult);

  // When power is OFF, readArduinoPinVoltage returns 0 and cache clears on resetTransientAndBode
  bench.simConfig.powered = false;
  assert.equal(bench.readArduinoPinVoltage('A0'), 0);
  bench.resetTransientAndBode();
  assert.deepEqual(bench.lastInstantSolve, { tSec: null, result: null });

  bench.arduinoRunner = null;
  bench.workspaceManager = null;
  bench.destroy();
});

test('BenchController resetForCleanBoard, PWM live stepping, DMM VAC tick, and unmounted updateArduinoUI notification', () => {
  const catalogMap = new Map([
    [
      'arduino-nano',
      {
        id: 'arduino-nano',
        name: 'Arduino Nano',
        placement: 'footprint',
        pins: [
          { id: 'A0', label: 'A0', dx: 3, dy: 6, role: 'analog' },
          { id: 'D9', label: 'D9', dx: 4, dy: 6, role: 'digital' },
          { id: 'GND_TOP', label: 'GND', dx: 13, dy: 0, role: 'ground' },
          { id: 'GND_BOT', label: 'GND', dx: 13, dy: 6, role: 'ground' }
        ],
        internalNets: []
      }
    ],
    [
      'resistor-10k-1pct',
      {
        id: 'resistor-10k-1pct',
        name: '10k Resistor',
        placement: 'two-lead',
        value: 10000,
        unit: 'ohm',
        pins: [{ id: 'P1', label: 'P1' }, { id: 'P2', label: 'P2' }]
      }
    ],
    [
      'cap-100nf',
      {
        id: 'cap-100nf',
        name: '100nF Capacitor',
        placement: 'two-lead',
        value: 1e-7,
        unit: 'F',
        pins: [{ id: 'P1', label: 'P1' }, { id: 'P2', label: 'P2' }]
      }
    ]
  ]);
  const bb = new BreadboardModel({ elvisMode: false });
  const baseParts = [{ id: 'nano_1', partId: 'arduino-nano', anchorHoleId: 'd2', rotation: 0 }];
  const baseConn = analyzeCircuit(bb, baseParts, [], catalogMap);
  const a0Hole = baseConn.getPinHole('nano_1', 'A0');
  const d9Hole = baseConn.getPinHole('nano_1', 'D9');
  const gndHole = baseConn.getPinHole('nano_1', 'GND_TOP');
  const realParts = [
    ...baseParts,
    { id: 'r1', partId: 'resistor-10k-1pct', pinHoles: { P1: `a${d9Hole.col}`, P2: 'a25' } },
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'b25', P2: `b${gndHole.col}` } }
  ];
  const wires = [{ id: 'w_a0', holeA: a0Hole.id, holeB: 'c25', colorName: 'Green' }];
  const realConn = analyzeCircuit(bb, realParts, wires, catalogMap);

  let labNotifyCount = 0;
  let runnerStopped = 0;
  let runnerReset = 0;
  let dmmUpdated = 0;

  const bench = createBenchController({
    getBoardContext: () => ({
      breadboard: bb,
      connectivity: realConn,
      placedParts: realParts,
      wires,
      catalogMap,
      runtimeOverlayLayer: null
    }),
    onLabContextChanged: () => {
      labNotifyCount += 1;
    }
  });
  bench.workspaceManager = {
    isInstrumentVisible: (id) => id === 'dmm',
    updateBenchControls() {}
  };
  bench.arduinoInstrument = null; // explicitly unmounted
  bench.dmmInstrument = {
    update: () => {
      dmmUpdated += 1;
    },
    setRunning() {}
  };
  bench.dmmState = { ...bench.dmmState, mode: 'VAC', running: true, probeRed: 'c25', probeBlack: gndHole.id };

  // 1. updateArduinoUI() must still notify guided lab even when arduinoInstrument is unmounted
  bench.updateArduinoUI();
  assert.equal(labNotifyCount, 1);

  // 2. Active Arduino PWM + RC capacitor triggers live stepping & runFastArduinoTick updates DMM VAC
  bench.simConfig.powered = true;
  bench.simConfig.arduinoPinStates = {
    D9: { mode: 'PWM', dutyCycle: 128, freqHz: 490 }
  };
  let elapsedMs = 2;
  bench.arduinoRunner = {
    getElapsedMs: () => elapsedMs,
    getState: () => ({
      running: true,
      elapsedMs,
      pinStates: { D9: { mode: 'PWM', dutyCycle: 128, freqHz: 490 } }
    }),
    stop: () => {
      runnerStopped += 1;
    },
    reset: () => {
      runnerReset += 1;
    }
  };
  const vPwm = bench.readArduinoPinVoltage('A0');
  assert.ok(Number.isFinite(vPwm), `Expected finite live stepped PWM RC voltage, got ${vPwm}`);
  assert.ok(bench.arduinoLiveStepper, 'Expected live capacitor stepper to be initialized for active PWM + RC');
  dmmUpdated = 0;
  bench.runFastArduinoTick();
  assert.ok(dmmUpdated >= 1, 'Expected runFastArduinoTick to refresh visible DMM in VAC mode');

  // 3. resetForCleanBoard clears stale FGEN, ARB, USB isolator, and stops/resets runner
  bench.simConfig.fgen.enabled = true;
  bench.simConfig.arb.running = true;
  bench.simConfig.usbIsolatorEnabled = true;
  bench.resetForCleanBoard({ usbIsolatorEnabled: false });
  assert.equal(bench.simConfig.fgen.enabled, false);
  assert.equal(bench.simConfig.arb.running, false);
  assert.equal(bench.simConfig.usbIsolatorEnabled, false);
  assert.equal(runnerReset, 1);
  assert.equal(runnerStopped, 0);

  bench.arduinoRunner = null;
  bench.workspaceManager = null;
  bench.destroy();
});

test('BenchController supports AI 2-AI 7 for FGEN-stopped hint, persistence round-trip, and lab evaluation scopeMetrics', () => {
  const breadboard = new BreadboardModel({ elvisMode: true });
  const catalogMap = new Map([
    ['resistor-1k-1pct', { id: 'resistor-1k-1pct', name: '1k Resistor', placement: 'two-lead', value: 1000, unit: 'Ω', pins: [] }],
    ['cap-100nf', { id: 'cap-100nf', name: '100 nF Cap', placement: 'two-lead', value: 100e-9, unit: 'F', pins: [] }]
  ]);
  const placedParts = [
    { id: 'r1', partId: 'resistor-1k-1pct', pinHoles: { P1: 'a10', P2: 'a14' } },
    { id: 'c1', partId: 'cap-100nf', pinHoles: { P1: 'b14', P2: 'b18' } }
  ];
  const wires = [
    { id: 'w_fgen', holeA: 'ELV_33A', holeB: 'e10', colorName: 'Yellow' },
    { id: 'w_gnd', holeA: 'e18', holeB: 'ELV_49A', colorName: 'Black' },
    // Wire FGEN node to AI 2..AI 7 positive inputs (and AI 3-, AI 7- to AIGND)
    { id: 'w_ai2p', holeA: 'ELV_5B', holeB: 'c10', colorName: 'Green' },
    { id: 'w_ai3p', holeA: 'ELV_7C', holeB: 'd10', colorName: 'Green' },
    { id: 'w_ai3n', holeA: 'ELV_8C', holeB: 'ELV_18A', colorName: 'Black' },
    { id: 'w_ai4p', holeA: 'ELV_9D', holeB: 'ELV_33B', colorName: 'Yellow' },
    { id: 'w_ai5p', holeA: 'ELV_11B', holeB: 'ELV_33C', colorName: 'Orange' },
    { id: 'w_ai6p', holeA: 'ELV_13B', holeB: 'ELV_5C', colorName: 'Blue' },
    { id: 'w_ai7p', holeA: 'ELV_15B', holeB: 'c14', colorName: 'Purple' },
    { id: 'w_ai7n', holeA: 'ELV_16B', holeB: 'ELV_18B', colorName: 'Black' }
  ];
  const connectivity = analyzeCircuit(breadboard, placedParts, wires, catalogMap);

  const bench = createBenchController({
    getBoardContext: () => ({
      breadboard,
      connectivity,
      placedParts,
      wires,
      catalogMap,
      runtimeOverlayLayer: null
    })
  });

  // 1. hasFgenNotRunningHint() triggers for AI2-AI6 wired to FGEN when stopped, not for AI7 (post-resistor) or when FGEN enabled
  bench.simConfig.powered = true;
  bench.simConfig.fgen.enabled = false;
  for (const src of ['AI2', 'AI3', 'AI4', 'AI5', 'AI6']) {
    bench.scopeState.ch0 = { ...bench.scopeState.ch0, enabled: true, source: src };
    bench.scopeState.ch1 = { ...bench.scopeState.ch1, enabled: false, source: 'AI1' };
    assert.equal(bench.hasFgenNotRunningHint(), true, `Expected FGEN-stopped hint for ${src} wired to FGEN`);
  }
  bench.scopeState.ch0 = { ...bench.scopeState.ch0, enabled: true, source: 'AI7' };
  assert.equal(bench.hasFgenNotRunningHint(), false, 'Expected no FGEN hint for AI7 on post-resistor node');

  bench.scopeState.ch0 = { ...bench.scopeState.ch0, enabled: true, source: 'AI4' };
  bench.simConfig.fgen.enabled = true;
  bench.simConfig.fgen.frequencyHz = 1592;
  bench.simConfig.fgen.amplitudeVpp = 2.0;
  bench.simConfig.fgen.dcOffsetV = 0.0;
  assert.equal(bench.hasFgenNotRunningHint(), false, 'Expected no FGEN hint while FGEN is running');

  // 2. Persistence round-trip preserves AI4 on ch0 and AI7 on ch1
  bench.applySimState({
    simConfig: {
      powered: true,
      fgen: { enabled: true, waveform: 'sine', frequencyHz: 1592, amplitudeVpp: 2.0, dcOffsetV: 0.0 }
    },
    scopeState: {
      timePerDiv: 0.0002,
      ch0: { enabled: true, source: 'AI4', coupling: 'DC', voltsPerDiv: 0.5, vPos: 0 },
      ch1: { enabled: true, source: 'AI7', coupling: 'DC', voltsPerDiv: 0.5, vPos: 0 }
    },
    bodeState: {
      inputSource: 'AI2',
      outputSource: 'AI7'
    }
  });
  const snap = bench.getSimStateSnapshot();
  assert.equal(snap.scopeState.ch0.source, 'AI4');
  assert.equal(snap.scopeState.ch1.source, 'AI7');
  assert.equal(snap.bodeState.inputSource, 'AI2');
  assert.equal(snap.bodeState.outputSource, 'AI7');

  // 3. getLabEvaluationContext() populates valid scopeMetrics for AI3 (ch0) and AI7 (ch1)
  bench.scopeState.ch0.source = 'AI3';
  bench.scopeState.ch1.source = 'AI7';
  bench.runTransientForInstruments({ forceScopeCapture: true });
  const evalCtx = bench.getLabEvaluationContext();
  assert.ok(evalCtx.scopeMetrics.ch0 && Number.isFinite(evalCtx.scopeMetrics.ch0.vpp), 'Expected valid ch0 metrics for AI3');
  assert.ok(evalCtx.scopeMetrics.ch1 && Number.isFinite(evalCtx.scopeMetrics.ch1.vpp), 'Expected valid ch1 metrics for AI7');
  assert.ok(
    Math.abs(evalCtx.scopeMetrics.ch0.vpp - 2.0) < 0.25,
    `Expected AI3 input Vpp ≈ 2.0 V, got ${evalCtx.scopeMetrics.ch0.vpp}`
  );
  assert.ok(
    Math.abs(evalCtx.scopeMetrics.ch1.vpp - 1.414) < 0.25,
    `Expected AI7 -3 dB output Vpp ≈ 1.414 V, got ${evalCtx.scopeMetrics.ch1.vpp}`
  );

  bench.destroy();
});


