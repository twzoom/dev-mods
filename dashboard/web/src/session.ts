/** Where the page's write token comes from. On the dashboard's machine it is the address' fragment. A paired phone asks the server
 * for it, so that its home-screen address holds none and works after a restart. */
export const isPhone = () => !['127.0.0.1', 'localhost'].includes(location.hostname);

let given = '';
export const token = () => isPhone() ? given : location.hash.slice(1);

/** On a phone a fragment means nothing, so it goes. */
export function dropFragment() {
  if (isPhone() && location.hash) history.replaceState(null, '', location.pathname + location.search);
}

/** Asks for the token that counts now. The device cookie goes along by itself. */
export async function renew(signal?: AbortSignal) {
  if (!isPhone()) return;
  const response = await fetch('/api/session', { signal });
  if (response.status === 403) {
    given = '';
    throw new Error('This phone is no longer paired. Reload the page to pair it again.');
  }
  if (!response.ok) throw new Error('Could not reach the dashboard');
  given = (await response.json()).token;
}
