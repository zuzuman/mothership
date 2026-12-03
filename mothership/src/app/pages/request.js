// The public software request form (no account): the link carries a token finance can replace or turn off.
// Calls /api/public/software-requests/public/*, which the mothership relays with a "public" identity.
const BASE = '/api/public/software-requests/public';
const $ = (id) => document.getElementById(id);

async function call(path, init) {
  const r = await fetch(`${BASE}${path}`, { ...init, headers: { 'Content-Type': 'application/json' } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {throw new Error(body.error || `Request failed (${r.status})`);}
  return body;
}
const show = (id, text) => { const el = $(id); el.querySelector('.alert-body').textContent = text; el.classList.remove('ms-hidden'); };

export default async function initRequest() {
  const token = new URLSearchParams(window.location.search).get('t') || '';
  try {
    const f = await call(`/form?t=${encodeURIComponent(token)}`);
    $('req-intro').textContent = `${f.intro} Use your ${f.domains.map((d) => `@${d}`).join(' or ')} email${f.confirm ? ': we send a link to it to confirm it is you' : ''}.`;
    $('req-form').classList.remove('ms-hidden');
    $('r-name').focus();
  } catch (e) {
    $('req-intro').textContent = '';
    show('req-error', e.message);
    return;
  }
  $('req-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('req-error').classList.add('ms-hidden');
    const btn = ev.currentTarget.querySelector('button[type="submit"]');
    btn.setAttribute('aria-busy', 'true'); btn.disabled = true;
    try {
      const r = await call('/requests', { method: 'POST', body: JSON.stringify({
        token, name: $('r-name').value.trim(), email: $('r-email').value.trim(), tool_name: $('r-tool').value.trim(), url: $('r-url').value.trim(),
        seats: Number($('r-seats').value || 1), est_monthly_cost: $('r-cost').value === '' ? null : Number($('r-cost').value), needed_by: $('r-by').value,
        reason: $('r-why').value.trim(), website_url: $('r-hp').value,
      }) });
      show('req-done', r.status === 'confirm' ? r.message : `${r.message} A copy is on its way to your inbox.`);
      $('req-form').reset();
      if (r.status === 'confirm') {$('req-form').classList.add('ms-hidden');}
    } catch (e) { show('req-error', e.message); }
    btn.removeAttribute('aria-busy'); btn.disabled = false;
  });
}
