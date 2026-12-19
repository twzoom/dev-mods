import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChangesSection, CommitDialog, useCommit, usePush, type ChangeActions } from './Changes';
import type { Changes, Repo } from './state';

const file = { secret: false, diff: '', truncated: false, binary: false };
const listed: Changes = { head: 'abc', ahead: 0, behind: 0, more: 0, files: [
  { ...file, path: 'a.ts', state: 'modified' },
  { ...file, path: 'new.md', state: 'untracked' },
  { ...file, path: '.env', state: 'untracked', secret: true },
] };
const repo: Repo = { folder: 'garden', host: 'github.com', owner: 'example', name: 'garden', branch: 'main', dirty: 3, ahead: 1 };
const actions = {} as ChangeActions;
const section = (more: Partial<Repo>) =>
  renderToStaticMarkup(<ChangesSection repo={{ ...repo, ...more }} actions={actions} onNote={() => {}} onFailure={() => {}} />)
    .replaceAll('<!-- -->', '');

it('shows only what main has to commit or push', () => {
  expect(section({})).toMatch(/3 files changed.*↑1 to push.*Commit….*>Push</);
  expect(section({ dirty: 0 })).not.toContain('Commit…');
  expect(section({ dirty: 0, ahead: 0 })).toBe('');
  const off = section({ branch: 'topic' });
  expect(off).toContain('garden is on topic, not main');
  expect(off).not.toContain('<button');
});

it('untracked files start unticked and Commit waits for a message', () => {
  const page = renderToStaticMarkup(<CommitDialog folder="garden" listed={listed} busy={false} onCommit={() => {}}
    onCancel={() => {}} />).replaceAll('<!-- -->', '');
  expect(page.match(/type="checkbox"[^>]*checked/g)).toHaveLength(1);
  expect(page).toMatch(/aria-label="a.ts" checked/);
  expect(page).toContain('may hold a secret');
  expect(page).toContain('disabled="">Commit 1 file</button>');
});

/** Runs `steps` one per render, so no DOM is needed, and returns what the hook holds after them. */
function play<T>(use: () => T, steps: ((value: T) => void)[]) {
  let done = 0;
  let value!: T;
  function Harness() {
    value = use();
    if (done < steps.length) steps[done++](value);
    return null;
  }
  renderToStaticMarkup(<Harness />);
  return value;
}

it('a ticked secret file asks a second time', () => {
  const send = vi.fn();
  const form = play(() => useCommit(listed, send), [
    value => value.toggle('.env'), value => value.setMessage('Add it'), value => value.submit()]);
  expect(send).not.toHaveBeenCalled();
  expect(form.confirm!.props.question).toContain('.env');
  form.confirm!.props.onAnswer(false);
  expect(send).not.toHaveBeenCalled();
  form.confirm!.props.onAnswer(true);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    { head: 'abc', files: ['a.ts', '.env'], message: 'Add it', secrets: ['.env'] });
});

it('Push asks first', () => {
  const push = vi.fn();
  const asked = play(() => usePush(1, push), [value => value.ask()]);
  expect(push).not.toHaveBeenCalled();
  expect(asked.dialog!.props.question).toBe('Push 1 commit to origin/main?');
  asked.dialog!.props.onAnswer(true);
  expect(push).toHaveBeenCalledOnce();
});
