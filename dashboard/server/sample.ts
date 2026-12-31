import { withWayOut } from './sessions.ts';
import { mergeStatus } from '../../plugins/gh-status/hooks/gh.ts';
import type { Pr, Run } from '../../plugins/gh-status/types/index.d.ts';
import { randomBytes } from 'node:crypto';
import { listed, readDrop, type ShareRequests } from './shares.ts';
import { readRecording, type VoiceRequests } from './voice.ts';
import { HEADER, RATE } from '../voice.ts';
import type { AgentWork, BatchIssueView, BatchView, Dropped, FinishedTask, HostModels, RemoteDevice, RepoSetup, RepoSnapshot, Session, SessionHost, ToolsState, TranscriptEntry, UsageState, VoiceState, WorkIssue } from '../types.ts';
import { analyzeSetup, type Baseline } from './setup.ts';
import { lanes, order, type Link } from './batchOrder.ts';
import { Refused } from './git.ts';
import type { RemoteRequests } from './remote.ts';
import { limitWait, startLimits, usageForStart } from '../startLimits.ts';
import type { Actions } from './http.ts';
import type { AgentRequests } from './starts.ts';
import type { TranscriptRequests } from './transcript.ts';
import type { Repo } from './repos.ts';

export const sampleRepos: Repo[] = [
  { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' },
  { folder: 'garden', host: 'github.com', owner: 'example', name: 'garden' },
  { folder: 'workbench', host: 'github.com', owner: 'example', name: 'workbench' },
];

export const samplePlanets = { garden: { style: 'sun' } };

/** Made-up files of each repository, compared with the real templates. */
function sampleFiles(folder: string, baseline: Baseline): Record<string, string> {
  const standard = {
    '.github/workflows/ci.yml': baseline.ci,
    '.github/workflows/merge.yml': baseline.merge,
    '.claude/workflow.toml': `default_merge = "${baseline.defaultMerge}"\n`,
    '.claude/settings.json': '{"enabledPlugins": {"py-flow@claude-mods": true}}',
    'AGENTS.md': 'Run `pr-flow paths <n>` first.\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'pyproject.toml': '[dependency-groups]\ndev = ["pytest", "pytest-xdist"]\n[tool.pytest.ini_options]\n',
    'uv.lock': '',
    'src/atlas/map.py': '',
  };
  if (folder === 'garden') {
    return { ...standard,
      '.github/workflows/ci.yml': 'name: CI\non:\n  pull_request:\n    paths: ["src/**"]\njobs:\n  check:\n    runs-on: ubuntu-latest\n',
      '.claude/workflow.toml': `default_merge = "auto"\n[test]\nlocal_only = ["-m", "local_only"]\n`
        + '[[check.commands]]\nname = "web"\ncommand = ["npm", "test"]\n[visible]\npaths = ["web/"]\n',
      'package.json': '{"devDependencies": {"vitest": "^4.0.0"}}',
      'package-lock.json': '',
      'web/src/main.ts': '',
    };
  }
  if (folder === 'workbench') {
    return {
      Jenkinsfile: "pipeline {\n  agent { label 'linux' }\n  triggers { pollSCM('H/5 * * * *') }\n}\n",
      'requirements.txt': '',
      'tools/label.py': '',
    };
  }
  return standard;
}

export function sampleSetup(repo: Repo, baseline: Baseline): RepoSetup {
  const contents = sampleFiles(repo.folder, baseline);
  return analyzeSetup(repo, { paths: Object.keys(contents), read: path => contents[path] }, baseline,
    { branch: 'main', revision: 'a1b2c3d' });
}

export const sampleBudgets = { 'github.com': { core: { remaining: 4250, limit: 5000, reset: 0 } } };

/** A batch with an issue in every state. */
export function sampleBatch(now: number, usage = sampleUsage(now)): BatchView {
  const { hold } = usageForStart(usage.limits.find(tool => tool.id === 'claude'), startLimits(), now);
  const ago = (minutes: number) => now - minutes * 60000;
  const issue = (number: number, title: string, lane: number, more: Pick<BatchIssueView, 'state' | 'status' | 'reason'> & Partial<BatchIssueView>):
    BatchIssueView => ({ number, title, lane, after: [], at: ago(90), ...more });
  return { id: 'sample', folder: 'garden', host: 'claude', at: ago(95), issues: [
    issue(19, 'Mark seeds for next spring', 0, { state: 'waiting', status: 'waiting', hold, reason: hold ? limitWait(hold) : 'starts next' }),
    issue(7, 'Import the seed list', 0, { state: 'started', status: 'running', reason: 'Claude is working', pr: 10 }),
    issue(11, 'Turn the compost', 0, { state: 'merged', status: 'done', reason: 'merged', pr: 12 }),
    issue(15, 'Share a garden by link', 0, { state: 'failed', status: 'asks', at: ago(94),
      reason: 'did not start: Workspace not trusted. Run claude there once.', ask: { kind: 'failed', since: ago(94) } }),
    issue(4, 'Export the planting calendar', 1, { after: [{ number: 11, why: 'link' }], state: 'started', status: 'asks', at: ago(14),
      reason: 'its agent stopped without a pull request', ask: { kind: 'stopped', since: ago(9), elsewhere: true } }),
    issue(17, 'Sort the seed list', 1, { after: [{ number: 7, why: 'files', files: ['src/garden/seeds.py'] }], state: 'waiting',
      status: 'waiting', reason: 'waits for #7', at: undefined }),
    issue(18, 'Plan the whole season', 2, { after: [{ number: 4, why: 'part' }], state: 'waiting', status: 'waiting',
      reason: 'waits for #4', at: undefined }),
  ] };
}

const sampleLinks: Record<string, Map<number, Link[]>> = {
  atlas: new Map([[16, [{ number: 2, open: true, why: 'link' }]]]),
};

/** Made-up pages of each repository, with times relative to `now`. */
export function sampleSnapshot(now: number): RepoSnapshot[] {
  const at = (minutes: number) => new Date(now - minutes * 60000).toISOString();
  const url = (repo: Repo, path: string) => `https://github.com/${repo.owner}/${repo.name}/${path}`;
  const run = (repo: Repo, id: number, branch: string, state: Run['state'], minutes: number): Run => ({
    id, workflow: 'Tests', title: 'Tests', branch, state, createdAt: at(minutes + 2), startedAt: at(minutes + 2),
    updatedAt: at(minutes), status: state === 'pending' ? 'in_progress' : 'completed', url: url(repo, `actions/runs/${id}`),
  });
  const pr = (repo: Repo, number: number, title: string, branch: string, minutes: number, more: Partial<Pr> = {}) => {
    const row: Pr = { number, title, branch, updatedAt: at(minutes), head: `sample-${number}`, author: 'sample',
      base: 'main', isDraft: false, url: url(repo, `pull/${number}`), review: '', checks: 'pass', fork: false, failures: [],
      conflicts: false, behind: false, mergeState: 'CLEAN', closes: [], labels: ['merge:auto'], ...more };
    return { ...row, merge: mergeStatus(row) };
  };
  const issue = (repo: Repo, number: number, title: string, labels: string[], minutes: number,
    more: Partial<WorkIssue> = {}): WorkIssue => ({ number, title, labels, updatedAt: at(minutes), createdAt: at(minutes),
    url: url(repo, `issues/${number}`), assignees: [], milestone: '', status: '', inWork: false, notes: [], ...more });
  const done = (repo: Repo, number: number, title: string, minutes: number, pr?: true): FinishedTask => ({ number, title, at: now - minutes * 60000,
    url: url(repo, `${pr ? 'pull' : 'issues'}/${number}`), ...pr && { pr } });
  const page = (repo: Repo, more: Partial<RepoSnapshot>): RepoSnapshot => ({ ...repo, branch: 'main',
    defaultBranch: 'main', viewer: 'sample', ahead: 0, behind: 0, dirty: 0, branches: ['main'], fetchedAt: now, stale: false, ...more });
  const [atlas, garden, workbench] = sampleRepos;
  return [
    page(atlas, {
      flights: {
        branches: [
          { name: 'issue/2-coastline', issue: 2, files: ['src/atlas/map.py', 'tests/test_map.py'] },
          { name: 'issue/12-map-export', issue: 12, files: ['src/atlas/map.py'] },
        ],
        shared: [{ path: 'src/atlas/map.py', branches: ['issue/2-coastline', 'issue/12-map-export'] }],
        conflicts: [{ branches: ['issue/2-coastline', 'issue/12-map-export'], files: ['src/atlas/map.py'], since: now - 60000 }],
        landed: [{ name: 'issue/5-legend', head: 'sample-5', base: 'main', pr: 9, local: false,
          conflicts: [{ branches: ['main', 'issue/5-legend'], files: ['src/atlas/map.py'], since: now - 3600000 }] }],
      },
      runs: [run(atlas, 1, 'main', 'fail', 180)],
      prs: [pr(atlas, 3, 'Draw the coastline', 'issue/2-coastline', 200, { mergeState: 'DIRTY', conflicts: true })],
      conflictFixes: [{ pr: 3, head: 'sample-3', issue: 2, stage: 'fixing', attempts: 1, limit: 5, host: 'codex' }],
      issues: [issue(atlas, 2, 'Draw the coastline', ['model:balanced'], 200, { inWork: true, notes: ['PR #3'] }),
        issue(atlas, 16, 'Add a scale to the map', ['model:balanced'], 60, {
          overlaps: [{ path: 'src/atlas/map.py', branches: ['issue/2-coastline', 'issue/12-map-export'] }], blockers: [{ number: 2, why: 'link' }],
        })],
      finished: [done(atlas, 5, 'Add a legend', 60)],
    }),
    page(garden, {
      ahead: 1, dirty: 3,
      ciFixes: [{ pr: 10, head: 'sample-10', issue: 7, stage: 'fixing', attempts: 1, limit: 2, workflow: 'Tests', host: 'claude' }],
      keeping: { held: [{ branch: 'issue/7-seed-list', pr: 10, reason: 'uncommitted changes in .claude/worktrees/7' }],
        pull: [{ branch: 'issue/13-frost-dates', pr: 14 }] },
      activity: [
        { v: 1, at: now - 8 * 60000, kind: 'held', via: 'update', branch: 'issue/7-seed-list', pr: 10,
          error: 'uncommitted changes in .claude/worktrees/7' },
        { v: 1, at: now - 9 * 60000, kind: 'agent-stop', via: 'complete', issue: 11, host: 'claude' },
        { v: 1, at: now - 12 * 60000, kind: 'update', via: 'github', branch: 'issue/13-frost-dates', pr: 14, commit: '5e1f0c2a9b' },
        { v: 1, at: now - 14 * 60000, kind: 'merge', via: 'merge-ready', branch: 'issue/11-compost', pr: 12, commit: 'a41c7d93e0' },
        { v: 1, at: now - 40 * 60000, kind: 'update', via: 'worktree', branch: 'issue/6-watering', pr: 8, commit: '07bb3e6f1d' },
      ],
      runs: [run(garden, 2, 'issue/7-seed-list', 'pending', 2), run(garden, 3, 'main', 'pass', 1440)],
      prs: [
        pr(garden, 8, 'Add the watering schedule', 'issue/6-watering', 30, { labels: ['merge:manual'] }),
        pr(garden, 14, 'Show the frost dates', 'issue/13-frost-dates', 50, { checks: 'pending' }),
        pr(garden, 10, 'Import the seed list', 'issue/7-seed-list', 2,
          { isDraft: true, checks: 'fail', failures: ['Tests'] }),
      ],
      issues: [
        issue(garden, 4, 'Export the planting calendar', ['model:balanced', 'merge:manual'], 4000,
          { milestone: 'Spring', notes: [], coding: { tier: 'balanced', plan: 'planned' } }),
        issue(garden, 7, 'Import the seed list', ['model:balanced', 'merge:auto'], 2, { inWork: true, notes: ['PR #10'] }),
        issue(garden, 9, 'Fix the season picker on small screens', ['merge:auto'], 3000),
        issue(garden, 15, 'Share a garden by link', ['merge:auto'], 2900),
        issue(garden, 17, 'Sort the seed list', ['model:balanced', 'merge:auto'], 2800),
        issue(garden, 18, 'Plan the whole season', ['model:balanced', 'merge:auto'], 2700),
        issue(garden, 19, 'Mark seeds for next spring', ['merge:auto'], 60),
      ],
      batch: sampleBatch(now),
      finished: [done(garden, 11, 'Turn the compost', 14), done(garden, 5, 'Mark the beds', 20), done(garden, 2, 'Tidy the labels', 1500, true)],
    }),
    page(workbench, {
      dirty: 2,
      runs: [run(workbench, 4, 'main', 'pass', 5)],
      prs: [],
      issues: [issue(workbench, 5, 'Label the drawer fronts', ['model:balanced'], 60, { inWork: true, notes: ['branch issue/5-labels'] }),
        issue(workbench, 6, 'Cut the back panel', ['model:balanced', 'enhancement'], 300),
        issue(workbench, 7, 'Fit the back panel', ['model:balanced', 'enhancement'], 290, { blockers: [{ number: 6, why: 'link' }] })],
      finished: [],
    }),
  ];
}

/** Sample mode never runs gh. */
export const sampleActions: Actions = {
  merge: async () => ({ merged: false, message: 'Sample data: nothing merged' }),
  mergeReady: async () => ({ message: 'Sample data: nothing merged' }),
  batch: async (repo, request) => {
    if (!request) return { message: 'Sample data: nothing stopped' };
    if ('id' in request) return { message: 'defer' in request ? 'Sample data: nothing deferred' : 'Sample data: nothing stopped' };
    const picked = (repo.issues ?? []).filter(issue => request.numbers.includes(issue.number))
      .map(({ number, title }) => ({ number, title, text: title }));
    const { issues, warnings, add } = order(picked, sampleLinks[repo.folder] ?? new Map(), []);
    const lane = lanes(issues);
    return request.preview ? { issues: issues.map(issue => ({ ...issue, lane: lane.get(issue.number)! })), warnings, add }
      : { message: 'Sample data: nothing started' };
  },
  search: async (repo, query) => {
    const words = query.toLowerCase().split(/\s+/);
    return (repo.issues ?? []).filter(issue => words.every(word => issue.title.toLowerCase().includes(word)));
  },
  changes: async repo => repo.folder === 'garden' ? { head: 'sample-head', ahead: 1, behind: 0, more: 0, files: [
    { path: 'web/src/calendar.ts', state: 'modified', secret: false, truncated: false, binary: false,
      diff: '@@ -3,3 +3,3 @@\n const beds = 4;\n-const weeks = 2;\n+const weeks = 4;\n' },
    { path: 'notes/seeds.md', state: 'untracked', secret: false, truncated: false, binary: false,
      diff: '+# Seeds to order\n+- beans' },
    { path: '.env', state: 'untracked', secret: true, truncated: false, binary: false, diff: '+WEATHER_KEY=made-up' },
  ] } : { head: 'sample-head', ahead: 0, behind: 0, more: 0, files: [] },
  commit: async () => ({ ok: false, message: 'Sample data: nothing committed' }),
  push: async () => ({ ok: false, message: 'Sample data: nothing pushed' }),
  cleanupPlan: async repo => ({ items: repo.folder === 'garden' ? [
    { id: 'sample-session', action: 'remove', session: { short: '0a1b2c3d', name: 'garden-4' } },
    { id: 'sample-issue', action: 'remove', branch: 'issue/3-frost-dates', issue: true, worktree: '.claude/worktrees/3',
      pr: { number: 5, url: 'https://github.com/example/garden/pull/5' } },
    { id: 'sample-topic', action: 'remove', branch: 'tidy-labels',
      pr: { number: 2, url: 'https://github.com/example/garden/pull/2' } },
    { id: 'sample-kept', action: 'keep', branch: 'issue/6-watering', issue: true, reason: 'an agent is running',
      pr: { number: 8, url: 'https://github.com/example/garden/pull/8' } },
  ] : [] }),
  cleanupRun: async () => ({ lines: ['Sample data: nothing removed'] }),
  mockups: async () => ({ comment: 1, url: 'https://github.com/example/garden/issues/9#issuecomment-1', missing: 0,
    images: [{ index: 0, label: 'Season picker, wide' }, { index: 1, label: 'Season picker, narrow' }] }),
  mockupImage: async (_repo, _number, _comment, index) => ({ type: 'image/svg+xml', data: Buffer.from(sampleBoard(index ? 360 : 900)).toString('base64') }),
  reviewMockups: async () => ({ ok: true, message: 'Sample data: nothing posted' }),
};

const sampleBoard = (width: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="420" font-family="sans-serif" font-size="16">
  <rect width="100%" height="100%" fill="#f4f1ea"/><text x="24" y="44" font-size="22" fill="#2d3a2e">Garden</text>
  ${['Spring', 'Summer', 'Autumn', 'Winter'].map((name, i) => {
    const [x, y] = width > 600 ? [24 + i * 215, 80] : [24, 80 + i * 60];
    return `<rect x="${x}" y="${y}" width="${width > 600 ? 200 : width - 48}" height="44" rx="8" fill="${i ? '#fff' : '#3f7d4e'}" stroke="#3f7d4e"/>
  <text x="${x + 16}" y="${y + 28}" fill="${i ? '#2d3a2e' : '#fff'}">${name}</text>`;
  }).join('')}</svg>`;

/** Sample mode starts, opens and stops nothing. */
export const sampleAgents: AgentRequests = {
  start: async () => ({ status: 200, body: { message: 'Sample data: nothing started' } }),
  startSession: async () => ({ status: 200, body: { message: 'Sample data: nothing started' } }),
  act: async () => ({ status: 200, body: { message: 'Sample data: nothing opened or stopped' } }),
  answer: async () => ({ status: 200, body: { message: 'Sample data: nothing answered' } }),
  reply: async () => ({ status: 200, body: { message: 'Sample data: nothing sent' } }),
};

/** Made-up answers of the CLIs, with levels that differ per model. */
export const sampleModels: Record<SessionHost, HostModels> = {
  claude: { options: [
    { id: 'opus', name: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'sonnet', name: 'Sonnet', efforts: ['low', 'medium', 'high'] },
    { id: 'haiku', name: 'Haiku', efforts: ['low', 'medium'] },
  ] },
  codex: { options: [
    { id: 'gpt-sample', name: 'GPT Sample', efforts: ['low', 'medium', 'high', 'ultra'] },
    { id: 'gpt-sample-mini', name: 'GPT Sample mini', efforts: ['low', 'medium'] },
  ] },
};

/** Dictation as if it were set up, so that a preview shows its button. The recording is only checked. */
export const sampleVoiceState: VoiceState = { ready: true, platform: process.platform, whisper: 'found', model: 'found', name: 'ggml-base.en.bin' };
export const sampleVoice: VoiceRequests = {
  transcribe: async body => {
    const seconds = ((await readRecording(body)).length - HEADER) / 2 / RATE;
    return { text: `Sample data: ${seconds.toFixed(1)} s of sound, not written down.` };
  },
};

/** Made-up phones and a code that pairs nothing. No second listener opens and Tailscale never runs. */
export function sampleRemote(now = Date.now()): RemoteRequests {
  let devices: RemoteDevice[] = [
    { id: '1'.repeat(16), name: 'iPhone', added: now - 9 * 86_400_000, used: now - 20_000, connected: true },
    { id: '2'.repeat(16), name: 'Old Android phone', added: now - 60 * 86_400_000, used: now - 31 * 86_400_000, connected: false },
  ];
  let expires = 0;
  return {
    state: () => ({ mode: 'on', address: 'https://desk.example.ts.net/', devices, ...expires > Date.now() && { pairing: { expires } } }),
    pair: async () => {
      expires = Date.now() + 10 * 60_000;
      return { code: 'SAMP-1E00', link: 'https://desk.example.ts.net/pair#SAMP-1E00', expires };
    },
    remove: async id => { devices = devices.filter(device => device.id !== id); },
    turnOn: async () => { throw new Refused('The running dashboard shows sample data, so phone access stays off. Stop it first.'); },
  };
}

let sampleItem = 1;
/** Reads and checks a drop as the real one does, and keeps nothing. */
export const sampleShares: ShareRequests = {
  add: async body => {
    let done: Dropped | undefined;
    await readDrop(body, async ({ share, items }) => {
      done = { share: share ?? randomBytes(8).toString('hex'), items: listed(items, sampleItem) };
      sampleItem += items.length;
      return async () => ({ write: async () => {}, close: async () => {} });
    });
    return done!;
  },
  remove: async () => {},
};

export function sampleSessions(now = Date.now()): Session[] {
  return madeUpSessions(now).map(session => ({ ...session, actions: withWayOut(session.actions ?? []) }));
}

function madeUpSessions(now: number): Session[] {
  const ago = (minutes: number) => now - minutes * 60000;
  const reviewer = (minutes: number): AgentWork =>
    ({ id: 'sample-review', kind: 'subagent', type: 'py-flow:reviewer', description: 'Review the branch', state: 'running', startedAt: ago(minutes) });
  const waiting = (state: 'running' | 'stalled', work: AgentWork[], more?: number): Pick<Session, 'work' | 'waits'> =>
    ({ work, waits: { state, on: work[0], more, since: state === 'running' ? work[0].startedAt : work[0].endedAt } });
  // One agent starts waiting every other half minute, so a notification can be seen.
  const turn = Math.floor(now / 30000);
  const asks = turn % 2 === 1;
  return [
    { host: 'claude', id: 'sample-1', state: 'waiting', group: 'needs-input', last: 'waiting', at: ago(2),
      notification: 'elicitation_dialog', repo: 'atlas', issue: 12, worktree: '12', branch: 'issue/12-map-export', limited: false,
      actions: ['terminal', 'stop', 'transcript'],
      asks: [{ id: 'sample-question', at: ago(2), kind: 'question', questions: [
        { id: 'format', header: 'Format', question: 'Which format should the map export use?', multi: false, other: true, options: [
          { label: 'PNG (recommended)', description: 'Opens everywhere, but does not scale.' },
          { label: 'SVG', description: 'Scales to any size. Some viewers show the labels in another font.' }] },
        { id: 'layers', header: 'Layers', question: 'Which layers should be on by default?', multi: true, other: true, options: [
          { label: 'Coastline' }, { label: 'Rivers' }, { label: 'Place names' }] }] }] },
    { host: 'claude', id: 'sample-2', state: 'finished', group: 'needs-input', phase: 'idle', resume: true, last: 'finished', at: ago(9),
      repo: 'garden', issue: 4, branch: 'main', limited: false, actions: ['terminal', 'stop'], replies: true,
      message: 'The export works for one bed. Two things are left:\n\n1. Beds without a sowing date\n2. The print layout\n\nI would leave out beds without a date. Shall I go on?',
      waits: { state: 'none', since: ago(9) },
      idleSince: ago(52), cache: { expiresAt: now + 8 * 60000, warnedAt: ago(2), expired: false } },
    { host: 'codex', id: 'sample-3', state: 'finished', group: 'review', last: 'finished', at: ago(24),
      repo: 'workbench', issue: 7, worktree: '7', branch: 'issue/7-faster-search', phase: 'unknown', limited: true, waits: { state: 'unknown', since: ago(24) }, actions: ['transcript', 'dismiss'] },
    { host: 'claude', id: 'sample-4', state: 'working', group: 'working', last: 'finished', at: ago(4), ...waiting('running', [reviewer(4)]),
      repo: 'atlas', issue: 15, worktree: '15', branch: 'issue/15-tile-cache', phase: 'code-review', limited: false, actions: ['transcript'] },
    // A New session that filed #5 and started work from the main checkout.
    { host: 'codex', id: 'sample-7', state: 'working', group: 'working', last: 'working', at: ago(3),
      name: 'workbench: File an issue for drawer labels and start work', title: 'File an issue for drawer labels and start work', branch: 'main',
      work: [{ id: 'sample-plan', kind: 'subagent', type: 'plan_check', state: 'running', startedAt: ago(2) }],
      repo: 'workbench', issue: 5, phase: 'plan-review', limited: false, actions: ['terminal', 'stop', 'transcript'] },
    { host: 'claude', id: 'sample-8', state: 'finished', group: 'needs-input', phase: 'mockups', last: 'finished', at: ago(10),
      repo: 'garden', issue: 9, limited: false, mockupsUrl: 'https://github.com/example/garden/issues/9#issuecomment-1',
      actions: ['terminal', 'stop'], replies: true, message: 'The mockups of the season picker are on the issue. Please approve them or tell me what to change.', idleSince: ago(75), cache: { expiresAt: ago(15), warnedAt: ago(25), expired: true, context: 143_000 } },
    // Another pull request merged first, so this one's agent takes it in.
    { host: 'codex', id: 'sample-9', state: 'working', group: 'working', phase: 'fixing-conflict', last: 'working', at: ago(5),
      repo: 'atlas', issue: 2, pr: 3, limited: false, actions: ['terminal', 'stop'] },
    // A terminal has this one, so the dashboard left it running.
    { host: 'codex', id: 'sample-12', state: 'working', group: 'completed', phase: 'pr-closed', last: 'working', at: ago(20),
      name: 'garden-5', repo: 'garden', issue: 5, terminal: true, closedPr: { number: 6, merged: true, branch: 'issue/5-x' },
      limited: false, actions: ['terminal'] },
    { host: 'claude', id: 'sample-10', state: 'finished', group: 'completed', phase: 'done', last: 'finished', at: ago(60),
      repo: 'garden', issue: 2, limited: false, actions: ['terminal', 'stop'] },
    // It was complete, so the dashboard stopped it. Its issue is finished, so it leaves the page a day after its end, or once the owner clears it.
    { host: 'claude', id: 'sample-16', state: 'ended', group: 'completed', last: 'ended', at: ago(9),
      name: 'garden-11', repo: 'garden', issue: 11, limited: false, actions: ['terminal', 'transcript'],
      replies: true, message: 'The reminder to turn the compost is merged. It shows on the calendar every two weeks.' },
    // Both were started without an issue, the second one without a prompt.
    { host: 'claude', id: 'sample-14', state: 'finished', group: 'review', phase: 'idle', last: 'finished', at: ago(6), name: 'atlas: The legend covers small islands. Turn this into an issue.',
      title: 'The legend covers small islands. Turn this into an issue.', repo: 'atlas', branch: 'main', limited: false, actions: ['terminal', 'stop', 'transcript'],
      replies: true, message: 'I filed your feedback as #19 and left it in the backlog.', waits: { state: 'none', since: ago(6) }, idleSince: ago(6) },
    { host: 'codex', id: 'sample-15', state: 'finished', group: 'review', phase: 'idle', last: 'finished', at: ago(1), name: 'garden: New session',
      title: 'New session', blank: true, repo: 'garden', branch: 'main', limited: false, actions: ['stop'], replies: true },
    // Its turn is over, but two of its subagents are not. One has gone quiet.
    { host: 'claude', id: 'sample-13', state: 'working', group: 'working', last: 'finished', at: ago(21), name: 'atlas-18',
      repo: 'atlas', issue: 18, worktree: '18', branch: 'issue/18-legend-for-the-map', limited: false, actions: ['terminal', 'stop', 'transcript'], replies: true,
      message: 'I started two searches and go on when both are back.', ...waiting('running', [
        { id: 'sample-a', kind: 'subagent', type: 'Explore', description: 'Find every place that draws a symbol', state: 'running', startedAt: ago(26), quietSince: ago(17) },
        { id: 'sample-b', kind: 'subagent', type: 'general-purpose', description: 'Compare the symbols with the style guide', state: 'running', startedAt: ago(23) },
        { id: 'sample-c', kind: 'subagent', type: 'py-flow:researcher', description: 'Look up legend conventions', state: 'finished', startedAt: ago(26), endedAt: ago(22) }], 1) },
    { host: 'claude', id: 'sample-14', state: 'working', group: 'working', last: 'finished', at: ago(12), name: 'workbench-8',
      repo: 'workbench', issue: 8, worktree: '8', branch: 'issue/8-nightly-import', limited: false, actions: ['terminal', 'stop', 'transcript'],
      ...waiting('running', [{ id: 'sample-d', kind: 'command', description: 'Run the full test suite', state: 'running', startedAt: ago(12) }]) },
    // Its pull request merged, and the next step is the owner's.
    { host: 'claude', id: 'sample-17', state: 'finished', group: 'needs-input', phase: 'blocked', last: 'finished', at: ago(17), name: 'atlas-20',
      repo: 'atlas', issue: 20, branch: 'issue/20-publish-the-map', limited: false, actions: ['terminal', 'stop', 'transcript', 'dismiss'],
      replies: true, message: 'The pull request is merged, but the map is not online yet. Please run ./publish.sh on the server and tell me when it is done. Then I check the page.',
      waits: { state: 'none', since: ago(17) }, idleSince: ago(17) },
    // Its reviewer ended, and it never went on.
    { host: 'claude', id: 'sample-15', state: 'finished', group: 'needs-input', phase: 'stalled', last: 'finished', at: ago(31), name: 'workbench-9',
      repo: 'workbench', issue: 9, worktree: '9', branch: 'issue/9-undo-in-the-editor', limited: false, actions: ['terminal', 'stop', 'transcript'],
      replies: true, message: 'The review runs. I fix what it finds and open the pull request.',
      ...waiting('stalled', [{ ...reviewer(30), state: 'failed', endedAt: ago(14) }]) },
    { host: 'claude', id: 'sample-11', state: 'working', group: 'working', phase: 'fixing-ci', last: 'working', at: ago(2),
      name: 'garden-7', repo: 'garden', issue: 7, limited: false, actions: ['terminal', 'stop'] },
    { host: 'claude', id: 'sample-5', state: 'ended', group: 'completed', last: 'ended', at: ago(190),
      folder: 'notes', limited: false, actions: ['terminal', 'transcript'] },
    { host: 'claude', id: 'sample-6', state: asks ? 'waiting' : 'working', group: asks ? 'needs-input' : 'working',
      last: asks ? 'waiting' : 'working', at: asks ? turn * 30000 : ago(4), notification: asks ? 'permission_prompt' : undefined,
      repo: 'garden', issue: 7, worktree: '7', branch: 'issue/7-seed-list', limited: false,
      actions: ['terminal', 'stop', 'transcript'],
      ...asks && { asks: [{ id: `sample-permission-${turn}`, at: turn * 30000, kind: 'permission' as const, tool: 'Bash',
        text: 'npm run import -- --file seeds.csv', reason: 'Import the seed list' }] } },
  ];
}

type SampleEntry = TranscriptEntry extends infer Entry ? Entry extends unknown ? Omit<Entry, 'key' | 'at'> : never : never;
const sampleCall = (call: string, tool: string, about: string, answer?: string, failed = false, text = about): SampleEntry[] =>
  [{ kind: 'call', call, tool, about, text }, ...answer === undefined ? [] : [{ kind: 'result' as const, call, failed, text: answer }]];
const sampleTalk: SampleEntry[] = [
  { kind: 'owner', text: '/py-flow:issue-work #12' },
  { kind: 'agent', text: 'I read the issue. The export needs a renderer without a window, so I look at how the map is drawn now.' },
  ...sampleCall('a', 'Read', 'src/atlas/map.py', 'def draw_map(canvas, layers):\n    for layer in layers:\n        layer.draw(canvas)'),
  ...sampleCall('b', 'Grep', 'draw_symbol', 'src/atlas/map.py\nsrc/atlas/legend.py'),
  { kind: 'agent', text: 'Drawing and layout are separate already. I add the export beside them:\n\n1. A renderer that draws to an image\n2. A command that names the size' },
  ...sampleCall('c', 'Edit', 'src/atlas/export.py', 'The file was updated.', false, 'file_path: src/atlas/export.py\nold_string: width = int(scale * 100)\nnew_string: width = round(scale * 100)'),
  { kind: 'agent', text: 'Now the tests of the export.' },
  ...sampleCall('d', 'Bash', 'uv run pytest tests/test_export.py', 'FAILED test_export.py::test_scale\n  assert 199 == 200\n1 failed, 6 passed in 2.31s', true),
  { kind: 'agent', text: 'The width is rounded down. I round it like the preview does.' },
  ...sampleCall('e', 'Bash', 'uv run pytest tests/test_export.py', '7 passed in 2.28s'),
  { kind: 'note', text: 'Agent "Look up export formats" finished' },
];

/** Made-up transcripts. One of a working agent gets a call every few seconds, and its answer after that. */
export const sampleTranscripts: TranscriptRequests = (host, id, count) => {
  const session = sampleSessions().find(item => item.host === host && item.id === id);
  if (!session?.actions?.includes('transcript')) return;
  const start = Date.now();
  let calls = 0, open: string | undefined, due = 0;
  const later = (entry: SampleEntry): TranscriptEntry => ({ key: `${entry.kind}-${calls}`, at: Date.now(), ...entry });
  return async () => {
    if (!due) {
      due = Date.now() + 4000;
      const entries = sampleTalk.map((entry, index) => ({ key: String(index), at: start - (sampleTalk.length - index) * 40_000, ...entry }));
      return { reset: true, entries: entries.slice(-count), ...entries.length > count && { earlier: true } };
    }
    if (session.group !== 'working' || Date.now() < due) return;
    due = Date.now() + 4000;
    if (open) {
      const answer = later({ kind: 'result', call: open, failed: false, text: 'ok' });
      open = undefined;
      return { entries: [answer] };
    }
    open = `more-${++calls}`;
    return { entries: [later({ kind: 'agent', text: `Next is part ${calls}.` }), later({ kind: 'call', call: open, tool: 'Read', about: `src/atlas/part${calls}.py`, text: `src/atlas/part${calls}.py` })] };
  };
};

/** Made-up tools: one current, one that failed and one behind main. */
export function sampleTools(now = Date.now()): ToolsState {
  const hours = (count: number) => now - count * 3600_000;
  const run = { v: 1 as const, at: hours(2), trigger: 'daily' as const, full: true };
  const failure = { ...run, tool: 'codex' as const, ok: false, before: '0.89.0', after: '0.89.0',
    error: 'the update needs elevated rights; run `winget upgrade --id OpenAI.Codex` yourself' };
  return {
    nextRun: now + 22 * 3600_000,
    own: { last: { v: 1, at: hours(26), trigger: 'manual', tool: 'dev-mods', full: true, ok: true, before: '4c1d9e2', after: '8a70b35' } },
    rows: [
      { id: 'claude', name: 'Claude Code', state: 'on', version: '2.4.0', install: 'native',
        last: { ...run, tool: 'claude', ok: true, before: '2.3.9', after: '2.4.0' }, plugins: { state: 'match' } },
      { id: 'codex', name: 'Codex CLI', state: 'on', version: '0.89.0', install: 'winget',
        last: failure, failure, plugins: { state: 'differs', detail: 'py-flow 0.25.0, main has 0.26.0' } },
      { id: 'antigravity', name: 'Antigravity CLI', state: 'missing', plugins: { state: 'unknown' } },
    ],
  };
}

/** Made-up limits: a reading older than its reset, two full tools and one that is not installed. */
export function sampleUsage(now = Date.now()): UsageState {
  const minutes = (count: number) => now + count * 60_000;
  return {
    limits: [
      { id: 'claude', name: 'Claude Code', state: 'ok', windows: [
        { id: 'five_hour', label: '5-hour', minutes: 300, remaining: 14, resetsAt: minutes(75), readAt: minutes(-3) },
        { id: 'seven_day', label: 'Weekly', minutes: 10080, remaining: 71, resetsAt: minutes(3 * 1440), readAt: minutes(-3) },
      ] },
      { id: 'codex', name: 'Codex CLI', state: 'ok', windows: [
        { id: 'codex-primary', label: '5-hour', minutes: 300, remaining: 100, resetsAt: minutes(-2), readAt: minutes(-3),
          resetSinceReading: true },
        { id: 'codex-secondary', label: 'Weekly', minutes: 10080, remaining: 42, resetsAt: minutes(2 * 1440), readAt: minutes(-3) },
      ] },
      { id: 'antigravity', name: 'Antigravity CLI', state: 'missing', windows: [] },
    ],
    tokensAt: minutes(-6),
    tokens: [
      { folder: 'atlas', issues: [
        { issue: '12', claude: { input: 12_300_000, output: 400_000 }, codex: { input: 2_100_000, output: 90_000 } },
        { issue: '14', claude: { input: 3_800_000, output: 120_000 } },
      ] },
      { folder: 'garden', issues: [{ issue: '7', codex: { input: 640_000, output: 18_000 } }] },
    ],
  };
}

export const sampleUpdate = async () => ({ status: 200, message: 'Sample data: nothing updated' });
