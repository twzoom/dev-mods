import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readToml, readYaml } from '../server/formats.ts';
import { analyzeSetup, loadBaseline, readSetup, type Files } from '../server/setup.ts';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import type { Repo, RepoSetup } from '../types.ts';

const checkout = fileURLToPath(new URL('../../', import.meta.url));
const baseline = await loadBaseline(checkout);
const template = (path: string) => readFile(new URL(`../../plugins/py-flow/${path}`, import.meta.url), 'utf8');
const repo: Repo = { folder: 'repo', host: 'github.com', owner: 'example', name: 'repo' };
const extra = { branch: 'main', revision: 'a' };

const files = (contents: Record<string, string>): Files =>
  ({ paths: Object.keys(contents), read: path => contents[path] });
const differing = (setup: RepoSetup) =>
  setup.sections.flatMap(section => section.items.filter(item => item.differs).map(item => item.label));
const value = (setup: RepoSetup, label: string) =>
  setup.sections.flatMap(section => section.items).find(item => item.label === label);

async function standard(): Promise<Record<string, string>> {
  return {
    '.github/workflows/ci.yml': await template('templates/ci.yml'),
    '.github/workflows/merge.yml': await template('templates/merge.yml'),
    '.claude/workflow.toml': await template('scripts/workflow.starter.toml'),
    '.claude/settings.json': '{"enabledPlugins": {"py-flow@claude-mods": true}}',
    'AGENTS.md': await template('templates/AGENTS.template.md'),
    'CLAUDE.md': await template('templates/CLAUDE.template.md'),
    'pyproject.toml': `[project]\nname = "x"\n[dependency-groups]\ndev = [\n  "pytest>=8", # tests\n  "pytest-xdist",\n]\n`
      + await template('templates/pyproject-tools.toml'),
    'uv.lock': '',
    'src/x/main.py': '',
  };
}

test('standard py-flow repo has no differences', async () => {
  const setup = analyzeSetup(repo, files(await standard()), baseline, extra);
  assert.deepEqual(differing(setup), []);
  assert.equal(setup.differences, 0);
  assert.deepEqual(setup.sections.map(section => section.title), ['Hosting', 'CI', 'Tests', 'Workflow', 'Tooling']);
  assert.equal(value(setup, 'Host')!.value, 'github.com');
  assert.deepEqual(value(setup, 'Workflow CI')!.details, ['runs on ubuntu-latest', 'every PR']);
});

test('line endings do not count', async () => {
  const contents = await standard();
  for (const path of Object.keys(contents)) contents[path] = contents[path].replace(/\r?\n/g, '\r\n');
  assert.deepEqual(differing(analyzeSetup(repo, files(contents), baseline, extra)), []);
});

test('plugins turned on for the user count', async () => {
  const contents = await standard();
  delete contents['.claude/settings.json'];
  const user = { ...extra, user: '{"enabledPlugins": {"py-flow@claude-mods": true}}' };
  assert.deepEqual(differing(analyzeSetup(repo, files(contents), baseline, user)), []);
  assert.deepEqual(differing(analyzeSetup(repo, files(contents), baseline, extra)), ['Plugins turned on']);
  const off = { ...user, local: '{"enabledPlugins": {"py-flow@claude-mods": false}}' };
  assert.deepEqual(differing(analyzeSetup(repo, files(contents), baseline, off)), ['Plugins turned on']);
});

test('uv dev-dependencies count', async () => {
  const contents = await standard();
  contents['pyproject.toml'] = '[tool.uv]\ndev-dependencies = ["pytest", "pytest-xdist"]\n';
  assert.deepEqual(differing(analyzeSetup(repo, files(contents), baseline, extra)), []);
});

test('jenkins on an enterprise remote', () => {
  const setup = analyzeSetup({ ...repo, host: 'github.example.com' }, files({
    Jenkinsfile: "pipeline {\n  agent { label 'linux' }\n  triggers { cron('H * * * *') }\n}\n",
    'src/Main.java': '', 'pom.xml': '',
  }), baseline, extra);
  assert.equal(value(setup, 'Host')!.value, 'GitHub Enterprise (github.example.com)');
  assert.deepEqual(value(setup, 'Jenkins')!.details, ['runs on linux', 'triggers cron']);
  for (const label of ['System', 'CI on pull requests', 'Merge workflow', 'Languages']) {
    assert.ok(differing(setup).includes(label), label);
  }
});

test('local-only tests', async () => {
  const contents = await standard();
  contents['.claude/workflow.toml'] += `
[test]
local_only = ["-m", "local_only"]
[[check.commands]]
name = "web"
command = ["npm", "test"]
[visible]
paths = ["web/"]
`;
  contents['.github/workflows/ci.yml'] = contents['.github/workflows/ci.yml'].replace('slow or not slow', 'not local_only');
  const setup = analyzeSetup(repo, files(contents), baseline, extra);
  assert.deepEqual(differing(setup), ['Workflow CI', 'Check commands', 'Local-only tests']);
  assert.equal(value(setup, 'Local-only tests')!.value, '-m local_only');
  assert.deepEqual(value(setup, 'Check commands')!.details, ['web: npm test']);
  assert.deepEqual(value(setup, 'Review app')!.details, ['paths: web/']);
});

test('workflow triggers, runners and PR scope', () => {
  const read = (text: string) => analyzeSetup(repo, files({ '.github/workflows/x.yml': text }), baseline, extra);
  const item = (text: string) => value(read(text), 'Workflow x.yml')!;
  assert.equal(item('not a workflow\n').value, 'could not be read');
  const flow = read(`name: CI
permissions: {}
on:
  pull_request: { branches: [main] }
jobs:
  a:
    strategy:
      matrix:
        include:
          - { os: ubuntu-latest, label: "a, b" }
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
`);
  assert.deepEqual(value(flow, 'Workflow CI')!.details, ['runs on ubuntu-latest', 'PRs to main']);
  assert.equal(value(flow, 'CI on pull requests')!.differs, undefined);
  assert.deepEqual(readYaml('a: [{ b: c }, {}]\nd: { e }\n'), { a: [{ b: 'c' }, {}], d: '{ e }' });
  assert.equal(item('on: push\njobs:\n  a:\n    runs-on: macos-latest\n').value, 'x.yml: on push');
  assert.deepEqual(item('on: [push, pull_request]\njobs:\n  a:\n    runs-on: [self-hosted, linux]\n').details,
    ['runs on self-hosted, linux', 'every PR']);
  const matrix = item(`on:
  pull_request:
    branches: [main]
    paths:
    - 'src/**' # code
    - docs/**
jobs:
  a:
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
    runs-on: \${{ matrix.os }}
    steps:
      - run: |
          echo "a: #b"
      - name: next
        run: true
  b:
    uses: org/repo/.github/workflows/y.yml@v1
`);
  assert.deepEqual(matrix.details, [
    'runs on ubuntu-latest, windows-latest, reusable workflow org/repo/.github/workflows/y.yml@v1',
    'PRs touching src/**, docs/**; PRs to main',
  ]);
  assert.equal(matrix.differs, 'py-flow runs CI on every PR');
  assert.equal(item('on:\n  pull_request:\n    paths-ignore: ["*.md"]\n').details![1], 'PRs except *.md');
});

test('readers tolerate malformed files', () => {
  for (const text of ['', ':', '- a\nb: c', 'a: [', '  a:\n b: 1', '['.repeat(100), '- '.repeat(100)]) {
    assert.doesNotThrow(() => readYaml(text), text);
    assert.doesNotThrow(() => readToml(text), text);
  }
  assert.equal(readToml('a = ['), undefined);
  assert.equal(readToml('a = ' + '['.repeat(100000)), undefined);
  assert.deepEqual(readToml('[a.b]\nc = { d = "e#f" } # g\n[[h]]\ni = 1'), { a: { b: { c: { d: 'e#f' } } }, h: [{ i: 1 }] });
});

test('reads a revision without changing the repo', async t => {
  const root = await mkdtemp(join(tmpdir(), 'setup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'repo');
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
      { cwd: folder, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  await mkdir(folder);
  git('init', '-q', '-b', 'main');
  for (const [path, content] of Object.entries(await standard())) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content, 'utf8');
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'standard');
  const before = [git('status', '--porcelain'), await readdir(folder, { recursive: true })];

  const commands: string[][] = [];
  const real = commandRunner(folder);
  const run: typeof real = command => { commands.push(command); return real(command); };
  const read = await readSetup(root, repo, undefined, baseline, undefined, run, root);
  assert.equal(read.setup!.differences, 0);
  assert.equal(read.setup!.branch, 'main');
  assert.equal(read.setup!.revision, git('rev-parse', 'HEAD').trim());
  assert.equal((await readSetup(root, repo, 'main', baseline, read.key, run, root)).setup, undefined);
  // A changed baseline, local settings file or user settings file reads again.
  let key = read.key;
  const again = async (changed = baseline) => {
    const next = await readSetup(root, repo, 'main', changed, key, run, root);
    assert.ok(next.setup);
    key = next.key;
  };
  await again({ ...baseline, digest: 'other' });
  key = read.key;
  await writeFile(join(root, 'settings.json'), '{}', 'utf8');
  await again();
  await writeFile(join(folder, '.claude', 'settings.local.json'), '{}', 'utf8');
  await again();
  await rm(join(folder, '.claude', 'settings.local.json'));
  for (const command of commands) {
    assert.deepEqual(command.slice(0, 3), ['git', '-c', 'core.fsmonitor=false']);
    assert.ok(['rev-parse', 'symbolic-ref', 'ls-tree', 'cat-file'].includes(command[3]), command[3]);
  }
  assert.deepEqual([git('status', '--porcelain'), await readdir(folder, { recursive: true })], before);
  await assert.rejects(readSetup(root, repo, 'gone', baseline, undefined, run, root), /No gone branch/);
});
