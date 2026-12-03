// Runs on every shell page before the page module: resolves the session,
// personalises the shell, and adds one sidebar entry per tool the user may open.
import { api } from './api.js';
import { ICONS } from '../v4/shell-render.js';
import { esc, initials, params } from './util.js';
import { showToast } from '../v4/toast.js';

export async function boot() {
  document.body.dataset.auth = 'pending';
  const { user, tools, focus = [] } = await api('/me');
  window.__msFocus = focus;
  window.__msTools = tools;
  window.__msUser = user;
  window.__msIsAdmin = user.role === 'admin';

  document.querySelectorAll('[data-ms-initials]').forEach((el) => {
    const online = el.querySelector('.online');
    el.textContent = initials(user.name);
    if (online) {el.appendChild(online);}
  });
  document.querySelectorAll('[data-ms-user-name]').forEach((el) => { el.textContent = user.name; });
  document.querySelectorAll('[data-ms-user-role]').forEach((el) => { el.textContent = `${user.role} · ${user.team}`; });

  if (user.role !== 'admin') {
    document.querySelector('.nav-group[data-group="admin"]')?.remove();
  }
  if (user.role === 'member') {
    document.querySelector('.nav-group[data-group="setup"]')?.remove();
  }
  // Focus mode (ENABLED_PROCESSES): hide pages that have nothing for the chosen processes.
  const focused = focus.length > 0;
  const has = (...ids) => !focused || ids.some((id) => focus.includes(id));
  if (!tools.some((t) => t.id === 'marketing') || !has('MKT-6')) {
    document.querySelector('.nav-link[href="social.html"]')?.remove();
  }
  if (!has('SUP-3', 'MKT-1', 'MKT-5')) {document.querySelector('.nav-link[href="knowledge.html"]')?.remove();}
  if (focused) {document.querySelector('.nav-link[href="skills.html"]')?.remove();}

  // One sidebar entry per board (from the kinds the person's tools produce). Hick's law: the person's own
  // team's boards stay in view; other teams' boards fold into one entry (all of them, for someone with none).
  let boards = [];
  try {
    const kinds = await api('/views/kinds');
    const seen = new Set();
    boards = kinds.filter((k) => k.board && !seen.has(k.board.id) && seen.add(k.board.id)).map((k) => ({ id: k.board.id, title: k.board.title, icon: k.icon, team: k.team }));
  } catch { /* tools offline: no boards yet */ }
  const group = document.querySelector('.nav-group[data-group="boards"]');
  const currentBoard = document.body.dataset.page === 'board' ? (params().get('id') || 'collections') : null;
  if (group && boards.length) {
    group.hidden = false;
    const own = boards.filter((b) => b.team === user.team), rest = boards.filter((b) => b.team !== user.team);
    const link = (b) => { const active = b.id === currentBoard; return `<a class="nav-link${active ? ' active' : ''}" href="board.html?id=${encodeURIComponent(b.id)}"${active ? ' aria-current="page"' : ''}>${ICONS.kanban}<span class="nav-text">${esc(b.title)}</span></a>`; };
    const sub = (b) => { const active = b.id === currentBoard; return `<a class="nav-sublink${active ? ' active' : ''}" href="board.html?id=${encodeURIComponent(b.id)}"${active ? ' aria-current="page"' : ''}>${esc(b.title)}</a>`; };
    const open = rest.some((b) => b.id === currentBoard);
    const tree = rest.length ? `<div class="nav-tree${open ? ' open has-active' : ''}" data-ms-boards>
        <button type="button" class="nav-link nav-toggle" aria-expanded="${open}">${ICONS.kanban}<span class="nav-text">${own.length ? 'Other teams\' boards' : 'All boards'}</span><span class="badge badge-blue">${rest.length}</span><svg class="nav-chev" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg></button>
        <div class="nav-sub"><div class="nav-sub-inner">${rest.map(sub).join('')}</div></div></div>` : '';
    group.insertAdjacentHTML('beforeend', own.map(link).join('') + tree);
    group.querySelector('[data-ms-boards] .nav-toggle')?.addEventListener('click', (e) => {
      e.preventDefault();
      const t = e.currentTarget.closest('.nav-tree');
      const willOpen = !t.classList.contains('open');
      t.classList.toggle('open', willOpen);
      e.currentTarget.setAttribute('aria-expanded', String(willOpen));
    });
  }
  window.__msPages = [
    { label: 'Today', section: 'Work', href: 'index.html' }, { label: 'Processes', section: 'Work', href: 'processes.html', keywords: 'engines fin sal mkt cs sup ops' }, { label: 'Customers', section: 'Work', href: 'customers.html' },
    { label: 'Insights', section: 'Work', href: 'insights.html' }, ...(tools.some((t) => t.id === 'marketing') && has('MKT-6') ? [{ label: 'Social posts', section: 'Work', href: 'social.html', keywords: 'linkedin facebook x twitter post publish' }] : []), { label: 'Knowledge', section: 'Work', href: 'knowledge.html' },
    ...boards.map((b) => ({ label: b.title, section: 'Boards', href: `board.html?id=${encodeURIComponent(b.id)}` })),
    ...(user.role !== 'member' ? [{ label: 'Data & connections', section: 'Set-up', href: 'data.html', keywords: 'data room files connectors hubspot zendesk quickbooks stripe ai gemini claude reload' }, ...(focused ? [] : [{ label: 'AI skills', section: 'Set-up', href: 'skills.html', keywords: 'prompts instructions house rules voice tone' }])] : []),
  ];

  if (params().get('denied')) {showToast('That page needs the admin role.', { variant: 'error' });}

  // Alerts feed the topbar bell (non-blocking).
  api('/alerts').then((alerts) => {
    window.__msNotifications = alerts;
    const d = document.querySelector('.tb-notifications .dot');
    if (d) {d.hidden = !alerts.length;}
  }).catch(() => undefined);

  delete document.body.dataset.auth;
  return { user, tools };
}
