import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentWork } from './AgentWork';
import type { AgentWork as Item, Session } from './state';

const minutes = (count: number) => count * 60_000;
const page = (work?: Item[]) => renderToStaticMarkup(<AgentWork now={minutes(60)} label="Launched by Claude" session={{ host: 'claude', id: 'a', state: 'working',
  group: 'working', last: 'working', at: 0, limited: false, work } satisfies Session} />).replaceAll('<!-- -->', '');

it('lists what an agent launched with its state and time', () => {
  const list = page([
    { id: '1', kind: 'subagent', type: 'py-flow:reviewer', description: 'Review <the> branch', state: 'running', startedAt: minutes(30), quietSince: minutes(44) },
    { id: '2', kind: 'command', description: 'Run the tests', state: 'running', startedAt: minutes(48) },
    { id: '3', kind: 'subagent', type: 'general-purpose', state: 'failed', startedAt: minutes(50), endedAt: minutes(53) },
    { id: '4', kind: 'subagent', state: 'unknown', startedAt: minutes(50) }, { id: '5', kind: 'other', type: 'monitor', state: 'running' }]);
  expect(list).toContain('aria-label="Launched by Claude"');
  const lines = [...list.matchAll(/<li>(.*?)<\/li>/g)].map(([, line]) => line.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|'));
  expect(lines).toEqual(['|running 30 min|reviewer|Review &lt;the&gt; branch|last active 16 min ago|', '|running 12 min|command|Run the tests|',
    '|failed after 3 min|subagent|', '|ended|subagent|', '|running|monitor|']);
});

it('an agent that launched nothing has no list', () => {
  expect([page(), page([])]).toEqual(['', '']);
});
