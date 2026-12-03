// The old per-engine page with FIN-1 / CS-1 ... tabs is gone. Processes are
// listed in plain words on the Processes page, settings open from there and
// data sources live on Data & connections.
//
// One use stays: a single form-style page a process needs (e.g. "Request
// software"), opened on its own with tool.html?id=<tool>&page=<page id>.
// No tabs, a way back, and only for people allowed to see it.
import { api } from '../api.js';
import { allowed, renderPage } from '../render.js';
import { errorBox, esc, params } from '../util.js';

export default async function toolPage({ user }) {
  const id = params().get('id');
  const pageId = params().get('page');
  if (pageId === '__settings') { window.location.replace(`processes.html?tool=${encodeURIComponent(id ?? '')}`); return; }
  if (!id || !pageId || pageId.startsWith('__') || pageId === 'data') { window.location.replace(pageId === 'data' || pageId === '__data' ? 'data.html' : `processes.html${id ? `?tool=${encodeURIComponent(id)}` : ''}`); return; }

  const root = document.getElementById('ms-root');
  let tool;
  try { tool = await api(`/tools/${encodeURIComponent(id)}`); } catch (e) { root.innerHTML = errorBox(e.message); return; }
  const page = (tool.ui?.pages || []).find((p) => p.id === pageId && allowed(p, user));
  if (!page) { window.location.replace(`processes.html?tool=${encodeURIComponent(id)}`); return; }

  document.title = `${page.title} · Scaleworks AI Ops`;
  document.getElementById('ms-title').textContent = page.title;
  document.getElementById('ms-pretitle').innerHTML = `<a href="processes.html?tool=${encodeURIComponent(id)}">← Processes</a>`;
  const crumb = document.querySelector('.breadcrumb .current');
  if (crumb) {crumb.textContent = page.title;}
  root.innerHTML = `${page.description ? `<p class="v-muted" style="margin:-6px 0 14px;max-width:860px">${esc(page.description)}</p>` : ''}${!tool.online ? errorBox('This part of the platform is offline right now. Try again in a minute.') : ''}<div id="ms-tab"></div>`;
  await renderPage(document.getElementById('ms-tab'), page, tool, user);
}
