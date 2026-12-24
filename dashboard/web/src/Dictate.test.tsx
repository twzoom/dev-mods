import { afterEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { WORDS } from '../../words';
import { Dashboard } from './App';
import { CommitDialog } from './Changes';
import { DictateBar, TextBox, VoiceReady } from './Dictate';
import { dictation, type Dictated } from './dictation';
import { MockupView } from './Mockups';
import type { Session, State } from './state';

afterEach(() => { vi.restoreAllMocks(); });

const box = (ready: boolean, value = '') => renderToStaticMarkup(<VoiceReady.Provider value={ready}>
  <TextBox id="a" label="Reply" placeholder="Reply…" rows={2} value={value} maxLength={5} onText={() => {}} /></VoiceReady.Provider>).replaceAll('<!-- -->', '');
const bar = (mine?: Dictated, busy = false) => renderToStaticMarkup(<DictateBar label="Reply" mine={mine} busy={busy}
  onStart={() => {}} onStop={() => {}} onCancel={() => {}} onRetry={() => {}} />).replaceAll('<!-- -->', '');
const names = (page: string) => [...page.matchAll(/<button[^>]*>(?:<svg.*?<\/svg>)? ?([^<]+)</g)].map(match => match[1]);

it('has the button only when dictation works', () => {
  expect(names(box(true))).toEqual(['Dictate']);
  expect(box(false)).toContain('<textarea');
  expect(names(box(false))).toEqual([]);
});

it('says when dictated words made the text too long', () => {
  expect(box(true, ' 12345 ')).not.toContain('too long');
  expect(box(true, '1234567')).toContain('2 characters too long to send');
});

it('offers what each phase allows', () => {
  expect(names(bar({ key: 'a', phase: 'asking' }))).toEqual(['Cancel dictation']);
  const recording = bar({ key: 'a', phase: 'recording', since: Date.now() - 65_000 });
  expect(names(recording)).toEqual(['Stop', 'Cancel dictation']);
  expect(recording).toContain('Recording 1:05 of 5:00');
  expect(bar({ key: 'a', phase: 'writing' })).toContain('Writing it down…');
  const failed = bar({ key: 'a', phase: 'failed', problem: 'Busy', retry: true });
  expect(names(failed)).toEqual(['Try again', 'Discard recording']);
  expect(failed).toContain('Busy');
  expect(names(bar({ key: 'a', phase: 'failed', problem: 'No words', retry: false }))).toEqual(['Dictate']);
  expect(bar(undefined, true)).toContain('disabled=""');
});

/** The buttons that are off while the box `key` is dictated. */
const off = (key: string, page: () => string) => {
  vi.spyOn(dictation, 'get').mockReturnValue({ key, phase: 'writing' });
  return [...page().matchAll(/<button[^>]*disabled=""[^>]*>([^<]+)</g)].map(match => match[1]);
};

it('nothing sends a box while words are on their way to it', () => {
  const session: Session = { host: 'claude', id: 'a', state: 'finished', group: 'needs-input', last: 'finished', at: 5, phase: 'idle', resume: true, replies: true,
    message: 'Go on?', repo: 'atlas', limited: false, actions: ['terminal'] };
  const state: State = { sample: true, updated: 1, error: '', homeView: 'list', repos: [{ folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' }], sessions: [session] };
  const home = () => renderToStaticMarkup(<Dashboard state={state} route="home" error="" now={1000} />);
  expect(off('reply:claude:a', home)).toEqual(expect.arrayContaining(['Continue', 'Reply']));
  expect(off('reply:claude:other', home)).not.toContain('Continue');

  const mockups = (text: string) => () => renderToStaticMarkup(<MockupView label="M" found={{ comment: 1, url: '', images: [], missing: 0 }} text={text} busy={false}
    onText={() => {}} onDecide={() => {}} onCancel={() => {}} />);
  expect(off('mockups:M', mockups('Bigger'))).toEqual(['Request changes', 'Approve']);
  expect(off('other', mockups('Bigger'))).toEqual([]);
  expect(off('other', mockups('x'.repeat(WORDS + 1)))).toEqual(['Request changes', 'Approve']);

  // The dialog's message starts empty, so its key shows by the phase below the box.
  vi.spyOn(dictation, 'get').mockReturnValue({ key: 'commit:garden', phase: 'writing' });
  expect(renderToStaticMarkup(<CommitDialog folder="garden" busy={false} onCommit={() => {}} onCancel={() => {}}
    listed={{ head: 'a', ahead: 0, behind: 0, more: 0, files: [] }} />)).toContain('Writing it down…');
});
