import { api } from '../api.js';
import { esc, params } from '../util.js';

const DEMO = [
  ['admin@company.local', 'admin123', 'Maya Lindqvist · COO · admin'],
  ['ar@company.local', 'finance123', 'Priya Nair · AR Specialist (collections)'],
  ['finance.lead@company.local', 'finance123', 'Dana Ruiz · VP Finance'],
  ['support.lead@company.local', 'support123', 'Sam Whitfield · Support lead'],
  ['support.agent@company.local', 'support123', 'Harriet Hume · Support agent'],
  ['sales.lead@company.local', 'sales123', 'Renata Kowalczyk · Sales lead'],
  ['marketing.lead@company.local', 'marketing123', 'Tom Okafor · Marketing lead']
];

export default function initLogin() {
  const form = document.getElementById('login-form');
  const err = document.getElementById('login-error');
  const email = document.getElementById('email');
  const pw = document.getElementById('password');
  document.getElementById('demo-accounts').innerHTML = DEMO.map(([e, p, label]) =>
    `<button type="button" class="btn btn-ghost btn-sm" style="justify-content:flex-start" data-e="${esc(e)}" data-p="${esc(p)}">${esc(label)}</button>`).join('');
  document.getElementById('demo-accounts').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-e]');
    if (!b) {return;}
    email.value = b.dataset.e; pw.value = b.dataset.p; form.requestSubmit();
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.classList.add('ms-hidden');
    const btn = form.querySelector('button[type="submit"]');
    btn.setAttribute('aria-busy', 'true');
    try {
      await api('/auth/login', { method: 'POST', body: { email: email.value, password: pw.value } });
      const next = params().get('next');
      window.location.href = next && next.startsWith('/production/') ? next : 'index.html';
    } catch (ex) {
      err.querySelector('.alert-body').textContent = ex.message;
      err.classList.remove('ms-hidden');
    } finally { btn.removeAttribute('aria-busy'); }
  });
  email.focus();
}
