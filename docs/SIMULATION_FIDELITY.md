# Simulation Fidelity & Scope Reference

A concise map of **what Bioelectrical Lab Sim models accurately**, **what it simplifies**, and **what is intentionally out of scope**. Use this reference before designing a lab assignment or interpreting a surprising measurement.

**Legend**
- **Modeled** — Physics/behavior matches the stated model and is verified by automated tests.
- **Simplified** — Pedagogical approximation; reliable inside the noted limits.
- **Not Modeled** — Out of scope; do not build lab exercises that depend on this effect.

---

## 1. Circuit Solvers & Breadboard Components

| Subsystem / Part | Status | Modeled Behavior & Key Constants | Not Modeled / Caveats | Primary Verification |
|---|---|---|---|---|
| **DC Operating Point** (`js/sim/dcSolver.js`) | Modeled | Modified Nodal Analysis (MNA) with active-net pruning, Newton-Raphson loop for diodes/LEDs/IC rails, passive Ohmmeter & Continuity mode, instantaneous `timeSec` sampling for purely resistive dynamic circuits. | Capacitors are treated as `R_CAP_DC = 1 GΩ` open circuits in pure DC solves. | [`tests/dcSolver.test.js`](../tests/dcSolver.test.js) |
| **Transient Solver** (`js/sim/transientSolver.js`) | Modeled | Backward-Euler MNA with automatic sub-stepping for capacitors, RC filters, diodes, op-amps, AD620, dynamic LED→photodiode coupling, and warm-up ending at `t = -dt`. | First-order Backward-Euler introduces small damping on coarse 1-τ jumps (live stepper enforces `minSub = 8` when `dt > 0.005 s`). | [`tests/transientSolver.test.js`](../tests/transientSolver.test.js) |
| **Live Capacitor Stepper** (`createLiveCircuitStepper`) | Modeled | Stateful real-time Backward-Euler stepping routed for Arduino `analogRead()` whenever capacitors or active ICs are present alongside PWM/GPIO/analog stimuli. | Driven by virtual runner elapsed time; not cycle-accurate `16 MHz` hardware timing. | [`tests/presets.test.js`](../tests/presets.test.js), [`tests/transientSolver.test.js`](../tests/transientSolver.test.js) |
| **Small-Signal AC Sweep** (`js/sim/acSolver.js`) | Modeled | Complex MNA ($\mathbf{Y}(j\omega)\mathbf{V} = \mathbf{I}$) linearized around the DC operating point; `1 Hz–100 kHz` start, `10 Hz–1 MHz` stop, `5–40` steps/decade, auto `-3 dB` cutoffs (`cutoffs` & top-level `cutoffHz`). | Linear small-signal only; rail-saturated op-amps/AD620 mute AC gain to ~0 instead of distorting harmonics. | [`tests/acSolver.test.js`](../tests/acSolver.test.js) |
| **Resistors / Capacitors / Pots / Switches** | Modeled | Ideal nominal resistors (`1%` label, no tolerance spread), ideal linear capacitors (`unit: "F"`), linear `10 kΩ` pots (`P1 = CCW`, `P3 = CW`), tactile pushbutton (`0.1 Ω` closed / `1 GΩ` open). | No resistor thermal noise/power burn-out; no capacitor ESR, leakage, or electrolytic reverse breakdown. | [`tests/dcSolver.test.js`](../tests/dcSolver.test.js), `npm run audit` |
| **Diodes, LEDs & Photodiode** | Simplified | Piecewise-linear forward drop & dynamic resistance:<br>• `diode-1n4007`: `Vf = 0.68 V`, `rOn = 2 Ω`, `rOff = 100 MΩ`<br>• `led-red`: `Vf = 1.9 V`, `rOn = 10 Ω`, `rOff = 100 MΩ`<br>• Pulse-Ox PD: `Vf = 0.65 V`, `rOn = 20 Ω`, `R_shunt = 5 MΩ` | No Shockley exponential I–V curve, reverse Zener/avalanche breakdown, junction capacitance, or thermal effects. | [`tests/dcSolver.test.js`](../tests/dcSolver.test.js), [`tests/ppgPulseOx.test.js`](../tests/ppgPulseOx.test.js) |
| **Dual Op-Amp** (`opamp-dual-dip8`) | Simplified | `A_OL = 1e5`, single-pole `GBW = 1 MHz`, `R_in = 10 MΩ`, `R_out = 20 Ω`, output swing `[V_GND + 0.05 V, V_CC − 0.5 V]`. Unpowered IC does not load external dividers. Saturated stage mutes small-signal AC gain. | No slew-rate limiting, input offset voltage, bias current, input common-mode range clipping, or intrinsic noise. | [`tests/acSolver.test.js`](../tests/acSolver.test.js), [`tests/transientSolver.test.js`](../tests/transientSolver.test.js) |
| **AD620 In-Amp** (`inamp-ad620`) | Simplified | `G = min(10000, 1 + 49.4 kΩ / R_G)` via reduced nodal solver (single, series, parallel, pot, shorted `R_G`), `GBW = 12 MHz` (max BW `1 MHz`), `R_in = 10 MΩ`, `R_out = 20 Ω`, swing `[V_S- + 1.1 V, V_S+ − 1.1 V]`. Unpowered IC does not load circuit. | **`RG1`/`RG2` are NOT electrically driven in MNA** (center-tap **Driven Right Leg / DRL** from split gain resistors will not work). Infinite CMRR, no input CM range / diamond-plot clipping, no offset/bias currents. | [`tests/dcSolver.test.js`](../tests/dcSolver.test.js), [`tests/acSolver.test.js`](../tests/acSolver.test.js), [`tests/transientSolver.test.js`](../tests/transientSolver.test.js) |
| **Other Analog/Digital Parts** | Not Modeled | — | Inductors, transformers, BJTs, MOSFETs, comparators, logic gates, crystals, regulators. | — |

---

## 2. Bioelectrical Transducers & Virtual Bench Instruments

| Module / Instrument | Status | Modeled Behavior & Key Limits | Not Modeled / Caveats | Primary Verification |
|---|---|---|---|---|
| **Load Cells** (Full & Half-Bridge) | Modeled | `R0 = 1000 Ω` arms, sensitivity `2 mV/V` per `1000 g` (`0–1000 g` slider, solver clamps `±2000 g`). | No creep, hysteresis, temperature drift, or mechanical resonance. | [`tests/dcSolver.test.js`](../tests/dcSolver.test.js) |
| **3-Pad Surface EMG** | Simplified | Deterministic MUAP burst/continuous spectrum (`37–247 Hz`), `5 kΩ` skin impedance (`RED1`/`RED2`) with `0–50%` mismatch, `0–50 mVpp` 60 Hz hum injected relative to `EMG_BLK`. | No body-to-mains displacement capacitance model or true electrode-skin half-cell DC offset drift. | [`tests/emgModel.test.js`](../tests/emgModel.test.js) |
| **LED + Photoresistor PPG** | Modeled | CdS LDR (`500 Ω` bright to `100 kΩ` dark). In `led-ppg` mode, pulsatile PPG requires `fingerPresent = true` **and** a lit breadboard Red LED (`ledBrightness > 0.05`). | Single optical path; no ambient room-light flicker or motion artifacts. | [`tests/ppgPulseOx.test.js`](../tests/ppgPulseOx.test.js), [`tests/labIntegration.test.js`](../tests/labIntegration.test.js) |
| **True Dual-LED Pulse-Ox** | Simplified | `660 nm` Red + `940 nm` IR LEDs coupled dynamically in transient solves to the silicon photodiode via Beer-Lambert `R`-curve (`SpO₂ 70–100%`, `45–160 BPM`, perfusion `20–100%`), plus forward-bias diode clamp. | No time-division multiplexing (ambient-light subtraction) between Red and IR pulses; no optical crosstalk outside the clip. | [`tests/ppgPulseOx.test.js`](../tests/ppgPulseOx.test.js) |
| **NI ELVISmx ARB** | Modeled | Dual-channel `AO 0`/`AO 1` (`10 Ω` out), built-in Lead-II EKG (`ekg-nsr-72`, `ekg-hum60`, `ekg-wander`), unclipped zero-mean `ppg-arterial`, `10 Hz` sine, and CSV/TSV upload. | Periodic table lookup (linearly interpolated); no arbitrary triggering or burst gating. | [`tests/arbModel.test.js`](../tests/arbModel.test.js) |
| **DMM / VPS / FGEN** | Modeled | DMM (`DC V`, `AC V` true RMS, `Ohm`, `Cont`), VPS (`SUPPLY±`), FGEN (`0.5 Hz–50 kHz`, `0–10 Vpp`, `±5 V` offset, `5%–95%` square duty cycle, `50 Ω` out). | No current-measurement (`A` / `mA`) mode, fuse blow, or compliance current limit readout. | [`tests/dmmFormat.test.js`](../tests/dmmFormat.test.js), [`tests/transientSolver.test.js`](../tests/transientSolver.test.js) |
| **Oscilloscope** | Simplified | 2-channel synchronous capture (`AI 0`–`AI 7`, `AO 0`, `AO 1`, `FGEN`, `PROBE`), AC/DC/GND coupling, edge trigger, ΔT/freq cursors, AC-aware Autoscale. | No phosphor persistence, XY mode, FFT spectrum, math channels, or 10× probe attenuation switch. | [`tests/scopeHelpers.test.js`](../tests/scopeHelpers.test.js), `npm run audit:ui` |
| **Bode Analyzer** | Modeled | Small-signal AC sweep (`10 Hz–1 MHz`, `AI 0`–`AI 7` / `FGEN` / `PROBE`), dual gain/phase plot, auto `-3 dB` markers, interactive cursor. | Assumes linear small-signal response around the DC operating point; no large-signal sweep distortion. | [`tests/acSolver.test.js`](../tests/acSolver.test.js), [`tests/labIntegration.test.js`](../tests/labIntegration.test.js) |

---

## 3. Arduino Nano & DSP Runtime

| Feature | Status | Modeled Behavior | Not Modeled / Caveats | Primary Verification |
|---|---|---|---|---|
| **C++ Subset Transpiler** (`js/sim/arduinoRuntime.js`) | Simplified | `setup()`/`loop()`, typed scalars & arrays, local `static` hoisting, balanced-paren C-style casts, integer/byte truncation on non-literal initializers, in-place `bitSet`/`bitClear`/`bitWrite`, `String` subset, loop abort guards. | No pointers/references, `struct`/`class` definitions, `switch`/goto, preprocessor function macros, or dynamic `malloc`/`new`. | [`tests/arduinoRuntime.test.js`](../tests/arduinoRuntime.test.js), [`tests/adversarialAudit.test.js`](../tests/adversarialAudit.test.js) |
| **ATmega328P I/O & Serial** | Simplified | GPIO (`25 Ω` output, `40 kΩ` `INPUT_PULLUP`), `digitalWrite()` on `INPUT` toggles pull-up without lighting `D13` LED, 10-bit `analogRead()` restricted to `A0–A7`, PWM (`490`/`980 Hz`), `Serial.print/println`, `Serial.read()` byte `0..255` or `-1`, Serial Plotter. | No AVR direct port registers (`DDRB`, `PORTB`, `ADMUX`), hardware interrupts (`attachInterrupt`), timers, `SPI`/`Wire`/`I2C`, or EEPROM. | [`tests/arduinoRuntime.test.js`](../tests/arduinoRuntime.test.js), [`tests/adversarialAudit.test.js`](../tests/adversarialAudit.test.js) |
| **Bundled Libraries** (`js/sim/arduinoLibraries.js`) | Modeled | `#include <FIR.h>` true causal circular-buffer convolution with DC gain snapping (zero-sum high-pass safe) and `setGain()`. | External Arduino libraries (e.g., `LiquidCrystal.h`, `Servo.h`) emit a warning and are ignored. | [`tests/arduinoLibraries.test.js`](../tests/arduinoLibraries.test.js) |

---

## 4. IEC 60601 Patient Isolation Analyzer

Pedagogical **topological & single-fault analyzer** ([`js/sim/isolationAnalyzer.js`](../js/sim/isolationAnalyzer.js)) — **not** a certified patient leakage-current (µA) or dielectric hipot tester.

| Check | Status | What It Verifies | Boundary / Caveat | Primary Verification |
|---|---|---|---|---|
| **Galvanic Host Isolation** | Modeled | Requires `ADuM3160` (`usbIsolatorEnabled`) for Nano + EMG; catches bridges from **any** Nano pin or patient electrode to ELVIS mains power **and** signal strips (`AI 0–7±`, `AO 0–1`, `FGEN`), plus ELVIS-powered active ICs (`AD620`, `opamp-dual-dip8`) bridging to isolated nodes (`offendingWireIds`). | Graph connectivity + `< 100 Ω` threshold; does not compute capacitive µA leakage at 60 Hz / 240 Vrms. | [`tests/isolationAnalyzer.test.js`](../tests/isolationAnalyzer.test.js), [`tests/adversarialAudit.test.js`](../tests/adversarialAudit.test.js) |
| **Secondary High-Pass Blocking** | Modeled | Detects un-bypassed series capacitor separating patient electrodes / amp output from downstream acquisition pins and computes $f_c = 1/(2\pi R_{\text{eq}} C_{\text{eq}})$ (including parallel virtual-ground dividers). | Assumes ideal non-shorting capacitor dielectric. | [`tests/isolationAnalyzer.test.js`](../tests/isolationAnalyzer.test.js) |
| **Patient Rail Fault** | Modeled | Flags any signal **or reference** electrode (`EMG_RED1`, `EMG_RED2`, `EMG_BLK`) shorted or `< 100 Ω` coupled to DC supply rails **or active ELVIS `FGEN`/`AO 0`/`AO 1` outputs**. | Only checks registered `PATIENT_APPLIED_SENSOR_SPECS` (currently 3-Pad Surface EMG). | [`tests/isolationAnalyzer.test.js`](../tests/isolationAnalyzer.test.js), [`tests/adversarialAudit.test.js`](../tests/adversarialAudit.test.js) |
| **Lead Current Limiting** (Advisory) | Modeled | Checks for `>= 10 kΩ` series protection resistors on patient signal leads. | Advisory check only; does not change `safe`/`partial`/`hazard` verdict. | [`tests/isolationAnalyzer.test.js`](../tests/isolationAnalyzer.test.js) |

---

## 5. Verified Guided Labs Matrix

| Guided Lab | Real Solvers Exercised in E2E Test | Live Browser Audit |
|---|---|---|
| `lab1-dc-divider` | `analyzeCircuit` → `solveDcCircuit` → `evaluateLab` (LED + 2.5 V divider + DMM VDC, plus reverse-LED & wrong-probe negative checks) | Auto-opens `DMM` dock, clears stale FGEN, `0px` scroll, `0` console issues |
| `lab2-rc-filter-bode` | `solveBodeSweep` + `solveTransientCircuit` + `computeWaveformMetrics` → `evaluateLab` (1.59 kHz cutoff + 2.83 Vpp CH1, plus `1 µF` shift negative check) | Layout, `[hidden]`, overlay non-overlap, `0` console issues |
| `lab3-optical-ppg` | `solveDcCircuit` + `createArduinoRunner` (`ppg-ldr-plotter`) → `evaluateLab` (plus unpowered-LED flatline negative check) | Layout, `[hidden]`, overlay non-overlap, `0` console issues |
| `lab4-isolated-emg-fir` | `solveDcCircuit` + `analyzeCircuitIsolation` + `createLiveCircuitStepper` + `createArduinoRunner` (`fir-emg-filter`) → `evaluateLab` (plus no-isolator, bypassed-HPF, and missing-`FIR.h` negative checks) | Layout, `[hidden]`, overlay non-overlap, `0` console issues |
