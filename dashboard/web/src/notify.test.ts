import { expect, it } from 'vitest';
import { announce, notificationText } from './notify';
import type { InboxItem } from './state';

const item = (id: string, kind: InboxItem['kind']): InboxItem =>
  ({ id, kind, repo: 'atlas', number: 3, title: 'Tests failed on main', since: 0, action: { type: 'agents' } });

it('announces new waiting agents and failing main only', () => {
  const items = [item('a', 'agent-waiting'), item('b', 'ci-failing'), item('c', 'agent-resume'), item('d', 'pr-ready'), item('e', 'agent-stalled'), item('f', 'agent-blocked')];
  expect(announce(undefined, items)).toEqual([]);
  expect(announce(new Set(), items).map(next => next.id)).toEqual(['a', 'b', 'e', 'f']);
  expect(announce(new Set(['a']), items).map(next => next.id)).toEqual(['b', 'e', 'f']);
  expect(notificationText(items[4]).title).toBe('atlas #3 has stalled');
  expect(notificationText(items[5]).title).toBe('atlas #3 is asking');
  expect(notificationText(items[1])).toEqual({ title: 'atlas #3 is failing', body: 'Tests failed on main' });
});

it('an automatic CI fix under way is not announced', () => {
  const fixing = { ...item('agent', 'ci-failing'), fixing: true };
  expect(announce(new Set(), [fixing])).toEqual([]);
  expect(announce(new Set(['agent']), [item('owner', 'ci-failing')]).map(next => next.id)).toEqual(['owner']);
});
