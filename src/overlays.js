import gsap from 'gsap';
import { CHAPTER_WINDOW, DEBUG, KNOWLEDGE_LABEL, MOTION } from './config.js';
import { POSITIONS } from './live3d/positions.js';

const plain = text => text.replace(/\*/g, '');
const clamp01 = n => Math.min(1, Math.max(0, n));
const easeOut = gsap.parseEase(MOTION.ease);

/** Build real visual lines after the self-hosted fonts have settled. */
function measureLines(heading, copy) {
  heading.replaceChildren();
  const words = [];
  for (const part of copy.split(/(\*[^*]+\*)/g).filter(Boolean)) {
    const accent = part.startsWith('*');
    const text = accent ? part.slice(1, -1) : part;
    for (const token of text.match(/\S+\s*|\s+/g) || []) {
      const word = document.createElement(accent ? 'em' : 'span');
      word.className = 'chapter__word';
      word.textContent = token;
      heading.append(word);
      words.push(word);
    }
  }
  const groups = [];
  let top;
  for (const word of words) {
    const y = word.offsetTop;
    if (top === undefined || Math.abs(top - y) > 2) { groups.push([]); top = y; }
    groups.at(-1).push(word);
  }
  const lines = groups.map(group => {
    const mask = document.createElement('span');
    mask.className = 'chapter__mask';
    mask.setAttribute('aria-hidden', 'true');
    const line = document.createElement('span');
    line.className = 'chapter__line';
    group.forEach(word => line.append(word));
    mask.append(line);
    return mask;
  });
  heading.replaceChildren(...lines);
  return lines.map(mask => mask.firstElementChild);
}

/**
 * Exact manifest copy. Each chapter shows inside the first clip of that chapter (from the manifest).
 * Only one chapter is ever visible: the outgoing chapter must finish fading to zero before the next
 * one starts, and the latest requested chapter wins after rapid seeks and reversals.
 */
export function createOverlays({ section, manifest, engine, reducedMotion = false }) {
  const root = document.createElement('div');
  root.className = 'chapters';
  const shade = document.createElement('div');
  shade.className = 'chapters__shade';
  shade.setAttribute('aria-hidden', 'true');
  root.append(shade);
  section.append(root);
  const knowledgeLabel = document.createElement('p');
  knowledgeLabel.className = 'knowledge-label';
  knowledgeLabel.textContent = manifest.chapters[KNOWLEDGE_LABEL.chapter].sub.split(' · ').slice(0, 2).join(' · ');
  knowledgeLabel.style.setProperty('--label-x', `${POSITIONS.knowledgeCenter.x * 100}%`);
  knowledgeLabel.style.setProperty('--label-y', `${POSITIONS.knowledgeCenter.y * 100}%`);
  knowledgeLabel.setAttribute('aria-hidden', 'true');
  root.append(knowledgeLabel);
  const entries = Object.entries(manifest.chapters).map(([chapter, copy]) => {
    const element = document.createElement('article');
    element.className = 'chapter';
    element.dataset.chapter = chapter;
    element.setAttribute('aria-hidden', 'true');
    element.inert = true;
    element.style.opacity = '0';
    if (copy.eyebrow) {
      const eyebrow = document.createElement('p');
      eyebrow.className = 'chapter__eyebrow eyebrow';
      eyebrow.textContent = copy.eyebrow;
      element.append(eyebrow);
    }
    const heading = document.createElement(chapter === '1' ? 'h1' : 'h2');
    heading.className = 'chapter__headline';
    heading.setAttribute('aria-label', plain(copy.headline));
    heading.textContent = plain(copy.headline);
    element.append(heading);
    for (const key of ['sub', 'caption']) if (copy[key]) {
      const paragraph = document.createElement('p');
      paragraph.className = `chapter__${key}`;
      paragraph.textContent = copy[key];
      element.append(paragraph);
    }
    if (copy.cta) {
      const cta = document.createElement('a');
      cta.className = 'button chapter__cta';
      cta.href = copy.cta.href;
      cta.textContent = copy.cta.label;
      element.append(cta);
    }
    root.append(element);
    return { chapter: Number(chapter), copy, element, heading, lines: [], opacity: 0, reveal: 0, visible: false };
  });

  let lastState = null, measuredWidth = 0, resizeFrame, windowsFor = null, windows = [];
  let shown = null, phase = 'idle', desired = null, tweens = [], labelOpacity = 0;
  const events = [];
  function record(event) {
    if (!import.meta.env.DEV) return;
    events.push({ ...event, time: performance.now() });
    if (events.length > DEBUG.historyLimit) events.shift();
  }

  /** Chapter windows in global frame positions, derived from the manifest-driven timeline. */
  function chapterWindows() {
    const timeline = engine.timeline;
    if (windowsFor === timeline) return windows;
    windowsFor = timeline;
    windows = entries.map((entry) => {
      const clip = timeline.clips.find(candidate => candidate.chapter === entry.chapter);
      if (!clip) return null;
      const span = clip.posEnd - clip.posStart;
      return {
        chapter: entry.chapter, clip: clip.index, folder: clip.folder,
        from: clip.posStart + span * (clip.index === 0 ? 0 : CHAPTER_WINDOW.enter),
        to: clip.posStart + span * CHAPTER_WINDOW.exit,
      };
    }).filter(Boolean);
    return windows;
  }

  function lineReveal(entry) {
    const count = entry.lines.length;
    const total = MOTION.reveal + MOTION.stagger * Math.max(0, count - 1);
    entry.lines.forEach((line, index) => {
      const local = reducedMotion ? 1 : easeOut(clamp01((entry.reveal * total - index * MOTION.stagger) / MOTION.reveal));
      line.style.transform = `translate3d(0, ${((1 - local) * 110).toFixed(3)}%, 0)`;
    });
  }
  function apply(entry) {
    entry.element.style.opacity = entry.opacity.toFixed(4);
    const visible = entry.opacity > 0;
    if (visible !== entry.visible) {
      entry.visible = visible;
      entry.element.classList.toggle('is-active', visible);
      entry.element.setAttribute('aria-hidden', String(!visible));
      entry.element.inert = !visible;
      record({ chapter: entry.chapter, visible, direction: lastState?.direction });
    }
    lineReveal(entry);
    if (entry === shown || !shown) shade.style.opacity = shown ? shown.opacity.toFixed(4) : '0';
  }
  function killTweens() { tweens.forEach(tween => tween.kill()); tweens = []; }
  function fadeIn(entry) {
    killTweens();
    shown = entry;
    phase = 'in';
    const fresh = entry.reveal === 0;
    const total = MOTION.reveal + MOTION.stagger * Math.max(0, entry.lines.length - 1);
    const done = () => { if (shown === entry && phase === 'in' && entry.opacity >= 1 && entry.reveal >= 1) phase = 'shown'; };
    tweens.push(gsap.to(entry, {
      opacity: 1, duration: (reducedMotion ? MOTION.reducedFade : MOTION.fade) * (1 - entry.opacity), ease: MOTION.ease,
      onUpdate: () => apply(entry), onComplete: () => { apply(entry); done(); },
    }));
    if (fresh || entry.reveal < 1) {
      tweens.push(gsap.to(entry, {
        reveal: 1, duration: reducedMotion ? 0 : total * (1 - entry.reveal), ease: 'none',
        onUpdate: () => apply(entry), onComplete: () => { apply(entry); done(); },
      }));
    }
  }
  function fadeOut(entry) {
    killTweens();
    phase = 'out';
    tweens.push(gsap.to(entry, {
      opacity: 0, duration: (reducedMotion ? MOTION.reducedFade : MOTION.fade) * entry.opacity, ease: MOTION.ease,
      onUpdate: () => apply(entry),
      onComplete: () => {
        entry.reveal = 0;
        apply(entry);
        shown = null;
        phase = 'idle';
        shade.style.opacity = '0';
        if (lastState) update(lastState);
      },
    }));
  }

  function knowledgeLabelOpacity(pos) {
    const { clips } = engine.timeline;
    const tower = clips.find(clip => clip.chapter === KNOWLEDGE_LABEL.chapter);
    const flight = tower && clips[tower.index + 1];
    if (!tower) return 0;
    if (pos >= tower.posStart && pos < tower.posEnd) {
      const local = (pos - tower.posStart) / (tower.posEnd - tower.posStart);
      return clamp01((local - KNOWLEDGE_LABEL.enter) / (KNOWLEDGE_LABEL.full - KNOWLEDGE_LABEL.enter));
    }
    if (flight && pos >= flight.posStart && pos <= flight.posEnd) {
      const local = (pos - flight.posStart) / (flight.posEnd - flight.posStart);
      return clamp01(1 - local / KNOWLEDGE_LABEL.exit);
    }
    return 0;
  }

  function update(state) {
    lastState = state;
    const pos = state.currentPos;
    desired = state.active ? chapterWindows().find(w => pos >= w.from && pos <= w.to)?.chapter ?? null : null;
    if (shown && shown.chapter !== desired) {
      if (phase !== 'out') fadeOut(shown);
    } else if (shown && phase === 'out') {
      fadeIn(shown);
    } else if (!shown && desired !== null) {
      fadeIn(entries.find(entry => entry.chapter === desired));
    }
    root.classList.toggle('has-chapter', Boolean(shown));
    const nextLabel = state.active ? knowledgeLabelOpacity(pos) : 0;
    if (nextLabel !== labelOpacity) {
      labelOpacity = nextLabel;
      knowledgeLabel.style.opacity = labelOpacity.toFixed(4);
      knowledgeLabel.setAttribute('aria-hidden', String(labelOpacity === 0));
    }
  }
  function measure() {
    measuredWidth = window.innerWidth;
    for (const entry of entries) {
      entry.lines = measureLines(entry.heading, entry.copy.headline);
      lineReveal(entry);
    }
    if (lastState) update(lastState);
  }
  function onResize() {
    if (window.innerWidth === measuredWidth) return;
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(measure);
  }
  measure();
  document.fonts.ready.then(() => { if (root.isConnected) measure(); });
  window.addEventListener('resize', onResize);
  return {
    update,
    getState: () => ({
      desired, phase, shownChapter: shown?.chapter ?? null,
      activeChapter: entries.find(e => e.visible)?.chapter ?? null,
      visible: entries.filter(e => e.visible).map(e => ({ chapter: e.chapter, opacity: e.opacity })),
      labelOpacity, windows: chapterWindows(), events: [...events],
      lines: entries.map(e => ({ chapter: e.chapter, count: e.lines.length })),
    }),
    destroy() {
      window.removeEventListener('resize', onResize);
      cancelAnimationFrame(resizeFrame);
      killTweens();
      root.remove();
    },
  };
}
