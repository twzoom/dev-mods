import { expect, it, vi } from 'vitest';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CleanupView } from './Cleanup';
import type { CleanupPlan } from './state';

const plan: CleanupPlan = { items: [
  { id: 'one', action: 'remove', session: { short: '0a1b2c3d', name: 'garden-4' } },
  { id: 'two', action: 'remove', branch: 'issue/3-frost', issue: true, pr: { number: 5, url: 'https://example.test/5' } },
  { id: 'three', action: 'keep', branch: 'beds', reason: 'an agent is running', pr: { number: 4, url: 'https://example.test/4' } },
] };

/** The first button with this class in an element tree, so no DOM is needed. */
function button(node: ReactNode, name: string): ReactElement<{ onClick: () => void }> | undefined {
  if (Array.isArray(node)) return node.map(child => button(child, name)).find(Boolean);
  if (!isValidElement<{ className?: string; children?: ReactNode; onClick: () => void }>(node)) return;
  return node.type === 'button' && node.props.className === name ? node : button(node.props.children, name);
}

it('lists kept reasons and removes only the listed ids', () => {
  const remove = vi.fn();
  const props = { plan, busy: false, onRemove: remove, onClose: () => {} };
  const page = renderToStaticMarkup(<CleanupView {...props} />).replaceAll('<!-- -->', '');
  for (const text of ['Will be removed · 2', 'Kept · 1', 'an agent is running', 'then pulls main', 'Remove 2']) {
    expect(page).toContain(text);
  }
  button(CleanupView(props), 'primary')!.props.onClick();
  expect(remove).toHaveBeenCalledExactlyOnceWith(['one', 'two']);
});

it('has nothing to remove without leftovers, and shows the results', () => {
  const props = { busy: false, onRemove: () => {}, onClose: () => {} };
  const empty = renderToStaticMarkup(<CleanupView {...props} plan={{ items: [] }} />);
  expect(empty).toContain('Nothing to clean up.');
  expect(empty).not.toContain('Remove');
  const done = renderToStaticMarkup(<CleanupView {...props} plan={plan} lines={['beds: removed']} />);
  expect(done).toContain('beds: removed');
  expect(done).not.toContain('Will be removed');
});
