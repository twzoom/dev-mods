import { expect, it } from 'vitest';
import { agentFrom, paneFrom, parseRoute, pickFrom, pullNumber, repoFolder, repoPath, reviewPath, rowFrom, rowPath, sendFrom, solarFrom, transcriptPath } from './routes';

it('parses routes', () => {
  expect(['/', '/index.html', '/list', '/usage', '/tools', '/nope'].map(parseRoute)).toEqual(['home', 'home', 'list', 'usage', 'tools', 'notFound']);
  // What Home took in still opens from a bookmark.
  for (const former of ['/inbox', '/repos', '/repos/', '/agents', '/pulls', '/issues']) expect(parseRoute(former)).toBe('list');
  expect(parseRoute('/repos/atlas')).toBe('repo');
  expect(repoFolder('/repos/atlas/')).toBe('atlas');
  expect(repoFolder(repoPath('my app.v2'))).toBe('my app.v2');
  expect(parseRoute('/repos/atlas/more')).toBe('notFound');
  expect(parseRoute('/repos/%')).toBe('notFound');
});

it('reads the address of a pull request', () => {
  const address = reviewPath('my app.v2', 8);
  expect([parseRoute(address), repoFolder(address), pullNumber(address), pullNumber(`${address}/`)]).toEqual(['review', 'my app.v2', 8, 8]);
  for (const other of ['/repos/a/pulls', '/repos/a/pulls/0', '/repos/a/pulls/x', '/repos/a/pulls/8/files', '/repos/%/pulls/8', '/repos/pulls/8/9']) expect(parseRoute(other)).toBe('notFound');
  expect(pullNumber('/repos/a')).toBeUndefined();
  expect([sendFrom(new URL(`http://x${reviewPath('a', 8, true)}`).search), sendFrom('')]).toEqual([true, false]);
});

it('reads the address of a transcript and of a row', () => {
  const address = transcriptPath({ host: 'codex', id: 'a b.1' });
  expect([parseRoute(address), agentFrom(address), agentFrom(`${address}/`)]).toEqual(['transcript', { host: 'codex', id: 'a b.1' }, { host: 'codex', id: 'a b.1' }]);
  for (const other of ['/agents/other/a', '/agents/claude', '/agents/claude/', '/agents/claude/a/b', '/agents/claude/%']) expect(parseRoute(other)).toBe('notFound');
  const row = new URL(`http://x${rowPath('atlas#12')}`);
  expect([parseRoute(row.pathname), rowFrom(row.search), rowFrom('')]).toEqual(['list', 'atlas#12', undefined]);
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
