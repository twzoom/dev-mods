import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DictateBar, TextBox, VoiceReady } from './Dictate';
import type { Dictated } from './dictation';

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
  expect(box(true, '12345')).not.toContain('too long');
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
