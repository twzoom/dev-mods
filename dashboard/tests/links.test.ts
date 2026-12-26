import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Waits, type OpenIssues } from '../server/links.ts';

const repo = { folder: 'repo', host: 'github.com', owner: 'example', name: 'repo' };
const NONE = { blocked: false, parts: false };
type Known = { blocked: boolean | undefined; parts: boolean | undefined; counts?: string };
/** Each issue's text and what the list says of it. */
const open = (issues: Record<number, [string, Known?]>, prs: number[] = []): OpenIssues => ({
  issues: Object.entries(issues).map(([number, [text]]) => ({ number: Number(number), text })), prs: new Set(prs),
  links: new Map(Object.entries(issues).map(([number, [, known]]) => [Number(number), known ?? NONE])) });

function world() {
  const state = { reads: [] as string[], fail: false, paused: false,
    links: {} as Record<string, [number, boolean?, string?][]>, others: {} as Record<string, boolean> };
  const answer = <T>(name: string, value: T) => {
    if (state.fail) throw Error('Unavailable');
    state.reads.push(name);
    return value;
  };
  const waits = new Waits({
    linked: async (_repo, number, kind) => answer(`${number} ${kind}`, (state.links[`${number} ${kind}`] ?? [])
      .map(([other, isOpen = true, name = 'example/repo']) => ({ repo: name, number: other, open: isOpen }))),
    isOpen: async (_repo, name, number) => answer(`${name}#${number}`, state.others[`${name}#${number}`]),
    assertAvailable: () => { if (state.paused) throw Error('Paused'); },
  }, repo);
  const view = (issues: OpenIssues) => Object.fromEntries([...waits.view(issues)].map(([number, { blockers, unsure }]) =>
    [number, blockers.map(({ repo: name = '', number: other, why }) => `${why} ${name}#${other}`).join(', ') + (unsure ? '?' : '')]));
  return { state, waits, view, read: (issues: OpenIssues) => waits.refresh(issues, () => true) };
}

test('issues without links need no read, and their text is enough', async () => {
  const { state, view, read } = world();
  const issues = open({ 1: ['Plain'], 2: ['Depends on #1 and #8, example/repo#3'], 3: ['Blocked by #9'] }, [8]);
  // 9 is closed, 8 an open pull request.
  const expected = { 1: '', 2: 'link #1, link #8, link #3', 3: '' };
  assert.deepEqual(view(issues), expected);
  await read(issues);
  assert.deepEqual(state.reads, []);
  assert.deepEqual(view(issues), expected);
});

test('links and sub-issues are read, and count while they are open', async () => {
  const { state, view, read } = world();
  state.links = { '1 dependencies/blocked_by': [[2], [7, false], [4, true, 'example/other']], '3 sub_issues': [[2], [5]] };
  state.others = { 'example/far#1': true, 'example/far#2': false };
  const all = { 1: ['', { blocked: true, parts: false }], 2: [''], 3: ['', { blocked: false, parts: true }],
    // This part waits for its parent, so the parent does not wait for it.
    5: ['Depends on #3'], 6: ['Depends on example/far#1, example/far#2'] } as Record<number, [string, Known?]>;
  // Nothing was read yet, so more may hold them up.
  assert.deepEqual(view(open(all)), { 1: '?', 2: '', 3: '?', 5: 'link #3', 6: '?' });
  await read(open(all));
  assert.deepEqual(view(open(all)), { 1: 'link #2, link example/other#4', 2: '', 3: 'part #2', 5: 'link #3', 6: 'link example/far#1' });
  assert.deepEqual(state.reads.sort(), ['1 dependencies/blocked_by', '3 sub_issues', 'example/far#1', 'example/far#2']);
  // 2 was closed: the snapshot tells before the links are read again.
  const { 2: _, ...rest } = all;
  assert.equal(view(open(rest))[1], 'link example/other#4');
  // Only the part that waits for 3 is left.
  assert.equal(view(open(rest))[3], '');
  // The list says that a part is open, which was not among those read.
  const { 5: _part, ...none } = rest;
  assert.equal(view(open(none))[3], '?');
  // The list says that nothing blocks 1 any more, and no read is needed for that.
  assert.equal(view(open({ ...rest, 1: ['', NONE] }))[1], '');
  // What was read of an issue does not count for its new text.
  assert.equal(view(open({ ...all, 6: ['Depends on example/far#1, example/far#3'] }))[6], '?');
});

test('what the list does not say is asked, and what can not be read is unsure', async () => {
  const { state, view, read } = world();
  const issues = open({ 1: ['', { blocked: undefined, parts: undefined }] });
  await read(issues);
  assert.deepEqual(state.reads, ['1 dependencies/blocked_by', '1 sub_issues']);
  assert.deepEqual(view(issues), { 1: '' });
  // The host takes no requests: what was read still counts.
  state.fail = state.paused = true;
  await read(issues);
  assert.deepEqual(view(issues), { 1: '' });
  state.paused = false;
  await read(issues);
  assert.deepEqual(view(issues), { 1: '?' });
});

test('links are read again only when the list says that they changed', async () => {
  const { state, view, read } = world();
  state.links = { '1 dependencies/blocked_by': [[2]], '3 sub_issues': [[4]] };
  const issues = (blockers: string, others: Record<number, [string]> = {}) => open({ 1: ['', { blocked: true, parts: false, counts: blockers }], 2: [''],
    3: ['', { blocked: false, parts: true, counts: '1' }], 4: [''], 5: [''], ...others });
  await read(issues('1'));
  await read(issues('1'));
  assert.equal(state.reads.length, 2);
  // A second one blocks it.
  state.links['1 dependencies/blocked_by'] = [[2], [5]];
  await read(issues('2'));
  assert.deepEqual(state.reads.slice(2), ['1 dependencies/blocked_by']);
  assert.equal(view(issues('2'))[1], 'link #2, link #5');
  // A failed read is due again.
  state.fail = true;
  await read(issues('3'));
  state.fail = false;
  await read(issues('3'));
  assert.equal(state.reads.length, 4);
});

test('reads 50 issues at a time, and those not read yet come first', async () => {
  const { state, waits, view, read } = world();
  const issues = open(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [i + 1, ['', { blocked: undefined, parts: false }]])) as never);
  await read(issues);
  assert.equal(state.reads.length, 50);
  assert.deepEqual([view(issues)[50], view(issues)[51]], ['', '?']);
  await read(issues);
  assert.equal(state.reads.length, 100);
  assert.deepEqual(state.reads.slice(50, 61).map(name => parseInt(name)), [51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 1]);
  assert.equal(view(issues)[60], '');
  // The quota can run low meanwhile.
  await waits.refresh(issues, () => state.reads.length < 103);
  assert.equal(state.reads.length, 103);
});
