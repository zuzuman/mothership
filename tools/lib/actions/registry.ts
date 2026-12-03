// Systems the tools send to or write to, listed with the data systems on Data & connections
// (lib/data/hub.ts connectorStatus and testConnections). Modules register themselves when imported.
export interface SystemDef { name: string; configured: () => boolean; needs: string; ping?: () => Promise<unknown> }
export const EXTRA_SYSTEMS: SystemDef[] = [];
export function registerSystem(s: SystemDef) {
  const i = EXTRA_SYSTEMS.findIndex((x) => x.name === s.name);
  if (i >= 0) EXTRA_SYSTEMS[i] = s; else EXTRA_SYSTEMS.push(s);
}
