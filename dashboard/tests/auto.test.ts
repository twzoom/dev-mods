import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickForBatch, pickHost } from '../auto.ts';
import { startLimits } from '../startLimits.ts';
import type { LimitWindow, SessionHost, ToolLimits } from '../types.ts';

const MINUTE = 60_000;
const NOW = 1_000 * MINUTE;
const window = (remaining: number, more: Partial<LimitWindow> = {}): LimitWindow =>
  ({ id: String(more.minutes ?? 300), label: '5-hour', minutes: 300, remaining, resetsAt: NOW + 200 * MINUTE, readAt: NOW, ...more });
const tool = (id: ToolLimits['id'], windows: LimitWindow[], state: ToolLimits['state'] = 'ok'): ToolLimits => ({ id, name: id, state, windows });
const pick = (claude: LimitWindow[], codex: LimitWindow[], preferred: SessionHost = 'claude', hosts: SessionHost[] = ['claude', 'codex']) =>
  pickHost({ limits: [tool('claude', claude), tool('codex', codex), tool('antigravity', [window(100)])], hosts, preferred, now: NOW });
const result = (...args: Parameters<typeof pick>) => { const found = pick(...args)!; return [found.host, found.why]; };

test('the CLI with the most room in its lowest window wins', () => {
  assert.deepEqual(result([window(8), window(70)], [window(85), window(60)]), ['codex', 'most']);
  assert.deepEqual(result([window(90), window(61)], [window(95), window(40)], 'codex'), ['claude', 'most']);
  assert.deepEqual(pick([window(8), window(70)], [window(85), window(60)])!.rooms.map(room => room.left), [8, 60]);
});

test('within 5 points the last manual choice stays', () => {
  for (const preferred of ['claude', 'codex'] as const) {
    assert.deepEqual(result([window(60)], [window(55)], preferred), [preferred, 'near']);
    assert.deepEqual(result([window(60)], [window(54)], preferred), ['claude', 'most']);
  }
  // Exactly 5 points, which floating point makes a little more.
  assert.deepEqual(result([window(8.3)], [window(3.3)], 'codex'), ['codex', 'near']);
});

test('a window that resets within 30 minutes counts as full', () => {
  const soon = (minutes: number) => [window(2, { resetsAt: NOW + minutes * MINUTE }), window(80)];
  assert.deepEqual(result(soon(30), [window(60)]), ['claude', 'most']);
  assert.equal(pick(soon(30), [window(60)])!.rooms[0].soon?.length, 1);
  assert.deepEqual(result(soon(31), [window(60)]), ['codex', 'most']);
  assert.deepEqual(result([window(100, { resetsAt: NOW - MINUTE, resetSinceReading: true })], [window(60)]), ['claude', 'most']);
});

test('unknown or old limits lose to known ones', () => {
  const old = [window(100, { readAt: NOW - 15 * MINUTE - 1 })];
  for (const unknown of [[], old]) {
    assert.deepEqual(result(unknown, [window(1)]), ['codex', 'known']);
    for (const preferred of ['claude', 'codex'] as const) assert.deepEqual(result(unknown, [], preferred), [preferred, 'unknown']);
  }
  assert.deepEqual(result([window(100, { readAt: NOW - 15 * MINUTE })], [window(1)]), ['claude', 'most']);
  // A failed read keeps the windows of the last one, which count until they are old.
  const failed = pickHost({ limits: [tool('claude', [window(50)], 'error')], hosts: ['claude', 'codex'], preferred: 'codex', now: NOW });
  assert.equal(failed?.host, 'claude');
});

test('with every CLI low it still picks the best and names the first reset', () => {
  const low = pick([window(9)], [window(3, { resetsAt: NOW + 100 * MINUTE })], 'codex')!;
  assert.deepEqual([low.host, low.low], ['claude', { host: 'codex', resetsAt: NOW + 100 * MINUTE }]);
  assert.deepEqual(pick([window(9, { resetsAt: undefined })], [window(3, { resetsAt: undefined })])!.low, {});
  assert.equal(pick([window(10)], [window(3)])!.low, undefined);
  assert.equal(pick([window(9)], [])!.low, undefined);
});

test('only a CLI that can start agents is picked', () => {
  assert.deepEqual(result([window(1)], [window(90)], 'codex', ['claude']), ['claude', 'only']);
  assert.deepEqual(result([], [window(90)], 'codex', ['claude']), ['claude', 'only']);
  assert.equal(pick([window(1)], [window(90)], 'claude', []), undefined);
});

test('a batch prefers a CLI under its threshold', () => {
  const limits = [tool('claude', [window(18)]), tool('codex', [window(12, { minutes: 10080 })])];
  const choice = { limits, hosts: ['claude', 'codex'] as SessionHost[], preferred: 'claude' as const, now: NOW };
  assert.equal(pickHost(choice)?.host, 'claude');
  assert.equal(pickForBatch(choice, { fiveHourStartBelow: 80, weeklyStartBelow: 90 })?.host, 'codex');
  assert.equal(pickForBatch(choice, { fiveHourStartBelow: 80, weeklyStartBelow: 80 })?.host, 'claude');
});

test('a batch waits for a known CLI rather than start one it can not read', () => {
  const thresholds = { fiveHourStartBelow: 80, weeklyStartBelow: 90 };
  for (const claude of [[], [window(90, { readAt: NOW - 60 * MINUTE })]]) {
    const choice = { limits: [tool('claude', claude), tool('codex', [window(15)])], hosts: ['claude', 'codex'] as SessionHost[], preferred: 'claude' as const, now: NOW };
    assert.equal(pickForBatch(choice, thresholds)?.host, 'codex');
  }
  const none = { limits: [], hosts: ['claude', 'codex'] as SessionHost[], preferred: 'codex' as const, now: NOW };
  assert.deepEqual([pickForBatch(none, thresholds)?.host, pickForBatch(none, thresholds)?.why], ['codex', 'unknown']);
});

test('a CLI with a window that was not reported loses to a known one', () => {
  const partly = { ...tool('claude', [window(80)]), unknown: ['5-hour'] };
  const choice = { hosts: ['claude', 'codex'] as SessionHost[], preferred: 'claude' as const, now: NOW };
  const both = { ...choice, limits: [partly, tool('codex', [window(40)])] };
  assert.deepEqual([pickHost(both)?.host, pickHost(both)?.why], ['codex', 'known']);
  assert.equal(pickForBatch(both, startLimits())?.host, 'codex');
  // It still starts when no other CLI is known.
  const alone = { ...choice, limits: [partly] };
  assert.deepEqual([pickHost(alone)?.host, pickHost(alone)?.why], ['claude', 'unknown']);
});
