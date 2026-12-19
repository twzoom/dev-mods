import { expect, it } from 'vitest';
import { parseRoute } from './routes';

it('parses routes', () => {
  expect(['/', '/index.html', '/inbox', '/repos', '/repos/', '/agents', '/usage', '/tools', '/nope'].map(parseRoute))
    .toEqual(['home', 'home', 'inbox', 'repos', 'repos', 'agents', 'usage', 'tools', 'notFound']);
});
