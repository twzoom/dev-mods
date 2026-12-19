import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import type { Route } from './routes';
import type { InboxItem, State } from './state';

const items: InboxItem[] = [
  { id: 'a', kind: 'agent-waiting', repo: 'atlas', number: 12, title: 'Claude is waiting', since: 1000, action: { type: 'agents' } },
  { id: 'b', kind: 'pr-ready', repo: 'garden', number: 8, title: 'Add watering', since: 1000,
    action: { type: 'merge', folder: 'garden', number: 8, head: 'x' } },
  { id: 'c', kind: 'ci-failing', repo: 'atlas', title: 'Tests failed on main', since: 1000,
    action: { type: 'link', url: 'https://example.test/run/1' } },
  { id: 'd', kind: 'later-kind' as InboxItem['kind'], place: 'notes', title: 'Update failed', since: 1000,
    action: { type: 'link', url: 'https://example.test/log' } },
];
const repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' };
const state: State = { sample: true, repos: [repo], updated: 1000, error: '', homeView: 'list', inbox: items };
const render = (next: State, route: Route) =>
  renderToStaticMarkup(<Dashboard state={next} route={route} error="" now={121000} hash="#secret" />);
const rows = (page: string) => /<ul class="rows inbox">.*?<\/ul>/.exec(page)?.[0];

it('lists every item with its label and action, unknown kinds included', () => {
  const page = render(state, 'inbox');
  for (const [label, color] of [['ASKING', 'asking'], ['READY', 'passing'], ['FAILING', 'failing'], ['LATER-KIND', 'muted']]) {
    expect(page).toContain(`<span class="chip ${color}">${label}</span>`);
  }
  for (const text of ['href="/agents#secret">Open agent', '>Merge</button>', 'https://example.test/run/1',
    'https://example.test/log', '4 items, newest first', 'Notifications: off', '2m ago']) expect(page).toContain(text);
  expect(page).toContain('<span>Inbox</span><em class="count badge">4</em>');
});

it('needs you matches the inbox and is left out when empty or on the solar view', () => {
  const home = render(state, 'home');
  expect(home).toContain('Needs you · 4');
  expect(rows(home)).toBe(rows(render(state, 'inbox')));
  expect(home.indexOf('Needs you')).toBeLessThan(home.indexOf('<table'));
  expect(render({ ...state, homeView: 'solar' }, 'home')).not.toContain('Needs you');
  const empty = { ...state, inbox: [] };
  expect(render(empty, 'home')).not.toContain('Needs you');
  expect(render(empty, 'inbox')).toContain('Nothing needs you right now.');
  expect(render(empty, 'inbox')).not.toContain('count badge');
});
