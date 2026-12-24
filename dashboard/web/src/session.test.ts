import { afterEach, expect, it, vi } from 'vitest';
import { dropFragment, isPhone, renew, token } from './session';

const at = (hostname: string, hash = '#fragment') => {
  const replaceState = vi.fn();
  vi.stubGlobal('location', { hostname, hash, pathname: '/repos', search: '?a=1' });
  vi.stubGlobal('history', { replaceState });
  return replaceState;
};
afterEach(() => { vi.unstubAllGlobals(); });

it('takes the fragment on the dashboard\'s own machine and asks for nothing', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const host of ['127.0.0.1', 'localhost']) {
    const replaced = at(host);
    expect(isPhone()).toBe(false);
    dropFragment();
    await renew();
    expect(token()).toBe('fragment');
    expect(replaced).not.toHaveBeenCalled();
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('ignores and removes a fragment on a phone, and asks for the token', async () => {
  const replaced = at('desk.tail1234.ts.net');
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ token: 'first' })).mockResolvedValueOnce(Response.json({ token: 'second' }))
    .mockResolvedValueOnce(new Response(null, { status: 502 })).mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  expect(token()).toBe('');
  dropFragment();
  expect(replaced).toHaveBeenCalledExactlyOnceWith(null, '', '/repos?a=1');
  await renew();
  expect(token()).toBe('first');
  await renew();
  expect(token()).toBe('second');
  await expect(renew()).rejects.toThrow('Could not reach');
  expect(token()).toBe('second');
  await expect(renew()).rejects.toThrow('no longer paired');
  expect(token()).toBe('');
});
