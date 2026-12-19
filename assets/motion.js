// Site motion, from the dostal-tools motion kit: the theme spreads from the theme button, and the demo's
// "Complete" status draws a check when a parked run finishes resuming. The page's own reveals and hero
// rise stay in index.html. Every effect has a still end state and none runs under prefers-reduced-motion
// or <html data-motion="reduce">. Without this script the page shows the same end state.
import { themeWipe, checkmark, drawCheck } from './motion-kit.js';

const KEY = 'minerva-theme', root = document.documentElement, order = ['auto', 'light', 'dark'];
const mode = () => root.getAttribute('data-theme') || 'auto';
document.querySelectorAll('[data-theme-btn]').forEach((btn) => {
  const label = (m) => { btn.querySelector('.lbl') && (btn.querySelector('.lbl').textContent = `Theme: ${m}`); btn.setAttribute('aria-label', `Colour theme: ${m}. Change theme`); };
  label(mode());
  btn.addEventListener('click', (event) => {
    const next = order[(order.indexOf(mode()) + 1) % order.length];
    // apply must change the theme synchronously: the wipe snapshots before and after it.
    themeWipe(() => (next === 'auto' ? root.removeAttribute('data-theme') : root.setAttribute('data-theme', next)), { from: event });
    try { next === 'auto' ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, next); } catch {}
    label(next);
  });
});

// The demo run finished: a check beside "Complete", drawn once per run. The demo script sets the status text
// and the "done" class; each new answer resets both, which removes the old check.
const stat = document.getElementById('stat');
if (stat) {
  new MutationObserver(() => {
    if (!stat.classList.contains('done') || stat.querySelector('svg')) return;
    const mark = checkmark();
    mark.classList.add('stat-check');
    stat.append(mark);
    drawCheck(mark);
  }).observe(stat, { attributes: true, childList: true, characterData: true });
}
