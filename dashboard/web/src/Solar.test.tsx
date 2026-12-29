import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { places, Solar, styleOf, PlanetButton } from './Solar';
import type { InboxItem, Pr, Repo, Session, UsageState } from './state';

const at = '1970-01-01T00:00:01Z';
const repo = (folder: string, state?: 'pass' | 'fail'): Repo => ({ folder, host: 'github.com', owner: 'example',
  name: folder, branch: 'main', defaultBranch: 'main', fetchedAt: 1000,
  runs: state ? [{ id: 1, workflow: 'Tests', title: '', branch: 'main', state, createdAt: at, url: 'https://example.test/1' }] : [] });
const session = (id: string, group: Session['group'], folder = 'atlas'): Session => ({
  host: 'claude', id, state: 'working', group, last: '', at: 0, repo: folder, limited: false });
const item: InboxItem = { id: 'a', kind: 'ci-failing', title: 'Tests', since: 1, repo: 'atlas',
  action: { type: 'link', url: 'https://example.test/1' } };
const usage: UsageState = { tokens: [], limits: [
  { id: 'claude', name: 'Claude', state: 'ok', windows: [{ id: '5h', label: '5-hour', remaining: 62, readAt: 0 }] },
  { id: 'codex', name: 'Codex', state: 'off', windows: [] },
] };
const merger = { fix: () => {}, merging: false, ask: () => {} };

const render = (more: Partial<Parameters<typeof Solar>[0]> = {}) => renderToStaticMarkup(
  <Solar repos={[repo('atlas', 'fail'), repo('garden', 'pass'), repo('quiet')]} inbox={[item]}
    sessions={[session('1', 'working'), session('2', 'needs-input'), session('3', 'completed')]} usage={usage}
    planets={{ garden: { style: 'sun' } }} now={6000} hash="" merger={merger} onGo={() => {}} onPlanet={() => {}}
    {...more} />);

it('planets are labeled buttons', () => {
  const page = render();
  expect(page.match(/<button[^>]*class="planet"/g)).toHaveLength(3);
  expect(page).toContain('aria-label="atlas FAIL, needs you, 2 agents, 1 asking"');
  expect(page).toContain('aria-label="garden PASS, sun"');
  expect(page).toContain('aria-label="quiet no CI runs"');
  expect(page).not.toContain('empty-sun');
  expect(render({ planets: {} })).toContain('empty-sun');
});

it('badge, crack and agents', () => {
  const page = render();
  expect(page.match(/class="bang"/g)).toHaveLength(1);
  expect(page.match(/class="satellite moons"/g)).toHaveLength(2);
  expect(page.match(/data-asking="true"/g)).toHaveLength(1);
  expect(render({ initial: { agents: 'helicopter' } })).toContain('class="satellite helicopter"');
  const many = render({ sessions: ['1', '2', '3', '4', '5', '6'].map(id => session(id, 'working')) });
  expect(many.match(/class="satellite/g)).toHaveLength(4);
  expect(many).toContain('+2');
  const cracked = renderToStaticMarkup(<PlanetButton repo={repo('atlas')} style="mars" cracked needsYou={false}
    agents={[]} kind="moons" size={7} selected={false} at={{ left: 1, top: 2 }} onSelect={() => {}} />);
  expect(cracked).toContain('conflict');
  expect(page).not.toContain('conflict');
});

it('bars name a window that was not reported and keep a reading after an error', () => {
  const page = render({ usage: { tokens: [], limits: [{ ...usage.limits[0], state: 'error', message: 'offline', unknown: ['Weekly'] }] }, now: 120_000 });
  for (const text of ['62% left', 'read 2m ago', '<span>Weekly</span> <span class="muted">unknown</span>', 'offline']) {
    expect(page.replaceAll('<!-- -->', '')).toContain(text);
  }
  expect(render()).not.toContain('<span>Weekly</span>');
});

it('panel shows status, action and picker', () => {
  const page = render({ initial: { planet: 'atlas' } });
  expect(page).toContain('aria-label="Planet"');
  expect(page).toContain('CI on main');
  expect(page).toContain('1 asking, 1 working');
  expect(page).toContain('>Open run</a>');
  expect(page.match(/<option /g)).toHaveLength(22);
  expect(page).toContain('>Sun (center)</option>');
  expect(page).toContain(`<option value="${styleOf({}, 'atlas')}" selected="">`);
  expect(render({ initial: { planet: 'quiet' } })).toContain('>Open repo</a>');
  expect(render({ initial: { planet: 'atlas' }, sessions: [session('4', 'review')] })).toContain('1 inactive');
});

it('usage bars', () => {
  const page = render();
  expect(page).toContain('aria-label="Claude 5-hour"');
  expect(page.match(/class="full"/g)).toHaveLength(12);
  expect(page).toContain('62% left');
  expect(page).toContain('Turned off in settings');
});

it('places planets by folder, apart from each other', () => {
  const folders = ['b', 'a', 'd', 'c', 'e', 'f', 'g'];
  const where = places(folders);
  expect(where).toEqual(places([...folders].reverse()));
  expect(new Set([...where.values()].map(spot => `${spot.left},${spot.top}`)).size).toBe(folders.length);
  expect(styleOf({ a: { style: 'not-drawn' } }, 'a')).toBe(styleOf({}, 'a'));
});

it('reduced motion stops animations', () => {
  const style = readFileSync(join(import.meta.dirname, 'style.css'), 'utf8');
  expect(style).toMatch(/prefers-reduced-motion: reduce\)[^@]*\.solar[^{}]*\{[^}]*animation: none/);
  expect(style).toContain('image-rendering: pixelated');
});

it('offers the resume and mockup actions of an item', () => {
  const panel = (more: Partial<InboxItem>) => render({ initial: { planet: 'atlas' }, inbox: [{ ...item, ...more }] });
  expect(panel({ kind: 'agent-resume', action: { type: 'agents' } })).toContain('>Resume agent</a>');
  expect(panel({ kind: 'mockups', action: { type: 'link', url: 'https://example.test/m' } }))
    .toMatch(/href="\/inbox[^"]*">Review mockups<\/a>/);
});

it('only conflicts that need the owner crack planets', () => {
  const flights = { branches: [], shared: [{ path: 'map.py', branches: ['a', 'b'] }], conflicts: [] };
  const atlas = { ...repo('atlas', 'pass'), flights };
  expect(render({ repos: [atlas] })).not.toContain('conflict');
  const conflict = { branches: ['a', 'b'] as [string, string], files: ['map.py'], since: 1 };
  const clashing = { ...atlas, flights: { ...flights, conflicts: [conflict] } };
  expect(render({ repos: [clashing] })).not.toContain('conflict');
  const stuck = { number: 3, head: 'h', base: 'main', conflicts: true, labels: [], merge: { state: 'blocked', reasons: ['conflicts'] } } as unknown as Pr;
  expect(render({ repos: [{ ...clashing, prs: [stuck], conflictFixes: [{ pr: 3, head: 'h', stage: 'queued', attempts: 0, limit: 5 }] }] })).not.toContain('conflict');
  const page = render({ repos: [{ ...clashing, prs: [stuck] }],
    inbox: [{ ...item, kind: 'conflict', action: { type: 'conflict', conflict, folder: 'atlas', issues: [2] } }],
    initial: { planet: 'atlas' } });
  expect(page).toContain('atlas PASS, needs you, conflict');
  expect(page).toContain('<dt>Conflicts</dt><dd>yes</dd>');
  expect(page).toContain('Fix conflict');
});

it('a newer cache warning does not hide the other action', () => {
  const warning: InboxItem = { id: 'k', kind: 'agent-cache', title: "Claude's cache has expired", since: 9, repo: 'atlas',
    action: { type: 'agents' } };
  expect(render({ inbox: [warning, item], initial: { planet: 'atlas' } })).toContain('Open run');
  expect(render({ inbox: [warning], initial: { planet: 'atlas' } })).toContain('Open agent');
});
