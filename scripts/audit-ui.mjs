#!/usr/bin/env node
/**
 * Headless Chromium (1280×720) Live UI & Stateful Flow Auditor (`npm run audit:ui`)
 *
 * Flags:
 *   --screenshots <dir>   Optional directory to save PNG screenshots (off by default)
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

function parseArgs(argv) {
  let screenshotDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--screenshots' && argv[i + 1]) {
      screenshotDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { screenshotDir };
}

export function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.replace(/^\/+/, ''));
      const fullPath = path.resolve(REPO_ROOT, rel);
      if (!fullPath.startsWith(REPO_ROOT)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      fs.readFile(fullPath, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(fullPath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(data);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, retries = 40) {
  for (let i = 0; i < retries; i += 1) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      // retry while Chrome initializes CDP
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for CDP endpoint ${url}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.consoleIssues = [];
    this.exceptions = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        if (msg.method === 'Runtime.exceptionThrown') {
          this.exceptions.push(
            msg.params?.exceptionDetails?.text ||
              msg.params?.exceptionDetails?.exception?.description ||
              'Unknown exception'
          );
        } else if (msg.method === 'Runtime.consoleAPICalled') {
          const type = msg.params?.type;
          if (type === 'error' || type === 'warning') {
            const text = (msg.params?.args || [])
              .map((a) => a.value ?? a.description ?? JSON.stringify(a))
              .join(' ');
            this.consoleIssues.push(`[${type}] ${text}`);
          }
        } else if (msg.method === 'Console.messageAdded') {
          const m = msg.params?.message;
          if (m && (m.level === 'error' || m.level === 'warning')) {
            this.consoleIssues.push(`[console.${m.level}] ${m.text}`);
          }
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res.exceptionDetails) {
      throw new Error(
        `JS eval failed: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`
      );
    }
    return res.result?.value;
  }

  async screenshot(screenshotDir, filename) {
    if (!screenshotDir) return null;
    fs.mkdirSync(screenshotDir, { recursive: true });
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    const outPath = path.join(screenshotDir, filename);
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
    return outPath;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function checkLayoutInvariants(cdp, label) {
  const report = await cdp.eval(`(() => {
    const html = document.documentElement;
    const scrollW = html.scrollWidth;
    const scrollH = html.scrollHeight;
    const innerW = window.innerWidth;
    const innerH = window.innerHeight;

    const sidebarTabs = document.getElementById('sidebar-tabs');
    const sidebarTabsOverflow = sidebarTabs ? sidebarTabs.scrollWidth > sidebarTabs.clientWidth + 1 : false;

    const dockTabs = document.querySelector('[data-dock-tabs]');
    const dockTabsVisible = dockTabs && dockTabs.offsetParent !== null;
    const dockTabsHeight = dockTabsVisible ? dockTabs.clientHeight : 0;

    const hiddenViolations = [];
    for (const el of document.querySelectorAll('[hidden]')) {
      const disp = getComputedStyle(el).display;
      if (disp !== 'none') {
        hiddenViolations.push({ tag: el.tagName, id: el.id, cls: el.className, disp });
      }
    }

    const overlaySelectors = [
      '#lab-step-bar',
      '#isolation-safety-pill',
      '#short-warning-banner',
      '#probe-mode-banner',
      '#selection-inspector',
      '.zoom-controls'
    ];
    const boxes = [];
    for (const sel of overlaySelectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const st = getComputedStyle(el);
      if (el.hidden || st.display === 'none' || st.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      boxes.push({ sel, left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    }
    const overlaps = [];
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i];
        const b = boxes[j];
        const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        if (ix > 1 && iy > 1) overlaps.push({ a: a.sel, b: b.sel, ix, iy });
      }
    }

    const warnEl = document.getElementById('short-warning-banner');
    const warningBannerVisible = Boolean(
      warnEl && !warnEl.hidden && getComputedStyle(warnEl).display !== 'none'
    );
    const warningText = warningBannerVisible ? warnEl.textContent.trim() : '';

    return {
      scrollOk: scrollW <= innerW + 1 && scrollH <= innerH + 1,
      scrollW, scrollH, innerW, innerH,
      sidebarTabsOverflow,
      dockTabsSingleRow: !dockTabsVisible || dockTabsHeight <= 36,
      dockTabsHeight,
      hiddenViolations,
      overlaps,
      warningBannerVisible,
      warningText
    };
  })()`);

  const problems = [];
  if (!report.scrollOk) {
    problems.push(`outer scroll ${report.scrollW}x${report.scrollH} > ${report.innerW}x${report.innerH}`);
  }
  if (report.sidebarTabsOverflow) problems.push('#sidebar-tabs overflow');
  if (!report.dockTabsSingleRow) problems.push(`[data-dock-tabs] height ${report.dockTabsHeight} > 36px`);
  if (report.hiddenViolations.length > 0) {
    problems.push(`[hidden] violations: ${JSON.stringify(report.hiddenViolations)}`);
  }
  if (report.overlaps.length > 0) {
    problems.push(`overlay overlaps: ${JSON.stringify(report.overlaps)}`);
  }
  console.log(`[${label}] ${problems.length === 0 ? 'PASS' : 'FAIL'}${problems.length ? ' — ' + problems.join(' | ') : ''}`);
  return { report, problems };
}

async function main() {
  const { screenshotDir } = parseArgs(process.argv.slice(2));
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    console.error('ERROR: No Chrome/Chromium binary found (checked CHROME_PATH, google-chrome, chromium, chromium-browser).');
    process.exit(1);
  }

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bio-sim-ui-audit-'));
  const { server, url } = await startStaticServer();
  const cdpPort = await getFreePort();
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--proxy-bypass-list=127.0.0.1;localhost',
      `--remote-debugging-port=${cdpPort}`,
      '--window-size=1280,720',
      `--user-data-dir=${profileDir}`,
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  let cdp;
  let viewsChecked = 0;
  let viewsPassed = 0;
  let flowsChecked = 0;
  let flowsPassed = 0;
  const failures = [];

  const recordView = async (label) => {
    viewsChecked += 1;
    const res = await checkLayoutInvariants(cdp, label);
    if (res.problems.length === 0) viewsPassed += 1;
    else failures.push({ label, problems: res.problems });
    return res;
  };

  try {
    await fetchJson(`http://127.0.0.1:${cdpPort}/json/version`);
    const targets = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`);
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('No page CDP target found.');
    }

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Runtime.enable');
    await cdp.send('Console.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false
    });

    await cdp.send('Page.navigate', { url });
    await sleep(1200);

    // 1. Initial load
    await recordView('initial-load');

    // 2. Stateful flow: FGEN 5% duty -> activate Lab 1 clears FGEN and auto-opens DMM
    await cdp.eval(`(() => { document.getElementById('btn-elvis-mode').click(); })()`);
    await sleep(250);
    await cdp.eval(`(() => {
      const btn = document.querySelector('[data-dock-rail-list] button[data-rail-tab="fgen"], [data-dock-tabs] button[data-dock-tab="fgen"], [data-dock-rail-list] button[title*="Function"]');
      if (btn) btn.click();
    })()`);
    await sleep(300);
    const fgenRes = await cdp.eval(`(() => {
      const sqBtn = document.querySelector('[data-fgen-wave="square"]');
      if (sqBtn) sqBtn.click();
      const input = document.querySelector('[data-fgen-duty-input]');
      if (!input) return { found: false };
      input.value = '5';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      const runBtn = document.querySelector('.elvis-run-btn, .elvis-runstop-btn, button[title*="Run"]');
      if (runBtn && !runBtn.classList.contains('is-running')) runBtn.click();
      return { found: true, value: input.value, min: input.min, max: input.max };
    })()`);
    await sleep(200);
    flowsChecked += 1;
    if (fgenRes.found && fgenRes.value === '5' && fgenRes.min === '5' && fgenRes.max === '95') {
      flowsPassed += 1;
      console.log('[flow:fgen-5pct-duty] PASS');
    } else {
      failures.push({ label: 'flow:fgen-5pct-duty', problems: [JSON.stringify(fgenRes)] });
      console.log(`[flow:fgen-5pct-duty] FAIL — ${JSON.stringify(fgenRes)}`);
    }

    // Activate Lab 1
    await cdp.eval(`(() => {
      const labTab = Array.from(document.querySelectorAll('#sidebar-tabs button')).find(b => /Lab/i.test(b.textContent));
      if (labTab) labTab.click();
    })()`);
    await sleep(250);
    await cdp.eval(`(() => {
      const btn = document.querySelector('[data-load-demo-lab="lab1-dc-divider"]');
      if (btn) btn.click();
    })()`);
    await sleep(450);
    await recordView('lab1-dc-divider');
    const lab1State = await cdp.eval(`(() => {
      const shell = document.querySelector('.app-shell');
      const activeTab = document.querySelector('[data-dock-tabs] button.is-active, [data-dock-tabs] button[aria-selected="true"]');
      const visibleTabs = Array.from(document.querySelectorAll('[data-dock-tabs] button'))
        .filter(b => !b.hidden && getComputedStyle(b).display !== 'none')
        .map(b => b.textContent.trim());
      return {
        dockState: shell?.dataset?.dock || '',
        activeTabText: activeTab?.textContent?.trim() || '',
        visibleTabs
      };
    })()`);
    flowsChecked += 1;
    if (
      lab1State.dockState === 'open' &&
      /DMM/i.test(lab1State.activeTabText) &&
      lab1State.visibleTabs.length === 1
    ) {
      flowsPassed += 1;
      console.log('[flow:lab1-auto-dmm-and-reset] PASS');
    } else {
      failures.push({ label: 'flow:lab1-auto-dmm-and-reset', problems: [JSON.stringify(lab1State)] });
      console.log(`[flow:lab1-auto-dmm-and-reset] FAIL — ${JSON.stringify(lab1State)}`);
    }
    await cdp.screenshot(screenshotDir, 'lab1_dmm.png');

    // 3. Remaining Guided Labs (2–4)
    for (const labId of ['lab2-rc-filter-bode', 'lab3-optical-ppg', 'lab4-isolated-emg-fir']) {
      await cdp.eval(`(() => {
        const exitBtn = document.querySelector('[data-lab-exit], .lab-exit-btn');
        if (exitBtn) exitBtn.click();
      })()`);
      await sleep(200);
      await cdp.eval(`(() => {
        const btn = document.querySelector('[data-load-demo-lab="${labId}"]');
        if (btn) btn.click();
      })()`);
      await sleep(450);
      await recordView(labId);
    }

    await cdp.eval(`(() => {
      const exitBtn = document.querySelector('[data-lab-exit], .lab-exit-btn');
      if (exitBtn) exitBtn.click();
    })()`);
    await sleep(250);

    // 4. Key presets (using exact LAB_PRESETS IDs)
    const presets = ['pulseox-tia', 'arb-ekg-fir', 'emg-isolated-safe', 'rc-lowpass'];
    for (const presetId of presets) {
      await cdp.eval(`(() => {
        const sel = document.getElementById('preset-select');
        sel.value = '${presetId}';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await sleep(600);
      const res = await recordView(`preset-${presetId}`);

      if (presetId === 'pulseox-tia') {
        await cdp.eval(`(() => {
          const scopeTab = Array.from(document.querySelectorAll('[data-dock-tabs] button, [data-dock-rail-list] button'))
            .find(b => /Scope/i.test(b.textContent || b.title));
          if (scopeTab) scopeTab.click();
        })()`);
        await sleep(300);
        await cdp.eval(`(() => {
          const btn = document.querySelector('[data-scope-autoscale], [data-scope-quick-autoscale]');
          if (btn) btn.click();
        })()`);
        await sleep(450);
        const scopeInfo = await cdp.eval(`(() => {
          const coupling0 = document.querySelector('[data-scope-ch-coupling="0"]')?.value || '';
          const ch0Box = document.querySelectorAll('.elvis-scope-ch-box')[0];
          const ch0VdivWrap = ch0Box
            ? Array.from(ch0Box.querySelectorAll('.elvis-dial-wrap')).find(w => /Volts\\/Div/i.test(w.textContent))
            : null;
          const vdivSelect = ch0VdivWrap?.querySelector('select');
          const vdivText = vdivSelect
            ? vdivSelect.options[vdivSelect.selectedIndex]?.text || ''
            : (ch0VdivWrap?.querySelector('input')?.value || ch0VdivWrap?.textContent || '');
          const trigWrap = Array.from(document.querySelectorAll('.elvis-scope-trig-inner .elvis-dial-wrap'))
            .find(w => /Level/i.test(w.textContent));
          const trigVal = trigWrap?.querySelector('input')?.value ?? '';
          const trigText = trigWrap?.textContent?.replace(/\\s+/g, ' ').trim() || '';
          return { coupling0, vdivText: String(vdivText).trim(), trigVal, trigText };
        })()`);
        flowsChecked += 1;
        const scaleMatch = /([0-9.]+)\s*(mV|V)/i.exec(scopeInfo.vdivText);
        const vdivVolts = scaleMatch
          ? Number(scaleMatch[1]) * (/mV/i.test(scaleMatch[2]) ? 0.001 : 1)
          : NaN;
        const trigOk = Number(scopeInfo.trigVal) === 0;
        if (scopeInfo.coupling0 === 'AC' && Number.isFinite(vdivVolts) && vdivVolts <= 0.1 && trigOk) {
          flowsPassed += 1;
          console.log(`[flow:pulseox-ac-autoscale] PASS (${scopeInfo.vdivText}, trig=${scopeInfo.trigVal})`);
        } else {
          failures.push({ label: 'flow:pulseox-ac-autoscale', problems: [JSON.stringify(scopeInfo)] });
          console.log(`[flow:pulseox-ac-autoscale] FAIL — ${JSON.stringify(scopeInfo)}`);
        }
        await cdp.screenshot(screenshotDir, 'pulseox_autoscale.png');

        // Verify Scope exposes AI 0-AI 7 and resolves AI 5 live
        const expectedScopeValues = [
          'AI0', 'AI1', 'AI2', 'AI3', 'AI4', 'AI5', 'AI6', 'AI7',
          'FGEN', 'AO0', 'AO1', 'PROBE'
        ];
        const scopeAiRes = await cdp.eval(`(() => {
          const s0 = document.querySelector('[data-scope-ch-source="0"]');
          const s1 = document.querySelector('[data-scope-ch-source="1"]');
          const vals0 = s0 ? Array.from(s0.options).map(o => o.value) : [];
          const vals1 = s1 ? Array.from(s1.options).map(o => o.value) : [];
          const ch1Enable = document.querySelector('[data-scope-ch-enabled="1"]');
          if (ch1Enable && !ch1Enable.checked) {
            ch1Enable.checked = true;
            ch1Enable.dispatchEvent(new Event('change', { bubbles: true }));
          }
          if (s1) {
            s1.value = 'AI5';
            s1.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return { vals0, vals1, selected1: s1?.value || '' };
        })()`);
        await sleep(250);
        const meas1Text = await cdp.eval(`document.querySelector('[data-scope-meas-1]')?.textContent?.trim() || ''`);
        await recordView('preset-pulseox-tia-scope-ai5');
        await cdp.eval(`(() => {
          const ch1Enable = document.querySelector('[data-scope-ch-enabled="1"]');
          if (ch1Enable && ch1Enable.checked) {
            ch1Enable.checked = false;
            ch1Enable.dispatchEvent(new Event('change', { bubbles: true }));
          }
        })()`);
        await sleep(150);
        flowsChecked += 1;
        const valsOk =
          JSON.stringify(scopeAiRes.vals0) === JSON.stringify(expectedScopeValues) &&
          JSON.stringify(scopeAiRes.vals1) === JSON.stringify(expectedScopeValues) &&
          scopeAiRes.selected1 === 'AI5';
        const measOk = meas1Text.includes('AI 5+');
        if (valsOk && measOk) {
          flowsPassed += 1;
          console.log(`[flow:scope-ai2-ai7] PASS (meas1="${meas1Text}")`);
        } else {
          failures.push({
            label: 'flow:scope-ai2-ai7',
            problems: [JSON.stringify({ scopeAiRes, meas1Text })]
          });
          console.log(`[flow:scope-ai2-ai7] FAIL — ${JSON.stringify({ scopeAiRes, meas1Text })}`);
        }
      }

      if (presetId === 'arb-ekg-fir') {
        flowsChecked += 1;
        if (!res.report.warningBannerVisible) {
          flowsPassed += 1;
          console.log('[flow:arb-ekg-fir-clean] PASS');
        } else {
          failures.push({ label: 'flow:arb-ekg-fir-clean', problems: [res.report.warningText] });
          console.log(`[flow:arb-ekg-fir-clean] FAIL — ${res.report.warningText}`);
        }
        await cdp.screenshot(screenshotDir, 'arb_ekg_fir.png');
      }

      if (presetId === 'rc-lowpass') {
        await cdp.eval(`(() => {
          const bodeTab = Array.from(document.querySelectorAll('[data-dock-tabs] button, [data-dock-rail-list] button'))
            .find(b => /Bode/i.test(b.textContent || b.title));
          if (bodeTab) bodeTab.click();
        })()`);
        await sleep(300);

        const expectedBodeIn = [
          'AI0', 'AI1', 'AI2', 'AI3', 'AI4', 'AI5', 'AI6', 'AI7',
          'FGEN', 'PROBE'
        ];
        const expectedBodeOut = [
          'AI0', 'AI1', 'AI2', 'AI3', 'AI4', 'AI5', 'AI6', 'AI7',
          'PROBE'
        ];
        const bodeAiRes = await cdp.eval(`(() => {
          const inSel = document.querySelector('[data-bode-in-source]');
          const outSel = document.querySelector('[data-bode-out-source]');
          const inVals = inSel ? Array.from(inSel.options).map(o => o.value) : [];
          const outVals = outSel ? Array.from(outSel.options).map(o => o.value) : [];
          if (outSel) {
            outSel.value = 'AI4';
            outSel.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return { inVals, outVals, selectedOut: outSel?.value || '' };
        })()`);
        await sleep(250);
        const overlayMsg = await cdp.eval(`document.querySelector('[data-bode-overlay-msg]')?.textContent?.trim() || ''`);
        await recordView('preset-rc-lowpass-bode-ai4');

        await cdp.eval(`(() => {
          const outSel = document.querySelector('[data-bode-out-source]');
          if (outSel) {
            outSel.value = 'AI1';
            outSel.dispatchEvent(new Event('change', { bubbles: true }));
          }
        })()`);
        await sleep(200);
        await cdp.screenshot(screenshotDir, 'rc_lowpass_bode.png');

        flowsChecked += 1;
        const bodeValsOk =
          JSON.stringify(bodeAiRes.inVals) === JSON.stringify(expectedBodeIn) &&
          JSON.stringify(bodeAiRes.outVals) === JSON.stringify(expectedBodeOut) &&
          bodeAiRes.selectedOut === 'AI4';
        const overlayOk = overlayMsg.includes('AI 4+');
        if (bodeValsOk && overlayOk) {
          flowsPassed += 1;
          console.log(`[flow:bode-ai2-ai7] PASS (overlay="${overlayMsg}")`);
        } else {
          failures.push({
            label: 'flow:bode-ai2-ai7',
            problems: [JSON.stringify({ bodeAiRes, overlayMsg })]
          });
          console.log(`[flow:bode-ai2-ai7] FAIL — ${JSON.stringify({ bodeAiRes, overlayMsg })}`);
        }
      }
    }

    // 5. Full Bench view
    await cdp.eval(`(() => {
      const btn = document.querySelector('[data-dock-expand], [data-dock-rail-expand]');
      if (btn) btn.click();
    })()`);
    await sleep(450);
    await recordView('full-bench');

    const consoleCount = cdp.consoleIssues.length;
    const excCount = cdp.exceptions.length;
    if (consoleCount > 0) {
      failures.push({ label: 'console-issues', problems: cdp.consoleIssues });
    }
    if (excCount > 0) {
      failures.push({ label: 'exceptions', problems: cdp.exceptions });
    }

    const summary = {
      viewsChecked,
      viewsPassed,
      flowsChecked,
      flowsPassed,
      consoleIssues: consoleCount,
      exceptions: excCount,
      passed: failures.length === 0
    };
    console.log(`UI_AUDIT_SUMMARY: ${JSON.stringify(summary)}`);
    if (!summary.passed) {
      console.error('UI AUDIT FAILURES:', JSON.stringify(failures, null, 2));
      process.exitCode = 1;
    }
  } finally {
    cdp?.close();
    chrome.kill('SIGTERM');
    await sleep(200);
    try {
      chrome.kill('SIGKILL');
    } catch {
      // ignore
    }
    server.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
