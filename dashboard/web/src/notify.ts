import type { InboxItem } from './state';

/** The kinds worth interrupting for. */
const notifyKinds = ['agent-waiting', 'agent-blocked', 'agent-stalled', 'mockups', 'ci-failing'];

/** The items to notify: new since the previous state. The first state announces nothing. */
export function announce(previous: ReadonlySet<string> | undefined, items: InboxItem[]): InboxItem[] {
  return previous ? items.filter(item => notifyKinds.includes(item.kind) && !item.fixing && !previous.has(item.id)) : [];
}

export function notificationText(item: InboxItem) {
  const where = [item.repo ?? item.place ?? 'An agent', item.number && `#${item.number}`].filter(Boolean).join(' ');
  return { title: `${where} ${item.kind === 'ci-failing' ? 'is failing' : item.kind === 'agent-stalled' ? 'has stalled' : 'is asking'}`, body: item.title };
}

const key = 'dashboard.notifications';
export const blocked = 'The browser blocks notifications for this page';

export function savedChoice(): boolean {
  try { return localStorage.getItem(key) === 'on' && Notification.permission === 'granted'; }
  catch { return false; }
}

function save(on: boolean) {
  try { localStorage.setItem(key, on ? 'on' : 'off'); }
  catch { /* Without storage the choice lasts until the page closes. */ }
}

/** Turns notifications on or off, asking the browser's permission the first time. */
export async function choose(on: boolean): Promise<boolean> {
  if (on) {
    if (typeof Notification === 'undefined') throw new Error('This browser has no notifications');
    if (await Notification.requestPermission() !== 'granted') throw new Error(blocked);
  }
  save(on);
  return on;
}
