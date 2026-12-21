# Release Audit Framework

A fast, trustworthy verification workflow for major updates to **Bioelectrical Lab Sim**. One command produces a readable Markdown scorecard backed by real solvers, fault-injection tests, and headless Chromium UI checks.

---

## 1. Quick Start Commands

| Purpose | Command | Expected Result |
|---|---|---|
| **Full Release Scorecard (with live browser)** | `npm run audit:release -- --with-ui` | Prints Markdown scorecard across static parity, all 7 test categories, and Chromium UI checks (`0` failures, `0` skipped) |
| **Save Scorecard to File** | `npm run audit:release -- --with-ui --write report.md` | Same as above, plus writes the Markdown report to `report.md` (used by GitHub Actions `$GITHUB_STEP_SUMMARY`) |
| **Static & Parity Audit Only** | `npm run audit` | Checks syntax, zero-DOM rules, full part/pin & lab parity, preset DC convergence, UI↔model bounds, `[hidden]` CSS guards |
| **All Unit, Lab & Adversarial Tests** | `npm test` | Runs every `tests/*.test.js` file via Node's native test runner |
| **Live Headless Chromium UI Audit** | `npm run audit:ui` | Verifies `1280×720` layout invariants and stateful classroom flows (optional `--screenshots <dir>`) |

> **CI Behavior**: Every push and pull request targeting `main` runs `npm run audit:release -- --with-ui --write "$GITHUB_STEP_SUMMARY"`, publishing the scorecard directly in the GitHub Actions run summary.

---

## 2. What Each Gate Proves (and What It Catches)

| Layer | Script / Suite | Blind Spot Closed |
|---|---|---|
| **Static Integrity & Parity** | [`scripts/audit-repo.mjs`](../scripts/audit-repo.mjs) | JS syntax, zero-DOM `js/sim/*` isolation, **exact** `part.json` ↔ `partsLoader.js` pin label/coord parity, lab `defaultInstrument ∈ allowedInstruments`, DC convergence & zero `ELVIS +5V → Nano VIN` across all 14 presets, UI slider/input bounds matching model clamps, `[hidden]` CSS rules. |
| **Core Circuit Solvers & Math** | `linearAlgebra`, `breadboard`, `connectivity`, `dcSolver`, `transientSolver`, `acSolver`, `rcCalculator` | Real MNA accuracy, Backward-Euler sub-stepping, AD620 `RG` networks & GBW roll-off, rail-saturation AC muting, unpowered IC no-loading, warm-up alignment. |
| **Bioelectrical Transducers & ARB** | `emgModel`, `ppgPulseOx`, `arbModel` | EMG MUAP & hum model, optical LED-coupled PPG, dual-LED Beer-Lambert Pulse-Ox, forward-biased PD clamping, unclipped zero-mean `ppg-arterial`. |
| **IEC 60601 Patient Isolation** | `isolationAnalyzer` | Galvanic isolation, HPF DC-blocking cutoff math, bypass detection, patient rail faults, offending wire tracing. |
| **Arduino Nano Runtime & DSP** | `arduinoRuntime`, `arduinoLibraries` | C++ subset transpiler, balanced casts, in-place bit macros, integer truncation, `INPUT_PULLUP` `digitalWrite`, `analogRead` pin guard, byte `Serial.read()`, causal `#include <FIR.h>`. |
| **Guided Lab Integration (Labs 1–4 E2E)** | [`tests/labIntegration.test.js`](../tests/labIntegration.test.js) | Runs all 4 shipped `labs/*.json` guides end-to-end against **real** DC/Transient/Bode/Arduino/Isolation outputs (zero mocked solver payloads), plus negative checks confirming broken circuits fail the right step. |
| **Adversarial & Cross-Module Contracts** | [`tests/adversarialAudit.test.js`](../tests/adversarialAudit.test.js) | Real solver output schemas passed directly to `labEvaluator` & `scopePanel`, UI↔model bound round-trips, first-principles DSP/physics invariants, 7-row IEC 60601 fault matrix, and Arduino edge-case sketch. |
| **Presets, Bench & UI State** | `presets`, `benchController`, `persistence`, `workspaceLayout`, `scopeHelpers`, `dmmFormat`, `elvismxControls`, `labEvaluator` | Preset behavior, live PWM/RC stepping, DMM VAC ticks, `resetForCleanBoard`, v4/v5 persistence compatibility. |
| **Live Browser UI & Flows** | [`scripts/audit-ui.mjs`](../scripts/audit-ui.mjs) | `1280×720` `0px` outer scroll, single-row tabs, `[hidden]` computed `display: none`, `0px` overlay overlap, `0` console errors/warnings/exceptions across all 4 labs, key presets, and Full Bench — plus stateful checks (FGEN `5%` duty → Lab 1 clears FGEN & opens DMM; `pulseox-tia` AC Autoscale; `arb-ekg-fir` zero warning banner). |

---

## 3. Major-Update Adversarial Review Checklist

Run through these 4 questions before merging any significant change (and update [`docs/SIMULATION_FIDELITY.md`](./SIMULATION_FIDELITY.md) whenever a capability moves between `Modeled`, `Simplified`, and `Not Modeled`):

1. **Cross-Module Contracts**: Does every downstream consumer (`labEvaluator`, `scopePanel`, `dmmPanel`, `bodePanel`) read the **exact** field names emitted by the upstream solver? Are integration tests using real solver outputs instead of hand-crafted mocks?
2. **First-Principles Physics & DSP**: Did we test independent mathematical truth (impulse response order, Nyquist null, analytical $V(1-e^{-t/RC})$, peak clipping, DC mean), plus boundary states (unpowered IC, rail-saturated amp, forward-biased photodiode, shorted `RG`)?
3. **Adversarial Fault Injection (IEC 60601)**: Do faulted circuits reliably fail — including signal-strip bridges (`AI`/`AO`/`FGEN`), ELVIS-powered active ICs, bypassed HPF caps, reference electrode faults, and active voltage-source shorts?
4. **Stateful UI Handoffs**: When switching modes (FGEN → Guided Lab, Preset → Scope Autoscale, Nano tab unmounted → Arduino tick), is stale state cleared, are the right instruments auto-opened/refreshed, and do UI `min`/`max` attributes match model clamps?
