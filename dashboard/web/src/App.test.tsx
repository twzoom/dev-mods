import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';

it('renders loading, error, empty and replacement repository snapshots', () => {
  expect(renderToStaticMarkup(<Dashboard error="" />)).toContain('Loading repositories');
  expect(renderToStaticMarkup(<Dashboard error="Disconnected" />)).toContain('Disconnected');
  expect(renderToStaticMarkup(<Dashboard error="" state={{ sample: true, repos: [] }} />)).toContain('No repositories found');
  const repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' };
  const first = renderToStaticMarkup(<Dashboard error="" state={{ sample: true, repos: [repo] }} />);
  expect(first).toContain('Sample data');
  expect(first).toContain('github.com/example/atlas');
  const second = renderToStaticMarkup(<Dashboard error="" state={{ sample: true, repos: [{...repo, folder: 'garden', name: 'garden'}] }} />);
  expect(second).not.toContain('atlas');
  expect(second.match(/<li>/g)).toHaveLength(1);
  expect(second).toContain('github.com/example/garden');
});

it('shows calls left for each GitHub host', () => {
  const html = renderToStaticMarkup(<Dashboard error="" state={{ sample: true, repos: [], budgets: {
    'github.com': { core: { remaining: 100, limit: 5000, reset: 0 } },
    'example.test': { core: { remaining: 0, limit: 1000, reset: 0 } },
  } }} />);
  expect(html).toContain('github.com');
  expect(html).toContain('example.test');
  expect(html).toContain('calls left');
});
