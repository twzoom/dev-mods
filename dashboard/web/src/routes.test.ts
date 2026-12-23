import { expect, it } from 'vitest';
import { paneFrom, parseRoute, pickFrom, repoFolder, repoPath, solarFrom } from './routes';

it('parses routes', () => {
  expect(['/', '/index.html', '/inbox', '/repos', '/repos/', '/agents', '/pulls', '/issues', '/usage', '/tools', '/nope'].map(parseRoute))
    .toEqual(['home', 'home', 'inbox', 'repos', 'repos', 'agents', 'pulls', 'issues', 'usage', 'tools', 'notFound']);
  expect(parseRoute('/repos/atlas')).toBe('repo');
  expect(repoFolder('/repos/atlas/')).toBe('atlas');
  expect(repoFolder(repoPath('my app.v2'))).toBe('my app.v2');
  expect(parseRoute('/repos/atlas/more')).toBe('notFound');
  expect(parseRoute('/repos/%')).toBe('notFound');
});

it('reads the pane from the query', () => {
  expect(['?pane=setup', '?x=1&pane=setup', '?pane=other', ''].map(paneFrom))
    .toEqual(['setup', 'setup', undefined, undefined]);
});

it('reads whether to pick issues from the query', () => {
  expect(['?pick=batch', '?pick=x', ''].map(pickFrom)).toEqual([true, false, false]);
});

it('solar address', () => {
  expect(solarFrom('?view=solar&agents=helicopter&planet=atlas')).toEqual({ agents: 'helicopter', planet: 'atlas' });
  expect(solarFrom('?view=solar&agents=x')).toEqual({ agents: undefined, planet: undefined });
  expect(solarFrom('?planet=atlas')).toBeUndefined();
});
