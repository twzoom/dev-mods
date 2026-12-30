import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHub, Paused } from '../server/github.ts';
import { ReviewFiles, Reviews, type ReviewStore } from '../server/reviews.ts';
import { Outdated } from '../server/mockups.ts';
import { Refused } from '../server/git.ts';
import type { RepoSnapshot, ReviewState, Session } from '../types.ts';

const place = { folder: 'garden', host: 'git.example.test', owner: 'Rosa', name: 'garden' };
const repo = { ...place, fetchedAt: 1, prs: [{ number: 8, closes: [], fork: false, branch: 'issue/6-watering' }],
  issues: [{ number: 6, title: 'Water', url: 'https://git.example.test/Rosa/garden/issues/6', labels: [] }] } as unknown as RepoSnapshot;
type Version = { base: string; files: { path: string; from?: string; sha: string; patch?: string; text?: string; status?: string }[]; commits?: number };
const patch = '@@ -1,3 +1,4 @@\n one\n-two\n+TWO\n+more\n three';
const first: Version = { base: 'fork-point', commits: 1, files: [{ path: 'src/a.py', sha: 's1', patch, text: 'one\nTWO\nmore\nthree\n' }, { path: 'pic.png', sha: 'p1' }] };
const old: Record<string, string> = { 'fork-point:src/a.py': 'one\ntwo\nthree\n' };

/** GitHub as one pull request with several heads, behind the real client and its runner. */
async function setup(t: { after: (run: () => Promise<void>) => void }, { store }: { store?: (directory: string) => ReviewStore } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-reviews-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const world = {
    now: 1_000_000, head: 'aaaaaaaaa', heads: { aaaaaaaaa: first } as Record<string, Version>, bases: { ...old }, posted: [] as { id: number; body: string }[],
    calls: [] as string[][], inputs: [] as string[],
    /** What a post does: `lost` arrives without an answer, `never` does not arrive. */
    post: 'ok' as 'ok' | 'lost' | 'never' | { status: number; body: unknown }, missing: new Set<string>(), broken: false,
    sessions: [] as Session[], read: true, told: [] as object[], answer: { status: 200, body: { message: 'goes on' } } as { status: number; body: { message: string; maybe?: boolean } }, off: undefined as string | undefined,
  };
  const reply = (body: unknown, status = 200) => ({ stdout: `HTTP/2 ${status} X\r\n\r\n${JSON.stringify(body)}`, stderr: '', exitCode: status < 300 ? 0 : 1 });
  const github = new GitHub((_repo, input) => async args => {
    world.calls.push(args);
    const path = args[5];
    if (world.broken) return { stdout: '', stderr: 'Command failed', exitCode: 1 };
    if (args.includes('POST')) {
      world.inputs.push(input!);
      if (typeof world.post === 'object') return reply(world.post.body, world.post.status);
      if (world.post === 'never') return { stdout: '', stderr: '', exitCode: 1 };
      world.posted.push({ id: 70 + world.posted.length, body: JSON.parse(input!).body });
      return world.post === 'lost' ? { stdout: '', stderr: '', exitCode: 1 } : reply({ id: world.posted.at(-1)!.id });
    }
    const version = world.heads[world.head];
    if (path.includes('/reviews?')) return reply(world.posted);
    if (path.includes('/compare/')) return reply({ merge_base_commit: { sha: version.base } });
    if (path.includes('/files?')) return reply(version.files.map(({ path: filename, from, sha, patch, status }) => ({ filename, previous_filename: from, sha, patch,
      status: status ?? 'modified', additions: 2, deletions: 1, contents_url: `https://x.test/c?ref=${world.head}` })));
    const file = /\/contents\/(.+)\?ref=(.+)$/.exec(path);
    if (file) {
      const [name, ref] = [decodeURIComponent(file[1]), file[2]];
      const text = world.heads[ref]?.files.find(item => item.path === name)?.text ?? world.bases[`${ref}:${name}`];
      return text === undefined || world.missing.has(name) ? reply({ message: 'Not Found' }, 404) : reply({ sha: 'x', content: Buffer.from(text).toString('base64') });
    }
    return reply({ title: 'Water', html_url: 'https://git.example.test/Rosa/garden/pull/8', state: 'open', head: { sha: world.head, ref: 'issue/6-watering' },
      base: { sha: 'tip', ref: 'main' }, commits: version.commits ?? 1, additions: 2, deletions: 1, changed_files: version.files.length });
  }, () => world.now);
  const make = () => new Reviews({ github, store: store?.(directory) ?? new ReviewFiles(directory, () => world.now), now: () => world.now,
    look: async () => ({ sessions: world.sessions, read: world.read }), claudeOn: () => true, unavailable: host => world.off === host ? `${host} is off` : undefined,
    agents: { reply: async (...told) => { world.told.push(told); return world.answer; },
      start: async ({ issue, action, host, context }) => { world.told.push({ issue: issue.number, action, host, context }); return world.answer; } } });
  return { world, make, directory, reviews: make(), file: join(directory, 'reviews', 'git.example.test', 'rosa', 'garden', '8.json') };
}
const add = (line: number, body: string, side: 'LEFT' | 'RIGHT' = 'RIGHT', more: object = {}) =>
  ({ type: 'add' as const, head: 'aaaaaaaaa', path: 'src/a.py', side, line, body, ...more });
const posts = (world: { calls: string[][] }) => world.calls.filter(args => args.includes('POST'));
const notes = (state: ReviewState | object) => (state as ReviewState).draft?.comments.map(({ path, line, body, lost }) => [path, line, body, lost]) ?? [];
const settle = () => new Promise(done => setTimeout(done, 40));
/** What the scan starts by itself writes files, so its end is waited for. */
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(done => setTimeout(done, 10)); }
  assert.fail('It did not happen');
}

test('every comment goes out as one Comment review', async t => {
  const { reviews, world } = await setup(t);
  const view = await reviews.open(place, 8);
  assert.deepEqual(view.files[0], { path: 'src/a.py', status: 'modified', additions: 2, deletions: 1, patch });
  assert.equal(view.draft, undefined);
  await reviews.change(place, 8, add(3, 'Why "more"?\r\nSay so.\n'));
  await reviews.change(place, 8, add(2, 'Keep `two`', 'LEFT'));
  const { rev } = await reviews.change(place, 8, add(1, 'Fine')) as ReviewState;
  await assert.rejects(reviews.change(place, 8, add(9, 'x')), /takes no comment/);
  await assert.rejects(reviews.change(place, 8, add(1, 'x', 'RIGHT', { path: 'pic.png' })), /takes no comment/);
  assert.deepEqual(await reviews.send(place, 8, { head: 'aaaaaaaaa', rev, summary: 'All good otherwise' }), { ok: true, message: 'Review with 3 comments sent to PR #8' });
  assert.equal(posts(world).length, 1);
  const [args] = posts(world);
  assert.deepEqual(args, ['gh', 'api', '--hostname', 'git.example.test', '--include', 'repos/Rosa/garden/pulls/8/reviews', '-X', 'POST', '--input', '-']);
  const { body, ...sent } = JSON.parse(world.inputs[0]);
  assert.match(body, /^All good otherwise\n\n<!-- dev-mods:review:[a-f0-9]{16} -->$/);
  assert.deepEqual(sent, { commit_id: 'aaaaaaaaa', event: 'COMMENT', comments: [
    { path: 'src/a.py', line: 3, side: 'RIGHT', body: 'Why "more"?\nSay so.' }, { path: 'src/a.py', line: 2, side: 'LEFT', body: 'Keep `two`' },
    { path: 'src/a.py', line: 1, side: 'RIGHT', body: 'Fine' }] });
  assert.equal((await reviews.open(place, 8)).draft, undefined);
  assert.deepEqual((await reviews.state(repo))[0].waiting, { reviews: [70], comments: 3, since: 1_000_000,
    url: 'https://git.example.test/Rosa/garden/pull/8#pullrequestreview-70' });
});

test('a draft survives a restart', async t => {
  const { reviews, make, world } = await setup(t);
  await reviews.open(place, 8);
  await reviews.change(place, 8, { type: 'viewed', head: 'aaaaaaaaa', path: 'pic.png', on: true });
  const before = await reviews.change(place, 8, add(3, 'Kept')) as ReviewState;
  const next = make();
  const { head, rev, viewed, draft } = await next.open(place, 8);
  assert.deepEqual({ head, rev, viewed, draft }, before);
  await next.send(place, 8, { head, rev, summary: '' });
  world.heads.aaaaaaaaa = { ...first, files: [first.files[0], { path: 'pic.png', sha: 'p2' }] };
  const last = make();
  assert.equal((await last.state(repo))[0].waiting?.comments, 1);
  // The picture changed, so it is no longer viewed.
  assert.deepEqual((await last.open(place, 8)).viewed, []);
});

test('a draft file that can\'t be read is never replaced', async t => {
  const { make, file, world } = await setup(t);
  for (const text of ['{"v":2}', 'broken']) {
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, text);
    const reviews = make();
    const view = await reviews.open(place, 8);
    assert.match(view.problem!, /reviews\/git\.example\.test\/rosa\/garden\/8\.json can't be read/);
    assert.equal(view.files.length, 2);
    await assert.rejects(reviews.change(place, 8, add(3, 'x')), /can't be read/);
    await assert.rejects(reviews.change(place, 8, { type: 'dismiss', reviews: [70] }), /can't be read/);
    await assert.rejects(reviews.send(place, 8, { head: view.head, rev: view.rev, summary: '' }), /can't be read/);
    assert.match((await reviews.state(repo))[0].problem!, /can't be read/);
    assert.equal(await readFile(file, 'utf8'), text);
    world.now++;
    const state = await reviews.change(place, 8, { type: 'discard', rev: view.rev }) as ReviewState;
    assert.equal(state.problem, undefined);
    assert.equal(notes(await reviews.change(place, 8, add(3, 'x'))).length, 1);
    await rm(file);
  }
  const names = await readdir(join(file, '..'));
  assert.equal(names.filter(name => /^8\.unreadable-\d+\.json$/.test(name)).length, 2);
  assert.equal(names.length, 2);
});

test('a draft that another program holds is not taken for a broken one', async t => {
  let holds = 0;
  const { make, reviews } = await setup(t, { store: directory => new ReviewFiles(directory, undefined, async file => {
    if (holds-- > 0) throw Object.assign(Error('held'), { code: 'EBUSY' });
    return readFile(file, 'utf8');
  }) });
  await reviews.open(place, 8);
  await reviews.change(place, 8, add(3, 'Kept'));
  holds = 1;
  assert.deepEqual((await make().state(repo)).map(({ comments, problem }) => [comments, problem]), [[1, undefined]]);
  // Held for longer than the retries: nothing is shown as broken, and the next scan has it.
  const next = make();
  holds = 6;
  await assert.rejects(next.open(place, 8), { message: 'Your drafts could not be read (EBUSY). Try again in a moment.' });
  assert.equal((await next.state(repo))[0].comments, 1);
});

test('a failed write changes nothing', async t => {
  let fail = false;
  const { reviews, world } = await setup(t, { store: directory => {
    const files = new ReviewFiles(directory);
    return { list: place => files.list(place), aside: (place, pr) => files.aside(place, pr),
      write: async (place, saved) => { if (fail) throw Object.assign(Error('C:\\secret'), { code: 'ENOSPC' }); await files.write(place, saved); } };
  } });
  const { rev, head } = await reviews.open(place, 8);
  await reviews.change(place, 8, add(3, 'Kept'));
  fail = true;
  await assert.rejects(reviews.change(place, 8, add(1, 'x')), { message: 'The draft could not be saved (ENOSPC). Nothing changed.' });
  await assert.rejects(reviews.send(place, 8, { head, rev: rev + 1, summary: '' }), /could not be saved/);
  assert.equal(posts(world).length, 0);
  assert.deepEqual(notes(await reviews.open(place, 8)), [['src/a.py', 3, 'Kept', undefined]]);
});

test('two tabs edit one draft', async t => {
  const { reviews } = await setup(t);
  await reviews.open(place, 8);
  const [, both] = await Promise.all([reviews.change(place, 8, add(3, 'one')), reviews.change(place, 8, add(1, 'two'))]) as ReviewState[];
  assert.deepEqual(notes(both).map(note => note[2]), ['one', 'two']);
  const [{ id, rev }] = both.draft!.comments;
  const edited = await reviews.change(place, 8, { type: 'edit', id, rev, body: 'ONE' }) as ReviewState;
  await assert.rejects(reviews.change(place, 8, { type: 'edit', id, rev, body: 'late' }), Outdated);
  await assert.rejects(reviews.change(place, 8, { type: 'remove', id, rev }), Outdated);
  await assert.rejects(reviews.change(place, 8, { type: 'discard', rev: both.rev }), Outdated);
  assert.deepEqual(notes(edited).map(note => note[2]), ['ONE', 'two']);
  const left = await reviews.change(place, 8, { type: 'remove', id, rev: rev + 1 }) as ReviewState;
  assert.equal((await reviews.change(place, 8, { type: 'remove', id: left.draft!.comments[0].id, rev: 1 }) as ReviewState).draft, undefined);
  await reviews.change(place, 8, add(3, 'again'));
  const now = await reviews.open(place, 8);
  assert.equal((await reviews.change(place, 8, { type: 'discard', rev: now.rev }) as ReviewState).draft, undefined);
});

test('a comment follows its line or is lost, never guessed', async t => {
  const { reviews, world, make } = await setup(t);
  await reviews.open(place, 8);
  await reviews.change(place, 8, add(3, 'on more'));
  await reviews.change(place, 8, add(2, 'on two', 'LEFT'));
  await reviews.change(place, 8, add(2, 'on TWO'));
  const version = (text: string, patch: string, more: Partial<Version> & { file?: object } = {}): Version =>
    ({ base: 'fork-point', commits: 3, ...more, files: [{ path: 'src/a.py', sha: text, patch, text, ...more.file }] });
  const see = async (version: Version) => {
    world.heads.bbbbbbbbb = version;
    world.head = 'bbbbbbbbb';
    // Another run, so that nothing is remembered.
    const view = await make().open(place, 8);
    return { places: notes(view).map(([path, line, , lost]) => [path, line, lost]), newer: view.draft!.newer };
  };
  assert.deepEqual(await see(version('zero\none\nTWO\nmore\nthree\n', '@@ -1,3 +1,5 @@\n+zero\n one\n-two\n+TWO\n+more\n three')),
    { places: [['src/a.py', 4, undefined], ['src/a.py', 2, undefined], ['src/a.py', 3, undefined]], newer: { commits: 2 } });
  assert.deepEqual((await see(version('one\nTwo\nmore\nthree\n', '@@ -1,3 +1,4 @@\n one\n-two\n+Two\n+more\n three'))).places,
    [['src/a.py', 3, undefined], ['src/a.py', 2, undefined], ['src/a.py', 2, 'line']]);
  // The same words twice: either could be the one.
  assert.equal((await see(version('one\nTWO\nmore\nmore\nthree\n', '@@ -1,3 +1,5 @@\n one\n-two\n+TWO\n+more\n+more\n three'))).places[0][2], 'line');
  // Still there, but no longer in the diff.
  assert.equal((await see(version('one\nTWO\nmore\nthree\nx\n', '@@ -3,0 +5 @@\n+x'))).places[0][2], 'line');
  // Main was merged in: the old side moved.
  world.bases['later:src/a.py'] = 'top\none\ntwo\nthree\n';
  assert.deepEqual((await see(version('top\none\nTWO\nmore\nthree\n', '@@ -1,4 +1,5 @@\n top\n one\n-two\n+TWO\n+more\n three', { base: 'later' }))).places,
    [['src/a.py', 4, undefined], ['src/a.py', 3, undefined], ['src/a.py', 3, undefined]]);
  assert.deepEqual((await see(version('one\nTWO\nmore\nthree\n', patch, { file: { path: 'src/b.py', from: 'src/a.py', sha: 's1' } }))).places,
    [['src/b.py', 3, undefined], ['src/b.py', 2, undefined], ['src/b.py', 2, undefined]]);
  assert.deepEqual((await see({ base: 'fork-point', files: [] })).places[0], ['src/a.py', 3, 'file']);
  // A version GitHub no longer has says nothing, but one that can't be read now is no reason to give up a comment.
  world.missing.add('src/a.py');
  assert.equal((await see(version('zero\nmore\n', '@@ -1,0 +1,2 @@\n+zero\n+more'))).places[0][2], 'line');
});

test('lost comments go into the summary', async t => {
  const { reviews, world } = await setup(t);
  world.heads.aaaaaaaaa = { base: 'fork-point', files: [{ path: 'a`b.md', sha: '1', patch: '@@ -0,0 +1,2 @@\n+```js\n+x', text: '```js\nx' }] };
  await reviews.open(place, 8);
  await reviews.change(place, 8, add(1, 'Say which language', 'RIGHT', { path: 'a`b.md' }));
  await reviews.change(place, 8, add(2, 'Stays', 'RIGHT', { path: 'a`b.md' }));
  world.heads.ccccccccc = { base: 'fork-point', files: [{ path: 'a`b.md', sha: '2', patch: '@@ -0,0 +1,2 @@\n+```ts\n+x', text: '```ts\nx' }] };
  world.head = 'ccccccccc';
  const { rev, head, draft } = await reviews.open(place, 8);
  assert.deepEqual(draft!.newer, {});
  await reviews.send(place, 8, { head, rev, summary: 'Hello' });
  const sent = JSON.parse(world.inputs[0]);
  assert.deepEqual(sent.comments, [{ path: 'a`b.md', line: 2, side: 'RIGHT', body: 'Stays' }]);
  assert.equal(sent.body.replace(/<!--.*/, ''), 'Hello\n\n**`` a`b.md ``, line 1** at aaaaaaa, changed since:\n\n````\n```js\n````\n\nSay which language\n\n');
});

test('a refused send keeps the draft', async t => {
  const { reviews, world } = await setup(t);
  const { head } = await reviews.open(place, 8);
  let { rev } = await reviews.change(place, 8, add(3, 'Kept')) as ReviewState;
  await assert.rejects(reviews.send(place, 8, { head, rev: rev - 1, summary: '' }), Outdated);
  await assert.rejects(reviews.send(place, 8, { head: 'older', rev, summary: '' }), Outdated);
  await assert.rejects(reviews.send(place, 8, { head, rev, summary: 'x'.repeat(65_536) }), /too long/);
  assert.equal(posts(world).length, 0);
  for (const [post, kind, text] of [[{ status: 422, body: { message: 'Validation Failed', errors: ['User can only have one pending review per pull request'] } }, Refused, /pending review on GitHub/],
    [{ status: 422, body: { message: 'line must be part of the diff: Kept' } }, Outdated, /did not take these comments/],
    [{ status: 403, body: {} }, Refused, /refused/]] as const) {
    world.post = post;
    await assert.rejects(reviews.send(place, 8, { head, rev, summary: 'Words' }), (error: Error) => error instanceof kind && text.test(error.message) && !error.message.includes('Kept'));
    const now = await reviews.open(place, 8);
    assert.deepEqual([notes(now), now.draft!.locked, now.draft!.summary], [[['src/a.py', 3, 'Kept', undefined]], undefined, 'Words']);
    rev = now.rev;
  }
  world.post = 'ok';
  world.calls.length = 0;
  const both = await Promise.allSettled([reviews.send(place, 8, { head, rev, summary: '' }), reviews.send(place, 8, { head, rev, summary: '' })]);
  assert.deepEqual(both.map(item => item.status), ['fulfilled', 'rejected']);
  await assert.rejects(reviews.send(place, 8, { head, rev, summary: '' }), Outdated);
  assert.equal(posts(world).length, 1);
});

test('a review is never posted twice', async t => {
  for (const post of ['lost', 'never'] as const) {
    const { reviews, world, make } = await setup(t);
    const { head } = await reviews.open(place, 8);
    const { rev } = await reviews.change(place, 8, add(3, 'Once')) as ReviewState;
    world.post = post;
    const sent = reviews.send(place, 8, { head, rev, summary: '' });
    if (post === 'lost') { assert.equal((await sent).ok, true); assert.equal((await reviews.open(place, 8)).draft, undefined); continue; }
    await assert.rejects(sent, /locked until that is clear/);
    assert.equal((await reviews.open(place, 8)).draft!.locked, true);
    await assert.rejects(reviews.change(place, 8, add(1, 'x')), /was just sent/);
    // A restart knows as much, and nothing is unlocked before GitHub had its time.
    const next = make();
    assert.equal((await next.state(repo))[0].locked, true);
    await settle();
    world.now += 59_000;
    await next.state(repo);
    await settle();
    assert.equal((await next.state(repo))[0].locked, true);
    world.now += 31_000;
    world.broken = true;
    await next.state(repo); await settle();
    assert.equal((await next.state(repo))[0].locked, true);
    world.broken = false;
    world.now += 61_000;
    await until(async () => !(await next.state(repo))[0].locked);
    assert.equal((await next.state(repo))[0].comments, 1);
    assert.equal(posts(world).length, 1);
  }
});

test('a crash after GitHub took the review does not post it again', async t => {
  const { reviews, world, make, file } = await setup(t);
  const { head } = await reviews.open(place, 8);
  const { rev } = await reviews.change(place, 8, add(3, 'Once')) as ReviewState;
  const before = JSON.parse(await readFile(file, 'utf8'));
  await reviews.send(place, 8, { head, rev, summary: '' });
  await writeFile(file, JSON.stringify({ ...before, draft: { ...before.draft, sending: { at: world.now } } }));
  const next = make();
  await until(async () => (await next.state(repo))[0].comments === 0);
  assert.deepEqual((await next.state(repo))[0].waiting?.reviews, [70]);
  assert.equal(posts(world).length, 1);
});

test('a review waits until its agent is told', async t => {
  const session = (more: Partial<Session>): Session => ({ host: 'claude', id: 'one', state: 'finished', group: 'review', last: 'finished', at: 5, repo: 'garden', issue: 6, limited: false, ...more });
  const { reviews, world } = await setup(t);
  const send = async () => {
    const { head } = await reviews.open(place, 8);
    const { rev } = await reviews.change(place, 8, add(3, 'x')) as ReviewState;
    await reviews.send(place, 8, { head, rev, summary: '' });
  };
  const waiting = async (now = repo) => (await reviews.state(now, world.sessions))[0]?.waiting?.reviews;
  await send();
  world.sessions = [session({ state: 'working', group: 'working' })];
  await assert.rejects(reviews.resume(repo, 8, 'claude'), /in a turn/);
  world.sessions = [session({ replies: true }), session({ id: 'two', replies: true })];
  await assert.rejects(reviews.resume(repo, 8, 'claude'), /in its terminal/);
  world.sessions = [session({ replies: true })];
  world.read = false;
  await assert.rejects(reviews.resume(repo, 8, 'claude'), /could not be read/);
  world.read = true;
  world.answer = { status: 409, body: { message: 'It went on' } };
  assert.equal((await reviews.resume(repo, 8, 'claude')).status, 409);
  assert.deepEqual(await waiting(), [70]);
  world.answer = { status: 200, body: { message: 'goes on' } };
  world.told.length = 0;
  await reviews.resume(repo, 8, 'codex');
  const url = 'https://git.example.test/Rosa/garden/pull/8#pullrequestreview-70';
  assert.deepEqual(world.told, [['claude', 'one', 5, `I reviewed PR #8: ${url}\nRead its summary and all of its line comments, change what they ask for and update the PR.`]]);
  assert.equal(await waiting(), undefined);
  await assert.rejects(reviews.resume(repo, 8, 'claude'), /No review waits/);

  await send();
  world.sessions = [session({ host: 'codex', state: 'ended', group: 'completed' })];
  world.told.length = 0;
  world.answer = { status: 502, body: { message: 'slow', maybe: true } };
  await reviews.resume(repo, 8, 'claude');
  assert.deepEqual(world.told, [{ issue: 6, action: 'resume', host: 'codex',
    context: `I reviewed PR #8: ${url.replace('70', '71')} Read its summary and all of its line comments, change what they ask for and update the PR.` }]);
  assert.equal(await waiting(), undefined);

  await send();
  world.off = 'codex';
  world.answer = { status: 200, body: { message: '' } };
  await reviews.resume(repo, 8, 'claude');
  assert.equal((world.told.at(-1) as { host: string }).host, 'claude');
  await send();
  await reviews.change(place, 8, { type: 'dismiss', reviews: [73] });
  assert.equal(await waiting(), undefined);
  await send();
  // Old data says nothing about a pull request that is gone.
  await waiting({ ...repo, prs: [], stale: true });
  await settle();
  assert.deepEqual(await waiting(), [74]);
  await waiting({ ...repo, prs: [] });
  await until(async () => await waiting() === undefined);
});

test('a rate limit loses nothing', async t => {
  const { reviews } = await setup(t);
  const { head } = await reviews.open(place, 8);
  const { rev } = await reviews.change(place, 8, add(3, 'Kept')) as ReviewState;
  const paused = new GitHub(() => async () => { throw Error('nothing may be asked'); }, () => 0);
  Object.assign(paused, { pauses: new Map([['git.example.test', 60_000]]) });
  Object.assign((reviews as unknown as { tools: object }).tools, { github: paused });
  await assert.rejects(reviews.open(place, 8), (error: Error) => error instanceof Refused && /GitHub limit reached, resumes at/.test(error.message));
  await assert.rejects(reviews.send(place, 8, { head, rev, summary: '' }), /GitHub limit reached/);
  assert.equal(notes(await reviews.change(place, 8, add(1, 'Also')) as ReviewState).length, 2);
});

test('a rate limit that starts after the diff was read still names its end', async t => {
  const { reviews, world } = await setup(t);
  await reviews.open(place, 8);
  const { rev } = await reviews.change(place, 8, add(3, 'Kept')) as ReviewState;
  world.heads.bbbbbbbbb = { base: 'fork-point', files: [{ path: 'src/a.py', sha: 's2', patch, text: 'one\nTWO\nmore\nthree\n!' }] };
  world.head = 'bbbbbbbbb';
  const { tools } = reviews as unknown as { tools: { github: object } };
  const { github } = tools;
  const limit = async () => { throw new Paused('GitHub limit reached, resumes at 10:00'); };
  tools.github = Object.assign(Object.create(github), { text: limit });
  await assert.rejects(reviews.open(place, 8), (error: Error) => error instanceof Refused && error.message === 'GitHub limit reached, resumes at 10:00');
  tools.github = Object.assign(Object.create(github), { assertAvailable: () => { throw new Paused('GitHub limit reached, resumes at 10:00'); } });
  await assert.rejects(reviews.send(place, 8, { head: 'bbbbbbbbb', rev, summary: '' }),
    (error: Error) => error instanceof Refused && error.message === 'GitHub limit reached, resumes at 10:00. Nothing was sent.');
  assert.equal(posts(world).length, 0);
  tools.github = github;
  assert.deepEqual(notes(await reviews.open(place, 8)), [['src/a.py', 3, 'Kept', undefined]]);
});

test('only files without a draft are cleaned up, after a month', async t => {
  const { reviews, world, make, file } = await setup(t);
  world.now = Date.now();
  await reviews.open(place, 8);
  await reviews.change(place, 8, { type: 'viewed', head: 'aaaaaaaaa', path: 'pic.png', on: true });
  const past = new Date(world.now - 31 * 86_400_000);
  await utimes(file, past, past);
  await make().state(repo);
  await assert.rejects(readFile(file), /ENOENT/);
  const next = make();
  await next.open(place, 8);
  await next.change(place, 8, add(3, 'Kept'));
  await utimes(file, past, past);
  assert.equal((await make().state(repo))[0].comments, 1);
});
