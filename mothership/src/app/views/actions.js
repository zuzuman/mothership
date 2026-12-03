// Calls behind the work-centred views. Writes go through the gateway
// (/api/tools/<tool>/api/...), which checks policies and writes the audit log.
import { api, toolApi } from '../api.js';

export function splitId(gid) {
  const i = gid.indexOf('~');
  return { tool: gid.slice(0, i), id: gid.slice(i + 1) };
}
const itemPath = (gid) => { const { tool, id } = splitId(gid); return { tool, path: `/work/items/${encodeURIComponent(id)}` }; };

export const loadWork = (query) => api('/views/work', { query });
export const loadKinds = () => api('/views/kinds');

export async function runAi(gid, aiId, { fresh = false } = {}) {
  const { tool, path } = itemPath(gid);
  return toolApi(tool, `${path}/ai/${encodeURIComponent(aiId)}${fresh ? '?fresh=1' : ''}`, { method: 'POST', body: {} });
}

/** A lead gives an item to someone (empty name = back to the default owner). */
export async function assign(gid, owner) {
  const { tool, path } = itemPath(gid);
  return toolApi(tool, `${path}/assign`, { method: 'POST', body: { owner } });
}
const peopleCache = new Map();
export function people(team) {
  if (!peopleCache.has(team)) {peopleCache.set(team, api('/views/people', { query: { team } }).catch((e) => { peopleCache.delete(team); throw e; }));}
  return peopleCache.get(team);
}

export async function decide(gid, action, { note = '', draft, override = false } = {}) {
  const { tool, path } = itemPath(gid);
  return toolApi(tool, `${path}/decide`, { method: 'POST', body: { action, note, draft, override } });
}

/** Bulk decisions, grouped per tool. */
export async function bulk(gids, action, note = '') {
  const byTool = new Map();
  for (const g of gids) { const { tool, id } = splitId(g); byTool.set(tool, [...(byTool.get(tool) ?? []), id]); }
  let done = 0; const failed = [];
  for (const [tool, ids] of byTool) {
    const r = await toolApi(tool, '/work/bulk', { method: 'POST', body: { ids, action, note } });
    done += r.done; failed.push(...r.failed.map((f) => ({ ...f, id: `${tool}~${f.id}` })));
  }
  return { done, failed };
}

export const briefing = (items, today) => toolApi('assistant', '/assist/briefing', { method: 'POST', body: { items, today } });
