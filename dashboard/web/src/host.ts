import { pickHost } from '../../auto';
import type { SessionChoice, SessionHost, UsageState } from './state';

export const hostNames: Record<SessionHost, string> = { claude: 'Claude', codex: 'Codex' };
const key = 'dashboard.agent';
const autoKey = 'dashboard.agentAuto';

/** The agent that the owner last chose for Start and Resume, kept in this browser. */
export function savedHost(): SessionHost {
  try { return localStorage.getItem(key) === 'codex' ? 'codex' : 'claude'; }
  catch { return 'claude'; }
}

export function saveHost(host: SessionHost) {
  try { localStorage.setItem(key, host); }
  catch { /* Without storage the choice lasts until the page closes. */ }
}

/** Whether Auto picks the agent instead. The last choice stays, as it settles a near tie. */
export function savedAuto() {
  try { return localStorage.getItem(autoKey) === 'on'; }
  catch { return false; }
}

export function saveAuto(on: boolean) {
  try { if (on) localStorage.setItem(autoKey, 'on'); else localStorage.removeItem(autoKey); }
  catch { /* As above. */ }
}

const choiceKey = (host: SessionHost) => `dashboard.session.${host}`;

/** The model and effort of the last session started with New session on this CLI. `fit` checks them against what it offers. */
export function savedChoice(host: SessionHost): SessionChoice {
  try {
    const { model, effort } = JSON.parse(localStorage.getItem(choiceKey(host)) ?? '{}');
    return { ...typeof model === 'string' && { model }, ...typeof effort === 'string' && { effort } };
  } catch { return {}; }
}

export function saveChoice(host: SessionHost, { model, effort }: SessionChoice) {
  try { localStorage.setItem(choiceKey(host), JSON.stringify({ model, effort })); }
  catch { /* As above. */ }
}

/** The agent a start gets now. `pick` is there when Auto chose it; one agent leaves nothing to pick. */
export function chooseHost({ auto, preferred, hosts, usage, now }: {
  auto: boolean; preferred: SessionHost; hosts: SessionHost[]; usage?: UsageState; now: number;
}) {
  const manual = hosts.includes(preferred) ? preferred : hosts[0] ?? 'claude';
  const pick = auto && hosts.length > 1 ? pickHost({ limits: usage?.limits ?? [], hosts, preferred: manual, now }) : undefined;
  return { manual, pick, host: pick?.host ?? manual };
}
