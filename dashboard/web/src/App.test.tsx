import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { buildCommands } from './commands';
import { Palette } from './Palette';
import type { Route } from './routes';
import type { State } from './state';

const repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' };
const state: State = { sample: true, repos: [repo], updated: 1000, error: '', homeView: 'list' };
const render = (next?: State, route: Route = 'home', error = '') =>
  renderToStaticMarkup(<Dashboard state={next} route={route} error={error} now={6000} />);

it('sidebar lists screens and only available counts', () => {
  const page = render(state);
  for (const label of ['Home', 'Inbox', 'Repos', 'Agents', 'Usage', 'Tools']) expect(page).toContain(`<span>${label}</span>`);
  expect(page.match(/class="count[^"]*"/g)).toEqual(['class="count"']);
  expect(page).toContain('<span>Repos</span><em class="count">1</em>');
  expect(page).toContain('Search or run a command <kbd>Ctrl K</kbd>');
  expect(page).toContain('Sample data');
});

it('shell states and status line', () => {
  expect(render()).toContain('Loading…');
  const failed = render(undefined, 'home', 'Could not load repositories');
  expect(failed).toContain('role="alert">Could not load repositories');
  expect(failed).toContain('Retrying…');
  expect(render({ ...state, repos: [] })).toContain('No repositories found');
  for (const route of ['home', 'inbox', 'repos'] as const) expect(render(state, route)).toContain('updated 5 s ago');
  expect(render({ ...state, error: 'root is gone' }, 'usage')).toContain('role="alert">root is gone');
  expect(render(state, 'repos')).toContain('github.com/example/atlas');
  const both = renderToStaticMarkup(<Dashboard state={{ ...state, error: 'root is gone' }} route="home" error=""
    actionError="Could not save the home view" now={6000} hash="#secret" />);
  expect(both).toContain('Could not save the home view · root is gone');
  expect(both).toContain('href="/repos#secret"');
  expect(render(state, 'tools')).toContain('Tools arrives in a later issue');
  expect(render(state, 'notFound')).toContain('Not found');
});

it('home header and both views', () => {
  const list = render(state);
  for (const text of ['<h1>Home</h1>', '1 repo · updated 5 s ago', 'List', 'Solar system', 'Update tools', 'Start batch']) {
    expect(list).toContain(text);
  }
  expect(list).toContain('github.com/example/atlas');
  const solar = render({ ...state, homeView: 'solar' });
  expect(solar).toContain('Solar system view arrives');
  expect(solar).not.toContain('github.com/example/atlas');
});

it('view switch follows state', () => {
  const checked = (view: State['homeView']) =>
    /<input[^>]*checked=""[^>]*>/.exec(render({ ...state, homeView: view }))?.[0];
  expect(checked('list')).toContain('value="list"');
  expect(checked('solar')).toContain('value="solar"');
});

it('palette shows shortcuts', () => {
  const commands = buildCommands([repo], { go: () => {}, openRepo: () => {}, setView: () => {} });
  const page = renderToStaticMarkup(<Palette commands={commands} onClose={() => {}} />);
  expect(page).toContain('role="dialog" aria-modal="true"');
  for (const group of ['Screens', 'Repos', 'Actions']) expect(page).toContain(`role="group" aria-label="${group}"`);
  expect(page.match(/role="option"/g)).toHaveLength(commands.length);
  expect(page).toContain('<span>Switch to Solar system view</span><kbd>s</kbd>');
  expect(page).toContain('aria-disabled="true"');
});

it('shows calls left for each GitHub host', () => {
  const html = render({ ...state, budgets: {
    'github.com': { core: { remaining: 100, limit: 5000, reset: 0 } },
    'example.test': { core: { remaining: 0, limit: 1000, reset: 0 } },
    'unknown.test': {},
  } });
  expect(html).toContain('github.com');
  expect(html).toContain('example.test');
  expect(html).toContain('calls left');
  expect(html).toContain('0 / 1,000 calls left');
  expect(html).toContain('calls left unknown');
});
