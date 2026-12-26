import { createContext, useSyncExternalStore } from 'react';

/** Phones in portrait, the largest included. `style.css` has the same width. */
export const NARROW = '(max-width: 480px)';

/**
 * `narrow`: the window has the width of a phone, so screens use their phone layout.
 * `away`: the page is not on the dashboard's machine, or looks as if it is not, so nothing opens a window there.
 */
export type View = { narrow: boolean; away: boolean; onSearch: () => void; onBack: (address: string) => void };
export const ViewContext = createContext<View>({ narrow: false, away: false, onSearch: () => {}, onBack: () => {} });

function watch(changed: () => void) {
  const query = matchMedia(NARROW);
  query.addEventListener('change', changed);
  return () => query.removeEventListener('change', changed);
}
export const useNarrow = () => useSyncExternalStore(watch, () => matchMedia(NARROW).matches, () => false);

const key = 'dashboard.homeView';

/** Each phone keeps its own Home view, so that it never changes the computer's. */
export function savedView(): 'list' | 'solar' {
  try { return localStorage.getItem(key) === 'solar' ? 'solar' : 'list'; }
  catch { return 'list'; }
}

/** Keeps the choice where it belongs: a phone's in its browser, the computer's in its settings, which `post` changes. */
export function storeView(phone: boolean, view: 'list' | 'solar', post: (view: 'list' | 'solar') => Promise<void>) {
  if (!phone) return post(view);
  saveView(view);
}

function saveView(view: 'list' | 'solar') {
  try { localStorage.setItem(key, view); }
  catch { /* Without storage the choice lasts until the page closes. */ }
}
