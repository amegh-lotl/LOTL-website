import gsap from 'gsap';
import { MOTION } from '../config.js';

const roles = {
  Architect: {
    get: 'A professional home at Knowledge Center, positioning and press, introductions to investors and brands, a path to your own products.',
    begin: 'Join Knowledge Center, then a conversation with LOTL Infra about strategic branding or a 120-day partnership.',
  },
  Brand: {
    get: 'A place on the Knowledge Center floor, architects who specify, a sales system, new cities and launches, then capital.',
    begin: 'Send us a note. A call, a questionnaire, a meeting with Madari, then one 120-day milestone.',
  },
  'Land owner': {
    get: 'The best use of your land, then the architects, operators and investors to build it.',
    begin: 'A meeting with Madari, then a paid feasibility study.',
  },
  Agency: {
    get: 'A room, an audience already in it, a camera, and clients from inside the ecosystem.',
    begin: 'Tell us what you teach or run. Book a room at Knowledge Center or sign a partnership agreement.',
  },
  Association: {
    get: 'A home for your chapter, a stage for your members, a publication that records their work.',
    begin: 'A meeting with Madari, then a chapter agreement with member privileges.',
  },
  Exhibition: {
    get: 'Footfall from our community, sponsorship and sales from our brand network, or capital and reach for a new geography.',
    begin: 'Share your show or title, and name which of the three you need.',
  },
};

const stats = [
  ['2012', 'Operating since'], ['₹8,100 Cr', 'Portfolio, till 2025'],
  ['₹1,200 Cr', 'With the Government of Maharashtra'], ['5', 'Cities, India and the Emirates'],
  ['35,000', 'Architects and designers'], ['300+', 'Brand collaborations'],
  ['150K+', 'Digital followers'], ['1 lakh sq ft', 'at Knowledge Center, Gurugram'],
];

const platforms = [
  ['The Space', 'Knowledge Center', '1,00,000 sq ft in Gurugram. 850+ material racks, Walk My Plan, an event every week. Opens 31 January 2027.'],
  ['The Voice', 'The Ideal Home & Garden', 'an editorial-led digital publication for interiors, architecture, art and landscape.'],
  ['The Stage', 'A&i Digest', '29 years in print. The platform behind The Pune Design Show and SPOTLIGHT.'],
  ['The Capital', 'LOTL Infra Investment', 'feasibility, co-investment, mergers and funded verticals, with investor pools in the Emirates and Gujarat.'],
];

const contactLink = '<a class="button" href="mailto:connect@lotlinfra.com">Send us a note</a>';

export function createSections(root) {
  root.replaceChildren();
  root.innerHTML = `
    <section class="record section-band" id="record">
      <div class="section-inner"><p class="eyebrow">The Record</p><h2>Fourteen years, in eight numbers.</h2>
        <div class="stats-grid">${stats.map(([value, label]) => `<article class="stat"><strong data-count="${value.replace(/[^\d]/g, '')}">${value}</strong><span>${label}</span></article>`).join('')}</div>
        <p class="section-note">As of October 2026. Every event is invite only.</p>
      </div>
    </section>
    <section class="platforms section-band" id="platforms"><div class="section-inner"><p class="eyebrow">Four platforms</p><h2>A space, a voice, a stage, and capital.</h2><div class="platform-grid">${platforms.map(([kind, title, copy]) => `<article class="platform-card"><p class="eyebrow">${kind}</p><h3>${title}</h3><p>${copy}</p></article>`).join('')}</div></div></section>
    <section class="roles section-band" id="partner"><div class="section-inner"><p class="eyebrow">I am a...</p><div class="role-tabs" role="tablist" aria-label="Choose your role">${Object.keys(roles).map((role, index) => `<button type="button" role="tab" aria-selected="${index === 0}" aria-controls="role-panel" id="role-tab-${index}">${role}</button>`).join('')}</div><div class="role-panel" id="role-panel" role="tabpanel"><div><p class="eyebrow">What you get</p><p data-role-get></p></div><div><p class="eyebrow">How to begin</p><p data-role-begin></p></div></div></div></section>
    <section class="closing section-band" id="closing"><div class="section-inner"><h2>If you hold land, design it, supply it, build it or govern it, there is a place for you in the League.</h2>${contactLink}</div></section>
    <footer class="site-footer"><div class="section-inner"><div class="footer-contact"><a href="mailto:connect@lotlinfra.com">connect@lotlinfra.com</a><a href="tel:+919270499559">+91 92704 99559</a><span>4th Floor, Awfis, Keystone Altura, Wakad, Pune</span></div><p>Pune · Mumbai · Hyderabad · Delhi NCR · UAE</p><p>One ecosystem. From land to living. Since 2012.</p><div class="footer-mark" aria-label="LOTL Infra">LOTL</div></div></footer>`;

  const tabs = [...root.querySelectorAll('[role="tab"]')];
  const get = root.querySelector('[data-role-get]');
  const begin = root.querySelector('[data-role-begin]');
  function select(role, index) {
    tabs.forEach((tab, tabIndex) => { tab.setAttribute('aria-selected', String(tabIndex === index)); });
    get.textContent = roles[role].get;
    begin.textContent = roles[role].begin;
  }
  tabs.forEach((tab, index) => tab.addEventListener('click', () => select(tab.textContent, index)));
  select(tabs[0].textContent, 0);

  const statsObserver = new IntersectionObserver((records, observer) => {
    if (!records.some(record => record.isIntersecting)) return;
    root.querySelectorAll('[data-count]').forEach((node) => {
      const target = Number(node.dataset.count);
      if (!Number.isFinite(target)) return;
      const state = { value: 0 };
      gsap.to(state, { value: target, duration: MOTION.counter, ease: MOTION.ease, onUpdate: () => { node.textContent = `${Math.round(state.value)}${node.textContent.includes('+') ? '+' : ''}`; } });
    });
    observer.disconnect();
  }, { threshold: 0.2 });
  statsObserver.observe(root.querySelector('.record'));
  return { destroy: () => statsObserver.disconnect() };
}
