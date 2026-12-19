export const screens = [
  { id: 'home', label: 'Home', path: '/', key: 'h' },
  { id: 'inbox', label: 'Inbox', path: '/inbox', key: 'i' },
  { id: 'repos', label: 'Repos', path: '/repos', key: 'r' },
  { id: 'agents', label: 'Agents', path: '/agents', key: 'a' },
  { id: 'usage', label: 'Usage', path: '/usage', key: 'u' },
  { id: 'tools', label: 'Tools', path: '/tools', key: 't' },
] as const;

export type ScreenId = typeof screens[number]['id'];
export type Route = ScreenId | 'notFound';

export function parseRoute(pathname: string): Route {
  // The review preview opens /index.html.
  const path = pathname === '/index.html' ? '/' : pathname.replace(/(.)\/+$/, '$1');
  return screens.find(screen => screen.path === path)?.id ?? 'notFound';
}
