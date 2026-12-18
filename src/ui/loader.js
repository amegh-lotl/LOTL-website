import gsap from 'gsap';
import { MOTION } from '../config.js';

/** A shared contour shader can mount into the transparent layer at any time. */
export function createLoader(root, { reducedMotion = false } = {}) {
  const contourRoot = document.createElement('div');
  contourRoot.className = 'loader__contours';
  contourRoot.setAttribute('aria-hidden', 'true');
  root.prepend(contourRoot);
  const pctEl = root.querySelector('[data-loader-pct]');
  const state = { shown: 0, target: 0 };
  let tween = null;
  root.style.setProperty('--loader-duration', `${MOTION.fade}s`);
  function render() { pctEl.textContent = String(Math.round(state.shown)); }
  return {
    contourRoot,
    setProgress(progress) {
      const next = Math.max(state.target, Math.min(100, progress * 100));
      if (next === state.target) return;
      state.target = next;
      tween?.kill();
      tween = gsap.to(state, { shown: next, duration: reducedMotion ? 0 : MOTION.fade, ease: MOTION.ease, onUpdate: render });
    },
    async hide() {
      await new Promise(resolve => {
        root.addEventListener('transitionend', event => {
          if (event.propertyName === 'opacity') resolve();
        }, { once: true });
        root.classList.add('is-done');
        if (reducedMotion) resolve();
      });
      root.hidden = true;
    },
    destroy() { tween?.kill(); contourRoot.remove(); },
  };
}
