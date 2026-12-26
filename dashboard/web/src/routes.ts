import type { SessionHost } from '../../types';
import { craftKinds } from './art';

/** The tabs of Home. Each has its own address, and all show the same rows. */
export const tabs = [
  { id: 'home', label: 'All', path: '/', key: 'h' },
  { id: 'inbox', label: 'Needs you', path: '/inbox', key: 'i' },
  { id: 'agents', label: 'Agents', path: '/agents', key: 'a' },
  { id: 'pulls', label: 'Pull requests', path: '/pulls', key: 'p' },
  { id: 'issues', label: 'Not started', path: '/issues', key: 'n' },
] as const;

/** The sidebar. */
export const screens = [
  { id: 'home', label: 'Home', path: '/', key: 'h' },
  { id: 'repos', label: 'Repos', path: '/repos', key: 'r' },
  { id: 'usage', label: 'Usage', path: '/usage', key: 'u' },
  { id: 'tools', label: 'Tools', path: '/tools', key: 't' },
] as const;

export type TabId = typeof tabs[number]['id'];
export type ScreenId = typeof screens[number]['id'];
export type Route = ScreenId | TabId | 'repo' | 'review' | 'transcript' | 'notFound';

export const isTab = (route: Route): route is TabId => tabs.some(tab => tab.id === route);
/** Every address with a key and a command: Home's tabs, then the other screens. */
export const places = [...tabs.map((tab, index) => index ? { ...tab, label: `Home: ${tab.label}` } : screens[0]), ...screens.slice(1)];

export const repoPath = (folder: string) => `/repos/${encodeURIComponent(folder)}`;

/** The diff of a pull request. `send` opens it with the dialog that sends the review. */
export const reviewPath = (folder: string, pr: number, send = false) => `${repoPath(folder)}/pulls/${pr}${send ? '?send=review' : ''}`;

const REVIEW = /^\/repos\/[^/]+\/pulls\/([1-9]\d{0,8})\/*$/;

/** The live transcript of an agent. */
export const transcriptPath = ({ host, id }: { host: SessionHost; id: string }) => `/agents/${host}/${encodeURIComponent(id)}`;

/** The session that a transcript's address names. */
export function agentFrom(pathname: string): { host: SessionHost; id: string } | undefined {
  const [, host, id] = /^\/agents\/(claude|codex)\/([^/]+)\/*$/.exec(pathname) ?? [];
  try { return id ? { host: host as SessionHost, id: decodeURIComponent(id) } : undefined; }
  catch { return undefined; }
}

/** The tab of agents, scrolled to one row. */
export const rowPath = (key: string) => `/agents?row=${encodeURIComponent(key)}`;

/** The row that such an address names. */
export const rowFrom = (search: string) => new URLSearchParams(search).get('row') ?? undefined;

/** The folder that a repository's address, or one below it, names. */
export function repoFolder(pathname: string): string | undefined {
  const segment = /^\/repos\/([^/]+)\/*$/.exec(pathname.replace(/\/pulls\/[1-9]\d{0,8}\/*$/, ''))?.[1];
  try { return segment && decodeURIComponent(segment); }
  catch { return undefined; }
}

/** The pull request that a `/repos/<folder>/pulls/<number>` address names. */
export const pullNumber = (pathname: string): number | undefined => Number(REVIEW.exec(pathname)?.[1]) || undefined;

export function parseRoute(pathname: string): Route {
  // The review preview opens /index.html.
  const path = pathname === '/index.html' ? '/' : pathname.replace(/(.)\/+$/, '$1');
  if (repoFolder(path)) return pullNumber(path) ? 'review' : 'repo';
  if (agentFrom(path)) return 'transcript';
  return places.find(place => place.path === path)?.id ?? 'notFound';
}

/** The pane a screen address opens beside the screen. */
export const paneFrom = (search: string) =>
  new URLSearchParams(search).get('pane') === 'setup' ? 'setup' as const : undefined;

/** Whether a `/repos/<folder>?pick=batch` address opens the repo with issues to pick. */
export const pickFrom = (search: string) => new URLSearchParams(search).get('pick') === 'batch';

/** Whether a `/repos/<folder>/pulls/<number>?send=review` address opens the dialog that sends the review. */
export const sendFrom = (search: string) => new URLSearchParams(search).get('send') === 'review';

/** What a `/?view=solar` address opens: the solar view without saving it, an agent style and a planet's panel. */
export function solarFrom(search: string) {
  const query = new URLSearchParams(search);
  if (query.get('view') !== 'solar') return;
  return { agents: craftKinds.find(item => item.id === query.get('agents'))?.id, planet: query.get('planet') ?? undefined };
}
