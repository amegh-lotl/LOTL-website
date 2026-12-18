import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { DEBUG, MAX_DPR, MOBILE_BREAKPOINT, MOBILE_SCROLL_SCALE, SCRUB_EASE } from '../config.js';
import { transitionAt } from './transitions.js';

const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const SETTLED = 0.001;

/**
 * One master timeline built from the manifest: clip order, frame counts and scrollVh (x0.7 on mobile).
 * Scroll progress maps piecewise-linearly to a global frame position. Each clip spans from its first
 * frame to the next clip's first frame, so every join advances by exactly one frame.
 */
export function createFilmEngine({ canvas, section, store, reducedMotion = false, restoreScroll }) {
  const ctx = canvas.getContext('2d', { alpha: false });
  // "vh" in the manifest is the large viewport height, so mobile URL-bar changes never alter the film length.
  const heightProbe = document.createElement('div');
  heightProbe.setAttribute('aria-hidden', 'true');
  heightProbe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:100vh;height:100lvh;visibility:hidden;pointer-events:none;';
  document.body.append(heightProbe);
  const stableHeight = () => heightProbe.getBoundingClientRect().height || window.innerHeight;
  let timeline = buildTimeline(), targetPos = 0, currentPos = 0, direction = 1, travel = 1;
  let drawnFrame = -1, trigger, running = false, lastTickAt = 0;
  let viewportHeight = stableHeight();
  let viewportWidth = window.innerWidth;
  const transition = transitionAt();
  let latest, previousClip = -1, forceDraw = true;
  const listeners = new Set(), drawHistory = [], eventHistory = [];
  const stats = { draws: 0, fallbackDraws: 0, heldFrames: 0, lastDrawMs: 0, maxDrawMs: 0, ticks: 0, longTicks: 0, maxTickMs: 0, maxStep: 0 };

  function buildTimeline() {
    const scale = store.variant === 'mobile' ? MOBILE_SCROLL_SCALE : 1;
    const lastIndex = store.clips.length - 1;
    let vh = 0;
    const clips = store.clips.map((clip, index) => {
      const scrollVh = clip.def.scrollVh * scale;
      const entry = {
        index, folder: clip.def.folder, chapter: clip.def.chapter, chapterTitle: clip.def.chapterTitle,
        transitionIn: clip.def.transitionIn, frames: clip.frames, frameOffset: clip.offset, scrollVh,
        vhStart: vh, vhEnd: vh + scrollVh,
        posStart: clip.offset, posEnd: clip.offset + clip.frames - (index === lastIndex ? 1 : 0),
      };
      vh += scrollVh;
      return entry;
    });
    clips.forEach((clip) => { clip.start = clip.vhStart / vh; clip.end = clip.vhEnd / vh; });
    return { clips, totalFrames: store.totalFrames, totalVh: vh, scale, variant: store.variant };
  }
  function totalScrollPx() { return timeline.totalVh * viewportHeight / 100; }
  function progressToPos(p) {
    p = clamp(p, 0, 1);
    const clip = timeline.clips.find(entry => p < entry.end) || timeline.clips.at(-1);
    const local = clamp((p - clip.start) / (clip.end - clip.start), 0, 1);
    return clip.posStart + local * (clip.posEnd - clip.posStart);
  }
  function clipAt(frame) {
    for (let index = timeline.clips.length - 1; index >= 0; index--) {
      if (frame >= timeline.clips[index].frameOffset) return timeline.clips[index];
    }
    return timeline.clips[0];
  }
  function paint(img) {
    const scale = Math.max(canvas.width / img.width, canvas.height / img.height);
    const sw = canvas.width / scale, sh = canvas.height / scale;
    ctx.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
  }
  function resizeCanvas() {
    const dpr = Math.min(devicePixelRatio || 1, MAX_DPR);
    // The buffer matches the canvas's own CSS box (100vw x 100lvh) so cover math never stretches the frame.
    const rect = canvas.getBoundingClientRect();
    const w = Math.round((rect.width || window.innerWidth) * dpr), h = Math.round((rect.height || stableHeight()) * dpr);
    if (canvas.width === w && canvas.height === h) return;
    // Resizing clears a canvas, so carry the current picture across until a decoded frame repaints it.
    let saved = null;
    if (drawnFrame >= 0 || stats.draws > 0) {
      saved = document.createElement('canvas');
      saved.width = canvas.width; saved.height = canvas.height;
      saved.getContext('2d').drawImage(canvas, 0, 0);
    }
    canvas.width = w; canvas.height = h;
    ctx.imageSmoothingQuality = 'high';
    if (saved) { ctx.drawImage(saved, 0, 0, w, h); saved.width = saved.height = 0; }
    forceDraw = true;
  }
  function historyPush(list, event) {
    if (!import.meta.env.DEV) return;
    list.push(event);
    if (list.length > DEBUG.historyLimit) list.splice(0, list.length - DEBUG.historyLimit);
  }
  /** Paint the wanted frame, or the decoded frame nearest to it on the way there. Otherwise keep the last image. */
  function draw(want, now) {
    if (!forceDraw && want === drawnFrame) return;
    let frame = want, bitmap = store.get(want);
    if (!bitmap && drawnFrame >= 0 && !reducedMotion) {
      const near = store.nearestBetween(drawnFrame, want);
      if (near) ({ frame, bitmap } = near);
    }
    if (!bitmap && forceDraw && drawnFrame >= 0) { frame = drawnFrame; bitmap = store.get(drawnFrame); }
    if (!bitmap || (!forceDraw && frame === drawnFrame)) { stats.heldFrames++; return; }
    const started = performance.now();
    paint(bitmap);
    stats.draws++;
    if (frame !== want) stats.fallbackDraws++;
    stats.lastDrawMs = performance.now() - started;
    stats.maxDrawMs = Math.max(stats.maxDrawMs, stats.lastDrawMs);
    if (drawnFrame >= 0) stats.maxStep = Math.max(stats.maxStep, Math.abs(frame - drawnFrame));
    historyPush(drawHistory, { seq: stats.draws, frame, requested: want, fallback: frame !== want, direction: travel, time: now });
    drawnFrame = frame;
    forceDraw = false;
  }
  function tick() {
    if (!running || document.hidden) { lastTickAt = 0; return; }
    const now = performance.now();
    if (lastTickAt && now - lastTickAt > DEBUG.longTickMs) stats.longTicks++;
    lastTickAt = now; stats.ticks++;
    const delta = targetPos - currentPos;
    if (Math.abs(delta) > SETTLED) travel = Math.sign(delta);
    currentPos = Math.abs(delta) <= SETTLED ? targetPos : currentPos + delta * SCRUB_EASE;
    const pos = clamp(Math.round(currentPos), 0, timeline.totalFrames - 1);
    const entry = clipAt(pos);
    const frame = pos - entry.frameOffset;
    store.setPlayhead(currentPos, targetPos, travel);
    draw(reducedMotion ? entry.frameOffset : pos, now);
    if (previousClip !== entry.index) {
      historyPush(eventHistory, { kind: 'clip', clip: entry.index, direction: travel, time: now });
      previousClip = entry.index;
    }
    const progress = trigger?.progress || 0;
    latest = {
      progress, filmProgress: progress, currentPos, targetPos, pos, clip: entry.index, frame, folder: entry.folder,
      chapter: entry.chapter, local: frame / Math.max(1, entry.frames - 1), direction: travel, scrollDirection: direction,
      transition, reducedMotion, active: Boolean(trigger?.isActive) || progress <= 0,
    };
    listeners.forEach(cb => cb(latest));
    stats.maxTickMs = Math.max(stats.maxTickMs, performance.now() - now);
  }
  function onResize() {
    const widthNow = window.innerWidth;
    const heightNow = stableHeight();
    const wanted = widthNow < MOBILE_BREAKPOINT ? 'mobile' : 'desktop';
    const progress = trigger?.progress || 0;
    const lengthChanged = wanted !== store.variant || heightNow !== viewportHeight;
    if (wanted !== store.variant) {
      store.setVariant(wanted);
      timeline = buildTimeline();
      currentPos = targetPos = progressToPos(progress);
      drawnFrame = -1;
      forceDraw = true;
    }
    const widthChanged = widthNow !== viewportWidth;
    viewportHeight = heightNow;
    viewportWidth = widthNow;
    if (trigger && (lengthChanged || widthChanged)) {
      trigger.refresh();
      // A new scroll length would otherwise move the film to another frame; keep the viewer where they were.
      if (lengthChanged && trigger.isActive) restoreScroll?.(trigger.start + progress * (trigger.end - trigger.start));
    }
    resizeCanvas();
  }
  function syncPinState(self) {
    const atStart = Math.abs(window.scrollY - self.start) < 1;
    section.classList.toggle('is-pinned', self.isActive || atStart);
  }
  function start() {
    if (running) return;
    running = true;
    resizeCanvas();
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    trigger = ScrollTrigger.create({ trigger: section, pin: true, scrub: false, start: 'top top', end: () => `+=${Math.round(totalScrollPx())}`, anticipatePin: 1, invalidateOnRefresh: true,
      onUpdate(self) { targetPos = progressToPos(self.progress); direction = self.direction || direction; },
      onRefresh(self) { targetPos = progressToPos(self.progress); syncPinState(self); },
      onToggle(self) { syncPinState(self); }
    });
    syncPinState(trigger);
    targetPos = progressToPos(trigger.progress); currentPos = targetPos;
    tick();
  }
  function getState({ history = true } = {}) {
    const pos = clamp(Math.round(currentPos), 0, timeline.totalFrames - 1);
    const entry = clipAt(pos);
    return { ...latest, targetPos, currentPos, pos, clip: entry.index, frame: pos - entry.frameOffset, folder: entry.folder, chapter: entry.chapter, drawnFrame, direction: travel, totalFrames: timeline.totalFrames, totalVh: timeline.totalVh, totalScrollPx: totalScrollPx(), variant: store.variant, canvas: { w: canvas.width, h: canvas.height }, transition, stats: { ...stats }, ...(history ? { drawHistory: [...drawHistory], eventHistory: [...eventHistory] } : {}) };
  }
  return {
    start, tick, getState, progressToPos, get timeline() { return timeline; }, get transition() { return transition; },
    subscribe(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    resetStats() { Object.keys(stats).forEach(k => { stats[k] = 0; }); drawHistory.length = eventHistory.length = 0; lastTickAt = 0; },
    destroy() { window.removeEventListener('resize', onResize); window.visualViewport?.removeEventListener('resize', onResize); trigger?.kill(); heightProbe.remove(); listeners.clear(); running = false; }
  };
}
