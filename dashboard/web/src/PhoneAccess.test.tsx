import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dashboard } from './App';
import { Code, qrPath } from './PhoneAccess';
import type { RemoteDevice, RemoteState, State } from './state';

const now = 1_000_000_000;
const phone: RemoteDevice = { id: 'a', name: 'iPhone', added: now - 1000, used: now - 3 * 86_400_000, connected: false };
const state: State = { sample: true, repos: [], updated: now, error: '', homeView: 'list',
  tools: { rows: [{ id: 'claude', name: 'Claude Code', state: 'on', plugins: { state: 'unknown' } }] } };
const render = (remote?: RemoteState, onPhone = false) =>
  renderToStaticMarkup(<Dashboard state={{ ...state, remote }} route="tools" error="" now={now} phone={onPhone} />);

it('says how to turn it on, and what that publishes', () => {
  const page = render({ mode: 'off', devices: [] });
  for (const text of ['<h2>Phone access</h2>', 'just dash --tailscale', '&quot;remote&quot;: &quot;tailscale&quot;', 'in a public log for good']) expect(page).toContain(text);
  expect(page).not.toContain('Pair a phone');
  expect(render()).not.toContain('Phone access');
});

it('shows a problem with the way out', () => {
  const page = render({ mode: 'problem', problem: 'Tailscale is turned off on this machine. Turn it on.', devices: [phone] });
  expect(page).toContain('✗ Tailscale is turned off on this machine. Turn it on.');
  expect(page).toContain('Remove iPhone');
  expect(page).not.toContain('Pair a phone');
  expect(render({ mode: 'problem', problem: 'Tailscale needs your permission.', consent: 'https://login.tailscale.com/f/serve?node=n1', devices: [] }))
    .toContain('href="https://login.tailscale.com/f/serve?node=n1"');
  expect(render({ mode: 'on', address: 'https://desk.ts.net/', devices: [], devicesError: 'devices.json can\'t be read' })).toMatch(/disabled=""[^>]*>Pair a phone/);
});

it('lists the phones, and makes codes on the desktop only', () => {
  const remote: RemoteState = { mode: 'on', address: 'https://desk.ts.net/', devices: [phone, { ...phone, id: 'b', name: 'Tablet', connected: true }, { ...phone, id: 'c', name: 'Lost', refused: true }] };
  const page = render(remote);
  for (const text of ['✓ On at https://desk.ts.net/', 'Pair a phone', 'Last used 3d ago', 'Connected now', 'Removed, but devices.json could not be written',
    'Remove iPhone', 'Remove Tablet', 'Remove Lost']) expect(page).toContain(text);
  const small = render(remote, true);
  expect(small).toContain('Remove iPhone');
  expect(small).not.toContain('Pair a phone');
});

it('shows the open code, and what became of it', () => {
  const pairing = { code: 'ABCD-EFGH', link: 'https://desk.ts.net/pair#ABCD-EFGH', expires: now + 581_000 };
  const code = (open: boolean, devices: RemoteDevice[] = [], at = now) => renderToStaticMarkup(<Code pairing={pairing} open={open} devices={devices} now={at} />);
  for (const text of ['ABCD-EFGH', 'href="https://desk.ts.net/pair#ABCD-EFGH"', '9:41', 'QR code of the link']) expect(code(true)).toContain(text);
  expect(code(false, [phone])).toContain('✓ iPhone is paired');
  expect(code(false, [{ ...phone, added: now - 86_400_000 }])).toContain('no longer counts');
  const late = code(true, [], pairing.expires);
  expect(late).toContain('has expired');
  expect(late).not.toContain('ABCD');
});

it('draws a QR code with its quiet zone', () => {
  const { size, path } = qrPath('https://desk.tail1234.ts.net/pair#ABCD-EFGH');
  // Version 4 has 33 modules, with 4 light ones on each side.
  expect(size).toBe(33 + 8);
  const dark = new Set([...path.matchAll(/M(\d+) (\d+)h/g)].map(match => `${match[1]},${match[2]}`));
  for (const [x, y] of [[4, 4], [36, 4], [4, 36], [10, 10]]) expect(dark.has(`${x},${y}`)).toBe(true);
  for (const spot of dark) for (const at of spot.split(',').map(Number)) expect(at >= 4 && at < 37).toBe(true);
});
