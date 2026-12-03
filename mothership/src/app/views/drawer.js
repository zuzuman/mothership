// Side drawer with the item reader (Boards, Customers, Knowledge).
import { mountReader } from './reader.js';

let el;
export function openDrawer(item, ctx) {
  if (!el) {
    el = document.createElement('aside');
    el.className = 'board-drawer';
    el.setAttribute('aria-label', 'Item');
    el.innerHTML = '<button class="btn btn-ghost btn-sm close" aria-label="Close">✕</button><div class="drawer-body" style="flex:1;min-height:0"></div>';
    document.body.appendChild(el);
    el.querySelector('.close').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') {closeDrawer();} });
  }
  const r = mountReader(el.querySelector('.drawer-body'), item, { ...ctx, onDecided: (i, s) => { closeDrawer(); ctx.onDecided?.(i, s); } });
  el.classList.add('open');
  return r;
}
export function closeDrawer() { el?.classList.remove('open'); }
