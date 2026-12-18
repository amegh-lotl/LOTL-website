import * as config from './config.js';
import { FRAMES_BASE_URL, LENIS_OPTIONS, MOBILE_BREAKPOINT } from './config.js';
import '@fontsource/fraunces/300.css';
import '@fontsource/fraunces/300-italic.css';
import '@fontsource/poppins/300.css';
import '@fontsource/poppins/400.css';
import '@fontsource/poppins/500.css';
import './styles.css';

import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import Lenis from 'lenis';

import { FrameStore } from './film/loader.js';
import { createFilmEngine } from './film/engine.js';
import { createLiveLayer } from './live3d/layer.js';
import { createOverlays } from './overlays.js';
import { createSections } from './sections/content.js';
import { createLoader } from './ui/loader.js';
import { createNavigation } from './ui/navigation.js';

gsap.registerPlugin(ScrollTrigger);
ScrollTrigger.config({ ignoreMobileResize: true });

async function loadManifest() {
  const res = await fetch(`${FRAMES_BASE_URL}/manifest.json`);
  if (!res.ok) throw new Error(`manifest.json failed to load (${res.status})`);
  return res.json();
}

async function boot() {
  // The film always starts at its first frame; this runs while the loader still covers the page.
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  window.scrollTo(0, 0);
  const loaderUI = createLoader(document.getElementById('loader'));
  // Readiness: fonts, manifest, clip 1 bytes, the opening decoded ring, the live layer and the first drawn frame.
  const readiness = { fonts: 0, manifest: 0, bytes: 0, ring: 0, live3d: 0, firstFrame: 0 };
  const updateLoader = () => loaderUI.setProgress(Object.values(readiness).reduce((sum, value) => sum + value, 0) / Object.keys(readiness).length);
  const fontsReady = document.fonts.ready.then(() => { readiness.fonts = 1; updateLoader(); });
  const section = document.getElementById('film');
  const canvas = section.querySelector('.film__canvas');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const manifest = await loadManifest();
  readiness.manifest = 1;
  updateLoader();
  const variant = window.innerWidth < MOBILE_BREAKPOINT ? 'mobile' : 'desktop';
  const store = new FrameStore({ manifest, baseUrl: FRAMES_BASE_URL, variant, reducedMotion });

  // Drive Lenis from GSAP so its scroll events update ScrollTrigger in sync.
  const lenis = new Lenis({ ...LENIS_OPTIONS, autoRaf: false });
  lenis.on('scroll', ScrollTrigger.update);
  lenis.stop();

  const restoreScroll = (y) => { lenis.resize(); lenis.scrollTo(y, { immediate: true, force: true }); };
  const engine = createFilmEngine({ canvas, section, store, reducedMotion, restoreScroll });
  const overlays = createOverlays({ section, manifest, engine, reducedMotion });
  const navigation = createNavigation({ section, manifest, engine, lenis, reducedMotion });
  const live3d = createLiveLayer({ section, engine });
  const sections = createSections(document.getElementById('after'));
  gsap.ticker.add((time) => {
    lenis.raf(time * 1000);
    engine.tick();
    store.tick();
    live3d.render();
  });
  gsap.ticker.lagSmoothing(0);
  engine.subscribe(overlays.update);
  engine.subscribe(navigation.update);

  if (import.meta.env.DEV) {
    window.__lotl = { engine, store, lenis, manifest, overlays, navigation, live3d, sections, readiness, config, ready: false };
  }

  const preloadReady = store.preload(progress => {
    readiness.bytes = progress.bytes;
    readiness.ring = progress.ring;
    updateLoader();
  });
  const shadersReady = live3d.compile().then(() => { readiness.live3d = 1; updateLoader(); });
  await Promise.all([fontsReady, preloadReady, shadersReady]);
  // The preloaded opening frames are at the top; make sure that is where the film starts.
  lenis.scrollTo(0, { immediate: true, force: true });
  engine.start();
  readiness.firstFrame = engine.getState({ history: false }).drawnFrame >= 0 ? 1 : 0;
  updateLoader();
  if (readiness.firstFrame !== 1) throw new Error('The opening frame did not render.');
  await loaderUI.hide();
  document.body.classList.add('is-revealed');
  lenis.start();

  if (import.meta.env.DEV) window.__lotl.ready = true;
}

boot().catch((err) => {
  console.error('[app] boot failed', err);
});
