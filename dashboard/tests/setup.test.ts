import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readToml, readYaml } from '../server/formats.ts';
import { analyzeSetup, loadBaseline, type Files } from '../server/setup.ts';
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
  const user = { ...extra, settings: ['{"enabledPlugins": {"py-flow@claude-mods": true}}'] };
  assert.deepEqual(differing(analyzeSetup(repo, files(contents), baseline, user)), []);
  assert.deepEqual(differing(analyzeSetup(repo, files(contents), baseline, extra)), ['Plugins turned on']);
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
  assert.equal(item('on: push\njobs: {}\n').value, 'could not be read');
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
