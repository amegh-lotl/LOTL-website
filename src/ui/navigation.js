import gsap from 'gsap';
import { MOTION } from '../config.js';

const LINKS = [
  ['About', '#record'], ['The League', '#film'], ['Platforms', '#platforms'],
  ['Work', '#record'], ['Partner With Us', '#partner'], ['Vision', '#closing'],
];
const UI = { menuRevealOffset: 20 };
const icon = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Zm6 4 5 6m0-6-5 6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export function createNavigation({ section, manifest, engine, lenis, reducedMotion = false }) {
  const header = document.createElement('header');
  header.className = 'site-header';
  header.innerHTML = `<a class="site-header__wordmark" href="#film">LOTL Infra<span class="site-header__dot" aria-hidden="true"></span></a><nav class="site-header__links" aria-label="Main">${LINKS.map(([label, href]) => `<a href="${href}">${label}</a>`).join('')}</nav><a class="button site-header__cta" href="mailto:connect@lotlinfra.com">Send us a note</a><button type="button" class="menu-toggle" aria-expanded="false" aria-controls="mobile-menu" aria-label="Open menu"><span></span><span></span></button>`;
  document.body.append(header);
  const toggle = header.querySelector('.menu-toggle');
  const menu = document.createElement('div');
  menu.className = 'mobile-menu';
  menu.id = 'mobile-menu';
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', 'Navigation');
  menu.setAttribute('aria-modal', 'true');
  menu.setAttribute('aria-hidden', 'true');
  menu.inert = true;
  menu.innerHTML = `<nav aria-label="Mobile">${LINKS.map(([label, href]) => `<a href="${href}">${label}</a>`).join('')}</nav><a class="mobile-menu__contact" href="mailto:connect@lotlinfra.com">connect@lotlinfra.com</a>`;
  document.body.append(menu);
  const chapters = manifest.clips.filter(c => c.chapterTitle);
  const indicator = document.createElement('div');
  indicator.className = 'chapter-indicator';
  indicator.innerHTML = `<div class="chapter-indicator__ticks" aria-hidden="true">${chapters.map(c => `<span class="chapter-indicator__tick" data-tick="${c.chapter}" data-chapter-tick="${c.chapter}"><i></i></span>`).join('')}</div><p class="chapter-indicator__title"></p>`;
  section.append(indicator);
  const title = indicator.querySelector('.chapter-indicator__title');
  const ticks = [...indicator.querySelectorAll('[data-tick]')];
  const progress = document.createElement('div');
  progress.className = 'film-progress';
  progress.setAttribute('aria-hidden', 'true');
  progress.innerHTML = '<span></span>';
  section.append(progress);
  const progressFill = progress.firstElementChild;
  const cue = document.createElement('div');
  cue.className = 'scroll-cue';
  cue.innerHTML = '<span>Scroll</span><span class="scroll-cue__line" aria-hidden="true"></span>';
  section.append(cue);
  const sound = document.createElement('button');
  sound.type = 'button';
  sound.className = 'ambient-toggle';
  sound.setAttribute('aria-label', 'Ambient sound off');
  sound.setAttribute('aria-pressed', 'false');
  sound.setAttribute('aria-disabled', 'true');
  sound.innerHTML = icon;
  section.append(sound);
  let open = false, currentChapter = null, lastCue = null, cream = false, menuTween;
  function setOpen(value) {
    if (open === value) return;
    open = value;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    header.classList.toggle('menu-is-open', open);
    menu.classList.toggle('is-open', open);
    menu.setAttribute('aria-hidden', String(!open));
    menu.inert = !open;
    menuTween?.kill();
    if (open) {
      lenis.stop();
      section.inert = true;
      document.getElementById('after').inert = true;
      menuTween = gsap.fromTo(menu.querySelectorAll('a'), { opacity: 0, y: reducedMotion ? 0 : UI.menuRevealOffset }, { opacity: 1, y: 0, duration: MOTION.reveal, stagger: MOTION.stagger, ease: MOTION.ease });
      menu.querySelector('a').focus({ preventScroll: true });
    } else {
      section.inert = false;
      document.getElementById('after').inert = false;
      lenis.start();
      toggle.focus({ preventScroll: true });
    }
  }
  function onToggle() { setOpen(!open); }
  function onKey(event) {
    if (!open) return;
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); }
    if (event.key === 'Tab') {
      const focusable = [toggle, ...menu.querySelectorAll('a')];
      const index = focusable.indexOf(document.activeElement);
      if (event.shiftKey && index <= 0) { event.preventDefault(); focusable.at(-1).focus(); }
      else if (!event.shiftKey && (index === focusable.length - 1 || index < 0)) { event.preventDefault(); toggle.focus(); }
    }
  }
  function update(state) {
    progressFill.style.transform = `scaleX(${state.progress})`;
    if (state.chapter !== currentChapter) {
      currentChapter = state.chapter;
      title.textContent = chapters.find(c => c.chapter === currentChapter)?.chapterTitle || '';
      indicator.setAttribute('aria-label', title.textContent);
      ticks.forEach(tick => tick.classList.toggle('is-active', Number(tick.dataset.tick) === currentChapter));
    }
    const showCue = state.progress < MOTION.cueEnd;
    if (lastCue !== showCue) { lastCue = showCue; cue.classList.toggle('is-hidden', !showCue); }
    const nextCream = state.progress >= 1;
    if (nextCream !== cream) { cream = nextCream; header.classList.toggle('is-cream', cream); }
  }
  function onResize() { if (open && getComputedStyle(toggle).display === 'none') setOpen(false); }
  toggle.addEventListener('click', onToggle);
  document.addEventListener('keydown', onKey);
  menu.addEventListener('click', event => {
    if (open && event.target.closest('a[href^="#"]')) setOpen(false);
  });
  window.addEventListener('resize', onResize);
  return {
    update,
    getState: () => ({ chapter: currentChapter, menuOpen: open, cream, cueVisible: lastCue }),
    destroy() {
      if (open) setOpen(false);
      menuTween?.kill();
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
      header.remove(); menu.remove(); indicator.remove(); progress.remove(); cue.remove(); sound.remove();
    },
  };
}
