import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Sessions, SessionsWatch, claudeAgents, hidden, locate, merge, outdated, parseAgents, presence, promptOver, type Agents, type Place } from '../server/sessions.ts';
import { clearable } from '../ended.ts';
import { inboxItems } from '../server/inbox.ts';
import { Dismissed, hiddenItem, requestItem, sessionItem } from '../server/dismissed.ts';
import { Threads } from '../server/threads.ts';
import { CacheClock } from '../server/cache.ts';
import { NotesWatch } from '../server/watch.ts';

const fixtures = join(import.meta.dirname, 'fixtures', 'sessions');

async function setup(t: import('node:test').TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-sessions-'));
  const root = join(directory, 'dev');
  const sessions = join(directory, 'events', 'sessions');
  await mkdir(sessions, { recursive: true });
  const open: { close(): void }[] = [];
  // Watchers close before their folder goes: hooks run in the order they were added.
  t.after(async () => { for (const item of open) item.close(); await rm(directory, { recursive: true, force: true }); });
  const fill = async (name: string) => (await readFile(join(fixtures, name), 'utf8'))
    .replaceAll('ROOT', root.replaceAll('\\', '/'));
  const record = async () => {
    for (const name of await readdir(fixtures)) {
      if (name.endsWith('.jsonl')) await writeFile(join(sessions, name), await fill(name));
    }
  };
  const place = (folder: string, worktrees: Place['worktrees'] = []): Place =>
    ({ repo: { folder, host: 'github.com', owner: 'example', name: folder }, path: join(root, folder), worktrees });
  const places = [
    place('atlas', [{ folder: join(root, 'atlas'), branch: 'refs/heads/main' },
      { folder: join(root, 'atlas', '.claude', 'worktrees', '12'), branch: 'refs/heads/issue/12-map' }]),
    place('garden', [{ folder: join(root, 'garden'), branch: 'refs/heads/issue/4-seeds' }]),
  ];
  return { directory, root, sessions, fill, record, places, open };
}

const line = (session: string, event: string, cwd: string, time: number) =>
  JSON.stringify({ v: 1, event, session, cwd, transcript: null, time }) + '\n';

test('recorded hook lines group by state', async t => {
  const { sessions, record, places, open } = await setup(t);
  await record();
  const watch = new SessionsWatch(sessions, () => {});
  open.push(watch);
  await watch.reconcile();
  const rows = merge(watch.sessions(), undefined, places, 4000);
  assert.deepEqual(rows.map(row => [row.host, row.id, row.group]), [
    ['claude', 'aaa', 'needs-input'], ['claude', 'bbb', 'working'],
    ['codex', 'ddd', 'review'], ['claude', 'ccc', 'completed'],
  ]);
  assert.equal(rows[0].notification, 'permission_prompt');
  assert.deepEqual(rows.map(row => row.limited), [false, false, true, false]);
  assert.deepEqual(merge(watch.sessions(), undefined, places, 4000 + 8 * 24 * 3600000), []);
});

test('merges claude agents', async t => {
  const { sessions, record, places, fill, directory, open } = await setup(t);
  await record();
  const watch = new SessionsWatch(sessions, () => {});
  open.push(watch);
  await watch.reconcile();
  let output = await fill('agents.json');
  let exitCode = 0;
  let time = 100000;
  let calls = 0;
  const agents = claudeAgents(directory, () => time, async command => {
    calls++;
    assert.deepEqual(command, ['claude', 'agents', '--json', '--all']);
    return { stdout: output, stderr: '', exitCode };
  });
  const rows = () => Object.fromEntries(merge(watch.sessions(), agents.current(), places, time).map(row => [row.id, row]));
  await agents.update();
  await agents.update();
  assert.equal(calls, 1);
  // A status seen for the first time does not outrank a hook line.
  assert.equal(rows().aaa.group, 'needs-input');
  assert.equal(rows().aaa.name, 'map export');
  assert.equal(rows().eee.group, 'working');
  assert.equal(rows().ddd.group, 'review');

  // The prompt was answered: the status changes after the waiting line.
  time += 15000;
  output = output.replace('"name": "map export", "status": "idle"', '"name": "map export", "status": "busy"');
  await agents.update();
  assert.equal(rows().aaa.group, 'working');

  // An interrupted turn fires no Stop hook.
  time += 15000;
  output = output.replace('"name": "seeds", "status": "busy"', '"name": "seeds", "status": "idle"');
  await agents.update();
  assert.equal(rows().bbb.group, 'review');

  time += 15000;
  exitCode = 1;
  await agents.update();
  assert.equal(rows().eee.group, 'working');

  time += 15000;
  exitCode = 0;
  output = '[]';
  await agents.update();
  assert.equal(rows().aaa.group, 'completed');
  assert.equal(rows().bbb.group, 'completed');
  assert.equal(rows().ddd.group, 'review');
  assert.equal(rows().eee, undefined);
});

test('a session newer than the last agents read is not completed', () => {
  const agents: Agents = { rows: [], readAt: 500, since: new Map() };
  const [row] = merge([{ host: 'claude', id: 'new', event: 'started', at: 600 }], agents, [], 700);
  assert.equal(row.group, 'working');
});

test('review phases, real asks, idle agents and PR completion use the current turn', async t => {
  const { places, root } = await setup(t);
  const place = places[0];
  const url = 'https://github.com/example/atlas/issues/12';
  place.issues = [{ number: 12, url, title: 'Map', labels: [], assignees: [], milestone: '', status: '' }];
  place.fetchedAt = 500;
  const thread = { id: 'one', name: 'atlas-12', cwd: join(root, 'atlas'), state: 'finished' as const, at: 300, turnAt: 100 };
  const note = { repo: 'github.com/example/atlas', number: 12, kind: 'plan-review', at: 200 };
  const row = (notes = [note], current: import('../server/threads.ts').LiveThread = thread) =>
    merge([], undefined, places, 600, [current], notes)[0];
  assert.equal(row().phase, 'plan-review');
  assert.equal(row().group, 'working');
  assert.equal(row([{ ...note, kind: 'code-review' }]).phase, 'code-review');
  assert.equal(row([note], { ...thread, turnAt: 250 }).resume, true);
  assert.equal(row([note], { ...thread, state: 'waiting' }).group, 'needs-input');
  assert.equal(row([note], { ...thread, state: 'ended' }).phase, undefined);
  place.mockups = new Map([[12, { url: `${url}#issuecomment-1`, at: 150, answered: false }]]);
  assert.equal(row([{ ...note, kind: 'mockups' }]).mockupsUrl, `${url}#issuecomment-1`);
  place.mockups.get(12)!.answered = true;
  assert.equal(row([{ ...note, kind: 'mockups' }]).resume, true);
  place.prs = [{ number: 50, branch: 'issue/12-map', closes: [], title: 'Map', author: '', url: '', isDraft: false,
    review: '', checks: 'pass', conflicts: false, behind: false, mergeState: 'CLEAN', labels: [] }];
  assert.equal(row([]).phase, 'pr-open');
  assert.equal(row([], { ...thread, state: 'waiting' }).group, 'needs-input');
  place.prs = [];
  place.merged = new Map([[12, 400]]);
  assert.equal(row([]).phase, 'done');
  assert.ok(row([]).actions?.includes('stop'));
  assert.equal(row([], { ...thread, turnAt: 450 }).phase, 'idle');
  place.issues = [];
  assert.equal(row([]).phase, 'done');
});

test('a prompt held out to the page makes its agent wait', async t => {
  const { places, root } = await setup(t);
  const cwd = join(root, 'atlas', '.claude', 'worktrees', '12');
  const ask = { id: 'q', at: 300, kind: 'question' as const, questions: [] };
  const asks = new Map([['one', [ask]]]);
  const agent = (status: string) => ({ id: 'one', short: 'aaaaaaaa', status, cwd });
  const row = (hooks: Parameters<typeof merge>[0], status: string) =>
    merge(hooks, { rows: [agent(status)], readAt: 250, since: new Map([['one', 100]]) }, places, 600, [], [], asks)[0];
  const working = [{ host: 'claude' as const, id: 'one', event: 'working', cwd, at: 200 }];
  for (const hooks of [[], working]) {
    const found = row(hooks, 'busy');
    assert.deepEqual([found.state, found.group, found.at, found.notification, found.asks, found.replies],
      ['waiting', 'needs-input', 300, 'elicitation_dialog', [ask], undefined]);
    assert.equal(row(hooks, 'waiting').asks?.length, 1);
  }
});

test('a prompt is over once its agent was seen not to wait since', () => {
  const over = (status: string, readAt: number, sub?: true, id = 'one') => promptOver([], { rows: [{ id: 'one', cwd: '', status, startedAt: 0 }], readAt,
    since: new Map([['one', 0]]) })(id, { id: 'q', at: 300, sub, kind: 'question', questions: [] });
  assert.deepEqual([over('busy', 301), over('idle', 301), over('waiting', 301), over('busy', 300)], [true, true, false, false]);
  // Claude Code lists an agent as busy while its subagent asks.
  assert.equal(over('busy', 301, true), false);
  assert.equal(over('busy', 301, undefined, 'unknown'), false);
  const ask = { id: 'q', at: 300, kind: 'question' as const, questions: [] };
  assert.equal(promptOver([])('one', ask), false);
  // `claude agents` lists the session of the hook under another ID.
  const hooks = [{ host: 'claude' as const, id: 'hook', event: 'working' as const, cwd: '/atlas', at: 200 }];
  const listed = { rows: [{ id: 'one', cwd: '/atlas', status: 'busy', startedAt: 0 }], readAt: 301, since: new Map([['one', 0]]) };
  assert.equal(promptOver(hooks, listed)('hook', ask), true);
});

test('an agent takes a reply only when its turn is over', async t => {
  const { places, root } = await setup(t);
  const place = places[0];
  const cwd = join(root, 'atlas', '.claude', 'worktrees', '12');
  const url = 'https://github.com/example/atlas/issues/12';
  place.issues = [{ number: 12, url, title: 'Map', labels: [], assignees: [], milestone: '', status: '' }];
  place.fetchedAt = 500;
  const row = ({ status = 'idle', event = 'finished', short = 'aaaaaaaa', readAt = 500, terminal = false, notes = [] as Parameters<typeof merge>[5] } = {}) =>
    merge([{ host: 'claude', id: 'one', event, cwd, at: 200, terminal }],
      { rows: [{ id: 'one', short, status, cwd }], readAt, since: new Map([['one', 100]]) }, places, 600, [], notes)[0];
  assert.equal(row().replies, true);
  // Its service ended the idle process.
  assert.deepEqual([row({ status: 'done' }).state, row({ status: 'done' }).replies, row({ status: 'done' }).idleSince], ['ended', true, 200]);
  // It was stopped, in the middle of its turn or after it.
  assert.equal(row({ status: 'stopped' }).replies, undefined);
  const stopped = row({ status: 'done', event: 'ended' });
  assert.deepEqual([stopped.replies, stopped.idleSince], [true, 200]);
  for (const more of [{ status: 'busy', event: 'working' }, { short: '' }, { readAt: 150 }, { terminal: true }]) {
    assert.equal(row(more).replies, undefined, JSON.stringify(more));
  }
  const note = (kind: string) => [{ repo: 'github.com/example/atlas', number: 12, kind, at: 300 }];
  assert.equal(row({ notes: note('code-review') }).replies, undefined);
  place.mockups = new Map([[12, { url: `${url}#issuecomment-1`, at: 150, answered: false }]]);
  const rested = row({ status: 'done', notes: note('mockups') });
  assert.deepEqual([rested.phase, rested.group, rested.replies], ['mockups', 'needs-input', true]);
  assert.equal(rested.unfinished, true);
  // Its issue is over: it still takes one, and that does not keep it on the page.
  place.issues = [];
  const over = row({ status: 'done' });
  assert.deepEqual([over.replies, over.unfinished, clearable(over)], [true, undefined, true]);
  assert.equal(row().replies, true);
});

test('a session without an issue that lost its work with its process is over', async t => {
  const { places, root } = await setup(t);
  const cwd = join(root, 'atlas'), DAY = 24 * 3600000;
  const row = merge([{ host: 'claude', id: 'one', event: 'finished', cwd, at: 200, snapshot: { at: 200, tasks: [{ id: 'b1', type: 'shell' }] } }],
    { rows: [{ id: 'one', short: 'aaaaaaaa', status: 'done', cwd, startedAt: 1, name: 'atlas: Look it up' }], readAt: DAY, since: new Map([['one', 100]]) }, places, DAY)[0];
  assert.deepEqual([row.group, row.phase, row.waits, row.replies, clearable(row)], ['completed', undefined, undefined, true, true]);
  assert.equal(outdated(row, places, 8 * DAY), 'old');
});

test('the list carries the prompts and the last message, and only for agents that take a reply', async t => {
  const { directory, sessions, root, places, open } = await setup(t);
  const cwd = join(root, 'atlas');
  const transcript = join(directory, 'one.jsonl');
  await writeFile(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Shall I go on?' }] } }) + '\n');
  await writeFile(join(sessions, 'claude-one.jsonl'), JSON.stringify({ v: 1, event: 'finished', session: 'one', cwd, transcript, time: 10 }) + '\n');
  await writeFile(join(sessions, 'claude-two.jsonl'), JSON.stringify({ v: 1, event: 'working', session: 'two', cwd, transcript, time: 10 }) + '\n');
  const now = Date.now();
  await mkdir(join(directory, 'asks'));
  const id = 'a'.repeat(16);
  await writeFile(join(directory, 'asks', `two.${id}.ask`), JSON.stringify({ v: 1, id, session: 'two', tool: 'Bash', input: { command: 'ls' }, time: now }));
  let status = 'waiting', readAt = now;
  const agents = { update: async () => {}, current: () => ({ readAt, since: new Map([['one', 5], ['two', 5]]),
    rows: [{ id: 'one', short: 'aaaaaaaa', status: 'idle', cwd }, { id: 'two', short: 'bbbbbbbb', status, cwd }] }) };
  const list = new Sessions(directory, () => {}, () => now, agents as never);
  open.push(list);
  const rows = Object.fromEntries((await list.list(places)).map(row => [row.id, row]));
  assert.deepEqual([rows.one.replies, rows.one.message, rows.one.asks], [true, 'Shall I go on?', undefined]);
  assert.deepEqual([rows.two.replies, rows.two.message, rows.two.asks?.[0].id, rows.two.state], [undefined, undefined, id, 'waiting']);
  assert.equal(list.row('claude', 'two'), rows.two);
  // Answered in a terminal: the prompt does not come back with the next one.
  status = 'busy'; readAt = now + 1;
  assert.equal((await list.list(places)).find(row => row.id === 'two')?.asks, undefined);
  status = 'waiting';
  assert.equal((await list.list(places)).find(row => row.id === 'two')?.asks, undefined);
  await assert.rejects(list.asks.answer('two', id, { allow: true }), /already answered/);
});

test('agent rows with unusable ids are dropped', () => {
  assert.deepEqual(parseAgents('[{"sessionId":"../x"},{"cwd":"y"},null]'), []);
  assert.throws(() => parseAgents('{}'));
});

test('maps cwd to repo and issue', async t => {
  const { root, places } = await setup(t);
  assert.deepEqual(locate(join(root, 'atlas', '.claude', 'worktrees', '12', 'web'), places),
    { repo: 'atlas', worktree: '12', branch: 'issue/12-map', issue: 12 });
  assert.deepEqual(locate(join(root, 'atlas', 'src'), places),
    { repo: 'atlas', worktree: undefined, branch: 'main', issue: undefined });
  assert.deepEqual(locate(join(root, 'garden'), places),
    { repo: 'garden', worktree: undefined, branch: 'issue/4-seeds', issue: 4 });
  assert.deepEqual(locate(join(root, 'atlas', '.claude', 'worktrees', '99'), places),
    { repo: 'atlas', worktree: '99', branch: undefined, issue: 99 });
  assert.deepEqual(locate(join(root, 'atlas-old'), places), {});
  assert.deepEqual(locate(undefined, places), {});
});

test('finished and waiting refresh their repo', async t => {
  const { sessions, root, open } = await setup(t);
  const path = join(sessions, 'claude-fff.jsonl');
  const cwd = join(root, 'atlas');
  await writeFile(path, line('fff', 'finished', cwd, 1));
  const seen: string[] = [];
  const watch = new SessionsWatch(sessions, session => seen.push(session.event));
  open.push(watch);
  await watch.reconcile();
  assert.deepEqual(seen, []);
  const waiting = line('fff', 'waiting', cwd, 4);
  await appendFile(path, line('fff', 'started', cwd, 2) + line('fff', 'working', cwd, 3) + waiting.slice(0, 10));
  await watch.reconcile();
  assert.deepEqual(seen, ['started', 'working']);
  await appendFile(path, waiting.slice(10) + 'not json\n{"v":2}\n');
  await watch.reconcile();
  await watch.reconcile();
  assert.deepEqual(seen, ['started', 'working', 'waiting']);
});

test('only finished and waiting lines are announced', async t => {
  const { directory, sessions, root, open } = await setup(t);
  const announced: string[] = [];
  const watcher = new Sessions(directory, cwd => announced.push(cwd), () => 10,
    claudeAgents(directory, () => 10, async () => ({ stdout: '[]', stderr: '', exitCode: 0 })));
  open.push(watcher);
  await watcher.start();
  const path = join(sessions, 'codex-ggg.jsonl');
  const cwd = join(root, 'atlas');
  await writeFile(path, line('ggg', 'started', cwd, 1));
  await watcher.list([]);
  assert.deepEqual(announced, []);
  await appendFile(path, line('ggg', 'finished', cwd, 2));
  await watcher.list([]);
  assert.deepEqual(announced, [cwd]);
});

test('answers working queries', async t => {
  const { directory, record, places, open } = await setup(t);
  await record();
  const watcher = new Sessions(directory, () => {}, () => 4000,
    claudeAgents(directory, () => 4000, async () => ({ stdout: '', stderr: '', exitCode: 1 })));
  open.push(watcher);
  await watcher.start();
  await watcher.list(places);
  assert.equal(watcher.working(), true);
  assert.equal(watcher.working({ repo: 'garden' }), true);
  assert.equal(watcher.working({ repo: 'atlas' }), false);
  assert.equal(watcher.working({ host: 'claude' }), true);
  assert.equal(watcher.working({ host: 'codex' }), false);
});

test('agents started here name their issue and offer actions', async t => {
  const { places, root } = await setup(t);
  const atlas = join(root, 'atlas');
  const rows = parseAgents(JSON.stringify([
    { id: '6c509b42', sessionId: 'bg', kind: 'background', cwd: atlas, state: 'working', name: 'atlas-7', startedAt: 1 },
    { id: '0a0a0a0a', sessionId: 'done', kind: 'background', cwd: atlas, state: 'done', name: 'atlas-x', startedAt: 1 },
    { id: '--all', sessionId: 'window', kind: 'interactive', cwd: atlas, status: 'busy', startedAt: 1 },
  ]));
  assert.deepEqual(rows.map(row => row.short), ['6c509b42', '0a0a0a0a', undefined]);
  const agents: Agents = { rows, readAt: 1, since: new Map(rows.map(row => [row.id, 1])) };
  const hook = (id: string, event: 'working' | 'ended', more = {}) =>
    ({ host: 'codex' as const, id, event, at: 1, cwd: atlas, transcript: '/rollout', ...more });
  const thread = { id: 'mine', name: 'atlas-9', cwd: atlas, state: 'waiting' as const, at: 2 };
  assert.deepEqual(merge([], undefined, places, 10, [{ ...thread, state: 'started' }])[0].actions, ['hide']);
  const merged = merge([hook('mine', 'working'), hook('elsewhere', 'working'), hook('over', 'ended', { name: 'atlas-8' }),
    hook('moved', 'ended', { name: 'atlas-8', terminal: true })],
    agents, places, 10, [thread]);
  const found = Object.fromEntries(merged.map(row => [row.id, [row.group, row.issue, row.limited, row.actions]]));
  assert.deepEqual(found, {
    mine: ['needs-input', 9, false, ['terminal', 'stop', 'hide']],
    elsewhere: ['review', undefined, true, ['transcript', 'dismiss']],
    over: ['completed', 8, false, ['terminal', 'transcript', 'hide']],
    moved: ['completed', 8, false, ['transcript', 'hide']],
    bg: ['working', 7, false, ['terminal', 'stop', 'hide']],
    done: ['completed', undefined, false, ['terminal', 'hide']],
    window: ['working', undefined, false, ['hide']],
  });
  assert.equal(merged.find(row => row.id === 'moved')!.last, 'moved to a terminal');
  // The main checkout's own branch says nothing about an agent that only starts there.
  const garden = { id: 'own', name: 'garden-9', cwd: join(root, 'garden'), state: 'working' as const, at: 2 };
  assert.deepEqual(merge([], undefined, places, 10, [garden, { ...garden, id: 'unnamed', name: 'x' }]).map(row => row.issue), [9, 4]);
});

test('a dismissed session is over, also after a terminal had it, until it does something again', async t => {
  const { directory, root, sessions: folder, places, open } = await setup(t);
  const path = join(folder, 'codex-old.jsonl');
  const line = (event: string, time: number, more = {}) => JSON.stringify({ v: 1, event, session: 'old',
    cwd: join(root, 'atlas'), transcript: '/rollout', time, ...more }) + '\n';
  const watcher = new SessionsWatch(folder, () => {});
  open.push(watcher);
  const row = async () => {
    await watcher.reconcile();
    const found = merge(watcher.sessions(), undefined, places, 10).find(item => item.id === 'old')!;
    return [found.group, found.last, found.actions];
  };
  await writeFile(path, line('working', 1, { name: 'atlas-8', terminal: true }) + line('finished', 2));
  assert.deepEqual(await row(), ['review', 'finished', ['transcript', 'dismiss']]);
  const threads = new Threads(async () => { throw new Error('not needed'); }, directory, () => 3);
  await threads.dismiss({ id: 'old', cwd: join(root, 'atlas'), transcript: '/rollout', name: 'atlas-8' });
  assert.deepEqual(await row(), ['completed', 'ended', ['terminal', 'transcript', 'hide']]);
  await appendFile(path, line('finished', 4));
  assert.deepEqual(await row(), ['review', 'finished', ['transcript', 'dismiss']]);
});

test('an action finds its session, and a forced read does not wait', async t => {
  const { directory, root, sessions: folder, places, open } = await setup(t);
  await writeFile(join(folder, 'claude-bg.jsonl'), JSON.stringify({ v: 1, event: 'working', session: 'bg',
    cwd: join(root, 'atlas'), transcript: '/transcripts/bg.jsonl', time: 1 }) + '\n');
  let reads = 0;
  const agents = claudeAgents(directory, () => 1, async () => {
    reads++;
    return { stdout: JSON.stringify([{ id: '6c509b42', sessionId: 'bg', kind: 'background', cwd: join(root, 'atlas'), status: 'busy', startedAt: 1 }]), stderr: '', exitCode: 0 };
  });
  const sessions = new Sessions(directory, () => {}, () => 1, agents);
  open.push(sessions);
  await agents.update();
  await agents.update();
  assert.equal(reads, 1);
  await sessions.reread();
  assert.equal(reads, 2);
  await sessions.list(places);
  assert.deepEqual(sessions.target('claude', 'bg'), { actions: ['terminal', 'stop', 'transcript', 'hide'], short: '6c509b42',
    cwd: join(root, 'atlas'), transcript: '/transcripts/bg.jsonl', name: undefined });
  assert.equal(sessions.target('codex', 'bg'), undefined);
});

const openIssue = (number: number) => ({ number, url: `https://github.com/example/atlas/issues/${number}`, title: 'Map',
  labels: [], assignees: [], milestone: '', status: '' });

test('an issue asks to be resumed once and never while another session has it', async t => {
  const { places, root } = await setup(t);
  for (const place of places) Object.assign(place, { issues: [openIssue(12)], fetchedAt: 500 });
  const idle = (id: string, at: number, repo = 'atlas') => ({ id, name: `${repo}-12`, cwd: join(root, repo),
    state: 'finished' as import('../server/sessions.ts').HookSession['event'], at, turnAt: 100 });
  const offered = (...threads: ReturnType<typeof idle>[]) =>
    merge([], undefined, places, 600, threads).filter(row => row.resume).map(row => row.id);
  assert.deepEqual(offered(idle('old', 200), idle('new', 300)), ['new']);
  for (const state of ['working', 'waiting'] as const) {
    assert.deepEqual(offered(idle('old', 200), { ...idle('new', 300), state }), []);
  }
  const notes = [{ repo: 'github.com/example/atlas', number: 12, kind: 'code-review', at: 350 }];
  const reviewed = merge([], undefined, places, 600, [idle('old', 200), { ...idle('new', 300), turnAt: 340 }], notes);
  assert.deepEqual(reviewed.filter(row => row.resume), []);
  assert.deepEqual(offered(idle('one', 200), idle('two', 300, 'garden')).sort(), ['one', 'two']);
});

test('claude observations must be newer than the turn they describe', async t => {
  const { places, root } = await setup(t);
  const place = places[0];
  Object.assign(place, { issues: [openIssue(12)], fetchedAt: 100000 });
  let status = 'idle';
  let time = 1000;
  const agents = claudeAgents(root, () => time, async () => ({ stderr: '', exitCode: 0, stdout: JSON.stringify(
    [{ sessionId: 'a', id: 'aaaaaaa1', kind: 'background', name: 'atlas-12', cwd: join(root, 'atlas'), status, startedAt: 100 }]) }));
  const read = async (next: string, at: number) => { status = next; time = at; await agents.update(true); };
  const finished = { host: 'claude' as const, id: 'a', event: 'finished' as const, at: 2000, turnAt: 1500 };
  const row = (hooks = [finished], notes: import('../server/watch.ts').FlowNote[] = []) =>
    merge(hooks, agents.current(), places, 100000, [], notes)[0];
  await read('idle', 1000);
  assert.equal(row().resume, false);
  await read('idle', 3000);
  assert.equal(row().resume, true);
  await read('waiting', 4000);
  assert.equal(row().group, 'needs-input');
  assert.equal(row().state, 'waiting');
  const note = { repo: 'github.com/example/atlas', number: 12, kind: 'code-review', at: 5000 };
  await read('idle', 6000);
  assert.equal(row([], [note]).phase, 'code-review');
  await read('busy', 7000);
  await read('busy', 8000);
  assert.equal(row([], [note]).phase, undefined);
  await read('idle', 9000);
  assert.equal(row([], [note]).phase, 'idle');
});

test('a live session of finished work keeps Stop and stays busy until it ends', async t => {
  const { places, root } = await setup(t);
  Object.assign(places[0], { issues: [], fetchedAt: 500 });
  const thread = { id: 'one', name: 'atlas-12', cwd: join(root, 'atlas'), state: 'working' as const, at: 300, turnAt: 100 };
  const rows = merge([], undefined, places, 600, [thread]);
  assert.deepEqual([rows[0].phase, rows[0].group, rows[0].state], ['done', 'completed', 'working']);
  assert.ok(rows[0].actions?.includes('stop'));
  assert.equal(presence(rows, [], [], [thread], true).places[0].busy, true);
});

test('a replayed idle notice keeps the turn or the question before it', async t => {
  const { sessions, root, open } = await setup(t);
  const cwd = join(root, 'atlas');
  const idle = (id: string) => JSON.stringify({ v: 1, session: id, event: 'waiting', time: 9, cwd, notification: 'idle_prompt' }) + '\n';
  await writeFile(join(sessions, 'claude-done.jsonl'), line('done', 'finished', cwd, 1) + idle('done'));
  await writeFile(join(sessions, 'claude-asks.jsonl'), line('asks', 'waiting', cwd, 2) + idle('asks'));
  const watch = new SessionsWatch(sessions, () => {});
  open.push(watch);
  await watch.reconcile();
  assert.deepEqual(watch.sessions().map(item => [item.id, item.event, item.at]).sort(),
    [['asks', 'waiting', 2], ['done', 'finished', 1]]);
});

test('presence tells which sessions work', async t => {
  const { places, root } = await setup(t);
  const tree = join(root, 'atlas', '.claude', 'worktrees', '12');
  const hook = (id: string, event: 'started' | 'working' | 'waiting' | 'finished' | 'ended', more = {}) =>
    ({ host: 'codex' as const, id, event, at: 1000, cwd: tree, ...more });
  const hooks = [hook('started', 'started'), hook('working', 'working'), hook('waiting', 'waiting'), hook('finished', 'finished'),
    hook('ended', 'ended'), hook('handed', 'ended', { terminal: true }), hook('main', 'working', { cwd: join(root, 'atlas') })];
  const found = (notes: Parameters<typeof merge>[5] = []) => {
    const rows = merge(hooks, undefined, places, 2000, [], notes);
    const { places: seen } = presence(rows, hooks, [], [], true);
    return Object.fromEntries(rows.map((row, index) => [row.id, seen[index]]));
  };
  const working = (notes?: Parameters<typeof merge>[5]) =>
    Object.entries(found(notes)).filter(([, place]) => place.working).map(([id]) => id).sort();
  assert.deepEqual(working(), ['handed', 'main', 'started', 'waiting', 'working']);
  // A finished turn whose reviewer still runs is not idle.
  assert.deepEqual(working([{ repo: 'github.com/example/atlas', number: 12, kind: 'code-review', at: 1500 }]),
    ['finished', 'handed', 'main', 'started', 'waiting', 'working']);
  const { finished, main } = found();
  assert.deepEqual([finished.worktree, finished.issue, finished.busy], ['12', 12, true]);
  assert.deepEqual([main.worktree, main.issue], [undefined, undefined]);
});

test('a session the dashboard resumed for a failed run shows Fixing CI', async t => {
  const { places, root } = await setup(t);
  const fix = { v: 1 as const, at: 1000, repo: 'github.com/example/atlas', pr: 3, head: 'a', run: 1, issue: 12, host: 'codex' as const };
  Object.assign(places[0], { issues: [openIssue(12)], fetchedAt: 100, fixes: [fix] });
  const row = (turnAt: number) => {
    const thread = { id: 'one', name: 'atlas-12', cwd: join(root, 'atlas'), state: 'working' as const, at: turnAt, turnAt };
    const rows = merge([], undefined, places, turnAt, [thread]);
    return { row: rows[0], seen: presence(rows, [], [], [thread], true).places[0] };
  };
  const fixing = row(2000);
  assert.deepEqual([fixing.row.phase, fixing.row.group, fixing.seen.working], ['fixing-ci', 'working', true]);
  assert.equal(row(1000 + 6 * 60_000).row.phase, undefined);
  places[0].resolves = [{ v: 1, at: 1500, repo: fix.repo, pr: 3, head: 'a', issue: 12, host: 'codex' }];
  assert.deepEqual([row(2000).row.phase, row(2000).row.group, row(2000).seen.working], ['fixing-conflict', 'working', true]);
  delete places[0].resolves;
  // An idle session on the same issue is not offered Resume while the fix runs.
  const idle = { id: 'two', name: 'atlas-12', cwd: join(root, 'atlas'), state: 'finished' as const, at: 50, turnAt: 50 };
  const fixer = { ...idle, id: 'one', state: 'working' as const, at: 2000, turnAt: 2000 };
  const offered = (threads: import('../server/threads.ts').LiveThread[]) =>
    merge([], undefined, places, 2000, threads).find(item => item.id === 'two')!;
  assert.equal(offered([idle]).resume, true);
  // The fixing session is the agent's row; the older idle one is not listed.
  assert.equal(offered([idle, fixer]), undefined);
});

test('a closed pull request marks its issue\'s sessions PR closed', async t => {
  const { places, root } = await setup(t);
  const place = places[0];
  const url = 'https://github.com/example/atlas/issues/12';
  place.issues = [{ number: 12, url, title: 'Map', labels: [], assignees: [], milestone: '', status: '' }];
  place.fetchedAt = 500;
  const thread = { id: 'one', name: 'atlas-12', cwd: join(root, 'atlas'), state: 'working' as const, at: 300, turnAt: 100,
    terminal: true };
  const row = (current: import('../server/threads.ts').LiveThread = thread) => merge([], undefined, places, 600, [current])[0];
  assert.equal(row().phase, undefined);
  place.closed = new Map([[12, { pr: 50, branch: 'issue/12-map', merged: true, at: 200 }]]);
  assert.deepEqual([row().phase, row().group, row().closedPr, row().terminal], ['pr-closed', 'completed', { number: 50, merged: true, branch: 'issue/12-map' }, true]);
  assert.equal(row({ ...thread, state: 'finished' }).resume, undefined);
  // A turn that began after the close, or another open pull request, keeps the old phase.
  assert.equal(row({ ...thread, turnAt: 250 }).phase, undefined);
  place.prs = [{ number: 51, branch: 'issue/12-map', closes: [], title: 'Map', author: '', url: '', isDraft: false,
    review: '', checks: 'pass', conflicts: false, behind: false, mergeState: 'CLEAN', labels: [] }];
  assert.deepEqual([row().phase, row().pr], ['pr-open', 51]);
  // An ended session has nothing to show.
  place.prs = [];
  assert.equal(row({ ...thread, state: 'ended' }).phase, undefined);
});

test('a session listed under two IDs and a restarted agent are one row', async t => {
  const { places, root } = await setup(t);
  const atlas = join(root, 'atlas');
  const listed = parseAgents(JSON.stringify([
    { id: '6c509b42', sessionId: 'listed', kind: 'background', cwd: atlas, status: 'busy', name: 'atlas-7', startedAt: 5 },
  ]));
  const agents: Agents = { rows: listed, readAt: 20, since: new Map(listed.map(row => [row.id, 5])) };
  const hook = (id: string, event: 'working' | 'ended', at: number) =>
    ({ host: 'claude' as const, id, event, at, cwd: atlas });
  // The hook lines carry another ID than `claude agents` lists, and the one folder holds one of each.
  const one = merge([hook('hooked', 'working', 6)], agents, places, 30);
  assert.deepEqual(one.map(row => [row.id, row.name, row.issue, row.group]), [['hooked', 'atlas-7', 7, 'working']]);
  // An older session of the same issue goes, a newer one is the row.
  const named = (id: string) => ({ host: 'claude' as const, id, event: 'ended' as const, at: 1, cwd: atlas, name: 'atlas-7' });
  const again = merge([{ ...named('old'), at: 1 }, { ...named('new'), event: 'working', at: 9 }], undefined, places, 30);
  assert.deepEqual(again.map(row => row.id), ['new']);
  // One that still needs the owner stays beside it.
  const asking = merge([{ ...named('old'), event: 'waiting', at: 1 }, { ...named('new'), event: 'working', at: 9 }],
    undefined, places, 30);
  assert.deepEqual(asking.map(row => [row.id, row.group]), [['old', 'needs-input'], ['new', 'working']]);
});

test('actions and presence reach an agent listed under another ID than its hook lines', async t => {
  const { directory, sessions, root, places, open } = await setup(t);
  const atlas = join(root, 'atlas');
  await writeFile(join(sessions, 'claude-hooked.jsonl'), line('hooked', 'working', atlas, 6));
  const rows = [{ id: 'listed', short: '6c509b42', cwd: atlas, status: 'busy', name: 'atlas-7', startedAt: 5 }];
  const agents = { update: async () => {}, current: () => ({ readAt: 20, since: new Map([['listed', 5]]), rows }) };
  const found = new Sessions(directory, () => {}, () => 30, agents as never);
  open.push(found);
  const [row] = await found.list(places);
  assert.equal(row.id, 'hooked');
  assert.ok(row.actions?.includes('stop') && row.actions.includes('terminal'));
  assert.equal(found.target('claude', 'hooked')?.short, '6c509b42');
  // Its process is gone, but the hook lines say a terminal has the session.
  const hook = { host: 'claude' as const, id: 'hooked', event: 'ended' as const, at: 6, cwd: atlas };
  const gone = [{ ...rows[0], status: 'stopped' }];
  assert.equal(presence([], [hook], gone, [], true).stopped.length, 1);
  assert.deepEqual(presence([], [{ ...hook, terminal: true }], gone, [], true).stopped, []);
});

const HOUR = 3600_000;

/** A Claude agent on issue 12 whose turn ended at 1 h, with a reviewer it started 5 minutes before. */
async function waiting(t: import('node:test').TestContext) {
  const { places, root } = await setup(t);
  const place = places[0];
  const cwd = join(root, 'atlas', '.claude', 'worktrees', '12');
  place.issues = [{ number: 12, url: 'https://github.com/example/atlas/issues/12', title: 'Map', labels: [], assignees: [], milestone: '', status: '' }];
  place.fetchedAt = 2 * HOUR;
  const reviewer = { id: 'a1', toolUseId: 'call', kind: 'subagent' as const, type: 'py-flow:reviewer', description: 'secret words', startedAt: HOUR - 300_000 };
  type Options = { status?: string; tasks?: { id: string; type?: string }[]; launches?: import('../types.ts').Launch[]; now?: number; event?: import('../types.ts').SessionState;
    turnAt?: number; since?: number; notes?: Parameters<typeof merge>[5]; more?: Parameters<typeof merge>[0]; asks?: Parameters<typeof merge>[6] };
  const parts = ({ status = 'busy', event = 'finished', turnAt = HOUR - 600_000, since = HOUR - 600_000,
    tasks = [{ id: 'a1', type: 'subagent' }], more = [] }: Options) => ({
    hooks: [{ host: 'claude' as const, id: 'one', event, cwd, at: HOUR, turnAt, snapshot: { at: HOUR, tasks, crons: 0 } }, ...more],
    agents: { rows: [{ id: 'one', short: 'aaaaaaaa', status, cwd, startedAt: 0 }, ...more.map(hook => ({ id: hook.id, short: 'bbbbbbbb', status: 'idle', cwd, startedAt: 0 }))],
      readAt: HOUR + 10_000, since: new Map([['one', since], ...more.map(hook => [hook.id, 0] as const)]) } });
  const rows = (options: Options = {}) => {
    const { hooks, agents } = parts(options);
    return merge(hooks, agents, places, options.now ?? HOUR + 20_000, [], options.notes ?? [], options.asks, new Map([['one', options.launches ?? [reviewer]]]));
  };
  return { place, places, reviewer, parts, rows, row: (options?: Options) => rows(options).find(row => row.id === 'one')!, url: 'github.com/example/atlas' };
}

test('a turn that ended with work running is Working', async t => {
  const { row, place } = await waiting(t);
  // The agent was busy since before its turn ended, which says nothing about a new turn.
  const found = row();
  assert.deepEqual([found.state, found.group, found.phase, found.at, found.idleSince], ['working', 'working', undefined, HOUR, undefined]);
  assert.deepEqual([found.waits?.state, found.waits?.on?.type, found.work?.length], ['running', 'py-flow:reviewer', 1]);
  assert.equal(row({ tasks: [], launches: [] }).group, 'working');
  place.prs = [{ number: 50, branch: 'issue/12-map', closes: [], title: 'Map', author: '', url: '', isDraft: false,
    review: '', checks: 'pass', conflicts: false, behind: false, mergeState: 'CLEAN', labels: [] }];
  assert.deepEqual([row().phase, row().group, row().pr], [undefined, 'working', 50]);
  assert.equal(row({ status: 'idle', tasks: [], launches: [] }).phase, 'pr-open');
});

test('running work holds resume, cache and presence', async t => {
  const { row, rows, parts } = await waiting(t);
  assert.deepEqual([row().resume, row().replies, row().idleSince], [undefined, true, undefined]);
  const { hooks, agents } = parts({});
  assert.deepEqual(presence(rows(), hooks, agents.rows, [], true).places.map(({ working, busy }) => [working, busy]), [[true, true]]);
  const idle = row({ status: 'idle', tasks: [], launches: [] });
  assert.deepEqual([idle.phase, idle.resume, idle.waits?.state, idle.idleSince], ['idle', true, 'none', HOUR]);
  const warned = async (session: typeof idle) => (await new CacheClock(() => 9 * HOUR).mark([session], { claudeMinutes: 60, warnMinutes: 10 }, () => undefined))[0].cache;
  assert.deepEqual([await warned(row()), (await warned(idle))?.expired], [undefined, true]);
  // It asks the owner while the subagent runs.
  const asks = new Map([['one', [{ id: 'q', at: HOUR + 1, kind: 'question' as const, questions: [] }]]]);
  assert.deepEqual([row({ asks }).state, row({ asks }).work?.[0].state], ['waiting', 'running']);
});

test('work that ended without a new turn stalls the agent', async t => {
  const { row, reviewer } = await waiting(t);
  const launches = [{ ...reviewer, endedAt: HOUR + 5000, result: 'failed' as const }];
  const soon = row({ status: 'idle', launches });
  assert.deepEqual([soon.group, soon.waits?.state], ['working', 'waking']);
  const lost = row({ status: 'idle', launches, now: HOUR + 5000 + 60_000 });
  assert.deepEqual([lost.phase, lost.group, lost.state, lost.waits?.on?.state, lost.replies, lost.resume], ['stalled', 'needs-input', 'finished', 'failed', true, undefined]);
  const next = row({ event: 'working', launches, now: HOUR + 5000 + 60_000 });
  assert.deepEqual([next.phase, next.waits], [undefined, undefined]);
});

test('a review lasts as long as its reviewer', async t => {
  const { row, reviewer, url } = await waiting(t);
  const notes = [{ repo: url, number: 12, kind: 'code-review', at: reviewer.startedAt - 1000 }];
  assert.deepEqual([row({ notes }).phase, row({ notes }).waits?.state, row({ notes }).replies], ['code-review', 'running', undefined]);
  // Another wake-up began a turn since.
  assert.equal(row({ notes, turnAt: HOUR - 1000 }).phase, 'code-review');
  assert.equal(row({ notes, turnAt: HOUR - 1000, event: 'working' }).phase, 'code-review');
  assert.equal(row({ notes, turnAt: HOUR - 1000, launches: [{ ...reviewer, endedAt: HOUR - 2000, result: 'finished' }], tasks: [] }).phase, undefined);
  assert.equal(row({ notes, status: 'idle', tasks: [], launches: [] }).phase, 'idle');
});

test('work lost with its process', async t => {
  const { row, rows, place } = await waiting(t);
  const now = HOUR + 90_000;
  const lost = row({ status: 'done', now });
  assert.deepEqual([lost.phase, lost.state, lost.group, lost.replies], ['stalled', 'ended', 'needs-input', true]);
  // Nothing was running, or someone stopped it.
  for (const options of [{ tasks: [], launches: [] }, { event: 'ended' as const }]) {
    const over = row({ status: 'done', now, ...options });
    assert.deepEqual([over.phase, over.group, over.waits, over.work], [undefined, 'completed', undefined, undefined]);
  }
  const newer = { host: 'claude' as const, id: 'two', event: 'finished' as const, cwd: join(place.path, '.claude', 'worktrees', '12'), at: HOUR + 50_000 };
  assert.equal(rows({ status: 'done', now, more: [newer] }).find(item => item.id === 'one')?.group, 'completed');
  place.issues = [];
  assert.equal(row({ status: 'done', now }).group, 'completed');
});

test('a review ends with its reviewer, whatever else runs', async t => {
  const { row, reviewer, url } = await waiting(t);
  const notes = [{ repo: url, number: 12, kind: 'code-review', at: reviewer.startedAt - 1000 }];
  const other = { ...reviewer, id: 'b1', toolUseId: 'other', startedAt: HOUR - 200_000 };
  const over = { ...reviewer, endedAt: HOUR + 5000, result: 'finished' as const };
  const tasks = [{ id: 'a1', type: 'subagent' }, { id: 'b1' }];
  for (const more of [{ kind: 'command' as const, type: undefined }, { type: 'Explore' }]) {
    const found = row({ notes, tasks, launches: [over, { ...other, ...more }] });
    assert.deepEqual([found.phase, found.waits?.state, found.waits?.on?.id, found.replies], [undefined, 'running', 'b1', true]);
  }
  // Both calls went out at once, or its transcript can't be read.
  assert.equal(row({ notes: [{ ...notes[0], at: reviewer.startedAt + 1000 }], turnAt: HOUR - 1000 }).phase, 'code-review');
  const { places, parts } = await waiting(t);
  const { hooks, agents } = parts({});
  assert.equal(merge(hooks, agents, places, HOUR + 20_000, [], notes)[0].phase, 'code-review');
  // It hands over, or is the only subagent and goes by another name, or nothing names what runs.
  assert.equal(row({ notes, status: 'idle', launches: [over] }).phase, 'code-review');
  assert.equal(row({ notes, launches: [{ ...reviewer, type: 'general-purpose' }] }).phase, 'code-review');
  assert.equal(row({ notes: [{ ...notes[0], at: HOUR - 1 }], tasks: [], launches: [] }).phase, 'code-review');
});

test('a subagent\'s prompt after the turn holds the row only while it is open', async t => {
  const { places, reviewer, parts } = await waiting(t);
  const at = HOUR + 5000;
  const row = (status: string, { asks = new Map(), seen = at + 1000, launches = [reviewer] as import('../types.ts').Launch[], now = at + 20_000 } = {}) => {
    const { hooks: [hook], agents } = parts({ status });
    return merge([{ ...hook, event: 'waiting', at, overAt: HOUR, notification: 'permission_prompt' }],
      agents, places, now, [], [], asks, new Map([['one', launches]]), new Map([['one', seen]]))[0];
  };
  assert.deepEqual([row('busy').state, row('busy').waits?.state, row('busy').at, row('busy').notification], ['working', 'running', HOUR, undefined]);
  const lost = row('idle', { launches: [{ ...reviewer, endedAt: at + 1, result: 'finished' }], now: at + 90_000 });
  assert.deepEqual([lost.phase, lost.group], ['stalled', 'needs-input']);
  // Claude's service ends the idle process some time later.
  const ended = row('done', { launches: [{ ...reviewer, endedAt: at + 1, result: 'finished' }], now: at + HOUR });
  assert.deepEqual([ended.phase, ended.group, ended.at, ended.state], ['stalled', 'needs-input', HOUR, 'ended']);
  // It is open, also when only the terminal can show it. One that never was in `asks` can still be open.
  assert.equal(row('busy', { asks: new Map([['one', []]]) }).state, 'waiting');
  assert.equal(row('busy', { seen: at - 1 }).state, 'waiting');
  assert.equal(row('waiting').state, 'waiting');
});

test('the end of the turn stays known while a subagent asks', async t => {
  const { sessions, open } = await setup(t);
  const path = join(sessions, 'claude-one.jsonl');
  const hook = (event: string, time: number, more = {}) => JSON.stringify({ v: 1, event, session: 'one', time, ...more }) + '\n';
  const watcher = new SessionsWatch(sessions, () => {});
  open.push(watcher);
  const read = async (...lines: string[]) => { await appendFile(path, lines.join('')); await watcher.reconcile(); return watcher.sessions()[0]; };
  const asked = await read(hook('working', 1), hook('finished', 2, { tasks: [{ id: 'a1' }] }), hook('waiting', 3), hook('waiting', 4));
  assert.deepEqual([asked.event, asked.overAt, asked.turnAt], ['waiting', 2, 1]);
  const lost = await read(hook('started', 5, { source: 'resume' }));
  assert.deepEqual([lost.event, lost.at, lost.bornAt, lost.overAt, lost.snapshot?.tasks?.length], ['finished', 2, 5, undefined, 1]);
  assert.equal((await read(hook('working', 6), hook('waiting', 7))).overAt, undefined);
});

test('an older session from elsewhere does not hide lost work', async t => {
  const { places, parts, reviewer } = await waiting(t);
  const { hooks, agents } = parts({ status: 'done' });
  const foreign = (at: number) => merge([...hooks, { ...hooks[0], host: 'codex', id: 'two', at }], agents, places, HOUR + 90_000, [], [], undefined,
    new Map([['one', [reviewer]]])).find(item => item.id === 'one')!.group;
  assert.deepEqual([foreign(HOUR - 1000), foreign(HOUR + 1000)], ['needs-input', 'completed']);
});

test('an agent that asks while its subagent runs is working for an update', async t => {
  const { directory, sessions, places, open } = await setup(t);
  const transcript = join(directory, 'one.jsonl');
  const now = Date.now();
  await writeFile(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date(now - 5000).toISOString(),
    message: { content: [{ type: 'tool_use', id: 'c', name: 'Agent', input: {} }] } }) + '\n');
  await writeFile(join(sessions, 'claude-one.jsonl'), JSON.stringify({ v: 1, event: 'waiting', session: 'one', transcript, time: now - 1000 }) + '\n');
  const agents = { update: async () => {}, current: () => ({ readAt: now, since: new Map([['one', 5]]), rows: [{ id: 'one', short: 'aaaaaaaa', status: 'waiting', cwd: '' }] }) };
  const found = new Sessions(directory, () => {}, () => now, agents as never);
  open.push(found);
  assert.equal((await found.list(places))[0].group, 'needs-input');
  assert.deepEqual([found.working({ host: 'claude' }), found.working({ host: 'codex' })], [true, false]);
});

test('a session this dashboard can\'t look into says so', () => {
  const [foreign] = merge([{ host: 'codex', id: 'x', event: 'finished', at: 10 }], undefined, [], 20);
  assert.deepEqual([foreign.limited, foreign.waits?.state], [true, 'unknown']);
  const [listed] = merge([], { rows: [{ id: 'y', cwd: '', status: 'idle', startedAt: 1 }], readAt: 10, since: new Map([['y', 1]]) }, [], 20);
  assert.equal(listed.waits?.state, 'unknown');
});

test('hook lines keep what ran and when the process began, also after a restart of the dashboard', async t => {
  const { directory, sessions, places, root, open } = await setup(t);
  const cwd = join(root, 'atlas', '.claude', 'worktrees', '12');
  const transcript = join(directory, 'one.jsonl');
  const now = Date.now();
  const iso = (ago: number) => new Date(now - ago).toISOString();
  await writeFile(transcript, [
    { type: 'assistant', timestamp: iso(90_000), message: { content: [{ type: 'tool_use', id: 'c', name: 'Agent', input: { subagent_type: 'Explore', description: 'Find it' } }] } },
    { type: 'user', timestamp: iso(89_000), message: { content: [{ type: 'tool_result', tool_use_id: 'c' }] }, toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' } },
  ].map(item => JSON.stringify(item) + '\n').join(''));
  const hook = (event: string, time: number, more = {}) => JSON.stringify({ v: 1, event, session: 'one', cwd, transcript, time, ...more }) + '\n';
  const path = join(sessions, 'claude-one.jsonl');
  await writeFile(path, hook('started', now - 100_000, { source: 'startup' }) + hook('working', now - 95_000)
    + hook('finished', now - 60_000, { tasks: [{ id: 'a1', type: 'subagent' }], crons: 0 }));
  const agents = { update: async () => {}, current: () => ({ readAt: now, since: new Map([['one', 5]]), rows: [{ id: 'one', short: 'aaaaaaaa', status: 'busy', cwd }] }) };
  const list = async () => {
    const found = new Sessions(directory, () => {}, () => now, agents as never);
    open.push(found);
    const [row] = await found.list(places);
    return { row, recorded: found.recorded()[0], presence: await found.presence(places) };
  };
  const first = await list();
  assert.deepEqual([first.row.waits?.state, first.row.waits?.on?.description, first.row.group], ['running', 'Find it', 'working']);
  assert.deepEqual([first.recorded.snapshot, first.recorded.bornAt], [{ at: now - 60_000, tasks: [{ id: 'a1', type: 'subagent' }], crons: 0 }, now - 100_000]);
  assert.equal(first.presence.places[0].working, true);
  assert.deepEqual((await list()).row, first.row);
  await appendFile(path, hook('started', now - 50_000, { source: 'compact' }) + hook('working', now - 49_000));
  assert.equal((await list()).recorded.snapshot?.tasks?.length, 1);
  await appendFile(path, hook('started', now - 40_000, { source: 'resume' }));
  const resumed = (await list()).recorded;
  assert.deepEqual([resumed.snapshot, resumed.bornAt], [undefined, now - 40_000]);
  // A compaction in the middle of a turn keeps the turn.
  await appendFile(path, hook('working', now - 30_000) + hook('started', now - 20_000, { source: 'compact' }));
  assert.deepEqual([(await list()).recorded.turnAt, (await list()).recorded.event], [now - 30_000, 'started']);
  // One task nobody can name leaves open what runs.
  await appendFile(path, hook('finished', now - 10_000, { tasks: [{ id: 'a1' }, { id: '../x' }], crons: 0 }));
  assert.deepEqual((await list()).recorded.snapshot, { at: now - 10_000, tasks: undefined, crons: 0 });
});

test('a process that is lost and restarted by its service stalls the agent', async t => {
  const { directory, sessions, places, root, open } = await setup(t);
  const cwd = join(root, 'atlas', '.claude', 'worktrees', '12');
  const transcript = join(directory, 'one.jsonl');
  const now = Date.now();
  const iso = (ago: number) => new Date(now - ago).toISOString();
  const write = (path: string, lines: object[]) => appendFile(path, lines.map(item => JSON.stringify(item) + '\n').join(''));
  await write(transcript, [
    { type: 'assistant', timestamp: iso(300_000), message: { content: [{ type: 'tool_use', id: 'c', name: 'Bash', input: { description: 'Build' } }] } },
    { type: 'user', timestamp: iso(299_000), message: { content: [{ type: 'tool_result', tool_use_id: 'c' }] }, toolUseResult: { backgroundTaskId: 'b1' } }]);
  const hook = (event: string, ago: number, more = {}) => ({ v: 1, event, session: 'one', cwd, transcript, time: now - ago, ...more });
  const path = join(sessions, 'claude-one.jsonl');
  await write(path, [hook('started', 310_000, { source: 'startup' }), hook('working', 305_000),
    hook('finished', 290_000, { tasks: [{ id: 'b1', type: 'shell' }], crons: 0 }), hook('started', 200_000, { source: 'resume' })]);
  const agents = { update: async () => {}, current: () => ({ readAt: now, since: new Map([['one', now - 210_000]]), rows: [{ id: 'one', short: 'aaaaaaaa', status: 'idle', cwd }] }) };
  const list = new Sessions(directory, () => {}, () => now, agents as never);
  open.push(list);
  const row = async () => (await list.list(places))[0];
  const lost = await row();
  assert.deepEqual([lost.state, lost.phase, lost.group, lost.at], ['finished', 'stalled', 'needs-input', now - 290_000]);
  assert.deepEqual([lost.waits?.on?.state, lost.waits?.since], ['stopped', now - 200_000]);
  // What Claude Code really writes once the session is back.
  await write(transcript, [{ type: 'user', timestamp: iso(199_000), origin: { kind: 'task-notification' }, message: { content:
    '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>c</tool-use-id>\n<status>stopped</status>\n</task-notification>' } }]);
  assert.deepEqual([(await row()).phase, (await row()).waits?.since], ['stalled', now - 199_000]);
  // Lost in the middle of a turn: it is idle, not at work.
  await write(path, [hook('working', 100_000), hook('started', 90_000, { source: 'resume' })]);
  assert.deepEqual([(await row()).state, (await row()).phase, (await row()).waits?.state], ['finished', 'idle', 'none']);
});

test('a session without an issue has a title and never an issue of the main checkout', async t => {
  const { directory, sessions, places, root, open } = await setup(t);
  const cwd = join(root, 'garden');
  const now = Date.now();
  const status = { one: 'idle' };
  const path = join(sessions, 'claude-one.jsonl');
  const write = (event: string, ago: number, more = {}) => appendFile(path, JSON.stringify({ v: 1, event, session: 'one', cwd, time: now - ago, ...more }) + '\n');
  let name = 'garden: New session';
  const agents = { update: async () => {}, current: () => ({ readAt: now, since: new Map([['one', now - 100_000]]),
    rows: [{ id: 'one', short: 'aaaaaaaa', status: status.one, cwd, name }] }) };
  const list = new Sessions(directory, () => {}, () => now, agents as never);
  open.push(list);
  const row = async () => (await list.list(places))[0];
  await write('started', 200_000, { source: 'startup' });
  const blank = await row();
  // `garden` has the branch of issue 4 checked out.
  assert.deepEqual([blank.title, blank.blank, blank.issue, blank.state, blank.replies], ['New session', true, undefined, 'finished', true]);
  // Nothing waits for its cache, and it launched nothing.
  assert.deepEqual([blank.idleSince, blank.waits, blank.actions], [undefined, undefined, ['terminal', 'stop', 'hide']]);
  name = 'garden: 4';
  await write('working', 90_000);
  await write('finished', 80_000);
  const used = await row();
  assert.deepEqual([used.title, used.blank, used.issue, used.phase, used.idleSince], ['4', undefined, undefined, 'idle', now - 80_000]);
  name = 'garden-7';
  assert.deepEqual([(await row()).title, (await row()).issue], [undefined, 7]);
});

test('an empty session takes its first message although its hook line came after its process', async t => {
  for (const order of ['restart', 'live'] as const) {
    const { directory, sessions, places, root, open } = await setup(t);
    const cwd = join(root, 'atlas');
    let now = 1_000_000, status = 'busy';
    const agents = claudeAgents(directory, () => now, async () => ({ exitCode: 0, stderr: '', stdout: JSON.stringify([
      { sessionId: 'one', id: 'aaaaaaaa', kind: 'background', cwd, name: 'atlas: New session', startedAt: 1_000_000, status }]) }));
    const list = new Sessions(directory, () => {}, () => now, agents);
    open.push(list);
    // Live, the first answer comes before the hook line.
    if (order === 'live') await agents.update(true);
    now += 3000;
    await writeFile(join(sessions, 'claude-one.jsonl'), JSON.stringify({ v: 1, event: 'started', session: 'one', cwd, time: now, source: 'startup' }) + '\n');
    now += 20_000; status = 'idle';
    await agents.update(true);
    const [row] = await list.list(places);
    assert.deepEqual([row.blank, row.replies, row.state, row.group, row.at], [true, true, 'finished', 'review', 1_003_000], order);
    assert.equal(list.working({ host: 'claude' }), false);
  }
});

test('a New session joins the issue it started from the main checkout', async t => {
  const { places, directory, open } = await setup(t);
  const [atlas, garden] = places;
  garden.repo.name = 'Repo';
  const thread = { id: 'one', name: 'Repo: Fix it', cwd: garden.path, state: 'working' as const, at: 5 };
  const hook = { host: 'claude' as const, id: 'one', cwd: garden.path, event: 'working' as const, at: 5, used: true };
  const agents: Agents = { readAt: 10, since: new Map([['one', 4]]),
    rows: [{ id: 'one', short: 'aaaaaaaa', status: 'busy', cwd: hook.cwd, startedAt: 4, name: 'Repo: Another task' }] };
  const note = (key: string, number: number) => writeFile(join(directory, key + '.json'),
    JSON.stringify({ v: 1, repo: 'github.com/Example/Repo', kind: 'in-work', number }));
  // Same filenames as test_start_signals_session in py-flow, with the same ID on two hosts.
  await note('a534e4570ac7b4bdcec57031bb8168a57f752a9715da5dd5e8e854cb221de89a', 7);
  await note('e46fcafe5551b0794b72534ff6d01b2bdf75a57346f1c19d1432f4c07edeb779', 8);
  await note('a'.repeat(64), 9);
  const watcher = new NotesWatch(directory, () => {});
  open.push(watcher);
  await watcher.reconcile();
  const threads = [thread, { ...thread, id: 'two' }];
  const rows = merge([hook], agents, places, 10, threads, watcher.notes());
  assert.deepEqual(rows.map(row => [row.host, row.id, row.title, row.issue]), [
    ['codex', 'one', 'Fix it', 7], ['codex', 'two', 'Fix it', undefined], ['claude', 'one', 'Another task', 8],
  ]);
  assert.deepEqual(presence(rows, [hook], agents.rows, threads, true).places.map(row => row.issue), [7, undefined, 8]);
  const issue = (more: Partial<typeof thread>) =>
    merge([], undefined, places, 20, [{ ...thread, ...more }], watcher.notes())[0].issue;
  assert.equal(issue({ at: Date.now() + 60_000 }), 7);
  assert.equal(issue({ cwd: atlas.path }), undefined);
  assert.equal(issue({ cwd: join(garden.path, '.claude', 'worktrees', '12') }), 12);
  assert.equal(issue({ name: 'Repo-11' }), 11);
});

test('the issue of the main checkout never reaches a session without one', async t => {
  const { places, root } = await setup(t);
  const hook = { host: 'claude' as const, id: 'one', event: 'working' as const, at: 5, cwd: join(root, 'garden'), used: true };
  const agents = (name: string): Agents => ({ readAt: 10, since: new Map([['one', 4]]), rows: [{ id: 'one', short: 'aaaaaaaa', status: 'busy', cwd: hook.cwd, startedAt: 4, name }] });
  // Not listed yet, so its name is unknown.
  assert.equal(merge([hook], undefined, places, 10)[0].issue, undefined);
  assert.equal(merge([hook], agents('garden: Tidy'), places, 10)[0].issue, undefined);
  // It went to the folder of another repository, where an issue is checked out.
  const [moved] = merge([hook], agents('atlas: Tidy'), places, 10);
  assert.deepEqual([moved.repo, moved.title, moved.issue], ['garden', 'Tidy', undefined]);
  assert.equal(merge([hook], agents('other'), places, 10)[0].issue, 4);
});

test('a prompt that never became a turn keeps its row, and unknown use offers no reply', async t => {
  const { places, root } = await setup(t);
  const cwd = join(root, 'atlas');
  const agents = (name: string, status: string): Agents => ({ readAt: 10, since: new Map([['one', 4]]), rows: [{ id: 'one', short: 'aaaaaaaa', status, cwd, startedAt: 4, name }] });
  const hook = { host: 'claude' as const, id: 'one', event: 'started' as const, at: 5, cwd, source: 'startup', used: false };
  const [failed] = merge([hook], agents('atlas: Fix it', 'failed'), places, 10);
  assert.deepEqual([failed.title, failed.state, failed.blank], ['Fix it', 'ended', undefined]);
  assert.deepEqual(merge([hook], agents('atlas: New session', 'failed'), places, 10), []);
  const [starting] = merge([hook], agents('atlas: Fix it', 'idle'), places, 10);
  assert.equal(starting.blank, undefined);
  const [unknown] = merge([], agents('atlas: New session', 'idle'), places, 10);
  assert.deepEqual([unknown.replies, unknown.blank, unknown.actions], [undefined, undefined, ['terminal', 'stop', 'hide']]);
});

test('an empty session leaves no row once it is over', async t => {
  const { directory, sessions, places, root, open } = await setup(t);
  const line = (host: string, id: string, event: string, more = {}) => appendFile(join(sessions, `${host}-${id}.jsonl`),
    JSON.stringify({ v: 1, event, session: id, cwd: join(root, 'atlas'), time: Date.now(), name: 'atlas: New session', ...more }) + '\n');
  await line('claude', 'one', 'started', { source: 'startup' });
  await line('claude', 'one', 'ended');
  // Codex can't go on with a thread that never had a turn.
  await line('codex', 'two', 'started');
  await line('codex', 'three', 'started');
  await line('codex', 'three', 'working');
  await line('codex', 'three', 'ended');
  const agents = { update: async () => {}, current: () => undefined };
  const list = new Sessions(directory, () => {}, Date.now, agents as never);
  open.push(list);
  assert.deepEqual((await list.list(places)).map(row => row.id), ['three']);
  const thread = { id: 'two', name: 'atlas: New session', cwd: join(root, 'atlas'), state: 'finished' as const, at: 5, blank: true as const };
  const [live] = merge([], undefined, places, 10, [thread]);
  assert.deepEqual([live.blank, live.replies, live.actions], [true, true, ['stop', 'hide']]);
});

test('an ended session leaves a day after its finished issue, and any other after a week, also while claude agents lists it', async t => {
  const { directory, sessions, places, root, open } = await setup(t);
  const cwd = join(root, 'atlas'), DAY = 24 * 3600000, at = 1000;
  // The process of `rested` ended by itself after its turn, and `stopped` was stopped. `gone` is not listed any more, `other` has no issue.
  const names = { rested: 'atlas-3', stopped: 'atlas-4', gone: undefined, other: 'notes' };
  for (const id of Object.keys(names)) {
    await writeFile(join(sessions, `claude-${id}.jsonl`), line(id, 'working', cwd, at - 1) + line(id, 'finished', cwd, at) + (id === 'rested' ? '' : line(id, 'ended', cwd, at)));
  }
  await writeFile(join(sessions, 'codex-held.jsonl'), JSON.stringify({ v: 1, event: 'ended', session: 'held', cwd, time: at, name: 'atlas-3', terminal: true }) + '\n');
  let now = at;
  const rows = Object.entries(names).filter(([, name]) => name).map(([id, name]) => ({ id, name, short: id, status: 'done', cwd, startedAt: 1 }));
  const agents = { update: async () => {}, current: () => ({ readAt: now, since: new Map(rows.map(row => [row.id, 1])), rows }) };
  const list = new Sessions(directory, () => {}, () => now, agents as never);
  open.push(list);
  const shown = async (after: number, more: Partial<Place> = {}) => {
    now = at + after;
    return (await list.list([{ ...places[0], fetchedAt: now, issues: [], prs: [], ...more }])).map(row => row.id).sort();
  };
  const all = ['gone', 'held', 'other', 'rested', 'stopped'];
  assert.deepEqual(await shown(DAY), all);
  assert.deepEqual(await shown(DAY + 1), ['gone', 'held', 'other']);
  // What the page leaves out is still known to Clean up and to its own actions.
  assert.equal(list.row('claude', 'rested')?.state, 'ended');
  // Nothing tells yet that the issues are finished.
  assert.deepEqual(await shown(DAY + 1, { issues: undefined, fetchedAt: undefined }), all);
  assert.deepEqual(await shown(DAY + 1, { fetchedAt: at - 1 }), all);
  assert.deepEqual(await shown(7 * DAY, { issues: undefined }), all);
  // Those that are still listed may go on, if their issue proves open.
  assert.deepEqual(await shown(7 * DAY + 1, { issues: undefined }), ['rested', 'stopped']);
  assert.deepEqual(await shown(7 * DAY + 1), []);
  // The owner's next message can go on in these.
  const issues = [3, 4].map(number => ({ number, url: '', title: '', labels: [], assignees: [], status: '' })) as never;
  assert.deepEqual(await shown(30 * DAY, { issues }), ['rested', 'stopped']);

  // Without `claude agents` nothing tells the issue any more, so the sessions that left with it are remembered.
  const cleared = new Dismissed(directory, () => now);
  const add = t.mock.method(cleared, 'add');
  const left = () => ['rested', 'stopped', 'gone', 'other'].filter(id => cleared.since(`session:claude:${id}`, at));
  now = at + DAY + 1;
  const closed = [{ ...places[0], fetchedAt: now, issues: [], prs: [] }];
  for (let turn = 0; turn < 2; turn++) await list.list(closed, [], cleared);
  assert.deepEqual([left(), add.mock.callCount()], [['rested', 'stopped'], 1]);
  rows.length = 0;
  assert.deepEqual((await list.list(closed, [], cleared)).filter(row => !cleared.since(`session:${row.host}:${row.id}`, row.at)).map(row => row.id).sort(), ['gone', 'held', 'other']);
});

test('claude agents says that a session is blocked, with and without its process', () => {
  const [idle, gone, busy] = parseAgents(JSON.stringify([
    { sessionId: 'a', status: 'idle', state: 'blocked' }, { sessionId: 'b', state: 'blocked' }, { sessionId: 'c', status: 'busy', state: 'working' }]));
  assert.deepEqual([idle.status, idle.blocked, gone.status, gone.blocked, busy.blocked], ['idle', true, 'blocked', true, undefined]);
});

/** An agent on issue 12 that Claude Code calls blocked. Its turn began at 100 and ended at 200. */
async function blocked(t: import('node:test').TestContext) {
  const { places, root } = await setup(t);
  const [place] = places;
  const cwd = join(root, 'atlas');
  place.issues = [openIssue(12)];
  place.fetchedAt = 500;
  type Options = { status?: string; event?: import('../types.ts').SessionState; tasks?: { id: string; type?: string }[]; readAt?: number; hooked?: boolean;
    more?: Partial<Parameters<typeof merge>[0][number]>[]; asks?: Parameters<typeof merge>[6]; notes?: Parameters<typeof merge>[5]; dismissed?: Dismissed };
  const parts = ({ status = 'idle', event = 'finished', tasks = [], readAt = 10_000, hooked = true }: Options) => ({
    hooks: hooked ? [{ host: 'claude' as const, id: 'one', event, cwd, at: 200, turnAt: 100, snapshot: { at: 200, tasks, crons: 0 } }] : [],
    agents: { rows: [{ id: 'one', short: 'aaaaaaaa', name: 'atlas-12', status, cwd, startedAt: 50, blocked: true }], readAt, since: new Map([['one', 90]]) } });
  const row = (options: Options = {}) => {
    const { hooks, agents } = parts(options);
    return merge(hooks, agents, places, 11_000, [], options.notes, options.asks, new Map([['one', []]]), undefined, options.dismissed)[0];
  };
  return { place, places, parts, row, cwd };
}

test('an agent that ended its turn with a request needs the owner', async t => {
  const { row, place, places, parts, cwd } = await blocked(t);
  const shown = ({ phase, group, state, replies }: ReturnType<typeof row>) => [phase, group, state, replies];
  assert.deepEqual(shown(row()), ['blocked', 'needs-input', 'finished', true]);
  // Its process ended meanwhile, which Clean up must not take for the end of the session.
  assert.deepEqual([...shown(row({ status: 'blocked' })), row({ status: 'blocked' }).actions], ['blocked', 'needs-input', 'finished', true, ['terminal', 'stop', 'dismiss']]);
  const { hooks, agents } = parts({ status: 'blocked' });
  const found = presence([row({ status: 'blocked' })], hooks, agents.rows, [], true);
  assert.deepEqual([found.places[0].busy, found.stopped], [true, []]);
  // Without hook lines.
  for (const status of ['idle', 'blocked']) assert.deepEqual(shown(row({ status, hooked: false })), ['blocked', 'needs-input', 'finished', true]);
  // It asks while something it launched runs, which counts as work for everything else.
  assert.deepEqual([...shown(row({ status: 'busy', tasks: [{ id: 'b1', type: 'shell' }] })), row({ status: 'busy', tasks: [{ id: 'b1', type: 'shell' }] }).waits?.state],
    ['blocked', 'needs-input', 'working', true, 'running']);
  // A turn is under way, it was stopped, or the read is from before Claude Code settled what the turn ended with.
  for (const options of [{ event: 'working' as const, status: 'busy' }, { event: 'ended' as const }, { readAt: 150 }, { readAt: 1000 }]) {
    assert.notEqual(row(options).phase, 'blocked', JSON.stringify(options));
  }
  // An open prompt and mockups say more.
  const asks = new Map([['one', [{ id: 'q', at: 300, kind: 'question' as const, questions: [] }]]]);
  assert.deepEqual([row({ asks }).state, row({ asks }).phase], ['waiting', undefined]);
  const url = 'https://github.com/example/atlas/issues/12#issuecomment-1';
  place.mockups = new Map([[12, { url, at: 150, answered: false }]]);
  assert.equal(row({ notes: [{ repo: 'github.com/example/atlas', number: 12, kind: 'mockups', at: 150 }] }).phase, 'mockups');
  // A newer session of the same agent took over.
  const newer = { host: 'claude' as const, id: 'two', event: 'working' as const, cwd, at: 400, name: 'atlas-12' };
  const both = (options: Parameters<typeof parts>[0]) => merge([...parts(options).hooks, newer], { ...parts(options).agents, rows: [...parts(options).agents.rows,
    { id: 'two', short: 'bbbbbbbb', name: 'atlas-12', status: 'busy', cwd, startedAt: 390 }], since: new Map([['one', 90], ['two', 390]]) }, places, 11_000);
  assert.deepEqual(both({}).map(item => item.id), ['two']);
  // What still runs is never hidden, so that Clean up knows of it.
  assert.deepEqual(both({ status: 'busy', tasks: [{ id: 'b1', type: 'shell' }] }).map(item => item.id).sort(), ['one', 'two']);
});

test('a request outlasts the merge before it, but not one after it', async t => {
  const { row, place } = await blocked(t);
  place.issues = [];
  assert.equal(row().phase, 'blocked');
  place.closed = new Map([[12, { pr: 50, branch: 'issue/12-map', merged: true, at: 150 }]]);
  place.merged = new Map([[12, 150]]);
  assert.equal(row().phase, 'blocked');
  place.merged.set(12, 300);
  assert.equal(row().phase, 'done');
  // Without hook lines the end of the turn is unknown, so only a merge since it was first seen settles it.
  assert.equal(row({ hooked: false }).phase, 'blocked');
  place.merged.set(12, 10_500);
  assert.equal(row({ hooked: false }).phase, 'done');
  place.closed.set(12, { pr: 50, branch: 'issue/12-map', merged: true, at: 300 });
  assert.deepEqual([row().phase, row().group], ['pr-closed', 'completed']);
});

/** As the owner's Dismiss at `at` leaves it. */
async function dismissedAt(at: number) {
  const dismissed = new Dismissed(undefined, () => at);
  await dismissed.add(requestItem('one'));
  return dismissed;
}

test('a dismissed request asks for nothing until the agent asks again', async t => {
  const { row, place, parts, places } = await blocked(t);
  const dismissed = await dismissedAt(5000);
  assert.deepEqual(row().actions, ['terminal', 'stop', 'dismiss']);
  for (const hooked of [true, false]) for (const status of ['idle', 'blocked']) {
    const options = { hooked, status };
    const open = row({ ...options, dismissed });
    assert.notEqual(open.group, 'needs-input', JSON.stringify(options));
    assert.notEqual(open.phase, 'blocked');
    // Neither a resume nor a cache warning takes the request's place.
    assert.deepEqual([open.resume ?? false, open.idleSince, open.actions?.includes('dismiss')], [false, undefined, false], JSON.stringify(options));
    // A message still reaches it.
    assert.equal(open.replies, true, JSON.stringify(options));
    place.issues = [];
    assert.equal(row({ ...options, dismissed }).group, 'completed', JSON.stringify(options));
    place.issues = [openIssue(12)];
  }
  // Without a process it is over, so it can be cleared. Undismissed it stays, also with its issue closed.
  place.issues = [];
  for (const hooked of [true, false]) {
    assert.equal(clearable(row({ hooked, status: 'blocked', dismissed })), true);
    assert.equal(row({ hooked, status: 'blocked' }).phase, 'blocked');
  }
  place.issues = [openIssue(12)];
  // A later turn's request: its hook line is newer than the dismissal.
  const early = await dismissedAt(150);
  assert.equal(row({ dismissed: early }).phase, 'blocked');
  // Without hook lines, one seen to be made after it.
  const { hooks, agents } = parts({ hooked: false });
  const again = (at: number) => merge(hooks, { ...agents, renewed: new Map([['one', at]]) }, places, 11_000, [], [], undefined, new Map(), undefined, dismissed)[0];
  assert.deepEqual([again(4000).phase, again(6000).phase], ['idle', 'blocked']);
});

test('a dismissed request stays dismissed while what the agent launched runs, ends or is lost', async t => {
  const { row, places, parts } = await blocked(t);
  const dismissed = await dismissedAt(5000);
  const tasks = [{ id: 'b1', type: 'shell' }];
  // Still running: it shows as working.
  assert.deepEqual([row({ status: 'busy', tasks, dismissed }).phase, row({ status: 'busy', tasks, dismissed }).group], [undefined, 'working']);
  // Over without a turn: no stall takes the request's place, with a process or without one.
  for (const status of ['idle', 'blocked']) {
    const over = row({ status, tasks, dismissed });
    assert.notEqual(over.group, 'needs-input', status);
    assert.equal(over.waits?.state === 'stalled', false, status);
  }
  // A read that only saw the status change tells nothing about a session with hook lines.
  const { hooks, agents } = parts({});
  assert.equal(merge(hooks, { ...agents, renewed: new Map([['one', 9000]]) }, places, 11_000, [], [], undefined, new Map(), undefined, dismissed)[0].phase, 'idle');
  // Clean up still knows a dismissed agent that is old and has no hook lines.
  const old = parts({ status: 'blocked', hooked: false });
  const later = 8 * 86_400_000;
  const kept = merge(old.hooks, old.agents, places, later, [], [], undefined, new Map(), undefined, await dismissedAt(later));
  assert.equal(presence(kept, old.hooks, old.agents.rows, [], true).places[0]?.busy, true);
});

test('every agent row can be stopped or dismissed', async t => {
  const { places, root } = await setup(t);
  const [place] = places;
  const cwd = join(root, 'atlas');
  place.fetchedAt = 500;
  const stuck: string[] = [];
  for (const event of ['started', 'working', 'waiting', 'finished', 'ended', undefined] as const)
  for (const status of ['idle', 'busy', 'waiting', 'done', 'stopped', 'failed', 'blocked', 'unlisted'])
  for (const asks of [false, true])
  for (const short of ['aaaaaaaa', undefined])
  for (const open of [true, false])
  for (const tasks of [[], [{ id: 'b1', type: 'shell' }]])
  for (const note of [undefined, 'mockups' as const])
  for (const terminal of [false, true]) {
    place.issues = open ? [openIssue(12)] : [];
    const hooks = event ? [{ host: 'claude' as const, id: 'one', event, cwd, at: 200, turnAt: 100, name: 'atlas-12', used: true, terminal, snapshot: { at: 200, tasks, crons: 0 } }] : [];
    const rows = status === 'unlisted' ? [] : [{ id: 'one', short, name: 'atlas-12', status, cwd, startedAt: 50, ...asks && { blocked: true } }];
    const notes = note ? [{ repo: 'github.com/example/atlas', number: 12, kind: note, at: 150 }] : [];
    const found = merge(hooks, { rows, readAt: 10_000, since: new Map([['one', 90]]) }, places, 11_000, [], notes);
    for (const row of found) {
      // Stop can fail, so it is not counted on.
      if (!row.actions?.some(action => action === 'dismiss' || action === 'hide')) stuck.push(JSON.stringify({ event, status, asks, short, open, terminal }));
    }
  }
  assert.deepEqual(stuck, []);
  // Codex: followed threads, and sessions only their hook lines tell of.
  const codex = (['started', 'working', 'waiting', 'finished', 'ended'] as const).flatMap(state => [false, true].flatMap(terminal => [
    ...merge([{ host: 'codex', id: 'one', event: state, cwd, at: 200, terminal }], undefined, places, 11_000),
    ...merge([], undefined, places, 11_000, [{ id: 'one', state, at: 200, cwd }]),
  ]));
  assert.ok(codex.length > 10);
  assert.deepEqual(codex.filter(row => !row.actions?.some(action => action === 'dismiss' || action === 'hide')), []);
});

test('the list marks a hidden session and still holds it', async t => {
  const { directory, root, sessions: folder, places, open } = await setup(t);
  await writeFile(join(folder, 'codex-one.jsonl'), JSON.stringify({ v: 1, event: 'ended', session: 'one', cwd: join(root, 'atlas'), time: Date.now() }) + '\n');
  const sessions = new Sessions(directory, () => {}, Date.now, claudeAgents(directory, Date.now, async () => ({ stdout: '[]', stderr: '', exitCode: 0 })));
  open.push(sessions);
  const dismissed = new Dismissed();
  const [before] = await sessions.list(places, [], dismissed);
  assert.equal(before.hidden, undefined);
  await dismissed.add(hiddenItem(before));
  assert.deepEqual((await sessions.list(places, [], dismissed)).map(row => row.hidden), [true]);
});

test('a new turn of an agent without hook lines shows again, also with the flag of the last one still set', async () => {
  let time = 1000;
  let row: object = { status: 'idle', state: 'blocked' };
  const agents = claudeAgents('.', () => time, async () => ({ stdout: JSON.stringify([{ sessionId: 'one', startedAt: 10, ...row }]), stderr: '', exitCode: 0 }));
  const seen = async (next: object) => {
    row = next; time += 1000;
    await agents.update(true);
    return agents.current()!.renewed!.get('one');
  };
  await seen({ status: 'idle', state: 'blocked' });
  await seen({ status: 'busy', state: 'blocked' });
  assert.equal(await seen({ status: 'idle', state: 'blocked' }), 4000);
});

test('a hidden row is off the list until something happens in its session', async t => {
  const { row } = await blocked(t);
  const done = row({ event: 'ended', status: 'done' });
  assert.deepEqual(done.actions?.includes('hide'), true);
  const dismissed = new Dismissed(undefined, () => 5000);
  assert.equal(hidden(done, dismissed), false);
  await dismissed.add(hiddenItem(done));
  assert.equal(hidden(done, dismissed), true);
  assert.equal(hidden({ ...done, at: 6000 }, dismissed), false);
  // Leaving with its issue is stored apart, so a reopened issue shows its session again.
  const left = new Dismissed(undefined, () => 5000);
  await left.add(sessionItem(done));
  assert.equal(hidden(done, left), false);
});

test('a dismissal of a request is kept as long as it is asked about', async () => {
  const DAY = 86_400_000;
  let time = 1000;
  const directory = await mkdtemp(join(tmpdir(), 'dismissed-'));
  const dismissed = new Dismissed(directory, () => time);
  await dismissed.add(requestItem('one'));
  for (let day = 2; day <= 70; day += 2) {
    time = day * DAY;
    assert.equal(dismissed.holds(requestItem('one'), 500), true, String(day));
    await dismissed.add('other');
  }
  assert.equal(dismissed.holds(requestItem('one'), time + 1), false);
  await rm(directory, { recursive: true, force: true });
});

test('only a request that was seen to be made is newer than the first read', async () => {
  let time = 1000;
  let row: object = { status: 'idle', state: 'blocked' };
  const agents = claudeAgents('.', () => time, async () => ({ stdout: JSON.stringify([{ sessionId: 'one', startedAt: 10, ...row }]), stderr: '', exitCode: 0 }));
  const seen = async (next: object) => {
    row = next; time += 1000;
    await agents.update(true);
    return agents.current()!.renewed!.get('one');
  };
  assert.equal(await seen({ status: 'idle', state: 'blocked' }), undefined);
  assert.equal(await seen({ state: 'blocked' }), undefined);
  assert.equal(await seen({ status: 'busy', state: 'working' }), undefined);
  assert.equal(await seen({ status: 'idle', state: 'blocked' }), 5000);
  assert.equal(await seen({ state: 'blocked' }), 5000);
});

test('the end of its process does not make a new request of a blocked session', async () => {
  let time = 1000;
  let row: object = { status: 'busy', state: 'working' };
  const agents = claudeAgents('.', () => time, async () => ({ stdout: JSON.stringify([{ sessionId: 'one', startedAt: 10, ...row }]), stderr: '', exitCode: 0 }));
  const seen = async (next: object) => {
    row = next; time += 1000;
    await agents.update(true);
    return [agents.current()!.since.get('one'), agents.current()!.asked!.get('one')];
  };
  assert.deepEqual(await seen({ status: 'busy', state: 'working' }), [10, undefined]);
  assert.deepEqual(await seen({ status: 'idle', state: 'blocked' }), [2000, 3000]);
  assert.deepEqual(await seen({ state: 'blocked' }), [2000, 3000]);
  assert.deepEqual(await seen({ status: 'idle', state: 'blocked' }), [2000, 3000]);
  // Another turn.
  assert.deepEqual(await seen({ status: 'busy', state: 'blocked' }), [5000, undefined]);
  assert.deepEqual(await seen({ status: 'idle', state: 'blocked' }), [6000, 7000]);
  // An open prompt is another request, and so is what follows it.
  assert.deepEqual(await seen({ status: 'waiting', state: 'blocked' }), [7000, undefined]);
  assert.deepEqual(await seen({ status: 'idle', state: 'blocked' }), [8000, 9000]);
});

test('a complete agent says so, and still takes a message once it is stopped', async t => {
  const { places, root, directory, open } = await setup(t);
  const cwd = join(root, 'atlas'), at = 1000, DAY = 24 * 3600000;
  const path = join(directory, 'one.jsonl');
  await writeFile(path, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'It is in section 3.' }] } }) + '\n');
  const sessions = join(directory, 'events', 'sessions');
  await mkdir(sessions, { recursive: true });
  const line = (event: string, time: number) => JSON.stringify({ v: 1, event, session: 'one', cwd, time, transcript: path }) + '\n';
  const file = join(sessions, 'claude-one.jsonl');
  await writeFile(file, line('working', at - 1) + line('finished', at));
  let now = at + 5000;
  let output = { sessionId: 'one', id: 'aaaaaaaa', kind: 'background', name: 'atlas: Look it up', cwd, startedAt: 1, status: 'idle', state: 'done' } as object;
  const agents = { update: async () => {}, current: () => ({ readAt: now, since: new Map([['one', 1]]), rows: parseAgents(JSON.stringify([output])) }) };
  const list = new Sessions(directory, () => {}, () => now, agents as never);
  open.push(list);
  const row = async () => (await list.list([{ ...places[0], fetchedAt: now, issues: [], prs: [] }]))[0];
  assert.deepEqual([(await row()).complete, (await row()).replies, (await row()).message], [true, true, 'It is in section 3.']);
  // What was read right after the turn can be left from the one before.
  now = at + 4999;
  assert.equal((await row()).complete, undefined);
  now = at + 5000;
  output = { ...output, state: 'blocked' };
  assert.equal((await row()).complete, undefined);
  // Stopped: `claude agents` keeps `done` and drops the status.
  await writeFile(file, line('working', at - 1) + line('finished', at) + line('ended', at + 1));
  output = { ...output, state: 'done', status: undefined };
  const stopped = await row();
  assert.deepEqual([stopped.state, stopped.group, stopped.complete, stopped.replies, stopped.message], ['ended', 'completed', undefined, true, 'It is in section 3.']);
  // It can be cleared, and leaves by itself after a week.
  assert.equal(clearable(stopped), true);
  assert.equal(clearable({ ...stopped, unfinished: true }), false);
  // Nobody is told that the cache of an agent that is over expires.
  await new CacheClock(() => at + DAY).mark([stopped], { claudeMinutes: 60, codexMinutes: 0, warnMinutes: 10 }, () => undefined);
  assert.deepEqual(inboxItems({ repos: [], sessions: [stopped] }), []);
  now = at + 7 * DAY + 2;
  assert.equal(await row(), undefined);
});
