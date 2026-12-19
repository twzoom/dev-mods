import { craftKinds, type CraftKind } from './art';

const key = 'dashboard.solar-agents';

/** How agents are drawn around planets, kept in this browser. */
export function savedCraft(): CraftKind {
  try { return craftKinds.find(item => item.id === localStorage.getItem(key))?.id ?? 'moons'; }
  catch { return 'moons'; }
}

export function saveCraft(kind: CraftKind) {
  try { localStorage.setItem(key, kind); }
  catch { /* Without storage the choice lasts until the page closes. */ }
}
