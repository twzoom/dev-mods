/** How a repository is set up, compared with the py-flow templates in this checkout. */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { commandRunner } from '../../plugins/gh-status/runner.mjs';
import { readToml, readYaml, table, type Value } from './formats.ts';
import type { Repo, RepoSetup, SetupItem, SetupSection } from '../types.ts';

/** The tracked paths of one revision, and the content of the wanted ones. */
export type Files = { paths: string[]; read: (path: string) => string | undefined };
export type Baseline = { ci: string; merge: string; defaultMerge: string; digest: string };
/** The user's settings and the checkout's untracked local ones, both outside the revision. */
export type Extra = { branch: string; revision: string; user?: string; local?: string };

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const ISSUE_TEMPLATE = /^\.github\/ISSUE_TEMPLATE\/[^/]+$/;
const OTHER_CI: [string, string][] = [
  ['Jenkins', 'Jenkinsfile'], ['GitLab CI', '.gitlab-ci.yml'], ['Azure Pipelines', 'azure-pipelines.yml'],
  ['CircleCI', '.circleci/config.yml'], ['Bitbucket Pipelines', 'bitbucket-pipelines.yml'], ['Travis CI', '.travis.yml'],
];
const WANTED = new Set([...OTHER_CI.map(([, path]) => path), 'AGENTS.md', 'CLAUDE.md', '.agents/workflow.toml',
  '.claude/workflow.toml', '.claude/settings.json', 'pyproject.toml', 'pytest.ini', 'tox.ini', 'setup.cfg', 'package.json']);
const LANGUAGES: Record<string, string> = {
  py: 'Python', ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript',
  cjs: 'JavaScript', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', cs: 'C#', rb: 'Ruby', swift: 'Swift', sh: 'Shell',
};
const MANAGERS: [string, RegExp][] = [
  ['uv', /^uv\.lock$/], ['Poetry', /^poetry\.lock$/], ['Pipenv', /^Pipfile$/], ['pip', /^requirements.*\.txt$/],
  ['npm', /^package-lock\.json$/], ['pnpm', /^pnpm-lock\.yaml$/], ['Yarn', /^yarn\.lock$/], ['Bun', /^bun\.lockb?$/],
  ['Go modules', /^go\.mod$/], ['Cargo', /^Cargo\.toml$/], ['Bundler', /^Gemfile$/], ['Maven', /^pom\.xml$/],
  ['Gradle', /^build\.gradle(\.kts)?$/],
];

export const wanted = (path: string) =>
  WANTED.has(path) || WORKFLOW.test(path) || /^(vitest|jest)\.config\.[cm]?[jt]s$/.test(path);

const normalize = (text: string) => text.replaceAll('\r\n', '\n');

export async function loadBaseline(checkout: string): Promise<Baseline> {
  const plugin = join(checkout, 'plugins', 'py-flow');
  const read = async (...parts: string[]) => normalize(await readFile(join(plugin, ...parts), 'utf8'));
  const [ci, merge, starter] = await Promise.all([read('templates', 'ci.yml'), read('templates', 'merge.yml'),
    read('scripts', 'workflow.starter.toml')]);
  const defaultMerge = String(readToml(starter)?.default_merge ?? '');
  const digest = createHash('sha256').update(JSON.stringify([ci, merge, defaultMerge])).digest('hex');
  return { ci, merge, defaultMerge, digest };
}

const names = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap(names) : typeof value === 'string' ? [value] : [];

function triggers(on: Value | undefined): string[] {
  return table(on) ? Object.keys(on as object) : names(on);
}

function scope(on: Value | undefined): string | undefined {
  const found = triggers(on).find(name => name === 'pull_request' || name === 'pull_request_target');
  if (!found) return;
  const filter = table(table(on)?.[found]);
  const parts = ([['paths', 'PRs touching'], ['paths-ignore', 'PRs except'], ['branches', 'PRs to'],
    ['branches-ignore', 'PRs not to']] as const)
    .filter(([key]) => filter?.[key] !== undefined).map(([key, text]) => `${text} ${names(filter![key]).join(', ')}`);
  return parts.join('; ') || 'every PR';
}

function runners(jobs: Value | undefined): string[] {
  const found = new Set<string>();
  for (const value of Object.values(table(jobs) ?? {})) {
    const job = table(value);
    if (!job) continue;
    if (typeof job.uses === 'string') { found.add(`reusable workflow ${job.uses}`); continue; }
    const on = job['runs-on'];
    const group = table(on);
    for (const name of group ? [...names(group.group), ...names(group.labels)] : names(on)) {
      const key = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(name)?.[1];
      const values = key ? names(table(table(job.strategy)?.matrix)?.[key]) : [];
      for (const runner of values.length ? values : [name]) found.add(runner);
    }
  }
  return [...found];
}

function workflowItem(path: string, text: string, baseline: Baseline): SetupItem {
  const file = path.split('/').at(-1)!;
  const parsed = table(readYaml(text));
  if (!parsed) return { label: `Workflow ${file}`, value: 'could not be read' };
  const on = parsed.on;
  const where = scope(on);
  const details = [`runs on ${runners(parsed.jobs).join(', ') || 'not stated'}`];
  if (where) details.push(where);
  const differs: string[] = [];
  if (where && where !== 'every PR') differs.push('py-flow runs CI on every PR');
  if (file === 'ci.yml' && normalize(text) !== baseline.ci) differs.push('customized: not the ci.yml template');
  return { label: `Workflow ${typeof parsed.name === 'string' ? parsed.name : file}`,
    value: `${file}: on ${triggers(on).join(', ') || 'nothing'}`, details,
    differs: differs.join('; ') || undefined };
}

const all = (text: string, pattern: RegExp) => [...new Set([...text.matchAll(pattern)].map(match => match[1]))];

function otherItem(system: string, path: string, text: string): SetupItem {
  const details: string[] = [];
  const add = (label: string, values: string[]) => { if (values.length) details.push(`${label} ${values.join(', ')}`); };
  if (system === 'Jenkins') {
    const agents = [...all(text, /\blabel\s+['"]([^'"\n]+)['"]/g), ...all(text, /\bnode\s*\(\s*['"]([^'"\n]+)['"]/g),
      ...(/\bagent\s+any\b/.test(text) ? ['any'] : [])];
    add('runs on', agents);
    const block = /\btriggers\s*\{([^}]*)\}/.exec(text)?.[1] ?? '';
    details.push(`triggers ${all(block, /^\s*(\w+)/gm).join(', ') || 'set in Jenkins'}`);
  } else if (system === 'GitLab CI') {
    const parsed = table(readYaml(text));
    const jobs = [parsed, ...Object.values(parsed ?? {}).map(table)];
    add('runs on', [...new Set(jobs.flatMap(job => [...names(job?.image), ...names(job?.tags)]))]);
  } else if (system === 'Azure Pipelines') {
    const parsed = table(readYaml(text));
    add('runs on', all(text, /\bvmImage:\s*['"]?([^'"\n#]+?)['"]?\s*$/gm));
    add('triggers', ['trigger', 'pr'].filter(key => parsed?.[key] !== undefined));
  }
  return { label: system, value: path, details };
}

function ciSection(files: Files, baseline: Baseline): SetupSection {
  const workflows = files.paths.filter(path => WORKFLOW.test(path)).sort();
  const others = OTHER_CI.filter(([, path]) => files.paths.includes(path));
  const systems = [...(workflows.length ? ['GitHub Actions'] : []), ...others.map(([system]) => system)];
  const items: SetupItem[] = [{ label: 'System', value: systems.join(', ') || 'none found',
    differs: !systems.length ? 'py-flow needs CI on GitHub Actions'
      : others.length ? 'py-flow uses GitHub Actions only' : undefined }];
  const parsed = workflows.map(path => table(readYaml(files.read(path) ?? '')));
  const ci = parsed.some(workflow => workflow?.name === 'CI' && triggers(workflow.on).includes('pull_request'));
  items.push({ label: 'CI on pull requests', value: ci ? 'workflow "CI"' : 'no workflow "CI"',
    differs: ci ? undefined : 'the merge workflow waits for a workflow named "CI" on pull_request' });
  for (const path of workflows) items.push(workflowItem(path, files.read(path) ?? '', baseline));
  for (const [system, path] of others) items.push(otherItem(system, path, files.read(path) ?? ''));
  return { title: 'CI', items };
}

const toml = (files: Files, path: string) => readToml(files.read(path) ?? '');

function workflowSettings(files: Files) {
  const path = ['.agents/workflow.toml', '.claude/workflow.toml'].find(item => files.paths.includes(item));
  return { path, settings: path ? toml(files, path) : undefined };
}

function json(text: string | undefined) {
  try { return table(JSON.parse(text ?? '')); } catch { return undefined; }
}

function testSection(files: Files): SetupSection {
  const { settings } = workflowSettings(files);
  const check = table(settings?.check);
  const commands = (Array.isArray(check?.commands) ? check.commands : []).map(table).filter(item => item !== undefined);
  const items: SetupItem[] = [{ label: 'Check commands', value: commands.length ? `${commands.length}` : 'none',
    details: commands.map(item => `${String(item.name)}: ${names(item.command).join(' ')}`),
    differs: commands.length ? 'py-flow starts with no extra check commands' : undefined }];

  const project = toml(files, 'pyproject.toml');
  const pytestConfig = table(table(project?.tool)?.pytest) ? 'pyproject.toml'
    : files.paths.includes('pytest.ini') ? 'pytest.ini'
      : /^\[pytest\]/m.test(files.read('tox.ini') ?? '') ? 'tox.ini'
        : /^\[tool:pytest\]/m.test(files.read('setup.cfg') ?? '') ? 'setup.cfg' : undefined;
  const requirements = JSON.stringify([project?.project, project?.['dependency-groups'],
    table(table(project?.tool)?.uv)?.['dev-dependencies']]);
  const pytest = pytestConfig !== undefined || /"pytest(?![\w-])/.test(requirements);
  const runners = pytest ? [`pytest (${pytestConfig ?? 'no config'})`] : [];
  const node = json(files.read('package.json'));
  const scripts = Object.values(table(node?.scripts) ?? {}).join('\n');
  const packages = { ...table(node?.dependencies), ...table(node?.devDependencies) };
  for (const name of ['vitest', 'jest']) {
    const config = files.paths.find(path => new RegExp(`^${name}\\.config\\.[cm]?[jt]s$`).test(path));
    if (config || name in packages) runners.push(`${name} (${config ?? 'package.json'})`);
  }
  if (/\bnode\b.*\s--test\b/.test(scripts)) runners.push('node --test (package.json)');
  items.push({ label: 'Test runner', value: runners.join(', ') || 'none found',
    differs: pytest ? undefined : 'py-flow tests with pytest' });
  if (pytest) {
    const xdist = /pytest[-_.]xdist/i.test(requirements);
    items.push({ label: 'pytest-xdist', value: xdist ? 'required' : 'missing',
      differs: xdist ? undefined : 'the full suite runs with -n auto' });
  }
  const local = names(table(settings?.test)?.local_only);
  items.push({ label: 'Local-only tests', value: local.join(' ') || 'none',
    differs: local.length ? 'CI runs the whole suite in py-flow' : undefined });
  return { title: 'Tests', items };
}

function workflowSection(files: Files, baseline: Baseline, extra: Extra): SetupSection {
  const { path, settings } = workflowSettings(files);
  const merge = settings?.default_merge;
  const template = '.github/workflows/merge.yml';
  const merged = !files.paths.includes(template) ? 'missing'
    : normalize(files.read(template) ?? '') === baseline.merge ? 'matches the template' : 'differs from the template';
  const issues = files.paths.filter(item => ISSUE_TEMPLATE.test(item)).map(item => item.split('/').at(-1)!);
  const agents = files.read('AGENTS.md');
  const claude = files.read('CLAUDE.md');
  const imports = claude?.split(/\r?\n/).find(line => line.trim())?.trim() === '@AGENTS.md';
  const enabled: Record<string, Value> = {};
  for (const text of [extra.user, files.read('.claude/settings.json'), extra.local]) {
    Object.assign(enabled, table(json(text)?.enabledPlugins));
  }
  const plugins = Object.keys(enabled).filter(name => enabled[name] === true).sort();
  const flow = plugins.some(name => name.startsWith('py-flow@'));
  return { title: 'Workflow', items: [
    { label: 'Default merge', value: path ? `${String(merge ?? 'not set')} (${path})` : 'no workflow.toml',
      differs: merge === baseline.defaultMerge ? undefined : `py-flow starts with "${baseline.defaultMerge}"` },
    { label: 'Merge workflow', value: merged,
      differs: merged === 'matches the template' ? undefined : 'not the py-flow merge.yml' },
    { label: 'Issue templates', value: issues.join(', ') || 'none' },
    { label: 'AGENTS.md', value: agents === undefined ? 'missing' : 'present',
      differs: agents?.includes('pr-flow paths') ? undefined : 'no py-flow workflow section' },
    { label: 'CLAUDE.md', value: claude === undefined ? 'missing' : 'present',
      differs: imports ? undefined : 'does not start by importing AGENTS.md' },
    { label: 'Plugins turned on', value: plugins.join(', ') || 'none',
      differs: flow ? undefined : 'py-flow is not turned on' },
  ] };
}

function toolingSection(files: Files): SetupSection {
  const found = new Set<string>();
  const managers = new Set<string>();
  for (const path of files.paths) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const language = LANGUAGES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()];
    if (language && name.includes('.')) found.add(language);
    for (const [manager, pattern] of MANAGERS) if (pattern.test(name)) managers.add(manager);
  }
  const visible = table(workflowSettings(files).settings?.visible);
  return { title: 'Tooling', items: [
    { label: 'Languages', value: [...found].sort().join(', ') || 'none found',
      differs: found.has('Python') ? undefined : 'py-flow projects are Python' },
    { label: 'Package managers', value: [...managers].sort().join(', ') || 'none found',
      differs: managers.has('uv') ? undefined : 'py-flow manages Python with uv' },
    { label: 'Review app', value: visible ? 'set' : 'not set',
      details: ['paths', 'app', 'review_app', 'screenshots'].filter(key => visible?.[key] !== undefined)
        .map(key => `${key}: ${names(visible![key]).join(' ')}`) },
  ] };
}

export function analyzeSetup(repo: Repo, files: Files, baseline: Baseline, extra: Extra): RepoSetup {
  const host = repo.host === 'github.com' ? repo.host : `GitHub Enterprise (${repo.host})`;
  const sections = [
    { title: 'Hosting', items: [{ label: 'Host', value: host, details: ['gh uses this host'] }] },
    ciSection(files, baseline), testSection(files), workflowSection(files, baseline, extra), toolingSection(files),
  ];
  const differences = sections.flatMap(section => section.items).filter((item: SetupItem) => item.differs).length;
  return { branch: extra.branch, revision: extra.revision, sections, differences };
}

const LIMIT = 262144;
export type SetupRead = { key: string; setup?: RepoSetup };
type Run = ReturnType<typeof commandRunner>;

const optional = (path: string) => readFile(path, 'utf8').catch(() => undefined);
const changed = (path: string) => stat(path).then(found => found.mtimeMs, () => 0);

/**
 * Read a repository at its main branch with read-only Git commands. `setup` is left out when nothing
 * `previous` was read from has changed.
 */
export async function readSetup(root: string, repo: Repo, defaultBranch: string | undefined, baseline: Baseline,
  previous?: string, run: Run = commandRunner(join(root, repo.folder)),
  home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')): Promise<SetupRead> {
  const git = (...args: string[]) => run(['git', '-c', 'core.fsmonitor=false', ...args]);
  const output = async (...args: string[]) => {
    const result = await git(...args);
    if (result.exitCode) throw Error(`git ${args[0]} failed`);
    return result.stdout;
  };
  let branch = defaultBranch;
  if (!branch) {
    const head = await git('symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD');
    branch = head.exitCode ? 'main' : head.stdout.trim().replace(/^origin\//, '');
  }
  let found = await git('rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`);
  if (found.exitCode) found = await git('rev-parse', '-q', '--verify', `refs/remotes/origin/${branch}^{commit}`);
  if (found.exitCode) throw Error(`No ${branch} branch`);
  const revision = found.stdout.trim();
  const local = join(root, repo.folder, '.claude', 'settings.local.json');
  const user = join(home, 'settings.json');
  const key = [repo.host, branch, revision, baseline.digest, await changed(local), await changed(user)].join(' ');
  if (key === previous) return { key };

  const paths: string[] = [];
  const reads: string[] = [];
  for (const record of (await output('ls-tree', '-r', '-z', '-l', revision)).split('\0')) {
    const match = /^\d+ blob [0-9a-f]+ +(\d+)\t([\s\S]+)$/.exec(record);
    if (!match) continue;
    paths.push(match[2]);
    if (wanted(match[2]) && Number(match[1]) <= LIMIT) reads.push(match[2]);
  }
  const contents = new Map<string, string>();
  const reader = async () => {
    for (let path = reads.pop(); path !== undefined; path = reads.pop()) {
      contents.set(path, await output('cat-file', 'blob', `${revision}:${path}`));
    }
  };
  await Promise.all([reader(), reader(), reader(), reader()]);
  const setup = analyzeSetup(repo, { paths, read: path => contents.get(path) }, baseline,
    { branch, revision, user: await optional(user), local: await optional(local) });
  return { key, setup };
}
