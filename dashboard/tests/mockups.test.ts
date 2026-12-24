import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub } from '../server/github.ts';
import { imagesIn, MockupReviews, Outdated } from '../server/mockups.ts';

const repo = { folder: 'garden', host: 'git.example.test', owner: 'Rosa', name: 'garden' };
const sha = 'a'.repeat(40);
const picture = (name: string, base = 'https://git.example.test/rosa/garden') => `[![${name}](${base}/blob/${sha}/9/${name}.png?raw=true)](${base})`;
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString('base64');

function setup({ small = true, status = 200, canReply = true } = {}) {
  const comments = [{ id: 3, author_association: 'OWNER', created_at: new Date(3000).toISOString(),
    body: `**Mockups**\n\n${picture('01-wide')}\n${picture('02-narrow')}\n![far](https://example.test/x.png)` }];
  const calls: string[][] = [];
  const github = new GitHub(() => async args => {
    calls.push(args);
    const path = args[5];
    let body: unknown = comments;
    if (args.includes('POST')) {
      const text = args.at(-1)!.replace('body=', '');
      comments.push({ id: comments.length + 10, author_association: 'OWNER', created_at: new Date(9000).toISOString(), body: text });
      body = { html_url: 'https://git.example.test/c' };
    } else if (path.includes('/issues/comments/')) body = comments.find(item => path.endsWith(`/${item.id}`));
    else if (path.includes('/contents/')) body = { sha, content: small ? png : '' };
    else if (path.includes('/git/blobs/')) body = { content: png.slice(0, 4) + '\n' + png.slice(4) };
    return { stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(body)}`, stderr: '', exitCode: 0 };
  });
  const replies: string[] = [];
  const agent = { status, canReply };
  const make = () => new MockupReviews({ github, canReply: () => agent.canReply, reply: async (_host, _id, _at, text, ends) => {
    replies.push(text + (ends ? ' (ends)' : ''));
    return { status: agent.status, body: { message: agent.status === 200 ? 'on' : 'it went on' } };
  } });
  const posts = () => calls.filter(args => args.includes('POST')).length;
  return { reviews: make(), make, comments, calls, replies, posts, agent };
}
const request = { comment: 3, approve: true, text: '', host: 'claude' as const, id: 'one', at: 5 };

test('shows only images of the issue\'s own repository at a fixed commit', async () => {
  const bad = [picture('x', 'https://git.example.test/other/garden'), picture('x', 'http://git.example.test/rosa/garden'),
    picture('x').replaceAll(sha, 'main'), picture('../../../../x'), picture('%2e%2e%2fx'), picture('x').replaceAll('.png', '.svg'), '![x](nope)'].join('\n');
  assert.deepEqual(imagesIn(repo, bad), { images: [], missing: 7 });
  for (const small of [true, false]) {
    const { reviews, calls } = setup({ small });
    assert.deepEqual(await reviews.latest(repo, 9), { comment: 3, missing: 1, url: 'https://git.example.test/Rosa/garden/issues/9#issuecomment-3',
      images: [{ index: 0, label: '01-wide' }, { index: 1, label: '02-narrow' }] });
    assert.deepEqual(await reviews.image(repo, 9, 3, 1), { type: 'image/png', data: png });
    assert.ok(calls.some(args => args[5] === `repos/Rosa/garden/contents/9/02-narrow.png?ref=${sha}`));
    assert.ok(calls.every(args => args[3] === 'git.example.test'));
  }
});

test('a decision is posted before the agent goes on', async () => {
  const { reviews, comments, replies } = setup();
  assert.deepEqual(await reviews.review(repo, 9, request), { ok: true, message: 'Posted your approval on #9, and the agent goes on' });
  assert.match(comments[1].body, /^\*\*Mockups approved\*\*\n\nThis approves \[these mockups\]\(\S+#issuecomment-3\)\.\n\n<!-- dev-mods:mockups:3:[a-f0-9]{16} -->$/);
  assert.match(replies[0], /^I approved the mockups .* https:\/\/git\.example\.test\/c\nProceed\.$/);
  await assert.rejects(reviews.review(repo, 9, { ...request, approve: false, text: ' ' }), /Say what to change/);
  await reviews.review(repo, 9, { ...request, approve: false, text: 'Larger\r\ntype' });
  assert.match(comments[2].body, /^\*\*Changes to the mockups\*\*\n\nLarger\ntype\n\nThis is about/);
});

test('the owner\'s word that going on ends running work is passed on', async () => {
  const { reviews, replies } = setup();
  await reviews.review(repo, 9, { ...request, ends: true });
  assert.match(replies[0], / \(ends\)$/);
});

test('trying again does not post a second comment, also after a restart', async () => {
  const { reviews, make, replies, posts, agent } = setup({ status: 409 });
  const posted = { ok: true, message: 'Posted your approval on #9. The agent was not notified.' };
  assert.deepEqual(await reviews.review(repo, 9, request), posted);
  agent.canReply = false;
  assert.deepEqual(await make().review(repo, 9, request), posted);
  agent.canReply = true;
  agent.status = 200;
  assert.equal((await reviews.review(repo, 9, request)).ok, true);
  assert.deepEqual([posts(), replies.length], [1, 2]);
});

test('a decision needs no agent reply and survives a dashboard restart', async () => {
  for (const approve of [true, false]) {
    const { reviews, make, comments, posts, replies } = setup({ canReply: false });
    const decision = { ...request, approve, text: approve ? '' : 'Larger type' };
    const word = approve ? 'approval' : 'request for changes';
    const saved = { ok: true, message: `Posted your ${word} on #9. The agent was not notified.` };
    assert.deepEqual(await reviews.review(repo, 9, decision), saved);
    assert.match(comments[1].body, approve ? /Mockups approved/ : /Larger type/);
    assert.deepEqual(await make().review(repo, 9, decision), saved);
    assert.deepEqual([posts(), replies.length], [1, 0]);
  }
});

test('newer mockups stop a decision even when the agent cannot take a reply', async () => {
  const { reviews, comments, posts, replies } = setup({ canReply: false });
  comments.push({ ...comments[0], id: 4, created_at: new Date(4000).toISOString() });
  await assert.rejects(reviews.review(repo, 9, request), Outdated);
  await assert.rejects(reviews.image(repo, 9, 3, 0), Outdated);
  assert.deepEqual([posts(), replies.length], [0, 0]);
});
