import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { answersOf, toggle, type, type Draft } from './Answer';
import { Dashboard } from './App';
import { MockupView } from './Mockups';
import type { AgentAsk, AskQuestion, InboxItem, Mockups, Session, State, WorkIssue } from './state';
import { useWork, type TalkActions, type Work } from './useWork';

const color: AskQuestion = { id: 'Which color?', header: 'Color', question: 'Which color?', multi: false, other: true,
  options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue' }] };
const layers: AskQuestion = { ...color, id: 'Which layers?', question: 'Which layers?', multi: true };
const empty: Draft = { picked: [], other: false, own: '' };

it('one option, several, or own words answer a question', () => {
  const own = type(color, toggle(color, empty, 'Red'), 'Green');
  expect(own).toEqual({ picked: [], other: true, own: 'Green' });
  expect(answersOf([color], { [color.id]: own })).toEqual({ 'Which color?': ['Green'] });
  // Picking an option keeps the words, in case it was a slip.
  const back = toggle(color, own, 'Blue');
  expect([back, answersOf([color], { [color.id]: back })]).toEqual([{ picked: ['Blue'], other: false, own: 'Green' }, { 'Which color?': ['Blue'] }]);
  const both = type(layers, toggle(layers, toggle(layers, empty, 'Blue'), 'Red'), ' Dots ');
  expect(answersOf([layers], { [layers.id]: both })).toEqual({ 'Which layers?': ['Red', 'Blue', 'Dots'] });
  expect(toggle(layers, both, 'Red').picked).toEqual(['Blue']);
});

it('nothing can be sent before every question has an answer', () => {
  const red = toggle(color, empty, 'Red');
  expect(answersOf([color], {})).toBeUndefined();
  expect(answersOf([color, layers], { [color.id]: red })).toBeUndefined();
  expect(answersOf([layers], { [layers.id]: toggle(layers, toggle(layers, empty, 'Red')) })).toBeUndefined();
  const free = { ...color, options: [] };
  expect(answersOf([free], { [free.id]: { ...empty, own: 'Teal' } })).toEqual({ 'Which color?': ['Teal'] });
  expect(answersOf([free], { [free.id]: { ...empty, own: ' ' } })).toBeUndefined();
});

const issue: WorkIssue = { number: 2, title: 'Map', url: 'https://example.test/issues/2', labels: [], assignees: [], milestone: '', createdAt: '', status: '', inWork: true, notes: [] };
const repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas', issues: [issue], fetchedAt: 1 };
const session = (more: Partial<Session>): Session => ({ host: 'claude', id: 'a', state: 'waiting', group: 'needs-input', last: 'waiting', at: 5,
  repo: 'atlas', issue: 2, limited: false, actions: ['terminal', 'stop'], ...more });
const idle = { state: 'finished', phase: 'idle', resume: true, replies: true, message: 'Shall I <go> on?' } as const;
const inbox = (kind: InboxItem['kind'], id: string): InboxItem[] => [{ id, kind, repo: 'atlas', number: 2, title: 'Asks', since: 1, action: { type: 'agents' } }];
const page = (more: Partial<State>) => renderToStaticMarkup(<Dashboard route="home" error="" now={120000}
  state={{ sample: true, repos: [repo], updated: 1, error: '', homeView: 'list', ...more }} />).replaceAll('<!-- -->', '');
const permission: AgentAsk = { id: 'p', at: 5, kind: 'permission', tool: 'Bash', text: 'rm <old>\nls', reason: 'Tidy up' };

it('a question and a permission are answered on the row, and the terminal is no longer the main button', () => {
  const asked = page({ sessions: [session({ asks: [{ id: 'q', at: 5, kind: 'question', questions: [color, layers] }] })], inbox: inbox('agent-waiting', 'agent-waiting:claude:a:q') });
  for (const text of ['aria-label="Question from Claude"', 'Color · </span>Which color?', 'type="radio"', 'type="checkbox"', 'placeholder="Something else…"',
    '<button type="submit" class="primary small" disabled="">Send</button>', '<button type="button" class="small">Open terminal</button>']) expect(asked).toContain(text);
  const allowed = page({ sessions: [session({ asks: [permission, { ...permission, id: 'later' }] })], inbox: inbox('agent-waiting', 'agent-waiting:claude:a:p') });
  expect(page({ sessions: [session({ asks: [{ ...permission, sub: true }] })] })).toContain('A subagent of Claude wants to use Bash');
  for (const text of ['Claude wants to use Bash', 'Tidy up', 'rm &lt;old&gt;\nls</pre>', '>Allow once</button>', '>Deny</button>', '1 more after this']) expect(allowed).toContain(text);
});

it('an idle agent goes on with Continue or a reply', () => {
  const shown = page({ sessions: [session(idle)], inbox: inbox('agent-resume', 'agent-resume:claude:a') });
  for (const text of ['Shall I &lt;go&gt; on?', 'class="primary small" title="Tells Claude to proceed', '>Continue</button>', 'aria-label="Reply to Claude"',
    '<button type="button" class="small">Open terminal</button>']) expect(shown).toContain(text);
  expect(shown).not.toContain('Last message of Claude</summary>');
  expect(page({ sessions: [session({ ...idle, replies: undefined })], inbox: inbox('agent-resume', 'agent-resume:claude:a') }))
    .toContain('<button type="button" class="primary small">Open terminal</button>');
});

it('the last message is folded while the row waits for something else', () => {
  const folded = page({ sessions: [session({ ...idle, state: 'ended', group: 'completed', phase: undefined, resume: undefined })] });
  expect(folded).toContain('<summary class="muted">Last message of Claude</summary>');
  expect(folded).toMatch(/class="small" title="Tells Claude/);
  expect(folded).not.toContain('cache');
  const cold = page({ sessions: [session({ ...idle, state: 'ended', group: 'completed', phase: undefined, resume: undefined,
    cache: { expiresAt: 1, warnedAt: 0, expired: true, context: 143_000 } })] });
  expect(cold).toContain('Its cache has expired · 143k tokens of context');
  expect(cold).toContain('Paused · 1');
  const mockups = page({ sessions: [session({ ...idle, phase: 'mockups', resume: undefined, mockupsUrl: 'https://example.test/m' })],
    inbox: [{ ...inbox('mockups', 'mockups:https://example.test/m')[0], action: { type: 'link', url: 'https://example.test/m' } }] });
  expect(mockups).toContain('<button type="button" class="primary small">Review mockups</button>');
  expect(mockups).toContain('Last message of Claude</summary>');
  expect(mockups).not.toContain('>Continue</button>');
  expect(mockups).not.toContain('Open mockups');
});

const found: Mockups = { comment: 1, url: 'https://example.test/m', missing: 1, images: [{ index: 0, label: '01-wide' }, { index: 1, label: '02-narrow' }] };
const view = (more: Partial<Parameters<typeof MockupView>[0]>) => renderToStaticMarkup(<MockupView label="Mockups" text="" busy={false}
  onText={() => {}} onDecide={() => {}} onCancel={() => {}} {...more} />).replaceAll('<!-- -->', '');

it('mockups can be approved once they are shown, and changes need words', () => {
  expect(view({})).toContain('Reading the mockups…');
  expect(view({})).not.toContain('Approve');
  const one = { 0: { source: 'data:image/png;base64,AA' } };
  const approve = '<button type="button" class="primary">Approve</button>';
  expect(view({ found, images: one })).not.toContain(approve);
  const shown = view({ found, images: { ...one, 1: { problem: 'That image is gone' } } });
  for (const text of ['src="data:image/png;base64,AA" alt="01-wide"', 'That image is gone', 'One image can only be shown on GitHub', approve,
    'disabled="" title="Say what to change first">Request changes']) expect(shown).toContain(text);
  expect(view({ found, text: 'Larger type' })).toContain('<button type="button">Request changes</button>');
});

/** Takes one step per render, so no DOM is needed. */
function play(talk: Partial<TalkActions>, sessions: Session[], step: (work: Work) => void) {
  let work!: Work, stepped = false;
  function Harness() {
    work = useWork([repo], ['claude'], { act: vi.fn(), resolveBatch: vi.fn(), start: vi.fn(), merge: vi.fn(), talk: talk as TalkActions }, sessions);
    if (!stepped) { stepped = true; step(work); }
    return null;
  }
  renderToStaticMarkup(<Harness />);
  return work;
}

it('an answer says whether it arrived', async () => {
  const answer = vi.fn<TalkActions['answer']>().mockResolvedValueOnce('Answered').mockRejectedValueOnce(new Error('Too late'));
  const results: Promise<boolean>[] = [];
  const agent = session({ asks: [permission] });
  play({ answer }, [], work => results.push(work.answer(agent, permission, { allow: true }), work.answer(agent, permission, { allow: true })));
  expect(await Promise.all(results)).toEqual([true, false]);
  expect(answer).toHaveBeenCalledWith(agent, permission, { allow: true });
});

it('going on asks first when it would end running work', async () => {
  const reply = vi.fn<TalkActions['reply']>().mockResolvedValue('Sent');
  const work = [{ id: 'r', kind: 'subagent', type: 'py-flow:reviewer', state: 'running' }] as const;
  const busy = session({ ...idle, state: 'working', group: 'working', phase: undefined, work: [...work], waits: { state: 'running', on: work[0] } });
  const ask = (agent: Session, confirmed?: boolean) => {
    let sent!: Promise<boolean>;
    const { dialog } = play({ reply }, [], page => { sent = page.reply(agent, 'Go'); });
    if (confirmed !== undefined) {
      expect(dialog!.props.question).toBe('Claude still runs reviewer. Going on now ends that work.');
      dialog!.props.onAnswer(confirmed);
    } else expect(dialog).toBeUndefined();
    return sent;
  };
  expect(await ask(busy, false)).toBe(false);
  expect(reply).not.toHaveBeenCalled();
  expect(await ask(busy, true)).toBe(true);
  expect(reply).toHaveBeenLastCalledWith(busy, 'Go', true);
  // Codex goes on beside its work, and an idle agent has none.
  for (const agent of [{ ...busy, host: 'codex' as const }, session(idle)]) {
    expect(await ask(agent)).toBe(true);
    expect(reply).toHaveBeenLastCalledWith(agent, 'Go');
  }
  expect(view({ found, warning: 'Claude still runs reviewer.' })).toContain('<p class="note asking">Claude still runs reviewer.</p>');
});

it('the mockup dialog decides for the agent as it stands now', () => {
  const agent = session({ mockupsUrl: 'https://example.test/m' });
  const props = (sessions: Session[]) => play({}, sessions, work => work.review('atlas', 2, agent)).dialog!.props;
  expect(props([{ ...agent, at: 9 }])).toMatchObject({ folder: 'atlas', number: 2, url: 'https://example.test/m', agent: { id: 'a', at: 9 } });
  expect(props([])).toMatchObject({ agent: { id: 'a', at: 5 } });
});
