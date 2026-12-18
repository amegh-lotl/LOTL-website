/** All frame, interaction and motion tuning lives here or in live3d/positions.js. */
export const FRAMES_BASE_URL = (import.meta.env.VITE_FRAMES_BASE_URL || '/frames/LOTL_Website_Frames').replace(/\/$/, '');
export const MOBILE_BREAKPOINT = 768;
/** Manifest scrollVh is used unchanged on desktop and multiplied by this below the breakpoint. */
export const MOBILE_SCROLL_SCALE = 0.7;
/** Eased scrubbing: currentPos += (targetPos - currentPos) * SCRUB_EASE every tick; Math.round(currentPos) is drawn. */
export const SCRUB_EASE = 0.12;
export const LENIS_OPTIONS = { lerp: 0.1, smoothWheel: true, wheelMultiplier: 1, touchMultiplier: 1.4, syncTouch: true, syncTouchLerp: 0.08 };
export const MAX_DPR = 2;
/**
 * Memory-safe loading. Encoded bytes are kept for the previous, current and next clip only.
 * Decoded ImageBitmaps live in a bounded ring around the playhead (behind + 1 + ahead, capped at max).
 */
export const DECODE = {
  maxWorkers: 6,
  fetchConcurrency: 6,
  retries: 2,
  /** Ticks of eased playhead motion whose landing frames are decoded first. */
  predictTicks: 12,
  /** Background fetch order: this many frames ahead (in travel direction) for each frame behind. */
  aheadPerBehind: 3,
  /** Rebuild the background fetch order once the playhead has moved this many frames. */
  reorderAfter: 48,
  /** Replace a decode worker after this many jobs so nothing it allocated can accumulate. */
  recycleAfter: 96,
  ring: {
    desktop: { behind: 6, ahead: 18, max: 25 },
    mobile: { behind: 8, ahead: 24, max: 33 },
  },
};
/** Chapter copy shows inside the first clip of its chapter, as fractions of that clip. Chapter 1 starts at 0. */
export const CHAPTER_WINDOW = { enter: 0.025, exit: 0.87 };
/** "Knowledge Center · Floors 3 & 4": in over the final 40% of the chapter's first clip, out during the next clip. */
export const KNOWLEDGE_LABEL = { chapter: 5, enter: 0.6, full: 0.65, exit: 0.35 };
export const MOTION = { reveal: 0.8, fade: 0.6, stagger: 0.065, loader: 0.9, counter: 1, ease: 'power3.out', cueEnd: 0.03, reducedFade: 0.6 };
export const DEBUG = { historyLimit: 12000, longTickMs: 25 };
export const COLORS = { navy: '#1A2633', burgundy: '#692A27', cream: '#FCFAF4', gold: '#CEB983' };
