import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { boxes } from './files';
import { NewSession, useNewSession, type StartSession } from './NewSession';
import type { Models, Repo, Session, SessionHost, State } from './state';
import { savedChoice, saveChoice } from './host';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const repos: Repo[] = ['atlas', 'garden'].map(folder => ({ folder, host: 'github.com', owner: 'example', name: folder, fetchedAt: 1 }));
const text = (node: ReactNode) => renderToStaticMarkup(node).replaceAll('<!-- -->', '');
const dialog = (more: { folder?: string; hosts?: SessionHost[]; busy?: boolean; failure?: string; models?: Models } = {}) => text(<NewSession repos={repos} hosts={['claude', 'codex']}
  busy={false} failure="" onPick={() => {}} onStart={async () => true} onClose={() => {}} {...more} />);
const start = (page: string) => /<button[^>]*class="primary"[^>]*>/.exec(page)![0];

/** Runs the step while rendering, so no DOM is needed. */
function use(starter: StartSession, models?: Models) {
  let shown: ReturnType<typeof useNewSession> | undefined;
  function Harness() { shown = useNewSession(repos, ['claude'], starter, undefined, undefined, models); return null; }
  text(<Harness />);
  return shown!;
}

it('asks for the repo first, then offers a start without a prompt', () => {
  const choice = dialog();
  for (const part of ['Start a session in which repo?', 'Choose atlas', 'Choose garden']) expect(choice).toContain(part);
  const page = dialog({ folder: 'atlas' });
  for (const part of ['New session in atlas', '<textarea', 'Drop files or folders', 'Claude&#x27;s own default model', 'waits for your first message']) expect(page).toContain(part);
  expect(page.match(/type="radio"/g)).toHaveLength(2);
  expect(start(page)).not.toContain('disabled');
  expect(dialog({ folder: 'atlas', hosts: ['codex'] })).not.toContain('type="radio"');
});

it('holds the start while one runs or no CLI is on, and shows a failure beside the prompt', () => {
  expect(start(dialog({ folder: 'atlas', busy: true }))).toContain('disabled');
  const none = dialog({ folder: 'atlas', hosts: [] });
  expect(start(none)).toContain('disabled');
  expect(none).toContain('Enable Claude or Codex under Update first.');
  const failed = dialog({ folder: 'atlas', failure: 'Update py-flow' });
  expect(failed).toContain('role="alert">Update py-flow');
  expect(failed).toContain('<textarea');
});

it('starts once for a double click, sends the files along and keeps them after a failure', async () => {
  const share = 'aaaaaaaaaaaaaaaa';
  const fill = () => boxes.set('new-session:atlas', { share, items: [{ id: 1, name: 'a.txt', folder: false, files: 1, size: 1 }] });
  fill();
  const request = { folder: 'atlas', host: 'claude' as const, prompt: '-a\n"b" ' };
  const starter = vi.fn<StartSession>(async () => ({ message: 'Claude started in atlas' }));
  const session = use(starter);
  expect(await Promise.all([session.run(request), session.run(request)])).toEqual([true, false]);
  expect(starter).toHaveBeenCalledExactlyOnceWith({ ...request, share });
  expect(boxes.get('new-session:atlas').items).toHaveLength(0);
  fill();
  // The dialog clears its prompt only after `true`.
  expect(await use(async () => { throw new Error('No'); }).run(request)).toBe(false);
  expect(boxes.get('new-session:atlas').items).toHaveLength(1);
  boxes.set('new-session:atlas', { share: undefined, items: [] });
});

const models: Models = {
  claude: { options: [{ id: 'opus', name: 'Opus', efforts: ['low', 'max'] }, { id: 'haiku', name: 'Haiku', efforts: ['low'] }] },
  codex: { options: [], problem: 'codex did not list its models' },
};
function storage() {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } });
  return kept;
}

it('offers the models and levels of the chosen CLI', () => {
  storage();
  const page = dialog({ folder: 'atlas', models });
  for (const part of ['<option value="opus">Opus</option>', '<option value="haiku">Haiku</option>', '<option value="low">Low</option>']) expect(page).toContain(part);
  // Not every model takes it, and which one Default is stays unknown.
  expect(page).not.toContain('value="max"');
  expect(page).toContain('with Claude&#x27;s own default model.');
  saveChoice('claude', { model: 'opus', effort: 'max' });
  const chosen = dialog({ folder: 'atlas', models });
  for (const part of ['<option value="opus" selected="">', '<option value="max" selected="">Max', 'with Opus at max effort.']) expect(chosen).toContain(part);
  saveChoice('claude', { model: 'gone', effort: 'low' });
  expect(dialog({ folder: 'atlas', models })).toContain('with Claude&#x27;s own default model at low effort.');
  const failed = dialog({ folder: 'atlas', hosts: ['codex'], models });
  expect(failed).toContain('Codex&#x27;s models could not be read: codex did not list its models');
  expect(start(failed)).not.toContain('disabled');
  expect(dialog({ folder: 'atlas' })).toContain('Claude&#x27;s models are still being read.');
});

it('keeps the last started choice per CLI', async () => {
  const kept = storage();
  const request = { folder: 'atlas', host: 'claude' as const, prompt: 'x', model: 'opus', effort: 'max' };
  await use(async () => { throw new Error('No'); }, models).run(request);
  expect(kept.size).toBe(0);
  await use(async () => ({ message: 'Started' }), models).run(request);
  expect([savedChoice('claude'), savedChoice('codex')]).toEqual([{ model: 'opus', effort: 'max' }, {}]);
  // Without a list only Default could be sent, so the choice stays for when the list is back.
  const plain = { folder: 'atlas', host: 'claude' as const, prompt: 'x' };
  await use(async () => ({ message: 'Started' })).run(plain);
  expect(savedChoice('claude')).toEqual({ model: 'opus', effort: 'max' });
  await use(async () => ({ message: 'Started' }), models).run(plain);
  expect(savedChoice('claude')).toEqual({});
  kept.set('dashboard.session.claude', 'null');
  expect(savedChoice('claude')).toEqual({});
});

it('offers New session on Home and a repo, and a ready session takes its first message', () => {
  const blank: Session = { host: 'claude', id: 'a', state: 'finished', group: 'review', last: 'finished', at: 5, phase: 'idle', name: 'atlas: New session', title: 'New session',
    blank: true, replies: true, repo: 'atlas', branch: 'issue/4-seeds', limited: false, actions: ['terminal', 'stop'] };
  const state: State = { sample: true, updated: 1, error: '', homeView: 'list', repos, sessions: [blank] };
  const home = text(<Dashboard state={state} route="home" error="" now={1000} />);
  for (const page of [home, text(<Dashboard state={state} route="repo" folder="atlas" error="" now={1000} />)]) {
    expect(page).toContain('>New session</button>');
    expect(page).toContain('<span class="name">New session</span>');
  }
  for (const part of ['>Ready<', 'Claude is ready for your first message.', '>Send</button>']) expect(home).toContain(part);
  expect(home).not.toContain('>Continue</button>');
  const used = text(<Dashboard state={{ ...state, sessions: [{ ...blank, blank: undefined, title: 'Tidy up', message: 'Done' }] }} route="home" error="" now={1000} />);
  for (const part of ['<span class="name">Tidy up</span>', '>Reply</button>']) expect(used).toContain(part);
});
