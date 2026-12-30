import { afterEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { hostNames, savedAuto, savedHost } from './host';
import { autoText, resetTime, StartLimits, StartUsage } from './Limits';
import { RepoDetail, type RepoActions } from './RepoDetail';
import type { Repo, Session, SessionHost, UsageState } from './state';
import { AgentSwitch, useWork, type WorkActions } from './useWork';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const window = (label: string, remaining: number, hours: number, readAt = NOW) =>
  ({ id: label, label, minutes: label === 'Weekly' ? 10080 : 300, remaining, resetsAt: NOW + hours * HOUR, readAt });
const usage: UsageState = { tokens: [], limits: [
  { id: 'claude', name: 'Claude Code', state: 'ok', windows: [window('5-hour', 8, 2), window('Weekly', 70, 80)] },
  { id: 'codex', name: 'Codex CLI', state: 'ok', windows: [window('5-hour', 85, 3), window('Weekly', 60, 90)] }] };
const hosts: SessionHost[] = ['claude', 'codex'];
const issue = (number: number, inWork = false) => ({ number, title: `Issue ${number}`, url: '', labels: [], assignees: [], milestone: '', createdAt: '',
  status: '', inWork, notes: [] });
const repo: Repo = { folder: 'garden', host: 'github.com', owner: 'o', name: 'r', fetchedAt: 1, issues: [issue(1), issue(2, true)] };
const text = (node: React.ReactNode) => renderToStaticMarkup(node).replaceAll('<!-- -->', '');
const words = (node: React.ReactNode) => text(node).replaceAll(/<[^>]+>/g, '');

function storage(values: Record<string, string> = {}) {
  vi.stubGlobal('localStorage', { getItem: (key: string) => values[key] ?? null, setItem: (key: string, value: string) => { values[key] = value; },
    removeItem: (key: string) => { delete values[key]; } });
  return values;
}
afterEach(() => { vi.unstubAllGlobals(); });
const screen = (more: Partial<UsageState> = {}, on = hosts) => text(<RepoDetail repo={repo} actions={{} as RepoActions}
  status={{ now: NOW, error: '' }} hosts={on} usage={{ ...usage, ...more }} />);

it('shows what each CLI has left, with the reset of a low window', () => {
  const page = words(<StartLimits usage={usage} hosts={hosts} now={NOW} />);
  expect(page).toBe(`Claude 5-hour 8% left, resets ${resetTime(NOW + 2 * HOUR, NOW)} · weekly 70% leftCodex 5-hour 85% left · weekly 60% left`);
  expect(resetTime(NOW + 2 * HOUR, NOW)).not.toBe(resetTime(NOW + 26 * HOUR, NOW));
  expect(words(<StartLimits usage={usage} hosts={hosts} now={NOW + HOUR} />)).toContain('70% left · read 1h ago');
  expect(words(<StartLimits usage={{ tokens: [], limits: [{ id: 'claude', name: '', state: 'none', windows: [] }] }} hosts={hosts} now={NOW} />))
    .toBe('Claude No limits reportedCodex Reading the limits…');
  expect(words(<StartLimits usage={{ tokens: [], limits: [{ id: 'claude', name: '', state: 'error', message: 'offline', windows: [] }] }} hosts={['claude']} now={NOW} />))
    .toBe('Claude limits unknown');
  expect(screen()).toContain('aria-label="Limits left"');
});

it('names a window that was not reported, and the age of a reading kept after an error', () => {
  const partly: UsageState = { tokens: [], limits: [{ id: 'claude', name: '', state: 'error', message: 'offline', unknown: ['5-hour'],
    windows: [window('Weekly', 70, 80, NOW - 2 * 60_000)] }] };
  expect(words(<StartLimits usage={partly} hosts={['claude']} now={NOW} />)).toBe('Claude Weekly 70% left · 5-hour unknown · read 2m ago');
  expect(words(<StartUsage usage={partly} host="claude" now={NOW} />)).toBe('Claude Weekly 30% used · 5-hour unknown');
});

it('Auto names the CLI on Start and Resume with the reason', () => {
  storage({ 'dashboard.agentAuto': 'on' });
  const page = screen();
  expect(page).toContain('>Start · Codex</button>');
  expect(page).toContain('>Resume · Codex</button>');
  expect(page).toContain('with a background Codex agent. This uses tokens. Auto: most room (Claude 8%, Codex 60% left).');
  const low = screen({ limits: usage.limits.map((tool, index) => ({ ...tool, windows: [window('5-hour', 5 + index, 2 + index)] })) });
  expect(low).toContain('· low</button>');
  expect(low).toContain(`Auto: both low; Claude resets first at ${resetTime(NOW + 2 * HOUR, NOW)}.`);
  // One CLI leaves nothing to pick.
  expect(screen({}, ['claude'])).toContain('>Start</button>');
  storage();
  expect(screen()).toContain('>Start</button>');
});

it('a review goes back to the CLI that worked on it, with its usage and without Auto', () => {
  storage({ 'dashboard.agentAuto': 'on' });
  const pr = { number: 7, title: 'Change', branch: 'issue/2-x', base: 'main', url: '', head: 'h', author: 'me', review: '', checks: 'pass' as const, isDraft: false,
    conflicts: false, behind: false, mergeState: 'CLEAN', closes: [], labels: [], merge: { state: 'waiting' as const, reasons: [] } };
  const marks = [{ pr: 7, comments: 0, waiting: { reviews: [1], comments: 1, url: '' } }] as unknown as Repo['reviews'];
  const page = (sessions: Session[]) => text(<RepoDetail repo={{ ...repo, issues: [issue(2, true)], prs: [pr], reviews: marks }} actions={{} as RepoActions}
    status={{ now: NOW, error: '' }} hosts={hosts} usage={usage} sessions={sessions} />);
  const mine = page([{ host: 'claude', id: 'a', state: 'ended', group: 'completed', last: 'working', at: NOW, repo: 'garden', issue: 2, limited: false }]);
  expect(mine).toContain('Resumes #2 with a background Claude agent and points it at your review. This uses tokens."');
  expect(mine).toContain('>Resume</button>');
  expect(mine).toContain('Claude 5-hour 92% used');
  const free = page([]);
  expect(free).toContain('>Resume · Codex</button>');
  expect(free).toContain('Codex 5-hour 15% used');
});

it('says why for every kind of pick', () => {
  const rooms = [{ host: 'claude' as const, left: 60 }, { host: 'codex' as const, left: 100, soon: [window('5-hour', 2, 0.25)] }];
  expect(autoText({ host: 'codex', why: 'most', rooms }, NOW)).toBe(`most room (Claude 60%, Codex 100% left); its 5-hour limit resets at ${resetTime(NOW + HOUR / 4, NOW)}`);
  expect(autoText({ host: 'claude', why: 'near', rooms }, NOW)).toMatch(/^about the same room, so your last choice/);
  expect(autoText({ host: 'claude', why: 'known', rooms }, NOW)).toBe('only Claude\'s limits are known');
  expect(autoText({ host: 'claude', why: 'unknown', rooms }, NOW)).toBe('no recent limits, so your last choice');
  expect(autoText({ host: 'claude', why: 'only', rooms: [{ host: 'claude' }] }, NOW)).toBe('the only one that can start now');
  expect(autoText({ host: 'claude', why: 'most', rooms, low: {} }, NOW)).toBe('both low');
});

it('the switch keeps Auto and the last manual choice in the browser', () => {
  const values = storage({ 'dashboard.agent': 'codex' });
  const act = (step?: (work: ReturnType<typeof useWork>) => void) => {
    let done = false;
    function Harness() {
      const work = useWork([repo], hosts, {} as WorkActions, [], usage, NOW);
      if (step && !done) { done = true; step(work); }
      return <AgentSwitch work={work} />;
    }
    return text(<Harness />);
  };
  const checked = (page: string) => /checked=""\/>(\w+)/.exec(page)?.[1];
  expect(checked(act())).toBe(hostNames.codex);
  expect(checked(act(work => work.pickAuto()))).toBe('Auto');
  expect([savedAuto(), savedHost()]).toEqual([true, 'codex']);
  expect(checked(act())).toBe('Auto');
  expect(checked(act(work => work.setHost('claude')))).toBe('Claude');
  expect(values).toEqual({ 'dashboard.agent': 'claude' });
});
