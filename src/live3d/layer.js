import * as THREE from 'three';
import { POSITIONS } from './positions.js';

export function createLiveLayer({ section, engine }) {
  const canvas = document.createElement('canvas');
  canvas.className = 'live3d';
  canvas.setAttribute('aria-hidden', 'true');
  section.append(canvas);
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const geometry = new THREE.BufferGeometry();
  const points = new Float32Array(24 * 3);
  geometry.setAttribute('position', new THREE.BufferAttribute(points, 3));
  const material = new THREE.PointsMaterial({ color: 0xfff4dc, size: 0.012, transparent: true, opacity: 0.24, depthWrite: false });
  const dust = new THREE.Points(geometry, material);
  scene.add(dust);
  let visible = true, hidden = document.hidden, renders = 0, progress = 0;
  const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; }, { threshold: 0.01 });
  observer.observe(section);
  const onVisibility = () => { hidden = document.hidden; };
  document.addEventListener('visibilitychange', onVisibility);
  const resize = () => renderer.setSize(window.visualViewport?.width || innerWidth, window.visualViewport?.height || innerHeight, false);
  const onMouse = (event) => { dust.position.x = (event.clientX / innerWidth - 0.5) * 0.02; dust.position.y = -(event.clientY / innerHeight - 0.5) * 0.02; };
  const unsubscribe = engine.subscribe((state) => { progress = state.progress; });
  function compile() {
    renderer.compile(scene, camera);
    return Promise.resolve(renderer.info.programs?.length > 0);
  }
  function render() {
    if (!visible || hidden) return;
    dust.rotation.z += 0.0002;
    renderer.render(scene, camera);
    renders++;
  }
  resize();
  window.addEventListener('resize', resize);
  window.visualViewport?.addEventListener('resize', resize);
  window.visualViewport?.addEventListener('scroll', resize);
  window.addEventListener('pointermove', onMouse, { passive: true });
  return {
    canvas, positions: POSITIONS, render, compile,
    getState: () => ({ running: visible && !hidden, renders, progress, paused: !visible || hidden }),
    destroy() { unsubscribe(); observer.disconnect(); document.removeEventListener('visibilitychange', onVisibility); window.removeEventListener('resize', resize); window.visualViewport?.removeEventListener('resize', resize); window.visualViewport?.removeEventListener('scroll', resize); window.removeEventListener('pointermove', onMouse); geometry.dispose(); material.dispose(); renderer.dispose(); canvas.remove(); },
  };
}
