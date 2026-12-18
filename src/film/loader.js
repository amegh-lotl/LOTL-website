import { DECODE, SCRUB_EASE } from '../config.js';

const MAX_TARGET_STEP = 40;
const frameName = (pattern, number) => pattern.replace(/%0?(\d*)d/, (_, width) => String(number).padStart(Number(width) || 1, '0'));

/**
 * Memory-safe frame source.
 * - Encoded bytes (ArrayBuffers, which the garbage collector accounts for) are fetched for the previous,
 *   current and next clip only. Clips that leave that window have their requests aborted and their bytes
 *   and bitmaps released.
 * - Decoded ImageBitmaps are produced in Web Workers and kept in a bounded ring around the playhead,
 *   biased in the direction of travel. Bitmaps outside the ring are closed immediately.
 */
export class FrameStore {
  constructor({ manifest, baseUrl, variant, reducedMotion = false }) {
    Object.assign(this, { manifest, baseUrl, reducedMotion });
    this.serial = 0;
    this.generation = 0;
    this.fetching = 0;
    this.failures = [];
    this.destroyed = false;
    this.preloadState = null;
    this.jobs = new Map();
    this.recycledWorkers = 0;
    const extension = manifest.clips[0]?.pattern.split('.').pop().toLowerCase();
    this.mime = { webp: 'image/webp', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', avif: 'image/avif' }[extension] || '';
    const workers = Math.max(2, Math.min(DECODE.maxWorkers, (navigator.hardwareConcurrency || 4) - 2));
    this.workers = Array.from({ length: workers }, () => this.spawn({ busy: false, failed: false, jobs: 0, errors: 0 }));
    this.setVariant(variant);
  }

  spawn(slot) {
    slot.worker = new Worker(new URL('./decode.worker.js', import.meta.url), { type: 'module' });
    slot.jobs = 0;
    // A fresh worker takes jobs only once its script is running, so a recycle never delays a frame.
    slot.busy = true;
    slot.worker.onmessage = ({ data }) => {
      slot.errors = 0;
      if (data.ready) { slot.busy = false; this.pump(); return; }
      this.decoded(slot, data);
    };
    slot.worker.onerror = (event) => {
      // A worker that cannot start (its script failed to load, e.g. across a network drop) is replaced with
      // backoff; its job goes back to the queue. Only repeated failures are reported.
      event.preventDefault?.();
      slot.worker.terminate();
      for (const [id, job] of [...this.jobs]) {
        if (job.slot !== slot) continue;
        this.jobs.delete(id);
        if (this.decoding.get(job.frame) === job) this.decoding.delete(job.frame);
      }
      slot.errors = (slot.errors || 0) + 1;
      if (slot.errors > 4) {
        slot.failed = true;
        this.failures.push(`Decode worker failed to start: ${event.message || 'script error'}`);
        return;
      }
      slot.busy = true;
      setTimeout(() => { if (!this.destroyed) this.spawn(slot); }, Math.min(4000, 250 * 2 ** slot.errors));
    };
    return slot;
  }

  setVariant(variant) {
    this.releaseAll();
    this.generation++;
    this.variant = variant;
    this.ringConfig = DECODE.ring[variant];
    let offset = 0;
    this.clips = this.manifest.clips.map((def, index) => {
      const frames = def[`${variant}Frames`];
      const clip = { index, def, frames, offset };
      offset += frames;
      return clip;
    });
    this.totalFrames = offset;
    this.bytes = new Map();
    this.bitmaps = new Map();
    this.decoding = new Map();
    this.undecodable = new Set();
    this.networkRetries = 0;
    this.retry = [];
    this.window = [];
    this.windowSet = new Set();
    this.windowKey = '';
    this.order = [];
    this.orderCursor = 0;
    this.ring = [];
    this.ringSet = new Set();
    this.ringKey = '';
    this.peakBitmaps = 0;
    this.peakReserved = 0;
    this.orderOrigin = 0;
    this.targetVelocity = 0;
    this.playhead = this.playhead || { pos: 0, target: 0, dir: 1 };
    this.update();
  }

  url(clipIndex, frameIndex) {
    const clip = this.clips[clipIndex];
    return `${this.baseUrl}/${clip.def.folder}/${this.variant}/${frameName(clip.def.pattern, frameIndex + 1)}`;
  }

  locate(globalFrame) {
    for (let index = this.clips.length - 1; index >= 0; index--) {
      if (globalFrame >= this.clips[index].offset) return { ci: index, fi: globalFrame - this.clips[index].offset };
    }
    return { ci: 0, fi: 0 };
  }

  get(globalFrame) { return this.bitmaps.get(globalFrame) || null; }

  /** Decoded frame strictly after `from` and up to `to` (in travel order) that lies closest to `to`. */
  nearestBetween(from, to) {
    if (from === to) return null;
    const lo = Math.min(from, to), hi = Math.max(from, to);
    let best = null;
    for (const [frame, bitmap] of this.bitmaps) {
      if (frame === from || frame < lo || frame > hi) continue;
      const distance = Math.abs(to - frame);
      if (!best || distance < best.distance) best = { frame, bitmap, distance };
    }
    return best;
  }

  /** pos/target are float global frame positions; dir is the playhead's travel direction. */
  setPlayhead(pos, target, dir) {
    // Smoothed scroll-target speed in frames per tick; a jump (scrollbar drag, variant switch) is not sustained motion.
    const step = Math.max(-MAX_TARGET_STEP, Math.min(MAX_TARGET_STEP, target - this.playhead.target));
    this.targetVelocity = this.targetVelocity * 0.5 + step * 0.5;
    this.playhead = { pos, target, dir: dir < 0 ? -1 : 1 };
    this.update();
  }

  update() {
    if (!this.clips?.length || this.destroyed) return;
    const { pos, dir } = this.playhead;
    const center = this.locate(Math.max(0, Math.min(this.totalFrames - 1, Math.round(pos)))).ci;
    const window = [center - 1, center, center + 1].filter(index => index >= 0 && index < this.clips.length);
    const windowKey = `${window.join(',')}:${dir}`;
    if (windowKey !== this.windowKey) {
      this.windowKey = windowKey;
      this.window = window;
      this.windowSet = new Set(window);
      for (const [index, entry] of this.bytes) {
        if (this.windowSet.has(index)) continue;
        entry.controller.abort();
        this.bytes.delete(index);
      }
      for (const index of window) {
        if (!this.bytes.has(index)) this.bytes.set(index, { index, buffers: new Array(this.clips[index].frames), loaded: 0, byteLength: 0, inflight: new Set(), failed: new Set(), attempts: new Map(), controller: new AbortController() });
      }
      this.retry = this.retry.filter(item => this.windowSet.has(item.ci));
      this.buildOrder(dir);
    } else if (Math.abs(Math.round(pos) - this.orderOrigin) > DECODE.reorderAfter) {
      this.buildOrder(dir);
    }
    this.updateRing();
  }

  /**
   * Background fill order over the whole window, by distance from the playhead and straight across joins:
   * `aheadPerBehind` frames in the travel direction for every frame behind.
   */
  buildOrder(dir) {
    this.order = [];
    this.orderCursor = 0;
    const [first, last] = this.windowRange();
    const current = Math.max(first, Math.min(last, Math.round(this.playhead.pos)));
    this.orderOrigin = current;
    if (this.reducedMotion) return;
    const inside = frame => frame >= first && frame <= last;
    this.order.push(current);
    let ahead = current, behind = current;
    while (inside(ahead + dir) || inside(behind - dir)) {
      for (let k = 0; k < DECODE.aheadPerBehind && inside(ahead + dir); k++) this.order.push(ahead += dir);
      if (inside(behind - dir)) this.order.push(behind -= dir);
    }
  }

  windowRange() {
    const lastClip = this.clips[this.window.at(-1)];
    return [this.clips[this.window[0]].offset, lastClip.offset + lastClip.frames - 1];
  }

  updateRing() {
    const { pos, target, dir } = this.playhead;
    const [first, last] = this.windowRange();
    const current = Math.max(first, Math.min(last, Math.round(pos)));
    const ring = [];
    const seen = new Set();
    const add = (frame) => {
      if (frame < first || frame > last || seen.has(frame) || ring.length >= this.ringConfig.max) return;
      seen.add(frame);
      ring.push(frame);
    };
    if (this.reducedMotion) {
      const center = this.locate(current).ci;
      for (const index of [center, center + dir, center - dir]) if (this.windowSet.has(index)) add(this.clips[index].offset);
    } else {
      const { behind, ahead } = this.ringConfig;
      add(current);
      // The frames the eased playhead will actually land on over the next ticks, with the scroll target
      // extrapolated and decelerating. Fast motion skips frames, so these come before contiguous neighbours.
      let p = pos, t = target, velocity = this.targetVelocity;
      for (let k = 0; k < DECODE.predictTicks; k++) {
        t += velocity;
        velocity *= 0.85;
        p += (t - p) * SCRUB_EASE;
        add(Math.round(p));
      }
      const far = Math.abs(target - pos) > ahead;
      let back = 0;
      for (let k = 1; k <= ahead; k++) {
        add(current + dir * k);
        if (k % 3 === 0 && back < behind) add(current - dir * ++back);
      }
      while (back < behind) add(current - dir * ++back);
      if (far) for (let k = 0; k < behind; k++) add(Math.round(target) - dir * k);
    }
    const key = ring.join(',');
    if (key === this.ringKey) return;
    this.ringKey = key;
    this.ring = ring;
    this.ringSet = seen;
    for (const [frame, bitmap] of this.bitmaps) {
      if (seen.has(frame)) continue;
      bitmap.close();
      this.bitmaps.delete(frame);
    }
  }

  bufferFor(globalFrame) {
    const { ci, fi } = this.locate(globalFrame);
    return this.bytes.get(ci)?.buffers[fi] || null;
  }

  nextFetch() {
    const wanted = (ci, fi) => {
      const entry = this.bytes.get(ci);
      return entry && !entry.buffers[fi] && !entry.inflight.has(fi) && !entry.failed.has(fi) ? entry : null;
    };
    for (const frame of this.ring) {
      const { ci, fi } = this.locate(frame);
      if (wanted(ci, fi)) return { ci, fi, priority: 'high' };
    }
    while (this.retry.length) {
      const item = this.retry.shift();
      if (wanted(item.ci, item.fi)) return { ...item, priority: 'low' };
    }
    while (this.orderCursor < this.order.length) {
      const { ci, fi } = this.locate(this.order[this.orderCursor++]);
      if (wanted(ci, fi)) return { ci, fi, priority: 'low' };
    }
    return null;
  }

  startFetch({ ci, fi, priority }) {
    const entry = this.bytes.get(ci);
    const generation = this.generation;
    entry.inflight.add(fi);
    this.fetching++;
    fetch(this.url(ci, fi), { signal: entry.controller.signal, priority, cache: 'force-cache' })
      .then((response) => {
        if (!response.ok) throw Object.assign(new Error(`Frame HTTP ${response.status}: ${response.url}`), { status: response.status });
        return response.arrayBuffer();
      })
      .then((buffer) => {
        if (generation !== this.generation || this.bytes.get(ci) !== entry) return;
        entry.buffers[fi] = buffer;
        entry.loaded++;
        entry.byteLength += buffer.byteLength;
      })
      .catch((error) => {
        if (error?.name === 'AbortError' || generation !== this.generation || this.bytes.get(ci) !== entry) return;
        const attempts = (entry.attempts.get(fi) || 0) + 1;
        entry.attempts.set(fi, attempts);
        if (error?.status) {
          // The server answered with an error: retry briefly, then report it.
          if (attempts <= DECODE.retries) this.retry.push({ ci, fi });
          else {
            entry.failed.add(fi);
            this.failures.push(error.message);
          }
          return;
        }
        // No response (offline, a sleeping laptop, a CDN blip): keep retrying with backoff while the clip is in the window.
        this.networkRetries++;
        entry.failed.add(fi);
        setTimeout(() => {
          if (this.bytes.get(ci) !== entry || generation !== this.generation) return;
          entry.failed.delete(fi);
          this.retry.push({ ci, fi });
          this.pump();
        }, Math.min(5000, 250 * 2 ** attempts));
      })
      .finally(() => {
        this.fetching--;
        entry.inflight.delete(fi);
        if (!this.destroyed) this.pump();
      });
  }

  startDecodes() {
    for (const frame of this.ring) {
      if (this.bitmaps.has(frame) || this.decoding.has(frame) || this.undecodable.has(frame)) continue;
      if (this.bitmaps.size + this.decoding.size >= this.ringConfig.max) break;
      const buffer = this.bufferFor(frame);
      if (!buffer) continue;
      const slot = this.workers.find(candidate => !candidate.busy && !candidate.failed);
      if (!slot) break;
      const id = ++this.serial;
      const job = { id, frame, slot, generation: this.generation };
      this.jobs.set(id, job);
      this.decoding.set(frame, job);
      slot.busy = true;
      // The store keeps its bytes; the worker receives (and owns) a copy.
      const copy = buffer.slice(0);
      slot.worker.postMessage({ id, buffer: copy, type: this.mime }, [copy]);
      this.peakReserved = Math.max(this.peakReserved, this.bitmaps.size + this.decoding.size);
    }
  }

  decoded(slot, { id, bitmap, error }) {
    slot.busy = false;
    if (++slot.jobs >= DECODE.recycleAfter && !slot.failed && !this.destroyed) {
      slot.worker.terminate();
      this.spawn(slot);
      this.recycledWorkers++;
    }
    const job = this.jobs.get(id);
    this.jobs.delete(id);
    if (!job) { bitmap?.close(); return; }
    if (job.generation === this.generation && this.decoding.get(job.frame) === job) this.decoding.delete(job.frame);
    if (job.generation !== this.generation || this.destroyed || !bitmap || !this.ringSet.has(job.frame) || this.bitmaps.has(job.frame)) {
      bitmap?.close();
      if (error && job.generation === this.generation) {
        this.undecodable.add(job.frame);
        this.failures.push(`Frame ${job.frame} could not be decoded: ${error}`);
      }
    } else {
      this.bitmaps.set(job.frame, bitmap);
      this.peakBitmaps = Math.max(this.peakBitmaps, this.bitmaps.size);
    }
    this.pump();
  }

  pump() {
    if (this.destroyed) return;
    while (this.fetching < DECODE.fetchConcurrency) {
      const next = this.nextFetch();
      if (!next) break;
      this.startFetch(next);
    }
    this.startDecodes();
    this.checkPreload();
  }

  tick() { this.pump(); }

  /** Resolves once clip 1's bytes are held and the opening ring is decoded (reduced motion: its first frame). */
  preload(onProgress) {
    return new Promise((resolve, reject) => {
      this.preloadState = { resolve, reject, onProgress, ring: [...this.ring] };
      this.pump();
    });
  }

  checkPreload() {
    const state = this.preloadState;
    if (!state) return;
    const entry = this.bytes.get(0);
    const bytesTarget = this.reducedMotion ? 1 : this.clips[0].frames;
    const bytes = Math.min(1, (entry?.loaded || 0) / bytesTarget);
    const ringTarget = this.reducedMotion ? [0] : state.ring;
    const ring = ringTarget.filter(frame => this.bitmaps.has(frame)).length / ringTarget.length;
    state.onProgress?.({ bytes, ring });
    if (this.failures.length) {
      this.preloadState = null;
      state.reject(new Error(`The opening film could not load: ${this.failures[0]}`));
    } else if (bytes === 1 && ring === 1) {
      this.preloadState = null;
      state.resolve();
    }
  }

  releaseAll() {
    for (const entry of this.bytes?.values() || []) entry.controller.abort();
    for (const bitmap of this.bitmaps?.values() || []) bitmap.close();
    this.bytes?.clear();
    this.bitmaps?.clear();
    this.decoding?.clear();
  }

  stats() {
    const clips = this.clips.map((clip, index) => {
      const entry = this.bytes.get(index);
      return { folder: clip.def.folder, active: this.windowSet.has(index), loaded: entry?.loaded || 0, bytes: entry?.byteLength || 0, frames: clip.frames };
    });
    return {
      variant: this.variant,
      window: [...this.window],
      activeClips: this.window.length,
      byteClips: clips.filter(clip => clip.loaded > 0).length,
      byteLength: clips.reduce((sum, clip) => sum + clip.bytes, 0),
      fetching: this.fetching,
      networkRetries: this.networkRetries,
      recycledWorkers: this.recycledWorkers,
      ringSize: this.ring.length,
      ringMax: this.ringConfig.max,
      bitmapCount: this.bitmaps.size,
      bitmapInFlight: this.decoding.size,
      inFlight: this.fetching + this.decoding.size,
      peakBitmaps: this.peakBitmaps,
      peakReserved: this.peakReserved,
      failures: [...this.failures],
      clips,
    };
  }

  destroy() {
    this.destroyed = true;
    this.releaseAll();
    this.workers.forEach(slot => slot.worker.terminate());
    this.jobs.clear();
  }
}
