import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SetupPane } from './Setup';
import type { Repo } from './state';

const repo: Repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' };
const setup = { branch: 'main', revision: 'a1b2c3d4e5', differences: 1, sections: [
  { title: 'Hosting', items: [{ label: 'Host', value: 'github.com', details: ['gh uses this host'] }] },
  { title: 'CI', items: [{ label: 'System', value: 'Jenkins', differs: 'py-flow uses GitHub Actions only' }] },
] };
const render = (more: Partial<Repo>) =>
  renderToStaticMarkup(<SetupPane repo={{ ...repo, ...more }} onClose={() => {}} />).replaceAll('<!-- -->', '');

it('lists each section and marks what differs', () => {
  const page = render({ setup });
  for (const text of ['>Hosting</h2>', '>CI</h2>', 'gh uses this host', 'main @ a1b2c3d ·', '1 differs from py-flow']) {
    expect(page).toContain(text);
  }
  expect(page).toContain('✗ differs from py-flow: py-flow uses GitHub Actions only');
  expect(page.match(/differs from py-flow:/g)).toHaveLength(1);
  expect(render({ setup: { ...setup, differences: 0 } })).toContain('✓ matches py-flow');
});

it('shows the states before and after a failed read', () => {
  expect(render({})).toContain('Reading the setup…');
  expect(render({ setupError: 'No main branch' })).toContain('Setup unavailable: No main branch');
  const stale = render({ setup, setupError: 'git ls-tree failed' });
  expect(stale).toContain('Last read failed: git ls-tree failed');
  expect(stale).toContain('>Hosting</h2>');
});
