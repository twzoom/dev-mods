import { expect, it, vi } from 'vitest';
import { follow } from './follow';

const click = { button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };

it('leaves modified clicks to the browser', () => {
  const go = vi.fn();
  const preventDefault = vi.fn();
  for (const change of [{ button: 1 }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) {
    follow({ ...click, ...change, preventDefault }, '/repos#secret', go);
  }
  expect(go).not.toHaveBeenCalled();
  expect(preventDefault).not.toHaveBeenCalled();
  follow({ ...click, preventDefault }, '/repos#secret', go);
  expect(go).toHaveBeenCalledWith('/repos#secret');
  expect(preventDefault).toHaveBeenCalled();
});
