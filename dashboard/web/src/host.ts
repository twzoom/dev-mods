import type { SessionHost } from './state';

export const hostNames: Record<SessionHost, string> = { claude: 'Claude', codex: 'Codex' };
const key = 'dashboard.agent';

/** The agent Work, Resume and Plan start, kept in this browser. */
export function savedHost(): SessionHost {
  try { return localStorage.getItem(key) === 'codex' ? 'codex' : 'claude'; }
  catch { return 'claude'; }
}

export function saveHost(host: SessionHost) {
  try { localStorage.setItem(key, host); }
  catch { /* Without storage the choice lasts until the page closes. */ }
}
