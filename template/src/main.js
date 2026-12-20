// VibeClass app shell. DO NOT EDIT in tasks — features live in src/features/.
//
// Feature contract (see AGENTS.md):
//   export const id     kebab-case string, unique
//   export const title  non-empty string
//   export function mount(root, ctx)  renders into `root`; may return a cleanup function
//
// Each feature gets its own error boundary: a broken import or a throw inside mount()
// shows an inline error card and the rest of the app keeps running.
import manifest from './manifest.js';

const APP_TITLE = 'VibeClass App';
const IST_ZONE = 'Asia/Kolkata';

/** Format "now" as HH:MM:SS in India Standard Time. Pure-ish (takes a Date). */
export function formatClock(date = new Date(), opts = {}) {
  const { withSeconds = true } = opts;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: withSeconds ? '2-digit' : undefined,
    hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '00';
  return withSeconds ? `${get('hour')}:${get('minute')}:${get('second')}` : `${get('hour')}:${get('minute')}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function buildHeader() {
  const header = el('header', 'vc-header');

  const brand = el('div', 'vc-brand');
  brand.append(el('div', 'vc-logo', '⚡'));
  const headings = el('div');
  headings.append(el('h1', 'vc-title', APP_TITLE));
  headings.append(el('p', 'vc-subtitle', 'Built live by the class · one sprint at a time'));
  brand.append(headings);

  const clock = el('div', 'vc-clock');
  const time = el('span', 'vc-clock-time', formatClock(new Date()));
  clock.append(time, el('span', 'vc-clock-zone', 'IST · Asia/Kolkata'));
  time.setAttribute('data-clock', 'ist');

  header.append(brand, clock);

  const tick = () => {
    if (!time.isConnected) return clearInterval(timer);
    time.textContent = formatClock(new Date());
  };
  const timer = setInterval(tick, 1000);
  return { header, tick, stop: () => clearInterval(timer) };
}

function buildFooter() {
  const footer = el('footer', 'vc-footer');
  footer.append(el('span', '', 'VibeClass · built by the class'));
  const live = el('span', 'vc-live');
  live.append(el('span', 'vc-live-dot'), document.createTextNode('LIVE'));
  footer.append(live);
  return footer;
}

function errorCard(id, title, message) {
  const section = el('section', 'feature feature-error');
  section.id = `feature-${id}`;
  section.setAttribute('role', 'alert');
  section.append(el('h2', 'feature-title', `${title} · failed to load`));
  section.append(el('pre', 'feature-error-msg', message));
  section.append(el('p', 'feature-error-hint', 'This feature crashed in its own sandbox. The rest of the app keeps running.'));
  return section;
}

function validateFeature(mod, file) {
  if (!mod || typeof mod !== 'object') throw new Error(`${file}: module has no exports`);
  if (typeof mod.id !== 'string' || !mod.id.trim()) throw new Error(`${file}: missing string export "id"`);
  if (typeof mod.title !== 'string' || !mod.title.trim()) throw new Error(`${file}: missing string export "title"`);
  if (mod.mount !== undefined && typeof mod.mount !== 'function') throw new Error(`${file}: export "mount" must be a function`);
  return mod;
}

/**
 * Mount one feature inside its own error boundary.
 * Returns a cleanup function (possibly a no-op) — the shell calls it on pagehide.
 */
async function mountFeature(grid, file) {
  const fallbackId = String(file).replace(/\.js$/i, '').replace(/[^a-z0-9-]+/gi, '-').toLowerCase();
  let mod;
  try {
    mod = validateFeature(await import(`./features/${file}`), file);
  } catch (err) {
    console.error(`[vibeclass] failed to import feature "${file}"`, err);
    grid.append(errorCard(fallbackId, fallbackId, String(err?.message ?? err)));
    return () => {};
  }

  const section = el('section', 'feature');
  section.id = `feature-${mod.id}`;
  section.dataset.feature = mod.id;
  section.append(el('h2', 'feature-title', mod.title));

  const body = el('div', 'feature-body');
  section.append(body);
  grid.append(section);

  if (typeof mod.mount !== 'function') {
    body.append(el('p', 'feature-error-hint', 'Pure logic feature (no mount) — nothing to render.'));
    return () => {};
  }

  let cleanup = null;
  try {
    cleanup = await mod.mount(body, { section, id: mod.id });
  } catch (err) {
    console.error(`[vibeclass] feature "${mod.id}" crashed in mount()`, err);
    body.replaceChildren(el('pre', 'feature-error-msg', String(err?.message ?? err)));
    section.classList.add('feature-error');
    return () => {};
  }

  // Cleanup contract: mount() may return a function; anything else is ignored.
  if (typeof cleanup !== 'function') return () => {};
  return () => {
    try {
      cleanup();
    } catch (err) {
      console.error(`[vibeclass] feature "${mod.id}" cleanup() threw`, err);
    }
  };
}

async function boot() {
  const app = document.getElementById('app');
  if (!app) return;
  app.replaceChildren();

  // Safety net: surface uncaught errors instead of dying silently.
  window.addEventListener('error', (event) => {
    console.error('[vibeclass] uncaught error', event.error ?? event.message);
  });
  window.addEventListener('unhandledrejection', (event) => {
    console.error('[vibeclass] unhandled rejection', event.reason);
  });

  const { header, stop: stopHeaderClock } = buildHeader();
  const grid = el('main', 'vc-grid');
  app.append(header, grid, buildFooter());

  const cleanups = [];
  const cleanupAll = () => {
    stopHeaderClock();
    while (cleanups.length) {
      const fn = cleanups.pop();
      try {
        fn();
      } catch (err) {
        console.error('[vibeclass] cleanup failed', err);
      }
    }
  };
  window.addEventListener('pagehide', cleanupAll, { once: true });
  window.__vibeClass = { cleanupAll };

  const files = Array.isArray(manifest) ? manifest.filter((f) => typeof f === 'string' && f.trim()) : [];
  const ordered = [...new Set(files)];
  if (ordered.length === 0) {
    grid.append(el('p', 'feature-error-hint', 'No features yet — claim a task and ship the first one! 🚀'));
    return;
  }

  // Deterministic order: mount sequentially in manifest order (the build sorts it alphabetically),
  // so a slow import can never reorder the cards.
  for (const file of ordered) {
    cleanups.push(await mountFeature(grid, file));
  }
  grid.dataset.featureCount = String(ordered.length);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
