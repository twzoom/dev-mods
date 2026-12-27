import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { boxes } from './files';
import { NewSession, useNewSession, type StartSession } from './NewSession';
import type { Repo, Session, SessionHost, State } from './state';

afterEach(() => { vi.restoreAllMocks(); });

const repos: Repo[] = ['atlas', 'garden'].map(folder => ({ folder, host: 'github.com', owner: 'example', name: folder, fetchedAt: 1 }));
const text = (node: ReactNode) => renderToStaticMarkup(node).replaceAll('<!-- -->', '');
const dialog = (more: { folder?: string; hosts?: SessionHost[]; busy?: boolean; failure?: string } = {}) => text(<NewSession repos={repos} hosts={['claude', 'codex']}
  busy={false} failure="" onPick={() => {}} onStart={async () => true} onClose={() => {}} {...more} />);
const start = (page: string) => /<button[^>]*class="primary"[^>]*>/.exec(page)![0];

/** Runs the step while rendering, so no DOM is needed. */
function use(starter: StartSession) {
  let shown: ReturnType<typeof useNewSession> | undefined;
  function Harness() { shown = useNewSession(repos, ['claude'], starter); return null; }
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
