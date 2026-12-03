// Mothership entry. Every page loads this file. Shell pages (data-shell="admin")
// boot the session first, then lazy-load their page module from app/pages/.
import './scss/v4/main.scss';
import { mountShell } from './v4/shell.js';
import { initCommandPalette } from './v4/command-palette.js';
import { boot } from './app/boot.js';
import { errorBox } from './app/util.js';

const page = document.body.dataset.page;

async function start() {
  if (document.body.dataset.shell === 'admin') {
    mountShell();
    initCommandPalette();
    let ctx;
    try {
      ctx = await boot();
    } catch (e) {
      if (e?.status !== 401) {
        document.querySelector('.page-wrapper')?.insertAdjacentHTML('afterbegin', errorBox(`Could not load your session: ${e.message}`));
        delete document.body.dataset.auth;
      }
      return;
    }
    if (page) {
      const mod = await import(`./app/pages/${page}.js`);
      await mod.default(ctx);
    }
  } else if (page) {
    const mod = await import(`./app/pages/${page}.js`);
    await mod.default({});
  }
}
start();

// Toggle switches (template component).
document.addEventListener('click', (e) => {
  const t = e.target.closest('.toggle[data-toggle-free]');
  if (t) {t.classList.toggle('on');}
});
