// Mounts the item reader into a container and wires its buttons. Shared by
// Today, Boards (drawer), the customer profile and Knowledge.
import { showToast } from '../../v4/toast.js';
import { esc } from '../util.js';
import { assign, decide, people, runAi } from './actions.js';
import { readerHtml } from './render.js';

/**
 * @param {HTMLElement} el
 * @param {object} item  work item (global id)
 * @param {{kinds:any[], asOf:string, isAdmin:boolean, canAssign?:boolean, onDecided:(item:any, status:string)=>void}} ctx
 */
export function mountReader(el, item, ctx) {
  const state = { ai: null, busy: '' };
  // Keep what the person typed when the reader re-renders.
  const readDraft = () => {
    const c = el.querySelector('[data-composer]');
    if (!c) {return undefined;}
    return { to: c.querySelector('[name=to]').value, subject: c.querySelector('[name=subject]').value, body: c.querySelector('[name=body]').value };
  };
  // What the person has on screen survives a re-render of the same item: the scroll position, the folds they opened, a
  // note they typed and the button they pressed. The reader scrolls inside itself (.reader) and every render replaces
  // that box, so an AI click (one render for the spinner, one for the answer) used to jump back to the top.
  const foldKey = (d) => `${d.className}|${d.querySelector(':scope > summary')?.textContent?.trim() ?? ''}`;
  const focusSel = (a) => (a?.dataset?.ai ? `[data-ai="${CSS.escape(a.dataset.ai)}"]` : a?.dataset?.action ? `[data-action="${CSS.escape(a.dataset.action)}"]` : a?.hasAttribute?.('data-note') ? '[data-note]' : '');
  const snapshot = () => ({
    top: el.querySelector('.reader')?.scrollTop ?? 0, outer: el.scrollTop,
    open: new Set([...el.querySelectorAll('details[open]')].map(foldKey)),
    note: el.querySelector('[data-note]')?.value ?? '',
    focus: el.contains(document.activeElement) ? focusSel(document.activeElement) : ''
  });
  const restore = (k) => {
    // Folds first: they change the height the scroll position is measured against.
    for (const d of el.querySelectorAll('details')) {if (k.open.has(foldKey(d))) {d.open = true;}}
    const n = el.querySelector('[data-note]');
    if (n && k.note) {n.value = k.note;}
    const box = el.querySelector('.reader');
    if (box) {box.scrollTop = k.top;}
    el.scrollTop = k.outer;
    // The pressed AI button is disabled while it works, so it gets its focus back with the answer.
    const f = el.querySelector(k.focus || state.refocus || ':not(*)');
    if (f && !f.disabled) { f.focus({ preventScroll: true }); state.refocus = ''; }
  };
  const render = () => {
    // Keep what was typed only when re-rendering the SAME item. A reader reused
    // for the next item must never carry the previous item's draft over.
    const sameItem = el.querySelector('[data-reader]')?.dataset.reader === item.id;
    const typed = sameItem ? readDraft() : undefined;
    const keep = sameItem ? snapshot() : null;
    el.innerHTML = readerHtml(item, { kinds: ctx.kinds, asOf: ctx.asOf, ai: state.ai, busy: state.busy, user: ctx.user ?? window.__msUser, canAssign: Boolean(ctx.canAssign), openDraft: Boolean(state.ai?.draft) || Boolean(typed?.body?.trim() && typed.body !== (item.draft?.body ?? '')) });
    if (typed && !state.replaceDraft) {
      const c = el.querySelector('[data-composer]');
      if (c) { c.querySelector('[name=to]').value = typed.to; c.querySelector('[name=subject]').value = typed.subject; c.querySelector('[name=body]').value = typed.body; }
    }
    state.replaceDraft = false;
    // The line above "Approve and send", the folded draft's summary and the send button follow the composer:
    // the button waits until there is text to send.
    const comp = el.querySelector('[data-composer]'), confirmEl = el.querySelector('[data-send-confirm]');
    if (comp) {
      const sync = () => {
        const d = readDraft();
        const first = d.body.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' ');
        if (confirmEl) {
          confirmEl.querySelector('[data-send-to]').textContent = d.to || 'nobody yet';
          const sub = confirmEl.querySelector('[data-send-subject]');
          if (sub) {sub.textContent = d.subject || '(no subject)';}
          const prev = confirmEl.querySelector('[data-send-preview]');
          if (prev) {prev.textContent = first.length > 220 ? `${first.slice(0, 220)}…` : first;}
        }
        const ft = el.querySelector('[data-fold-to]'), fs = el.querySelector('[data-fold-subject]');
        if (ft) {ft.textContent = d.to || 'nobody yet';}
        if (fs) {fs.textContent = d.subject || '(no subject)';}
        const has = Boolean(d.body.trim());
        el.querySelectorAll('[data-sends-draft]').forEach((b) => { b.disabled = !has; b.title = has ? '' : 'Needs a draft first'; });
        const empty = el.querySelector('[data-draft-empty]');
        if (empty) {empty.hidden = has;}
      };
      comp.addEventListener('input', sync); sync();
    }
    // The draft stays folded or open for the next items, as the person last left it.
    const fold = el.querySelector('[data-draft-fold] > summary');
    if (fold) {fold.addEventListener('click', () => { try { localStorage.setItem('reader.draftOpen', fold.parentElement.open ? '0' : '1'); } catch { /* private mode */ } });}
    // Live character counter for drafts with a limit (social posts).
    const ta = el.querySelector('textarea[data-limit]');
    if (ta) {
      const out = el.querySelector('[data-live-count]');
      const count = () => { const n = ta.dataset.channel === 'X' ? ta.value.replace(/https?:\/\/\S+/g, 'x'.repeat(23)).length : ta.value.length; out.textContent = Number(ta.dataset.limit) > 5000 ? `${n} characters (aim for under 500)` : `${n} / ${ta.dataset.limit}`; out.classList.toggle('over', n > Number(ta.dataset.limit)); };
      ta.addEventListener('input', count); count();
    }
    if (keep) {restore(keep);}
  };

  async function ai(id, fresh) {
    state.busy = id; state.refocus = `[data-ai="${CSS.escape(id)}"]`; render();
    try {
      const r = await runAi(item.id, id, { fresh });
      state.ai = { id, ...r };
      state.replaceDraft = Boolean(r.draft);
      if (!r.ai && r.by) {
        const why = /\(([^)]*)\)/.exec(r.by)?.[1] ?? 'AI unavailable';
        showToast(`${why}. Showing the ${/template/i.test(r.by) ? 'company template' : 'rules version'} instead.`, { variant: 'warning' });
      }
    } catch (e) {
      state.ai = { id, error: e.message, blocks: [] };
    }
    state.busy = ''; render();
  }

  async function act(actionId, override = false) {
    const action = item.actions.find((a) => a.id === actionId);
    if (!action) {return;}
    const note = el.querySelector('[data-note]')?.value?.trim() ?? '';
    if (action.needsNote && !note) {
      const n = el.querySelector('[data-note]'); n?.focus(); n?.classList.add('is-invalid');
      showToast('Please give a reason first.', { variant: 'warning' });
      return;
    }
    try {
      await decide(item.id, actionId, { note, draft: action.sendsDraft ? readDraft() : undefined, override });
      showToast(`${action.label}: saved`, { variant: 'success' });
      ctx.onDecided?.(item, action.status);
    } catch (e) {
      if (e.status === 409 && e.body?.checks) {
        state.ai = { ...(state.ai ?? { id: 'check', blocks: [] }), checks: e.body.checks };
        render();
        const missing = e.body.checks.filter((c) => !c.ok).map((c) => `${c.label} (${c.value})`).join(', ');
        if (window.confirm(`The draft is missing: ${missing}.\n\nApprove anyway?`)) {return act(actionId, true);}
        return;
      }
      showToast(e.message, { variant: 'error' });
    }
  }

  // A lead gives the item to someone else in the team (or back to the default owner).
  async function reassign() {
    const line = el.querySelector('[data-owner-line]');
    if (!line) {return;}
    try {
      const list = await people(item.team);
      line.innerHTML = `<label for="r-owner">Owner</label> <select id="r-owner" class="form-control form-control-sm" style="width:auto;display:inline-block">
        <option value="">Back to the process owner</option>${list.map((p) => `<option value="${esc(p.name)}" ${p.name === item.owner ? 'selected' : ''}>${esc(p.name)}${p.title ? `, ${esc(p.title)}` : ''}${p.active ? '' : ' (no sign-in yet)'}</option>`).join('')}</select>`;
      const sel = line.querySelector('select');
      sel.focus();
      sel.addEventListener('change', async () => {
        try {
          const r = await assign(item.id, sel.value);
          showToast(`Now with ${r.owner || 'the default owner'}`, { variant: 'success' });
          ctx.onDecided?.(item, 'assigned');
        } catch (err) { showToast(err.message, { variant: 'error' }); }
      });
    } catch (err) { showToast(err.message, { variant: 'error' }); }
  }

  el.onclick = (e) => {
    const t = e.target.closest('button');
    if (!t) {return;}
    if (t.hasAttribute('data-reassign')) {return reassign();}
    if (t.dataset.ai) {return ai(t.dataset.ai, t.dataset.fresh === '1');}
    if (t.dataset.action) {return act(t.dataset.action);}
    if (t.hasAttribute('data-undo')) {
      decide(item.id, 'undo').then(() => { showToast('Back to open', { variant: 'success' }); ctx.onDecided?.(item, 'pending'); }).catch((err) => showToast(err.message, { variant: 'error' }));
    }
  };
  render();
  return {
    item,
    /** Keyboard: 1..3 trigger the first three actions. */
    key(k) {
      const a = item.open ? item.actions[Number(k) - 1] : null;
      if (!a) {return;}
      // The same rule as the button: nothing to send yet, nothing to approve.
      if (el.querySelector(`[data-action="${CSS.escape(a.id)}"]`)?.disabled) { showToast('Approving needs a draft first.', { variant: 'warning' }); return; }
      act(a.id);
    },
  };
}
