import { chromium } from 'playwright-core';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const options = Object.fromEntries(process.argv.slice(2).map((argument) => {
  const [key, ...value] = argument.replace(/^--/, '').split('=');
  return [key, value.length ? value.join('=') : true];
}));
const mode = options.mode || 'continuous';
const mobile = mode === 'mobile' || options.mobile === true;
const headed = options.headless === true ? false : options.headed === true || mode === 'performance' || mode === 'memory';
const reduced = mode === 'reduced-motion';
const dpr = Number(options.dpr) || (mobile ? 2 : 1);
const url = options.url || 'http://localhost:5173';
const output = resolve(options.output || `tools/artifacts/${mode}${mobile && mode !== 'mobile' ? '-mobile' : ''}`);
const variant = mobile ? 'mobile' : 'desktop';
let CONFIG = null;
let ringMax = Infinity;
/** Chrome scales synthetic wheel deltas under some emulations (mobile at DPR 2 halves them); measured at boot. */
let wheelScale = 1;
const wheel = (dy) => page.mouse.wheel(0, dy / wheelScale);
/** Folders the brief requires for chapters 4 to 7; chapters 1 to 3 follow the manifest's first clip of the chapter. */
const REQUIRED_CHAPTER_CLIPS = { 4: '05_pavilion', 5: '09_tower_rises_dusk', 6: '11_material_library', 7: '14_community' };
const report = {
  mode, url, startedAt: new Date().toISOString(), headed, mobile, reduced, dpr,
  checks: [], errors: [], warnings: [], failedRequests: [], cancelledRequests: [], httpErrors: [],
  measurements: {}, screenshots: [],
};
const frameRequests = new Set();
let browser;
let context;
let page;

function check(name, passed, detail) {
  report.checks.push({ name, passed: Boolean(passed), ...(detail === undefined ? {} : { detail }) });
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : `: ${JSON.stringify(detail).slice(0, 600)}`}`);
}

/**
 * A laptop that sleeps (lid closed, battery maintenance sleep) freezes this process and Chrome together.
 * The heartbeat records every freeze; timing-sensitive steps that overlap one are discarded and re-run.
 */
const suspensions = [];
let lastBeat = Date.now();
setInterval(() => {
  const now = Date.now();
  if (now - lastBeat > 1500) {
    suspensions.push({ at: new Date(now).toISOString(), gapMs: now - lastBeat });
    console.log(`SUSPEND ${now - lastBeat} ms`);
  }
  lastBeat = now;
}, 200).unref();

async function step(label, fn, { tolerateSuspend = false } = {}) {
  for (let attempt = 1; attempt <= 8; attempt++) {
    const marks = { suspensions: suspensions.length, navigations: report.navigations.length, checks: report.checks.length };
    let error = null;
    try { await fn(); } catch (caught) { error = caught; }
    await new Promise(done => setTimeout(done, 300));
    const overlapped = suspensions.length > marks.suspensions;
    // Wall-clock timeouts expire during a sleep, so an error that coincides with one is always retried.
    const suspended = overlapped && (!tolerateSuspend || error !== null);
    const reloaded = report.navigations.length > marks.navigations;
    if (!suspended && !reloaded) { if (error) throw error; return; }
    const discarded = report.checks.splice(marks.checks);
    (report.measurements.suspendRetries ||= []).push({
      label, attempt, reloaded, suspensions: suspensions.slice(marks.suspensions),
      discardedChecks: discarded.length, discardedFailures: discarded.filter(entry => !entry.passed).map(entry => entry.name), error: error?.message?.slice(0, 200),
    });
    console.log(`RETRY ${label} (attempt ${attempt}: ${reloaded ? 'page reloaded' : 'system suspended'})`);
    if (reloaded) await awaitReady();
  }
  check(`${label}: completed without being interrupted by a system suspend`, false);
}

function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const percentile = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] || 0;
  return {
    count: sorted.length,
    p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99),
    max: sorted.at(-1) || 0,
    over20: sorted.filter((value) => value > 20).length,
    over34: sorted.filter((value) => value > 34).length,
  };
}

async function boot() {
  await mkdir(output, { recursive: true });
  browser = await chromium.launch({
    channel: 'chrome', headless: !headed,
    args: ['--enable-precise-memory-info'],
  });
  context = await browser.newContext({
    viewport: headed ? null : mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: headed ? undefined : dpr,
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: reduced ? 'reduce' : 'no-preference',
  });
  page = await context.newPage();
  page.on('console', (message) => {
    // Environment, not the site: OS suspend, and the Vite dev client on the websocket-free test server (tools/vite.test.config.js).
    if (/ERR_NETWORK_IO_SUSPENDED|^WebSocket connection to 'ws:\/\/[^']+' failed|^\[vite\] failed to connect to websocket|^Failed to send error to Vite server/.test(message.text())) { (report.environmentErrors ||= []).push(message.text().slice(0, 160)); return; }
    if (message.type() === 'error') report.errors.push(message.text());
    if (message.type() === 'warning') report.warnings.push(message.text());
  });
  page.on('pageerror', (error) => report.errors.push(error.stack || error.message));
  report.navigations = [];
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) report.navigations.push({ url: frame.url(), at: new Date().toISOString() }); });
  page.on('crash', () => report.errors.push('Renderer crashed'));
  page.on('console', (message) => { if (/boot|\[vite\]/i.test(message.text())) (report.consoleLog ||= []).push({ type: message.type(), text: message.text().slice(0, 300), at: new Date().toISOString() }); });
  context.on('request', (request) => {
    if (/\/frame_\d+\.webp(?:\?|$)/.test(request.url())) frameRequests.add(request.url());
  });
  context.on('requestfailed', (request) => {
    const item = { url: request.url(), error: request.failure()?.errorText };
    if (item.error === 'net::ERR_ABORTED') report.cancelledRequests.push(item);
    else if (item.error === 'net::ERR_NETWORK_IO_SUSPENDED') (report.suspendedRequests ||= []).push(item);
    else report.failedRequests.push(item);
  });
  context.on('response', (response) => {
    if (response.status() >= 400) report.httpErrors.push({ url: response.url(), status: response.status() });
  });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  if (mode === 'production') {
    await page.waitForFunction(() => {
      const loader = document.getElementById('loader');
      return loader?.hidden || getComputedStyle(loader).display === 'none';
    }, null, { timeout: 120_000 });
  } else {
    await awaitReady();
  }
  report.environment = await page.evaluate(() => ({
    userAgent: navigator.userAgent, width: innerWidth, height: innerHeight,
    devicePixelRatio, screen: { width: screen.width, height: screen.height },
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
  }));
  console.log(`Ready ${mode} ${report.environment.width}x${report.environment.height} DPR ${report.environment.devicePixelRatio}`);
}

async function awaitReady() {
  {
    await page.waitForFunction(() => window.__lotl?.ready === true, null, { timeout: 180_000 });
    CONFIG = await page.evaluate(() => JSON.parse(JSON.stringify(window.__lotl.config)));
    ringMax = CONFIG.DECODE.ring[variant].max;
    await page.mouse.move(mobile ? 195 : 720, mobile ? 400 : 450);
    const before = await page.evaluate(() => window.__lotl.lenis.targetScroll);
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(50);
    const moved = await page.evaluate((b) => window.__lotl.lenis.targetScroll - b, before);
    wheelScale = moved > 0 ? moved / 400 : 1;
    await page.mouse.wheel(0, -moved / wheelScale);
    await page.waitForFunction(() => window.__lotl.lenis.isScrolling === false && window.__lotl.lenis.targetScroll === 0, null, { timeout: 10_000 });
    report.measurements.wheelScale = wheelScale;
  }
}

async function state() {
  return page.evaluate(() => ({ engine: window.__lotl.engine.getState({ history: false }), store: window.__lotl.store.stats(), overlays: window.__lotl.overlays.getState() }));
}

async function timelineData() {
  return page.evaluate(() => ({
    timeline: window.__lotl.engine.timeline,
    manifest: window.__lotl.manifest,
    totalScrollPx: window.__lotl.engine.getState({ history: false }).totalScrollPx,
  }));
}

/** Wheel linearly from the current (settled) position to `progress` over `durationMs`. */
/** Pixels from Lenis' current scroll target to the scroll position of film progress `progress` (film starts at 0). */
async function deltaTo(progress) {
  const target = Math.min(1, Math.max(0, progress));
  return page.evaluate((p) => {
    const { engine, lenis } = window.__lotl;
    return p * engine.getState({ history: false }).totalScrollPx - lenis.targetScroll;
  }, target);
}

async function scrub(progress, durationMs) {
  const delta = await deltaTo(progress);
  const events = Math.max(1, Math.round(durationMs / 16));
  const started = Date.now();
  for (let index = 0; index < events; index++) {
    await wheel(delta / events);
    const wait = started + (index + 1) * 16 - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
  }
}

async function settle(timeout = 60_000) {
  await page.waitForFunction(() => window.__lotl.lenis.isScrolling === false, null, { timeout });
  await page.waitForFunction(() => {
    const s = window.__lotl.engine.getState({ history: false });
    return Math.abs(s.currentPos - s.targetPos) < 0.05;
  }, null, { timeout });
}

async function seek(progress, wait = 0) {
  const target = Math.min(1, Math.max(0, progress));
  const delta = await deltaTo(target);
  const steps = Math.max(1, Math.ceil(Math.abs(delta) / 600));
  for (let step = 0; step < steps; step++) {
    await wheel(delta / steps);
    if (steps > 1) await page.waitForTimeout(16);
  }
  await settle(120_000);
  // Synthetic wheel input is occasionally short; correct it and record that it happened.
  for (let attempt = 0; attempt < 3; attempt++) {
    const miss = await deltaTo(target);
    const actual = await page.evaluate(() => window.__lotl.engine.getState({ history: false }).progress);
    if (Math.abs(actual - target) < 0.001) break;
    (report.measurements.seekCorrections ||= []).push({ target, actual, missPx: miss });
    await wheel(miss);
    await settle(120_000);
  }
  await page.waitForFunction(t => Math.abs(window.__lotl.engine.getState({ history: false }).progress - t) < 0.001, target, { timeout: 30_000 });
  if (wait) await page.waitForTimeout(wait);
}

async function startProbe() {
  await page.evaluate(() => {
    window.__browserProbe?.stop?.();
    const data = {
      draws: [], samples: [], transitions: [], chapters: [], gaps: [], labels: [], started: performance.now(),
      blankFrames: [], chapterOverlaps: [], lagRun: 0, maxLagRun: 0, lagRuns: [],
      running: true, lastFrame: null, lastTransition: null, lastChapter: null, lastTime: null, lastLabel: null,
    };
    const preview = document.createElement('canvas');
    preview.width = 16; preview.height = 9;
    const pixelsContext = preview.getContext('2d', { willReadFrequently: true });
    const label = document.querySelector('.knowledge-label');
    let sampleTick = 0;
    function tick(now) {
      if (!data.running) return;
      const root = window.__lotl;
      const engine = root.engine.getState({ history: false });
      if (data.lastTime !== null) data.gaps.push(now - data.lastTime);
      // Decode stall: the engine wanted a frame it could not draw yet (it then shows the nearest decoded one or holds).
      const want = Math.round(engine.currentPos);
      if (engine.drawnFrame !== want && !engine.reducedMotion) data.lagRun++;
      else { if (data.lagRun >= 3) data.lagRuns.push({ ticks: data.lagRun, at: engine.drawnFrame }); data.lagRun = 0; }
      data.maxLagRun = Math.max(data.maxLagRun, data.lagRun);
      data.lastTime = now;
      if (engine.drawnFrame !== data.lastFrame) {
        pixelsContext.drawImage(document.querySelector('.film__canvas'), 0, 0, 16, 9);
        const pixels = pixelsContext.getImageData(0, 0, 16, 9).data;
        let min = 765, max = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const value = pixels[i] + pixels[i + 1] + pixels[i + 2];
          min = Math.min(min, value); max = Math.max(max, value);
        }
        if (max - min < 3 || engine.drawnFrame < 0) data.blankFrames.push({ frame: engine.drawnFrame, min, max });
        data.draws.push({ time: now, frame: engine.drawnFrame, clip: engine.clip, direction: engine.direction,
          requested: Math.round(engine.currentPos), fallbackDraws: engine.stats.fallbackDraws });
        data.lastFrame = engine.drawnFrame;
      }
      const transition = engine.transition || null;
      if (transition) {
        const key = `${transition.type}:${transition.intensity}`;
        if (key !== data.lastTransition) {
          data.transitions.push({ ...transition, direction: engine.direction, clip: engine.clip, time: now });
          data.lastTransition = key;
        }
      }
      const opacities = [...document.querySelectorAll('.chapter[data-chapter]')].map((node) => {
        const css = getComputedStyle(node);
        return { chapter: Number(node.dataset.chapter), opacity: css.display === 'none' || css.visibility === 'hidden' ? 0 : Number(css.opacity) };
      });
      const visible = opacities.filter(entry => entry.opacity > 0);
      if (visible.length > 1) data.chapterOverlaps.push({ visible, frame: engine.drawnFrame });
      const chapterKey = visible.map(entry => entry.chapter).join(',');
      if (chapterKey !== data.lastChapter) {
        data.chapters.push({ visible: visible.map(entry => entry.chapter), clip: engine.clip, direction: engine.direction, time: now });
        data.lastChapter = chapterKey;
      }
      const labelOpacity = Number(getComputedStyle(label).opacity);
      if (labelOpacity !== data.lastLabel) {
        data.labels.push({ opacity: labelOpacity, pos: engine.currentPos, clip: engine.clip, time: now });
        data.lastLabel = labelOpacity;
      }
      if (sampleTick++ % 6 === 0) data.samples.push({
        time: now, frame: engine.drawnFrame, clip: engine.clip,
        store: root.store.stats(),
        memory: performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null,
        live3d: root.live3d?.getState?.() || null,
      });
      requestAnimationFrame(tick);
    }
    data.stop = () => { data.running = false; };
    window.__browserProbe = data;
    requestAnimationFrame(tick);
  });
}

async function stopProbe() {
  return page.evaluate(() => {
    const data = window.__browserProbe;
    data.stop();
    const { stop, ...result } = data;
    return result;
  });
}

function summarizeStore(samples, label) {
  const values = samples.map((sample) => sample.store);
  const max = (list) => Math.max(0, ...list);
  const maxActive = max(values.map(store => store.activeClips));
  const maxBytes = max(values.map(store => store.byteClips));
  const maxByteLength = max(values.map(store => store.byteLength));
  const maxBitmaps = max(values.map(store => Math.max(store.bitmapCount, store.peakBitmaps)));
  const maxReserved = max(values.map(store => Math.max(store.bitmapCount + store.bitmapInFlight, store.peakReserved)));
  check(`${label}: active clip window is previous/current/next only`, samples.length > 0 && maxActive <= 3, maxActive);
  check(`${label}: encoded bytes held for at most three clips`, samples.length > 0 && maxBytes <= 3, { maxBytes, maxMiB: +(maxByteLength / 1048576).toFixed(1) });
  check(`${label}: decoded bitmap ring stays bounded`, maxBitmaps <= ringMax, { maxBitmaps, ringMax });
  check(`${label}: decoded + in-flight bitmaps stay bounded`, maxReserved <= ringMax, { maxReserved, ringMax });
  const outside = values.flatMap((store) => store.clips.filter((clip) => !clip.active && (clip.loaded > 0 || clip.bytes > 0)).map(clip => clip.folder));
  check(`${label}: nothing retained outside the clip window`, outside.length === 0, [...new Set(outside)]);
  const failures = values.flatMap(store => store.failures);
  check(`${label}: no frame fetch or decode failures`, failures.length === 0, [...new Set(failures)].slice(0, 5));
  return { maxActive, maxBytes, maxByteLength, maxBitmaps, maxReserved };
}

async function assertNotBlank(label) {
  const result = await page.evaluate(() => {
    const canvas = document.querySelector('.film__canvas');
    const sample = document.createElement('canvas');
    sample.width = sample.height = 8;
    const ctx = sample.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, 8, 8);
    const pixels = ctx.getImageData(0, 0, 8, 8).data;
    let lit = 0, min = 765, max = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const value = pixels[i] + pixels[i + 1] + pixels[i + 2];
      if (value > 0) lit++;
      min = Math.min(min, value); max = Math.max(max, value);
    }
    return { lit, range: max - min, drawnFrame: window.__lotl?.engine.getState({ history: false }).drawnFrame ?? null, canvasWidth: canvas.width, canvasHeight: canvas.height };
  });
  check(`${label}: canvas holds a drawn frame`, result.lit > 0 && result.range >= 3 && result.drawnFrame !== -1, result);
}

async function screenshot(name) {
  const filename = `${name}.png`;
  await page.screenshot({ path: resolve(output, filename) });
  report.screenshots.push(filename);
}

function chapterClipAt(timeline, chapter) { return timeline.clips.find(clip => clip.chapter === chapter); }

async function manifestChecks() {
  const { timeline, manifest } = await timelineData();
  const scale = mobile ? CONFIG.MOBILE_SCROLL_SCALE : 1;
  check('Film section starts at the top of the page', await page.evaluate(() => document.getElementById('film').getBoundingClientRect().top + scrollY === 0));
  check('Fourteen manifest clips on the timeline, 13 intentionally absent', timeline.clips.length === 14 && manifest.clips.length === 14 && !manifest.clips.some(clip => /^13_/.test(clip.folder)), timeline.clips.map(clip => clip.folder));
  check('Timeline follows manifest folder order, frame counts and scrollVh', timeline.clips.every((clip, i) => {
    const def = manifest.clips[i];
    return clip.folder === def.folder && clip.frames === def[`${variant}Frames`] && Math.abs(clip.scrollVh - def.scrollVh * scale) < 1e-8;
  }));
  const expectedVh = manifest.clips.reduce((sum, clip) => sum + clip.scrollVh * scale, 0);
  check(`Film length is the manifest total (${expectedVh.toFixed(1)}vh)`, Math.abs(timeline.totalVh - expectedVh) < 1e-6, timeline.totalVh);
  const height = await page.evaluate(() => window.__lotl.engine.getState({ history: false }).totalScrollPx / innerHeight * 100);
  check('Pinned scroll distance equals the manifest total', Math.abs(height - expectedVh) < 0.2, height);
  check('Every transition is continuous', timeline.clips.every(clip => clip.transitionIn === 'continuous'));
  check('Joins advance exactly one frame', timeline.clips.slice(1).every((clip, i) => clip.posStart === timeline.clips[i].posEnd && clip.frameOffset === timeline.clips[i].frameOffset + timeline.clips[i].frames));
  const overlays = (await state()).overlays;
  for (const chapter of Object.keys(manifest.chapters).map(Number)) {
    const windowEntry = overlays.windows.find(entry => entry.chapter === chapter);
    const expected = REQUIRED_CHAPTER_CLIPS[chapter] || manifest.clips.find(clip => clip.chapter === chapter)?.folder;
    check(`Chapter ${chapter} copy is placed on ${expected}`, windowEntry?.folder === expected, windowEntry);
  }
  check('No glass, bloom, wipe or fade layers exist', await page.locator('.film__glass, .film__bloom, .film__wipe, .film__fade').count() === 0);
}

async function readinessChecks() {
  const readiness = await page.evaluate(() => ({
    ...window.__lotl.readiness,
    loaderPercent: document.querySelector('[data-loader-pct]').textContent,
    loaderHidden: document.querySelector('#loader').hidden,
    drawnFrame: window.__lotl.engine.getState({ history: false }).drawnFrame,
  }));
  const ready = ['fonts', 'manifest', 'bytes', 'ring', 'live3d', 'firstFrame'].every(key => readiness[key] === 1) && readiness.loaderPercent === '100' && readiness.loaderHidden && readiness.drawnFrame === 0;
  check('Loader reveals only after fonts, manifest, clip 1 bytes, opening ring, live layer and first frame', ready, readiness);
}

async function stillnessChecks() {
  await seek(0.37, 0);
  const read = () => page.evaluate(() => { const s = window.__lotl.engine.getState({ history: false }); return { y: scrollY, drawn: s.drawnFrame, target: s.targetPos, current: s.currentPos }; });
  const before = await read();
  await page.waitForTimeout(1500);
  const after = await read();
  check('Stopped page and film never move on their own', Math.abs(after.y - before.y) < 1 && after.drawn === before.drawn && after.target === before.target && after.current === after.target, { before, after });
}

/** Ease rule: after one tick toward a held target, currentPos must move by exactly 12% of the gap. */
async function easingChecks() {
  await seek(0.2, 0);
  const result = await page.evaluate(async () => {
    const { engine } = window.__lotl;
    const total = engine.getState({ history: false }).totalScrollPx;
    window.__lotl.lenis.scrollTo(window.scrollY + total * 0.004, { immediate: true });
    const samples = [];
    for (let i = 0; i < 6; i++) {
      await new Promise(requestAnimationFrame);
      const s = engine.getState({ history: false });
      samples.push({ current: s.currentPos, target: s.targetPos, drawn: s.drawnFrame, round: Math.round(s.currentPos) });
    }
    return samples;
  });
  const ratios = result.slice(1).map((sample, i) => {
    const gapBefore = result[i].target - result[i].current;
    return gapBefore === 0 ? null : (sample.current - result[i].current) / gapBefore;
  }).filter(ratio => ratio !== null && result[0].target === result.at(-1).target);
  check('Playhead eases by currentPos += (targetPos - currentPos) * 0.12', ratios.length >= 3 && ratios.every(ratio => Math.abs(ratio - 0.12) < 1e-6), ratios);
  await settle();
  await page.waitForTimeout(300);
  const settled = await page.evaluate(() => window.__lotl.engine.getState({ history: false }));
  check('Drawn frame is Math.round(currentPos)', settled.drawnFrame === Math.round(settled.currentPos), { drawn: settled.drawnFrame, currentPos: settled.currentPos });
}

async function chapterChecks(direction = 1, takeScreenshots = true) {
  const { timeline, manifest } = await timelineData();
  const chapters = Object.keys(manifest.chapters).map(Number);
  if (direction < 0) chapters.reverse();
  for (const chapter of chapters) {
    await step(`Chapter ${chapter} ${direction > 0 ? 'forward' : 'backward'}`, async () => {
      const clip = chapterClipAt(timeline, chapter);
      const at = (local) => clip.start + (clip.end - clip.start) * local;
      await seek(at(0.35), 1700);
      const visible = await page.locator(`[data-chapter="${chapter}"]`).evaluate((node) => Number(getComputedStyle(node).opacity) > 0.99 && node.getAttribute('aria-hidden') === 'false');
      const others = await page.locator('.chapter').evaluateAll((nodes, own) => nodes.filter(node => Number(node.dataset.chapter) !== own && Number(getComputedStyle(node).opacity) > 0).map(node => node.dataset.chapter), chapter);
      check(`Chapter ${chapter} is fully visible on ${clip.folder} ${direction > 0 ? 'forward' : 'backward'}, alone`, visible && others.length === 0, { others });
      const copy = await page.locator(`[data-chapter="${chapter}"]`).textContent();
      const expected = manifest.chapters[chapter].headline.replaceAll('*', '');
      const normalize = (text) => text.replace(/\s+/g, ' ').trim();
      check(`Chapter ${chapter} headline matches the manifest`, normalize(copy).includes(normalize(expected)), { expected });
      const title = await page.locator('.chapter-indicator__title').textContent();
      check(`Chapter ${chapter} indicator title matches the manifest`, title === manifest.clips[clip.index].chapterTitle, title);
      if (manifest.chapters[chapter].cta) {
        const clickable = await page.locator(`[data-chapter="${chapter}"] .chapter__cta`).evaluate(node => getComputedStyle(node).pointerEvents !== 'none' && node.getAttribute('href') === 'mailto:connect@lotlinfra.com');
        check(`Chapter ${chapter} contact button is clickable while shown`, clickable);
      }
      if (takeScreenshots) await screenshot(`chapter-${chapter}-${direction > 0 ? 'forward' : 'backward'}`);
      await seek(at(direction > 0 ? 0.97 : 0), 1200);
      const hidden = await page.locator(`[data-chapter="${chapter}"]`).evaluate((node) => Number(getComputedStyle(node).opacity) === 0 && node.getAttribute('aria-hidden') === 'true');
      if (chapter !== 1 || direction > 0) check(`Chapter ${chapter} is gone at the ${direction > 0 ? 'end' : 'start'} of ${clip.folder}`, hidden);
    }, { tolerateSuspend: true });
  }
}

async function knowledgeLabelChecks() {
  const { timeline } = await timelineData();
  const tower = chapterClipAt(timeline, CONFIG.KNOWLEDGE_LABEL.chapter);
  const flight = timeline.clips[tower.index + 1];
  const previous = timeline.clips[tower.index - 1];
  const after = timeline.clips[tower.index + 2];
  const KNOWLEDGE_LABEL = CONFIG.KNOWLEDGE_LABEL;
  const ramp = (local) => Math.min(1, Math.max(0, (local - KNOWLEDGE_LABEL.enter) / (KNOWLEDGE_LABEL.full - KNOWLEDGE_LABEL.enter)));
  const points = [
    [previous, 0.9, 0], [tower, 0.3, 0], [tower, 0.59, 0], [tower, 0.62, ramp(0.62)], [tower, 0.8, 1], [tower, 0.99, 1],
    [flight, 0.02, 1 - 0.02 / KNOWLEDGE_LABEL.exit], [flight, 0.18, 1 - 0.18 / KNOWLEDGE_LABEL.exit], [flight, 0.34, 1 - 0.34 / KNOWLEDGE_LABEL.exit], [flight, 0.5, 0], [after, 0.1, 0],
  ];
  for (const direction of [1, -1]) for (const [clip, local, expected] of direction === 1 ? points : [...points].reverse()) {
    await step(`Knowledge Center label point ${clip.folder} ${local} ${direction}`, async () => {
      await seek(clip.start + (clip.end - clip.start) * local);
      const opacity = await page.locator('.knowledge-label').evaluate(node => Number(getComputedStyle(node).opacity));
      check(`Knowledge Center label on ${clip.folder} at ${local}, ${direction > 0 ? 'forward' : 'backward'} (expected ${expected.toFixed(2)})`, Math.abs(opacity - expected) < 0.02, opacity);
      if (local === 0.8) {
        const text = await page.locator('.knowledge-label').textContent();
        check('Knowledge Center label text', text === 'Knowledge Center · Floors 3 & 4', text);
        const overlaps = await page.evaluate(() => {
          const a = document.querySelector('.knowledge-label').getBoundingClientRect();
          return [...document.querySelectorAll('.chapter')].some(node => {
            if (Number(getComputedStyle(node).opacity) === 0) return false;
            const b = node.getBoundingClientRect();
            return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
          });
        });
        check('Knowledge Center label does not overlap chapter copy', !overlaps);
        await screenshot(`knowledge-center-label-${direction > 0 ? 'forward' : 'backward'}`);
      }
    }, { tolerateSuspend: true });
  }
  // Slow, continuous scrub across the label's whole life in both directions: it must rise and fall once.
  for (const direction of [1, -1]) {
    await step(`Knowledge Center label scrub ${direction}`, async () => {
      const from = direction > 0 ? tower.start + (tower.end - tower.start) * 0.5 : flight.start + (flight.end - flight.start) * 0.5;
      const to = direction > 0 ? flight.start + (flight.end - flight.start) * 0.5 : tower.start + (tower.end - tower.start) * 0.5;
      await seek(from);
      await startProbe();
      await scrub(to, 2400);
      await settle();
      const probe = await stopProbe();
      const values = probe.labels.map(entry => entry.opacity);
      const peak = values.indexOf(Math.max(...values));
      const rising = values.slice(0, peak + 1).every((value, i, list) => i === 0 || value >= list[i - 1] - 1e-6);
      const falling = values.slice(peak).every((value, i, list) => i === 0 || value <= list[i - 1] + 1e-6);
      const firstVisible = probe.labels.find(entry => entry.opacity > 0);
      const visibleInTower = firstVisible && (direction > 0 ? firstVisible.clip === tower.index : firstVisible.clip === flight.index);
      check(`Knowledge Center label rises then falls once, ${direction > 0 ? 'forward' : 'backward'} scrub`, values.length > 2 && Math.max(...values) === 1 && rising && falling && values.at(-1) === 0 && visibleInTower, { samples: values.length, peak: Math.max(...values), firstVisible });
    });
  }
}

/** Slow (linear) and fast crossings of every join, in both directions. */
async function joinChecks() {
  const { timeline } = await timelineData();
  const collected = [];
  const probes = [];
  const selected = timeline.clips.slice(1).filter((clip) => options.boundary === undefined || clip.index === Number(options.boundary));
  for (const fast of [false, true]) for (const direction of [1, -1]) {
    const entries = direction === 1 ? selected : [...selected].reverse();
    for (const clip of entries) {
      const previous = timeline.clips[clip.index - 1];
      const span = fast ? 65 : 14;
      const before = clip.start - (previous.end - previous.start) * span / previous.frames;
      const after = clip.start + (clip.end - clip.start) * span / clip.frames;
      const label = `${previous.folder} to ${clip.folder}, ${fast ? 'fast' : 'slow'} ${direction > 0 ? 'forward' : 'backward'}`;
      await step(label, async () => {
        await seek(direction === 1 ? before : after);
        await startProbe();
        await scrub(direction === 1 ? after : before, fast ? 220 : 2400);
        await settle();
        await page.waitForTimeout(100);
        const probe = await stopProbe();
        const changes = probe.draws.slice(1).map((draw, i) => draw.frame - probe.draws[i].frame);
        const seen = new Set(probe.draws.map(draw => draw.clip));
        const crossing = probe.draws.slice(1).map((draw, i) => [probe.draws[i].frame, draw.frame]).find(([a, b]) => (a < clip.frameOffset) !== (b < clip.frameOffset));
        check(`${label}: both clips drawn`, seen.has(previous.index) && seen.has(clip.index), [...seen]);
        check(`${label}: no opposite-direction jumps`, changes.every(delta => delta * direction > 0), changes.filter(delta => delta * direction <= 0));
        if (!fast) {
          check(`${label}: every frame drawn in order`, changes.length >= 2 * span - 2 && changes.every(delta => delta === direction), { drawn: changes.length, irregular: changes.filter(delta => delta !== direction) });
          check(`${label}: join crossed by a single frame step`, crossing && Math.abs(crossing[1] - crossing[0]) === 1, crossing);
        } else {
          check(`${label}: largest step stays proportional to scroll speed`, Math.max(0, ...changes.map(Math.abs)) <= 40, Math.max(0, ...changes.map(Math.abs)));
          // A decoder that falls behind shows as the drawn frame lagging the wanted frame on consecutive ticks.
          // Browser frame pacing (a late animation frame) is measured separately: it is not a loading fault.
          check(`${label}: decoder keeps up (drawn frame never lags the wanted frame for 3+ ticks)`, probe.lagRuns.length === 0 && probe.maxLagRun < 3, { maxLagRun: probe.maxLagRun, lagRuns: probe.lagRuns });
          (report.measurements.fastCrossingPacing ||= []).push({ label, rafGapMs: distribution(probe.gaps), maxLagTicks: probe.maxLagRun });
        }
        check(`${label}: no blank or solid-colour frames`, probe.blankFrames.length === 0, probe.blankFrames);
        check(`${label}: never two chapters at once`, probe.chapterOverlaps.length === 0, probe.chapterOverlaps.slice(0, 3));
        check(`${label}: no composited transitions`, probe.transitions.every(t => t.type === 'continuous' && t.intensity === 0));
        collected.push(...probe.samples);
        probes.push({ label, draws: probe.draws, chapters: probe.chapters });
      });
    }
  }
  report.measurements.joins = summarizeStore(collected, 'All joins');
  await writeFile(resolve(output, 'join-probes.json'), JSON.stringify(probes));
}

/** Cross each join and reverse before the playhead settles: one turn, no blanks, no overlaps. */
async function reversalChecks() {
  const { timeline } = await timelineData();
  const collected = [];
  const selected = timeline.clips.slice(1).filter((clip) => options.boundary === undefined || clip.index === Number(options.boundary));
  for (const direction of [1, -1]) for (const clip of selected) {
    const previous = timeline.clips[clip.index - 1];
    const before = clip.start - (previous.end - previous.start) * 30 / previous.frames;
    const after = clip.start + (clip.end - clip.start) * 30 / clip.frames;
    const label = `${previous.folder} / ${clip.folder} reversal, ${direction > 0 ? 'forward then back' : 'back then forward'}`;
    await step(label, async () => {
      const origin = direction > 0 ? before : after;
      await seek(origin);
      await startProbe();
      await scrub(direction > 0 ? after : before, 260);
      await page.waitForTimeout(140);
      const back = await deltaTo(origin);
      for (let i = 0; i < 16; i++) { await wheel(back / 16); await page.waitForTimeout(16); }
      await settle();
      await page.waitForTimeout(100);
      const probe = await stopProbe();
      const changes = probe.draws.slice(1).map((draw, i) => draw.frame - probe.draws[i].frame).filter(Boolean);
      let turns = 0;
      for (let i = 1; i < changes.length; i++) if (Math.sign(changes[i]) !== Math.sign(changes[i - 1])) turns++;
      const seen = new Set(probe.draws.map(draw => draw.clip));
      check(`${label}: both clips drawn`, seen.has(previous.index) && seen.has(clip.index), [...seen]);
      check(`${label}: exactly one change of direction`, turns === 1 && Math.sign(changes[0]) === direction, { turns, first: changes[0] });
      check(`${label}: no blank frames or chapter overlap`, probe.blankFrames.length === 0 && probe.chapterOverlaps.length === 0, { blanks: probe.blankFrames.length, overlaps: probe.chapterOverlaps.slice(0, 2) });
      collected.push(...probe.samples);
    });
  }
  report.measurements.reversals = summarizeStore(collected, 'Join reversals');
}

/** Long seeks and sudden reversals: chapter handoff must stay serial and the last request must win. */
async function rapidSeekChecks() {
  const { timeline } = await timelineData();
  await startProbe();
  // Each new target is requested 350 ms after the last, long before the previous seek settles.
  for (const progress of [0.04, 0.88, 0.2, 0.7, 0.37, 0.95, 0.01]) {
    await wheel(await deltaTo(progress));
    await page.waitForTimeout(350);
  }
  await settle();
  await page.waitForTimeout(1600);
  const seekProbe = await stopProbe();
  check('Rapid seeks: never two chapters at once', seekProbe.chapterOverlaps.length === 0, seekProbe.chapterOverlaps.slice(0, 3));
  check('Rapid seeks: canvas never blank', seekProbe.blankFrames.length === 0, seekProbe.blankFrames);
  summarizeStore(seekProbe.samples, 'Rapid seeks');
  const final = (await state()).overlays;
  check('Rapid seeks: the latest requested chapter is the one shown', final.shownChapter === 1 && final.visible.length === 1 && final.visible[0].opacity === 1, final.visible);
}

/** Bounce between neighbouring chapter windows faster than a fade lasts. */
async function chapterBounceChecks() {
  const { timeline } = await timelineData();

  // Bounce between neighbouring chapter windows faster than a fade lasts.
  const windowsByChapter = Object.fromEntries((await state()).overlays.windows.map(entry => [entry.chapter, entry]));
  const middle = (chapter) => {
    const clip = chapterClipAt(timeline, chapter);
    return clip.start + (clip.end - clip.start) * 0.4;
  };
  await seek(middle(4), 1700);
  await startProbe();
  const sequence = [5, 4, 6, 5, 7, 6, 5];
  for (const chapter of sequence) {
    await wheel(await deltaTo(middle(chapter)));
    await page.waitForTimeout(220);
  }
  await settle();
  await page.waitForTimeout(1700);
  const bounce = await stopProbe();
  check('Chapter bounce: never two chapters at once', bounce.chapterOverlaps.length === 0, bounce.chapterOverlaps.slice(0, 3));
  const opacityTrace = bounce.chapters.map(entry => entry.visible.join(','));
  const endState = (await state()).overlays;
  check('Chapter bounce: the outgoing chapter reaches zero before the next appears', opacityTrace.every((entry, i) => i === 0 || entry === '' || opacityTrace[i - 1] === '' || opacityTrace[i - 1] === entry), opacityTrace);
  check('Chapter bounce: settles on the last requested chapter', endState.shownChapter === sequence.at(-1) && endState.visible.length === 1 && endState.visible[0].opacity === 1, endState.visible);
  report.measurements.chapterWindows = windowsByChapter;
}

async function filmEndChecks() {
  await seek(1, 400);
  await assertNotBlank('Film end');
  const total = await page.evaluate(() => window.__lotl.engine.getState({ history: false }).totalScrollPx);
  const viewport = await page.evaluate(() => innerHeight);
  for (const extra of [0.25, 0.6]) {
    await wheel(viewport * (extra === 0.25 ? 0.25 : 0.35));
    await page.waitForFunction(() => window.__lotl.lenis.isScrolling === false, null, { timeout: 10_000 });
    await page.waitForTimeout(150);
    const info = await page.evaluate(() => {
      const film = document.getElementById('film').getBoundingClientRect();
      const canvas = document.querySelector('.film__canvas');
      const rect = canvas.getBoundingClientRect();
      return { filmTop: film.top, canvasTop: rect.top, canvasHeight: rect.height, visibility: getComputedStyle(canvas).visibility, display: getComputedStyle(canvas).display };
    });
    check(`Film scrolls away still showing its last frame (${Math.round(extra * 100)}% viewport past the end)`, info.visibility === 'visible' && info.display !== 'none' && Math.abs(info.canvasTop - info.filmTop) < 1 && info.filmTop < 0, info);
    await assertNotBlank(`Film end + ${Math.round(extra * 100)}%`);
    await screenshot(`film-end-${Math.round(extra * 100)}`);
  }
  report.measurements.filmEnd = { totalScrollPx: total };
  await seek(0.99, 0);
}

async function continuousChecks() {
  await manifestChecks();
  await readinessChecks();
  await step('Easing', easingChecks);
  await joinChecks();
  await reversalChecks();
  for (const direction of [1, -1]) await chapterChecks(direction, direction === 1);
  await knowledgeLabelChecks();
  await step('Rapid seeks', rapidSeekChecks);
  await step('Chapter bounces', chapterBounceChecks);
  await step('Stillness', stillnessChecks, { tolerateSuspend: true });
  await step('Film end', filmEndChecks, { tolerateSuspend: true });
}

async function wheelSweep(direction, slow) {
  const { totalScrollPx } = await timelineData();
  const amount = slow ? 18 : 240;
  const interval = slow ? 40 : 16;
  const label = `${slow ? 'slow' : 'fast'}-${direction > 0 ? 'forward' : 'backward'}`;
  await seek(direction > 0 ? 0 : 1, 1400);
  await page.mouse.move(mobile ? 195 : 720, mobile ? 400 : 450);
  await startProbe();
  const started = Date.now();
  const count = Math.ceil(totalScrollPx / amount) + 3;
  for (let i = 0; i < count; i++) {
    const tick = Date.now();
    await wheel(amount * direction);
    await page.waitForTimeout(Math.max(0, interval - (Date.now() - tick)));
    if (i > 0 && i % 1000 === 0) console.log(`${label}: ${i}/${count} wheel events`);
  }
  await settle(120_000);
  const probe = await stopProbe();
  const changes = probe.draws.slice(1).map((entry, index) => entry.frame - probe.draws[index].frame);
  check(`${label}: frames were drawn`, changes.length > 20, changes.length);
  check(`${label}: no opposite-direction jumps`, changes.every(delta => delta * direction > 0), changes.filter(delta => delta * direction <= 0).slice(0, 10));
  check(`${label}: no blank draw state`, probe.blankFrames.length === 0 && probe.samples.every((sample) => sample.frame >= 0), probe.blankFrames.slice(0, 3));
  check(`${label}: chapter text never overlaps`, probe.chapterOverlaps.length === 0, probe.chapterOverlaps.slice(0, 3));
  const chaptersSeen = [...new Set(probe.chapters.flatMap(entry => entry.visible))];
  if (slow) check(`${label}: all seven chapters appeared`, chaptersSeen.length === 7, chaptersSeen);
  const reached = await state();
  check(`${label}: reached requested film endpoint`, direction > 0 ? reached.engine.progress > 0.999 : reached.engine.progress < 0.001, reached.engine.progress);
  check(`${label}: eased playhead reached endpoint`, Math.abs(reached.engine.currentPos - reached.engine.targetPos) < 0.05, { current: reached.engine.currentPos, target: reached.engine.targetPos });
  report.measurements[label] = {
    wheelEvents: count, requestedIntervalMs: interval, elapsedMs: Date.now() - started,
    changedFrames: changes.length, fallbackDraws: reached.engine.stats.fallbackDraws,
    frameGapsMs: distribution(probe.gaps), ...summarizeStore(probe.samples, label),
  };
  await assertNotBlank(label);
}

async function fullSweepChecks() {
  for (const slow of [true, false]) for (const direction of [1, -1]) await step(`Sweep ${slow ? 'slow' : 'fast'} ${direction}`, () => wheelSweep(direction, slow), { tolerateSuspend: true });
}

async function timedSweep(direction, duration = 8) {
  const startProgress = direction > 0 ? 0.01 : 0.99;
  const endProgress = direction > 0 ? 0.99 : 0.01;
  await seek(startProgress, 0);
  await startProbe();
  const started = Date.now();
  const total = (await state()).engine.totalScrollPx;
  const events = Math.round(duration * 60);
  for (let index = 0; index < events; index++) {
    await wheel((endProgress - startProgress) * total / events);
    await page.waitForTimeout(1000 / 60);
  }
  await settle(60_000);
  const probe = await stopProbe();
  return { ...probe, elapsed: Date.now() - started, state: await page.evaluate(() => window.__lotl.engine.getState({ history: false })) };
}

async function performanceChecks() {
  check('Performance uses a headed browser at native Retina DPR', headed && report.environment.devicePixelRatio === 2, report.environment);
  for (const direction of [1, -1]) {
    const label = direction > 0 ? 'forward' : 'backward';
    const probe = await timedSweep(direction);
    const measured = distribution(probe.gaps);
    check(`${label}: at least 300 rAF samples`, measured.count >= 300, measured.count);
    check(`${label}: rAF p99 <= 20 ms`, measured.p99 <= 20, measured);
    check(`${label}: no rAF gap > 34 ms`, measured.max <= 34, measured.max);
    report.measurements[label] = { frameGapsMs: measured, elapsedMs: probe.elapsed, store: summarizeStore(probe.samples, label) };
    await writeFile(resolve(output, `${label}-probe.json`), JSON.stringify(probe));
  }
}

/** Resident memory of every Chrome process this harness launched (renderer, GPU, utilities). */
async function chromeMemory() {
  const { stdout } = await exec('ps', ['-axo', 'pid=,ppid=,rss=,command=']);
  const rows = stdout.trim().split('\n').map(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    return match && { pid: Number(match[1]), ppid: Number(match[2]), rss: Number(match[3]) * 1024, command: match[4] };
  }).filter(Boolean);
  const tree = new Set([process.pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows) if (!tree.has(row.pid) && tree.has(row.ppid)) { tree.add(row.pid); grew = true; }
  }
  const chrome = rows.filter(row => tree.has(row.pid) && row.pid !== process.pid && /chrome|Chrome/i.test(row.command));
  const type = (command) => (command.match(/--type=([\w-]+)/)?.[1] || 'browser') + (command.includes('--utility-sub-type=network') ? ':network' : '');
  const byType = {};
  for (const row of chrome) byType[type(row.command)] = (byType[type(row.command)] || 0) + row.rss;
  return { total: chrome.reduce((sum, row) => sum + row.rss, 0), byType, processes: chrome.length };
}

async function memoryChecks() {
  const cdp = await context.newCDPSession(page);
  const cycles = [];
  const rss = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      try { rss.push({ time: Date.now(), ...(await chromeMemory()) }); } catch (error) { report.warnings.push(`ps sample failed: ${error.message}`); }
      await new Promise(done => setTimeout(done, 400));
    }
  })();
  const baseline = await chromeMemory();
  for (let cycle = 1; cycle <= 3; cycle++) {
    const startIndex = rss.length;
    const forward = await timedSweep(1);
    const backward = await timedSweep(-1);
    // Reclaim the way Chrome does under memory pressure (all isolates, including workers), then take the
    // lowest of several samples so a transient allocation does not read as growth.
    await page.waitForTimeout(2000);
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('Memory.simulatePressureNotification', { level: 'critical' });
    await page.waitForTimeout(3000);
    const settledSamples = [];
    for (let i = 0; i < 5; i++) { settledSamples.push(await chromeMemory()); await page.waitForTimeout(1000); }
    const current = await page.evaluate(() => ({
      memory: performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null,
      store: window.__lotl.store.stats(),
    }));
    const settled = settledSamples.reduce((low, sample) => sample.total < low.total ? sample : low);
    const cycleRss = rss.slice(startIndex).map(sample => sample.total);
    const counts = summarizeStore([...forward.samples, ...backward.samples], `Memory cycle ${cycle}`);
    cycles.push({ cycle, ...current, peaks: counts, rssPeak: Math.max(0, ...cycleRss), rssSettled: settled.total, rssSettledByType: settled.byType });
    console.log(`Memory cycle ${cycle}: heap ${(current.memory?.usedJSHeapSize / 1048576).toFixed(1)} MiB, Chrome RSS peak ${(Math.max(0, ...cycleRss) / 1048576).toFixed(0)} MiB, settled ${(settled.total / 1048576).toFixed(0)} MiB`);
  }
  sampling = false;
  await sampler;
  const heaps = cycles.map((cycle) => cycle.memory?.usedJSHeapSize).filter(Number.isFinite);
  check('Chrome precise JS heap measurements available for every cycle', heaps.length === 3, heaps);
  const tolerance = Math.max(8 * 1024 * 1024, (heaps[1] || 0) * 0.1);
  check('Post-GC JS heap plateaus across the final two cycles (10% or 8 MiB)', heaps.length === 3 && heaps[2] - heaps[1] <= tolerance, { heaps, tolerance });
  const peaks = cycles.map(cycle => cycle.rssPeak);
  const rssTolerance = Math.max(96 * 1024 * 1024, peaks[0] * 0.15);
  check('Chrome process memory does not grow from cycle to cycle (15% or 96 MiB)', peaks[2] - peaks[0] <= rssTolerance && cycles[2].rssSettled - cycles[0].rssSettled <= rssTolerance, { peaksMiB: peaks.map(v => Math.round(v / 1048576)), settledMiB: cycles.map(c => Math.round(c.rssSettled / 1048576)) });
  report.measurements.memory = {
    baselineRss: baseline, cycles, plateauToleranceBytes: tolerance,
    rssSamples: rss.map(sample => ({ time: sample.time, total: sample.total })),
    note: 'RSS is the summed resident memory of the Chrome processes launched by this harness. JS heap excludes decoded pixels; store counts are checked separately.',
  };
}

async function layoutChecks() {
  const { timeline } = await timelineData();
  const clip = chapterClipAt(timeline, 4);
  await seek(clip.start + (clip.end - clip.start) * 0.45, 1500);
  const widths = [360, 390, 768, 900, 1440, 2560];
  let layoutPasses = true;
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForTimeout(700);
    await settle();
    await page.waitForTimeout(900);
    const layout = await page.evaluate(() => {
      const bounds = node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const intersects = (a, b) => a.width > 0 && b.width > 0 && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const sound = document.querySelector('.ambient-toggle');
      const soundVisible = getComputedStyle(sound).display !== 'none';
      const soundBounds = bounds(sound), cueBounds = bounds(document.querySelector('.scroll-cue'));
      const indicatorBounds = bounds(document.querySelector('.chapter-indicator'));
      const copy = document.querySelector('.chapter[data-chapter="4"]');
      const copyBounds = bounds(copy);
      const canvas = bounds(document.querySelector('.film__canvas'));
      return {
        width: innerWidth, height: innerHeight, canvas, soundVisible, copyOpacity: Number(getComputedStyle(copy).opacity),
        overlaps: [soundVisible && intersects(soundBounds, indicatorBounds), soundVisible && intersects(soundBounds, copyBounds), intersects(indicatorBounds, copyBounds)],
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        variant: window.__lotl.store.variant,
      };
    });
    const passes = Math.abs(layout.canvas.left) < 1 && Math.abs(layout.canvas.top) < 1 && Math.abs(layout.canvas.width - width) < 1 && Math.abs(layout.canvas.height - 844) < 1 && layout.overlaps.every(overlap => !overlap) && !layout.overflow && layout.variant === (width < 768 ? 'mobile' : 'desktop') && layout.copyOpacity === 1;
    layoutPasses &&= passes;
    check(`Layout, film edges and chapter 4 copy at ${width}px`, passes, layout);
    await assertNotBlank(`Resize to ${width}px`);
    await screenshot(`layout-${width}`);
  }
  check('Controls and copy do not overlap at any tested width', layoutPasses);
}

async function reducedMotionChecks() {
  const { timeline } = await timelineData();
  check('Reduced motion media preference is active', report.environment.reducedMotion);
  await startProbe();
  for (const direction of [1, -1]) {
    for (const clip of direction > 0 ? timeline.clips : [...timeline.clips].reverse()) {
      await seek(clip.start + (clip.end - clip.start) * 0.5, 300);
      const shown = await page.waitForFunction(offset => window.__lotl.engine.getState({ history: false }).drawnFrame === offset, clip.frameOffset, { timeout: 5000 }).then(() => true).catch(() => false);
      check(`${clip.folder}: first-frame still ${direction > 0 ? 'forward' : 'backward'}`, shown);
      await assertNotBlank(`${clip.folder} ${direction > 0 ? 'forward' : 'backward'}`);
    }
  }
  const probe = await stopProbe();
  check('Reduced motion: never blank, never two chapters at once', probe.blankFrames.length === 0 && probe.chapterOverlaps.length === 0, { blanks: probe.blankFrames.length, overlaps: probe.chapterOverlaps.length });
  summarizeStore(probe.samples, 'Reduced motion');
  await chapterChecks(1, false);
  const frames = [...frameRequests];
  check('Reduced motion requests only first frames', frames.length > 0 && frames.every((frame) => /frame_0001\.webp/.test(frame)), { total: frames.length, other: frames.filter((frame) => !/frame_0001\.webp/.test(frame)).slice(0, 8) });
}

async function uiChecks() {
  await seek(1, 0);
  await page.waitForTimeout(1500);
  check('No horizontal overflow', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  const tabs = page.locator('[role="tab"]');
  const count = await tabs.count();
  check('Six role selector tabs', count === 6, count);
  for (let index = 0; index < count; index++) {
    await tabs.nth(index).click();
    await page.waitForTimeout(300);
    check(`Role tab ${index + 1} is selected`, await tabs.nth(index).getAttribute('aria-selected') === 'true');
  }
  const mailto = await page.locator('a[href="mailto:connect@lotlinfra.com"]').count();
  check('Contact links use the supplied mail address', mailto >= 3, mailto);
  if (mobile) {
    const menu = page.locator('button[aria-expanded]').first();
    await menu.click();
    check('Mobile navigation opens', await menu.getAttribute('aria-expanded') === 'true');
    await page.keyboard.press('Escape');
    check('Mobile navigation closes with Escape', await menu.getAttribute('aria-expanded') === 'false');
  }
  await screenshot('sections');
}

async function productionChecks() {
  check('Production debug surface is absent', await page.evaluate(() => window.__lotl === undefined));
  const lit = await page.evaluate(() => {
    const canvas = document.querySelector('.film__canvas');
    const sample = document.createElement('canvas');
    sample.width = sample.height = 8;
    const ctx = sample.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, 8, 8);
    const pixels = ctx.getImageData(0, 0, 8, 8).data;
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] + pixels[i + 1] + pixels[i + 2] > 0) count++;
    return count;
  });
  check('Production boot draws the opening frame', lit > 0, lit);
  await screenshot('production-hero');
  const height = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
  const events = Math.ceil(height / 1200);
  for (let index = 0; index < events; index++) { await page.mouse.wheel(0, 1200); await page.waitForTimeout(16); }
  await page.waitForTimeout(1500);
  check('Production has no horizontal overflow', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await screenshot('production-footer');
}

async function joinContactSheet() {
  const data = await page.evaluate(async () => {
    const { store, manifest } = window.__lotl;
    const sheet = document.createElement('canvas');
    sheet.width = 1280; sheet.height = 7 * 202;
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#18212b'; ctx.fillRect(0, 0, sheet.width, sheet.height);
    ctx.font = '12px sans-serif';
    for (let i = 1; i < manifest.clips.length; i++) {
      const x = ((i - 1) % 2) * 640, y = Math.floor((i - 1) / 2) * 202;
      for (const [ci, fi, dx] of [[i - 1, store.clips[i - 1].frames - 1, 0], [i, 0, 320]]) {
        const bitmap = await createImageBitmap(await (await fetch(store.url(ci, fi))).blob());
        ctx.drawImage(bitmap, x + dx, y + 22, 320, 180);
        bitmap.close();
        ctx.fillStyle = '#ffffff';
        ctx.fillText(`${manifest.clips[ci].folder} / ${fi + 1}`, x + dx + 6, y + 16);
      }
    }
    return sheet.toDataURL('image/png').split(',')[1];
  });
  await writeFile(resolve(output, 'joins.png'), Buffer.from(data, 'base64'));
  report.screenshots.push('joins.png');
}

async function finish() {
  report.measurements.frameRequestCount = frameRequests.size;
  report.measurements.frameVariants = [...new Set([...frameRequests].map((request) => request.includes('/mobile/') ? 'mobile' : request.includes('/desktop/') ? 'desktop' : 'unknown'))];
  if (mode !== 'production' && frameRequests.size) {
    const wrongVariant = [...frameRequests].filter(request => !request.includes(`/${variant}/`) && !/frame_0001\.webp/.test(request));
    if (mode !== 'layout') check(`Only ${variant} frames are requested`, wrongVariant.length === 0, wrongVariant.slice(0, 5));
  }
  const unexplained = report.navigations.slice(1).filter(nav => !suspensions.some(entry => Math.abs(Date.parse(entry.at) - Date.parse(nav.at)) < 120_000));
  check('Page never reloaded except right after a system suspend', unexplained.length === 0, report.navigations);
  report.measurements.suspensions = suspensions;
  report.measurements.suspendedRequests = report.suspendedRequests?.length || 0;
  check('No console errors or uncaught errors', report.errors.length === 0, report.errors);
  check('No console warnings', report.warnings.length === 0, report.warnings);
  check('No failed network requests', report.failedRequests.length === 0 && report.httpErrors.length === 0, { failed: report.failedRequests, http: report.httpErrors });
  report.measurements.cancelledRequests = report.cancelledRequests.length;
  report.completedAt = new Date().toISOString();
  report.passed = report.checks.every((entry) => entry.passed) && !report.fatal;
  report.summary = { checks: report.checks.length, failed: report.checks.filter(entry => !entry.passed).map(entry => entry.name) };
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`${report.passed ? 'PASSED' : 'FAILED'} ${report.checks.length - report.summary.failed.length}/${report.checks.length} checks`);
  console.log(`Report: ${resolve(output, 'report.json')}`);
  await browser?.close();
  process.exitCode = report.passed ? 0 : 1;
}

try {
  await boot();
  if (mode === 'joins') await joinContactSheet();
  else if (mode === 'label') await knowledgeLabelChecks();
  else if (mode === 'continuous') await continuousChecks();
  else if (mode === 'chapters') { for (const direction of [1, -1]) await chapterChecks(direction); await step('Rapid seeks', rapidSeekChecks); await step('Chapter bounces', chapterBounceChecks); }
  else if (mode === 'handoff') { await step('Rapid seeks', rapidSeekChecks); await step('Chapter bounces', chapterBounceChecks); }
  else if (mode === 'joins-check') await joinChecks();
  else if (mode === 'reversals') await reversalChecks();
  else if (mode === 'full-sweep') await fullSweepChecks();
  else if (mode === 'functional' || mode === 'mobile') { await fullSweepChecks(); await uiChecks(); }
  else if (mode === 'performance') await performanceChecks();
  else if (mode === 'memory') await step('Memory round trips', memoryChecks, { tolerateSuspend: true });
  else if (mode === 'layout') await step('Layout', layoutChecks, { tolerateSuspend: true });
  else if (mode === 'film-end') await filmEndChecks();
  else if (mode === 'reduced-motion') await step('Reduced motion', reducedMotionChecks, { tolerateSuspend: true });
  else if (mode === 'ui') await step('UI', uiChecks, { tolerateSuspend: true });
  else if (mode === 'production') await productionChecks();
  else if (mode === 'smoke') {
    await assertNotBlank('Boot');
    await screenshot('boot');
    await seek(0.5);
    await assertNotBlank('Midpoint');
    await screenshot('midpoint');
  } else throw new Error(`Unknown mode: ${mode}`);
} catch (error) {
  report.fatal = error.stack || error.message;
  console.error(report.fatal);
} finally {
  await finish();
}
